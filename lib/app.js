// POD (Proof of Delivery) app: all pages and API routes. Used by server.js (your PC)
// and by netlify/functions/api.js (Netlify). No dependencies.
require('./env');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const notify = require('./notify');
const sheet = require('./sheet');

const PORT = Number(process.env.PORT || 3000);
// Address used in links. On Netlify it falls back to the site's main URL (set by the function).
const baseUrl = () => (process.env.BASE_URL || process.env.SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const OPS_PASSWORD = () => process.env.OPS_PASSWORD || '';
const MAX_OTP_ATTEMPTS = 5;
const HERE = typeof __dirname === 'string' ? __dirname : path.join(process.cwd(), 'lib'); // __dirname is missing when bundled
const PUBLIC = path.join(HERE, '..', 'public');

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new HttpError(400, msg);
const notFound = (msg = 'Not found') => new HttpError(404, msg);

const driverLink = (d) => `${baseUrl()}/d/${d.token}`;
// One permanent customer link per outlet. #o=<order id> opens that delivery directly.
const outletLink = (out) => `${baseUrl()}/c/${out.token}`;
const customerLink = (o) => `${outletLink(outletOf(o))}#o=${o.id}`;

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (/^\+\d{10,15}$/.test(digits)) return digits;
  const d = digits.replace(/\+/g, '');
  if (/^[6-9]\d{9}$/.test(d)) return '+91' + d; // Indian 10-digit mobile
  if (/^91[6-9]\d{9}$/.test(d)) return '+' + d;
  throw bad('Enter a valid mobile number (10 digits, or with country code)');
}

function parseReturn(raw, qty, sku) {
  const s = String(raw ?? '').trim();
  if (s === '') return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw bad(`Returns for "${sku}" must be a number (0 or more)`);
  const n = Number(s);
  if (n < 0) throw bad(`Returns for "${sku}" cannot be less than 0`);
  if (n > qty) throw bad(`Returns for "${sku}" cannot be more than the quantity (${qty})`);
  return n;
}

function log(order, event) { order.history.push({ at: db.now(), event }); }

// ---- trips (auto-grouped outlets) ----
// Default grouping rule: outlets are named "<outlet> - <area>" (see the sample data), so an
// auto-created trip groups every not-yet-assigned, trip-less order by the text after the last
// "-" in its outlet's name (the area/route). An outlet with no "-" gets its own area (its full name).
function areaOf(outletName) {
  const i = String(outletName || '').lastIndexOf('-');
  return (i > -1 ? outletName.slice(i + 1) : outletName).trim() || 'Other';
}
// Groups eligible orders (unassigned, not already on a trip) into draft trips (no driver yet) by
// area. Running it again adds newly added, still-unassigned orders to the matching draft trip.
function autoGroupTrips() {
  const s = st();
  const eligible = s.orders.filter((o) => o.status === 'unassigned' && !o.tripId);
  for (const o of eligible) {
    const area = areaOf(outletOf(o).name);
    let trip = s.trips.find((t) => !t.driverId && t.area === area);
    if (!trip) { trip = { id: db.id('trip'), driverId: null, area, createdAt: db.now(), orderIds: [] }; s.trips.push(trip); }
    trip.orderIds.push(o.id);
    o.tripId = trip.id;
    log(o, `grouped into auto-trip "${area}"`);
  }
  db.save();
  return s.trips;
}
function tripOrders(t) { const s = st(); return t.orderIds.map((oid) => s.orders.find((o) => o.id === oid)).filter(Boolean); }
function tripView(t) {
  const s = st();
  const stops = tripOrders(t);
  const d = t.driverId ? s.drivers.find((x) => x.id === t.driverId) : null;
  return {
    id: t.id, area: t.area || null, driverId: t.driverId || null, driverName: d ? d.name : null,
    createdAt: t.createdAt, stopCount: stops.length, plan: t.plan || null,
    allCompleted: stops.length > 0 && stops.every((o) => o.status === 'completed'),
    stops: stops.map(orderSummary),
  };
}
function tripOrNotFound(id) { const t = st().trips.find((x) => x.id === id); if (!t) throw notFound('Trip not found'); return t; }

async function sendTripToDriver(t, driver) {
  const stops = tripOrders(t);
  const list = stops.map((o, i) => `${i + 1}. ${outletOf(o).name}`).join('; ');
  return notify.send(driver.phone,
    `Hi ${driver.name}, you have a new trip with ${stops.length} stop(s), in priority order: ${list}. Open your portal: ${driverLink(driver)}`,
    'driver_link');
}

// Orders for a driver, in trip priority order (each trip's own sequence); trip-less orders last, oldest first.
function stopsForDriver(d) {
  const s = st();
  const orders = s.orders.filter((o) => o.driverId === d.id && o.status !== 'unassigned');
  const seq = (o) => { const t = o.tripId && s.trips.find((x) => x.id === o.tripId); return t ? t.orderIds.indexOf(o.id) : 999; };
  return [...orders].sort((a, b) => seq(a) - seq(b) || a.createdAt.localeCompare(b.createdAt));
}

// ---- trip plan upload (.xlsx / .csv) ----
// The route-plan sheet (see Trip.xlsx): one row per stop. Rows are grouped into one trip per
// Vehicle, stops are ordered by StopNumber (or, if a trip has no stop numbers, by nearest-next
// using Latitude/Longitude from the first row), and every outlet gets its lat/long saved so the
// driver's Navigate button opens maps right at the outlet. Header names are matched loosely
// (case, spaces and underscores ignored) so small edits to the sheet still import.
const PLAN_COLUMNS = {
  case: ['case', 'plan'],
  mdc: ['mdc', 'hub', 'warehouse', 'dc'],
  vehicle: ['vehicle', 'vehicleno', 'vehiclenumber', 'trip', 'tripid', 'tripname', 'route'],
  vehicleType: ['vehicletype', 'type'],
  stopNumber: ['stopnumber', 'stopno', 'stop', 'sequence', 'seq', 'priority'],
  totalStops: ['totalstops'],
  customerId: ['customerid', 'outletid', 'custid'],
  customer: ['customer', 'customername', 'outlet', 'outletname'],
  contactName: ['contactname', 'contact', 'contactperson'],
  phone: ['phone', 'customerphone', 'mobile', 'contactphone', 'phonenumber'],
  lat: ['latitude', 'lat'],
  lng: ['longitude', 'long', 'lng', 'lon'],
  tonnage: ['tonnage', 'weight', 'weightkg', 'qty', 'quantity'],
  window: ['deliverywindow', 'window', 'timewindow'],
  legKm: ['legdistancekm', 'legdistance', 'legkm'],
  cumKm: ['cumulativedistancekm', 'cumulativedistance', 'cumkm'],
  eta: ['estimatedarrival', 'eta', 'arrival'],
  invoiceNo: ['invoiceno', 'invoice', 'invoicenumber'],
};
const PLAN_HEADER = ['Case', 'MDC', 'Vehicle', 'VehicleType', 'StopNumber', 'TotalStops', 'CustomerId', 'Customer', 'Latitude', 'Longitude',
  'Tonnage', 'DeliveryWindow', 'LegDistance_km', 'CumulativeDistance_km', 'EstimatedArrival'];
const normHeader = (h) => String(h ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const numOrNull = (v) => { if (v === null || v === '' || v === undefined) return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const strOf = (v) => (v === null || v === undefined ? '' : String(v).trim());
// Excel stores a time typed as 09:49 as a fraction of a day; show it back as HH:MM.
const timeOf = (v) => (typeof v === 'number' && v >= 0 && v < 1
  ? `${String(Math.floor(v * 24)).padStart(2, '0')}:${String(Math.round((v * 1440) % 60)).padStart(2, '0')}` : strOf(v));
const validLatLng = (lat, lng) => lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
function distanceKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Two stops closer than this are treated as the same place (e.g. two outlets in one mall/hotel).
const SAME_SPOT_KM = 0.05;

// Google Maps directions to the outlet: exact lat/long when we have it, otherwise the outlet name.
function navUrl(out) {
  if (!out) return null;
  const dest = validLatLng(numOrNull(out.lat), numOrNull(out.lng)) ? `${out.lat},${out.lng}` : out.name;
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=driving`;
}

// A fill-in template with the same columns as the route-plan sheet, with made-up example rows.
function sampleTripsCsv() {
  const ex = [
    ['Plan', 'MDC1', 'MDC1-Bike1', 'Bike', 1, 3, 100001, 'Fresh Mart - Koramangala', 12.9352, 77.6245, 12, '9:30-13:30', 4.2, 4.2, '09:45'],
    ['Plan', 'MDC1', 'MDC1-Bike1', 'Bike', 2, 3, 100003, 'Daily Needs - HSR Layout', 12.9116, 77.6474, 8, '9:30-13:30', 3.6, 7.8, '10:02'],
    ['Plan', 'MDC1', 'MDC1-Bike1', 'Bike', 3, 3, 100004, 'Veggie Hub - Jayanagar', 12.925, 77.5938, 5.5, '9:30-13:30', 6.1, 13.9, '10:25'],
    ['Plan', 'MDC1', 'MDC1-EV1', 'EV', 1, 2, 100002, 'Green Basket - Indiranagar', 12.9719, 77.6412, 20, '9:30-13:30', 6.8, 6.8, '09:50'],
    ['Plan', 'MDC1', 'MDC1-EV1', 'EV', 2, 2, 100005, 'Nature Fresh - Whitefield', 12.9698, 77.7499, 15, '9:30-13:30', 12.4, 19.2, '10:30'],
  ];
  const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [PLAN_HEADER, ...ex].map((r) => r.map(cell).join(',')).join('\n') + '\n';
}

// Creates draft trips from an uploaded sheet. Accepts the route-plan format above, or the older
// Outlet,Trip,Priority CSV (matched to existing open orders). Bad rows are skipped and reported
// rather than failing the whole upload.
function importTrips(rows) {
  if (!rows.length) throw bad('The file is empty');
  const header = rows[0].map(normHeader);
  const col = {};
  for (const [key, names] of Object.entries(PLAN_COLUMNS)) {
    const i = header.findIndex((h) => names.includes(h));
    if (i > -1) col[key] = i;
  }
  if (col.lat !== undefined && col.lng !== undefined && col.customer !== undefined && col.vehicle !== undefined) {
    return importRoutePlan(rows.slice(1), col);
  }
  if (header[0] === 'outlet' && header.length >= 2) return importOutletTripRows(rows.slice(1));
  throw bad('Could not read the columns. Use the template: Vehicle, StopNumber, Customer, Latitude and Longitude are required.');
}

function importRoutePlan(dataRows, col) {
  const s = st();
  const get = (r, k) => (col[k] === undefined ? null : r[col[k]]);
  const skipped = [], notes = [];
  const byTrip = new Map(); // vehicle -> stops
  dataRows.forEach((r, i) => {
    const line = i + 2; // spreadsheet row number (row 1 is the header)
    const vehicle = strOf(get(r, 'vehicle'));
    const customer = strOf(get(r, 'customer'));
    if (!vehicle || !customer) { skipped.push(`Row ${line}: Vehicle and Customer are required`); return; }
    const lat = numOrNull(get(r, 'lat')), lng = numOrNull(get(r, 'lng'));
    const hasLoc = validLatLng(lat, lng);
    if (!hasLoc) notes.push(`Row ${line}: "${customer}" has no valid latitude/longitude, Navigate will search by name`);
    if (!byTrip.has(vehicle)) byTrip.set(vehicle, []);
    byTrip.get(vehicle).push({
      line, customer, customerId: strOf(get(r, 'customerId')), contactName: strOf(get(r, 'contactName')), phone: strOf(get(r, 'phone')),
      lat: hasLoc ? lat : null, lng: hasLoc ? lng : null, stopNumber: numOrNull(get(r, 'stopNumber')), totalStops: numOrNull(get(r, 'totalStops')),
      caseName: strOf(get(r, 'case')), mdc: strOf(get(r, 'mdc')), vehicleType: strOf(get(r, 'vehicleType')),
      tonnage: numOrNull(get(r, 'tonnage')), window: strOf(get(r, 'window')), legKm: numOrNull(get(r, 'legKm')),
      cumKm: numOrNull(get(r, 'cumKm')), eta: timeOf(get(r, 'eta')), invoiceNo: strOf(get(r, 'invoiceNo')),
    });
  });

  const created = [];
  for (const [vehicle, stops] of byTrip) {
    if (stops.every((x) => x.stopNumber !== null)) stops.sort((a, b) => a.stopNumber - b.stopNumber || a.line - b.line);
    else orderByNearest(stops);
    const declared = stops.find((x) => x.totalStops !== null);
    if (declared && declared.totalStops !== stops.length) notes.push(`${vehicle}: sheet says ${declared.totalStops} stops, found ${stops.length}`);

    const first = stops[0];
    const trip = { id: db.id('trip'), driverId: null, area: vehicle, createdAt: db.now(), orderIds: [], source: 'upload',
      plan: { case: first.caseName || null, mdc: first.mdc || null, vehicleType: first.vehicleType || null, window: first.window || null,
        totalKm: stops.reduce((m, x) => Math.max(m, x.cumKm ?? 0), 0) || null,
        tonnage: Math.round(stops.reduce((sum, x) => sum + (x.tonnage || 0), 0) * 100) / 100 || null } };
    let prev = null;
    for (const stop of stops) {
      let phone = '';
      if (stop.phone) { try { phone = normalizePhone(stop.phone); } catch { notes.push(`Row ${stop.line}: phone "${stop.phone}" is not valid, left empty`); } }
      const outlet = upsertOutlet(stop, phone);
      if (s.orders.some((o) => o.outletId === outlet.id && o.tripId && o.status !== 'completed')) {
        skipped.push(`Row ${stop.line}: "${outlet.name}" already has an open delivery on another trip`); continue;
      }
      let order = s.orders.find((o) => o.outletId === outlet.id && o.status === 'unassigned' && !o.tripId);
      if (!order) {
        order = { id: db.id('ord'), invoiceNo: stop.invoiceNo || `INV-${1000 + s.orders.length + 1}`, outletId: outlet.id, driverId: null, tripId: null,
          customerToken: db.token(), lines: [{ sku: 'Produce (kg)', qty: stop.tonnage > 0 ? stop.tonnage : 1, returns: null }],
          status: 'unassigned', otp: null, otpAttempts: 0, rejectReason: null, history: [{ at: db.now(), event: 'created from trip upload' }], createdAt: db.now() };
        s.orders.push(order);
      }
      const sameSpot = Boolean(prev && prev.lat !== null && stop.lat !== null && distanceKm(prev, stop) <= SAME_SPOT_KM);
      order.plan = { stopNumber: trip.orderIds.length + 1, eta: stop.eta || null, window: stop.window || null,
        legKm: stop.legKm, cumKm: stop.cumKm, tonnage: stop.tonnage, sameSpotAsPrevious: sameSpot };
      order.tripId = trip.id;
      trip.orderIds.push(order.id);
      log(order, `added to uploaded trip "${vehicle}" as stop ${trip.orderIds.length}`);
      prev = stop;
    }
    if (trip.orderIds.length) { s.trips.push(trip); created.push(trip); }
    else skipped.push(`Trip "${vehicle}": no stops could be added, trip not created`);
  }
  db.save();
  return { trips: created.map(tripView), skipped, notes, format: 'route-plan' };
}

// Matches the outlet by CustomerId, then by name; creates it if new. Location from the sheet wins.
function upsertOutlet(stop, phone) {
  const s = st();
  let out = (stop.customerId && s.outlets.find((o) => o.customerId === stop.customerId))
    || s.outlets.find((o) => o.name.toLowerCase() === stop.customer.toLowerCase());
  if (!out) {
    out = { id: db.id('out'), token: db.token(), name: stop.customer, customerName: stop.contactName || stop.customer,
      customerPhone: phone, createdAt: db.now() };
    s.outlets.push(out);
  }
  if (stop.customerId) out.customerId = stop.customerId;
  if (stop.lat !== null) { out.lat = stop.lat; out.lng = stop.lng; }
  if (phone) out.customerPhone = phone;
  if (stop.contactName) out.customerName = stop.contactName;
  return out;
}

// Stop order when the sheet has no stop numbers: start at the first row, then always go to the
// closest remaining stop. Stops without a location keep their row order at the end.
function orderByNearest(stops) {
  const located = stops.filter((x) => x.lat !== null), rest = stops.filter((x) => x.lat === null);
  const out = [];
  if (located.length) {
    let cur = located.shift(); out.push(cur);
    while (located.length) {
      let best = 0;
      located.forEach((x, i) => { if (distanceKm(cur, x) < distanceKm(cur, located[best])) best = i; });
      cur = located.splice(best, 1)[0]; out.push(cur);
    }
  }
  stops.splice(0, stops.length, ...out, ...rest);
}

// Older format: Outlet,Trip,Priority, matched to each outlet's current open, unassigned order.
function importOutletTripRows(rows) {
  const s = st();
  const byTrip = new Map();
  rows.forEach((cols, i) => {
    const outletName = strOf(cols[0]), tripName = strOf(cols[1]);
    const priority = Number(cols[2]);
    if (!outletName || !tripName) throw bad(`Line ${i + 2}: Outlet and Trip are required`);
    if (!byTrip.has(tripName)) byTrip.set(tripName, []);
    byTrip.get(tripName).push({ outletName, priority: Number.isFinite(priority) ? priority : i, line: i + 2 });
  });
  const created = [], skipped = [];
  for (const [tripName, stops] of byTrip) {
    stops.sort((a, b) => a.priority - b.priority);
    const trip = { id: db.id('trip'), driverId: null, area: tripName, createdAt: db.now(), orderIds: [] };
    for (const stop of stops) {
      const outlet = s.outlets.find((x) => x.name.toLowerCase() === stop.outletName.toLowerCase());
      if (!outlet) { skipped.push(`Line ${stop.line}: no outlet named "${stop.outletName}"`); continue; }
      const order = s.orders.find((o) => o.outletId === outlet.id && o.status === 'unassigned' && !o.tripId);
      if (!order) { skipped.push(`Line ${stop.line}: "${outlet.name}" has no open, unassigned order to add`); continue; }
      trip.orderIds.push(order.id);
      order.tripId = trip.id;
      log(order, `added to imported trip "${tripName}"`);
    }
    if (trip.orderIds.length) { s.trips.push(trip); created.push(trip); }
    else skipped.push(`Trip "${tripName}": no stops could be added, trip not created`);
  }
  db.save();
  return { trips: created.map(tripView), skipped, notes: [], format: 'outlet-trip' };
}

// ---- digital signature (tamper-evident stamp on each completed invoice) ----
function signingSecret() {
  const s = st();
  s.meta = s.meta || {};
  if (process.env.SIGNING_SECRET) return process.env.SIGNING_SECRET;
  if (!s.meta.signingSecret) { s.meta.signingSecret = crypto.randomBytes(32).toString('hex'); db.save(); }
  return s.meta.signingSecret;
}
function podPayload(o) {
  const p = o.pod;
  return JSON.stringify({ invoiceNo: o.invoiceNo, outletName: p.outletName, customerName: p.customerName, driverName: p.driverName,
    lines: o.lines.map((l) => [l.sku, l.qty, l.returns ?? 0]), acceptedAt: p.acceptedAt, completedAt: p.completedAt, otpVerified: p.otpVerified, otpEnteredBy: p.otpEnteredBy });
}
function signPod(o) {
  return crypto.createHmac('sha256', signingSecret()).update(podPayload(o)).digest('hex');
}
function podView(o) {
  if (!o.pod) return null;
  const valid = crypto.timingSafeEqual(Buffer.from(signPod(o)), Buffer.from(o.pod.hmac));
  const code = o.pod.hmac.slice(0, 16).toUpperCase().match(/.{4}/g).join('-');
  return { ...o.pod, hmac: undefined, code, valid };
}

// Older data has no outlet tokens: give each outlet its permanent link once.
const st = () => {
  const s = db.get();
  if (s.outlets.some((o) => !o.token)) { for (const o of s.outlets) if (!o.token) o.token = db.token(); db.save(); }
  return s;
};
const outletOf = (o) => st().outlets.find((x) => x.id === o.outletId);
const driverOf = (o) => st().drivers.find((x) => x.id === o.driverId);
const OPEN = ['assigned', 'awaiting_customer', 'rejected', 'accepted'];
const EDITABLE = ['unassigned', 'assigned', 'rejected'];

// A handler can return raw(...) instead of JSON, e.g. a page or a redirect.
const RAW = Symbol('raw');
const raw = (status, body, headers = {}) => ({ [RAW]: true, status, body, headers });

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };
function serveFile(file) {
  const p = path.join(PUBLIC, file);
  if (!p.startsWith(PUBLIC) || !fs.existsSync(p)) return raw(404, 'Not found', { 'Content-Type': 'text/plain' });
  return raw(200, fs.readFileSync(p), { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
}

function opsAuthorized(headers) {
  if (!OPS_PASSWORD()) return true;
  const h = headers.authorization || '';
  const [, b64] = h.split(' ');
  const pass = Buffer.from(b64 || '', 'base64').toString().split(':').slice(1).join(':');
  const a = Buffer.from(pass), b = Buffer.from(OPS_PASSWORD());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- views for each portal ----------
function opsState() {
  const s = st();
  return {
    providers: notify.providerStatus(),
    drivers: s.drivers.map((d) => {
      const orders = s.orders.filter((o) => o.driverId === d.id && o.status !== 'unassigned');
      return {
        ...d,
        link: driverLink(d),
        openOrders: orders.filter((o) => OPEN.includes(o.status)).map(orderSummary),
        completedCount: orders.filter((o) => o.status === 'completed').length,
      };
    }),
    outlets: s.outlets.map((o) => ({ ...o, link: outletLink(o) })),
    orders: s.orders.map(orderSummary),
    // Draft trips (not yet given to a driver) first, then assigned trips, newest first.
    trips: [...s.trips].sort((a, b) => (a.driverId ? 1 : 0) - (b.driverId ? 1 : 0) || b.createdAt.localeCompare(a.createdAt)).map(tripView),
    messages: s.messages.slice(0, 50),
  };
}

function orderSummary(o) {
  const out = outletOf(o) || {};
  const d = driverOf(o);
  return {
    id: o.id, invoiceNo: o.invoiceNo, status: o.status, outletId: o.outletId, outletName: out.name,
    customerName: out.customerName, driverId: o.driverId, driverName: d ? d.name : null, tripId: o.tripId,
    lineCount: o.lines.length, lines: o.lines, customerLink: customerLink(o), history: o.history, rejectReason: o.rejectReason || null,
    invoiceLink: o.status === 'completed' ? `${outletLink(out)}#inv=${o.id}` : null,
    otpAttemptsLeft: MAX_OTP_ATTEMPTS - (o.otpAttempts || 0), otpEnteredBy: o.pod ? o.pod.otpEnteredBy || null : null,
    location: o.pod ? o.pod.location || null : null, hasInvoicePhoto: Boolean(o.pod && o.pod.invoicePhoto),
    outletLat: out.lat ?? null, outletLng: out.lng ?? null, navUrl: navUrl(out), plan: o.plan || null,
  };
}

// ---------- ops actions ----------
async function sendDriverLink(d) {
  return notify.send(d.phone,
    `Hi ${d.name}, your delivery (POD) portal is ready. Open it to see your outlets and complete deliveries: ${driverLink(d)}`,
    'driver_link');
}

function assignOrders(driver, orderIds, { newTrip }) {
  const s = st();
  const wanted = new Set(orderIds);
  for (const oid of wanted) {
    const o = s.orders.find((x) => x.id === oid);
    if (!o) throw bad('Unknown order ' + oid);
    if (o.driverId !== driver.id && !EDITABLE.includes(o.status)) {
      throw bad(`${o.invoiceNo} is already in progress with another driver and cannot be moved`);
    }
  }
  let trip;
  if (newTrip) {
    trip = { id: db.id('trip'), driverId: driver.id, createdAt: db.now(), orderIds: [] };
    s.trips.push(trip);
  } else {
    // Editing: replace the driver's open assignment. Unticked, not-yet-started orders go back to the pool.
    for (const o of s.orders) {
      if (o.driverId === driver.id && !wanted.has(o.id) && ['assigned', 'rejected'].includes(o.status)) {
        o.driverId = null; o.tripId = null; o.status = 'unassigned';
        log(o, `unassigned from ${driver.name}`);
      }
    }
    trip = [...s.trips].reverse().find((t) => t.driverId === driver.id);
    if (!trip) { trip = { id: db.id('trip'), driverId: driver.id, createdAt: db.now(), orderIds: [] }; s.trips.push(trip); }
  }
  for (const oid of wanted) {
    const o = s.orders.find((x) => x.id === oid);
    if (o.driverId === driver.id && !newTrip) continue;
    if (o.driverId && o.driverId !== driver.id) log(o, `moved from ${driverOf(o).name}`);
    o.driverId = driver.id; o.tripId = trip.id;
    if (o.status === 'unassigned' || o.status === 'rejected') o.status = 'assigned';
    if (!trip.orderIds.includes(o.id)) trip.orderIds.push(o.id);
    log(o, `assigned to ${driver.name}`);
  }
  for (const t of s.trips) if (t !== trip) t.orderIds = t.orderIds.filter((x) => !wanted.has(x));
  db.save();
  return trip;
}

// ---------- router ----------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

// Pages
route('GET', '/', () => raw(302, '', { Location: '/ops' }));
route('GET', '/ops', () => serveFile('ops.html'));
route('GET', '/d/:token', () => serveFile('driver.html'));
route('GET', '/c/:token', () => serveFile('customer.html'));
route('GET', '/static/:file', (req, res, p) => serveFile(p.file));
route('GET', '/favicon.ico', () => serveFile('favicon.svg'));
route('GET', '/sw.js', () => serveFile('sw.js'));

// ---- Ops API ----
route('GET', '/api/ops/state', () => opsState());

// Testing helper: wipe deliveries, trips and messages and reload the sample outlets/orders. Driver links stay the same.
route('POST', '/api/ops/reset', () => { db.reset(); return { ok: true }; });

route('POST', '/api/ops/drivers', async (req, res, p, body) => {
  const name = String(body.name || '').trim();
  if (!name) throw bad('Driver name is required');
  const phone = normalizePhone(body.phone);
  if (st().drivers.some((d) => d.phone === phone)) throw bad('A driver with this phone number already exists');
  const d = { id: db.id('drv'), name, phone, token: db.token(), createdAt: db.now() };
  st().drivers.push(d);
  db.save();
  const messages = await sendDriverLink(d);
  return { driver: { ...d, link: driverLink(d) }, messages };
});

route('PUT', '/api/ops/drivers/:id', (req, res, p, body) => {
  const d = st().drivers.find((x) => x.id === p.id);
  if (!d) throw notFound('Driver not found');
  if (body.name !== undefined) { const n = String(body.name).trim(); if (!n) throw bad('Driver name is required'); d.name = n; }
  if (body.phone !== undefined) {
    const ph = normalizePhone(body.phone);
    if (st().drivers.some((x) => x.phone === ph && x.id !== d.id)) throw bad('Another driver has this phone number');
    d.phone = ph;
  }
  if (Array.isArray(body.orderIds)) assignOrders(d, body.orderIds, { newTrip: false });
  db.save();
  return { ok: true };
});

route('POST', '/api/ops/drivers/:id/trips', (req, res, p, body) => {
  const d = st().drivers.find((x) => x.id === p.id);
  if (!d) throw notFound('Driver not found');
  if (!Array.isArray(body.orderIds) || !body.orderIds.length) throw bad('Select at least one outlet for the trip');
  const trip = assignOrders(d, body.orderIds, { newTrip: true });
  return { trip };
});

// ---- Trips (auto-grouped outlets, assignable to a driver as a whole) ----
// Groups every not-yet-assigned, trip-less order into draft trips by area (see areaOf). Safe to
// click again later: new unassigned orders join the matching draft trip, existing trips are untouched.
route('POST', '/api/ops/trips/auto-group', () => { autoGroupTrips(); return { ok: true }; });

// A fill-in template (same columns as the route-plan sheet) for bulk-creating premade trips.
route('GET', '/api/ops/trips/sample-csv', () => raw(200, sampleTripsCsv(),
  { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="trip-plan-template.csv"' }));

// Creates draft trips from an uploaded .xlsx (sent as base64 in `file`) or CSV text (`csv`).
route('POST', '/api/ops/trips/import', (req, res, p, body) => {
  let rows;
  try {
    if (typeof body.file === 'string') {
      if (body.file.length > 7_000_000) throw bad('That file is too large (max 5 MB)');
      rows = sheet.readSheet({ fileName: String(body.fileName || ''), base64: body.file });
    } else if (typeof body.csv === 'string') {
      if (body.csv.length > 2_000_000) throw bad('That file is too large');
      rows = sheet.readSheet({ text: body.csv });
    } else throw bad('No file received');
  } catch (e) { throw e instanceof HttpError ? e : bad(e.message); }
  return importTrips(rows);
});

// Reorders a trip's stops (same set of orders, new priority order) or changes a draft trip's
// outlets (only while it has no driver yet).
route('PUT', '/api/ops/trips/:id', (req, res, p, body) => {
  const s = st();
  const t = tripOrNotFound(p.id);
  if (Array.isArray(body.orderIds)) {
    const current = new Set(t.orderIds);
    const wanted = new Set(body.orderIds);
    const sameSet = current.size === wanted.size && [...current].every((id) => wanted.has(id));
    if (!sameSet && t.driverId) throw bad('This trip is already with a driver; only its order (priority) can be changed, not its outlets');
    if (!sameSet) {
      // Draft trip: swap membership. Added orders must themselves be unassigned and trip-less.
      for (const oid of body.orderIds) {
        if (current.has(oid)) continue;
        const o = s.orders.find((x) => x.id === oid);
        if (!o) throw bad('Unknown order ' + oid);
        if (o.status !== 'unassigned' || (o.tripId && o.tripId !== t.id)) throw bad(`${o.invoiceNo} is not free to add to this trip`);
      }
      for (const oid of current) if (!wanted.has(oid)) { const o = s.orders.find((x) => x.id === oid); if (o) o.tripId = null; }
      for (const oid of wanted) { const o = s.orders.find((x) => x.id === oid); if (o) o.tripId = t.id; }
    } else {
      for (const oid of body.orderIds) if (!current.has(oid)) throw bad('Unknown order ' + oid);
    }
    t.orderIds = [...body.orderIds];
  }
  db.save();
  return { trip: tripView(t) };
});

// A trip can be removed while no delivery on it has started: no driver yet, or the driver has been
// given the stops but every one is still "assigned" (not acknowledged by the driver or customer).
const tripRemovable = (t) => tripOrders(t).every((o) => ['unassigned', 'assigned'].includes(o.status));

// Removes trips and frees their orders. Orders that were auto-created by a trip plan upload (and
// are still unstarted) are deleted with the trip; any other order goes back to the unassigned pool.
function removeTrips(trips) {
  const s = st();
  const drop = new Set();
  for (const t of trips) {
    for (const oid of t.orderIds) {
      const o = s.orders.find((x) => x.id === oid);
      if (!o) continue;
      const fromUpload = o.history && o.history[0] && o.history[0].event === 'created from trip upload';
      if (fromUpload) drop.add(o.id);
      else { o.tripId = null; o.driverId = null; o.status = 'unassigned'; o.plan = undefined; log(o, 'trip removed, back to unassigned'); }
    }
  }
  s.orders = s.orders.filter((o) => !drop.has(o.id));
  const gone = new Set(trips);
  s.trips = s.trips.filter((t) => !gone.has(t));
  db.save();
  return drop.size;
}

// Clears every trip that has not started: all draft trips, plus assigned trips whose stops are all
// still untouched. Trips with a delivery in progress or completed stay.
route('POST', '/api/ops/trips/clear', () => {
  const s = st();
  const removable = s.trips.filter(tripRemovable);
  const deletedOrders = removeTrips(removable);
  return { clearedTrips: removable.length, deletedOrders, keptTrips: s.trips.length };
});

// Removes one trip that has not started (draft, or assigned with no delivery begun).
route('DELETE', '/api/ops/trips/:id', (req, res, p) => {
  const t = tripOrNotFound(p.id);
  if (!tripRemovable(t)) throw bad('A delivery on this trip has already started, so it cannot be removed');
  removeTrips([t]);
  return { ok: true };
});

// Combines a second draft trip into this one (e.g. merging a Koramangala trip and an Indiranagar
// trip into one before assigning). Both trips must still be drafts; the other trip's stops move to
// the end of this trip's list, in their existing order, and the other trip is then removed.
route('POST', '/api/ops/trips/:id/merge', (req, res, p, body) => {
  const s = st();
  const t = tripOrNotFound(p.id);
  const other = tripOrNotFound(body.otherTripId);
  if (t.id === other.id) throw bad('Choose a different trip to merge');
  if (t.driverId) throw bad('This trip already has a driver; merge into a draft trip instead');
  if (other.driverId) throw bad('That trip already has a driver and cannot be merged');
  for (const oid of other.orderIds) { const o = s.orders.find((x) => x.id === oid); if (o) o.tripId = t.id; }
  t.orderIds.push(...other.orderIds);
  s.trips = s.trips.filter((x) => x !== other);
  db.save();
  return { trip: tripView(t) };
});

// Gives the whole trip to one driver: all its outlets move together, and the trip's outlet links
// (dynamic, generated here) are sent to the driver for the first time, in priority order.
route('POST', '/api/ops/trips/:id/assign', async (req, res, p, body) => {
  const s = st();
  const t = tripOrNotFound(p.id);
  if (!t.orderIds.length) throw bad('This trip has no outlets');
  const driver = s.drivers.find((x) => x.id === body.driverId);
  if (!driver) throw bad('Choose a driver');
  const orders = tripOrders(t);
  for (const o of orders) {
    if (o.driverId && o.driverId !== driver.id && !EDITABLE.includes(o.status)) {
      throw bad(`${o.invoiceNo} is already in progress with another driver and cannot be moved`);
    }
  }
  for (const o of orders) {
    if (o.driverId && o.driverId !== driver.id) log(o, `moved from ${driverOf(o).name}`);
    o.driverId = driver.id; o.tripId = t.id;
    if (o.status === 'unassigned' || o.status === 'rejected') o.status = 'assigned';
    log(o, `assigned to ${driver.name} (trip${t.area ? ` "${t.area}"` : ''})`);
  }
  t.driverId = driver.id;
  db.save();
  const messages = await sendTripToDriver(t, driver);
  return { trip: tripView(t), messages };
});

route('POST', '/api/ops/drivers/:id/send-link', async (req, res, p) => {
  const d = st().drivers.find((x) => x.id === p.id);
  if (!d) throw notFound('Driver not found');
  return { messages: await sendDriverLink(d) };
});

route('DELETE', '/api/ops/drivers/:id', (req, res, p) => {
  const s = st();
  const d = s.drivers.find((x) => x.id === p.id);
  if (!d) throw notFound('Driver not found');
  if (s.orders.some((o) => o.driverId === d.id && ['awaiting_customer', 'accepted'].includes(o.status))) {
    throw bad('This driver has a delivery waiting on customer confirmation');
  }
  for (const o of s.orders) {
    if (o.driverId === d.id && o.status !== 'completed') { o.driverId = null; o.tripId = null; o.status = 'unassigned'; log(o, `driver ${d.name} removed`); }
  }
  s.drivers = s.drivers.filter((x) => x !== d);
  db.save();
  return { ok: true };
});

route('POST', '/api/ops/outlets', (req, res, p, body) => {
  const name = String(body.name || '').trim();
  const customerName = String(body.customerName || '').trim();
  if (!name || !customerName) throw bad('Outlet name and customer name are required');
  const o = { id: db.id('out'), token: db.token(), name, customerName, customerPhone: normalizePhone(body.customerPhone), createdAt: db.now() };
  // Optional "lat, long" (e.g. pasted from Google Maps) so the driver's Navigate button goes to the exact spot.
  const loc = String(body.location || '').trim();
  if (loc) {
    const [lat, lng] = loc.split(/[,\s]+/).map(Number);
    if (!validLatLng(lat, lng)) throw bad('Location must be "latitude, longitude", e.g. 12.9716, 77.5946');
    o.lat = lat; o.lng = lng;
  }
  st().outlets.push(o);
  db.save();
  return { outlet: o };
});

route('POST', '/api/ops/orders', (req, res, p, body) => {
  const s = st();
  if (!s.outlets.some((o) => o.id === body.outletId)) throw bad('Choose an outlet');
  const lines = (body.lines || []).map((l) => ({ sku: String(l.sku || '').trim(), qty: Number(l.qty), returns: null }))
    .filter((l) => l.sku);
  if (!lines.length) throw bad('Add at least one SKU line');
  for (const l of lines) if (!(l.qty > 0)) throw bad(`Quantity for "${l.sku}" must be more than 0`);
  const invoiceNo = String(body.invoiceNo || '').trim() || `INV-${1000 + s.orders.length + 1}`;
  const o = { id: db.id('ord'), invoiceNo, outletId: body.outletId, driverId: null, tripId: null, customerToken: db.token(),
    lines, status: 'unassigned', otp: null, otpAttempts: 0, rejectReason: null, history: [{ at: db.now(), event: 'created' }], createdAt: db.now() };
  s.orders.push(o);
  db.save();
  return { order: orderSummary(o) };
});

// Ops acknowledges (returns) and enters the OTP on the driver's behalf, e.g. driver's phone is dead.
const opsOrder = (id) => { const o = st().orders.find((x) => x.id === id); if (!o) throw notFound('Order not found'); return o; };
const opsName = (body) => String(body.enteredBy || '').trim().slice(0, 60);
route('GET', '/api/ops/orders/:id', (req, res, p) => orderSummary(opsOrder(p.id)));
route('POST', '/api/ops/orders/:id/acknowledge', (req, res, p, body) => {
  const o = opsOrder(p.id);
  if (!o.driverId) throw bad('Assign this order to a driver first');
  const name = opsName(body);
  acknowledgeOrder(o, body, `Ops${name ? ` (${name})` : ''} for driver ${driverOf(o) ? driverOf(o).name : ''}`.trim());
  return orderSummary(o);
});

// Ops enters the OTP on the driver's behalf (e.g. driver's phone is dead or has no data).
// No location/invoice photo in this case: Ops is not physically at the delivery.
route('POST', '/api/ops/orders/:id/verify-otp', (req, res, p, body) => {
  const o = st().orders.find((x) => x.id === p.id);
  if (!o) throw notFound('Order not found');
  const name = String(body.enteredBy || '').trim().slice(0, 60);
  verifyOtp(o, body.otp, { role: 'ops', name });
  return orderSummary(o);
});

// The photo the driver captured of the physical invoice, for Ops to view/download.
route('GET', '/api/ops/orders/:id/invoice-photo', (req, res, p) => {
  const o = opsOrder(p.id);
  const data = o.pod && o.pod.invoicePhoto;
  if (!data) throw notFound('No invoice photo for this order');
  const m = /^data:(image\/\w+);base64,(.+)$/.exec(data);
  if (!m) throw bad('Invalid photo data');
  return raw(200, Buffer.from(m[2], 'base64'), { 'Content-Type': m[1], 'Content-Disposition': `attachment; filename="${o.invoiceNo}-invoice.jpg"` });
});

// ---- Driver API ----
function driverByToken(t) { const d = st().drivers.find((x) => x.token === t); if (!d) throw notFound('This link is not valid'); return d; }
function driverOrder(d, oid) { const o = st().orders.find((x) => x.id === oid && x.driverId === d.id); if (!o) throw notFound('Order not found'); return o; }
function driverOrderView(o) {
  const out = outletOf(o);
  return { id: o.id, invoiceNo: o.invoiceNo, status: o.status, outletName: out.name, customerName: out.customerName,
    lines: o.lines, rejectReason: o.rejectReason, otpAttemptsLeft: MAX_OTP_ATTEMPTS - o.otpAttempts,
    navUrl: navUrl(out), hasLocation: validLatLng(numOrNull(out.lat), numOrNull(out.lng)),
    eta: o.plan ? o.plan.eta : null, window: o.plan ? o.plan.window : null, sameSpotAsPrevious: Boolean(o.plan && o.plan.sameSpotAsPrevious) };
}

route('GET', '/api/driver/:token', (req, res, p) => {
  const d = driverByToken(p.token);
  return { driver: { name: d.name }, stops: stopsForDriver(d).map(driverOrderView) };
});

route('GET', '/api/driver/:token/orders/:oid', (req, res, p) => driverOrderView(driverOrder(driverByToken(p.token), p.oid)));

// Driver (or Ops on the driver's behalf) records returns and hands the delivery to the customer.
function acknowledgeOrder(o, body, who) {
  if (!['assigned', 'rejected'].includes(o.status)) throw bad('This delivery is already submitted');
  const returns = Array.isArray(body.returns) ? body.returns : [];
  const parsed = o.lines.map((l, i) => parseReturn(returns[i], l.qty, l.sku));
  o.lines.forEach((l, i) => { l.returns = parsed[i]; });
  o.status = 'awaiting_customer'; o.rejectReason = null; o.otp = null; o.otpAttempts = 0;
  o.acceptedAt = null;
  log(o, `acknowledged by ${who}`);
  db.save();
  const out = outletOf(o);
  notify.send(out.customerPhone,
    `Dear ${out.customerName}, your delivery ${o.invoiceNo} has arrived. Please verify the items and returns, then accept to get your OTP: ${customerLink(o)}`,
    'customer_confirm').catch((e) => console.error(e));
}

route('POST', '/api/driver/:token/orders/:oid/acknowledge', async (req, res, p, body) => {
  const d = driverByToken(p.token);
  const o = driverOrder(d, p.oid);
  acknowledgeOrder(o, body, `driver ${d.name}`);
  return driverOrderView(o);
});

// Checks the OTP and completes the delivery. Used by the driver portal and by Ops
// (when Ops types the OTP on the driver's behalf). `by` is recorded for the audit trail.
// `extra` (driver only): { lat, lng, accuracy, invoicePhoto } captured at the same moment.
function verifyOtp(o, rawOtp, by, extra = {}) {
  if (o.status !== 'accepted') throw bad('The customer has not accepted this delivery yet');
  const otp = String(rawOtp || '').trim();
  if (!/^\d{4}$/.test(otp)) throw bad('Enter the 4-digit OTP');
  const who = by.role === 'ops' ? `by Ops${by.name ? ` (${by.name})` : ''}` : 'by driver';
  if (otp !== o.otp) {
    o.otpAttempts += 1;
    if (o.otpAttempts >= MAX_OTP_ATTEMPTS) {
      o.status = 'awaiting_customer'; o.otp = null; o.otpAttempts = 0;
      log(o, `OTP locked after too many wrong attempts (last ${who}); customer must accept again`);
      db.save();
      throw bad('Too many wrong attempts. Ask the customer to accept again to get a new OTP.');
    }
    log(o, `wrong OTP entered ${who}`);
    db.save();
    throw bad(`Wrong OTP. ${MAX_OTP_ATTEMPTS - o.otpAttempts} attempts left.`);
  }
  const d = driverOf(o);
  o.status = 'completed'; o.completedAt = db.now(); o.otp = null;
  const outlet = outletOf(o);
  o.pod = { customerName: outlet.customerName, outletName: outlet.name, driverName: d ? d.name : null, acceptedAt: o.acceptedAt,
    completedAt: o.completedAt, otpVerified: true };
  // Only set for Ops entry, so older signed invoices (without this field) still verify.
  if (by.role === 'ops') o.pod.otpEnteredBy = by.name ? `Ops (${by.name})` : 'Ops';
  let note = '';
  if (by.role === 'driver') {
    if (extra.lat != null && extra.lng != null) { o.pod.location = { lat: extra.lat, lng: extra.lng, accuracy: extra.accuracy ?? null, at: db.now() }; note += ', location captured'; }
    if (extra.invoicePhoto) { o.pod.invoicePhoto = extra.invoicePhoto; note += ', invoice photo captured'; }
  }
  o.pod.hmac = signPod(o);
  log(o, `POD completed (OTP verified ${who}, invoice digitally signed${note})`);
  db.save();
  notify.send(outlet.customerPhone,
    `Delivery ${o.invoiceNo} to ${outlet.name} is complete. Thank you! Proof of delivery is recorded.`, 'pod_completed')
    .catch((e) => console.error(e));
}

// Completes a delivery with the invoice photo alone (no OTP): for when the customer can't or
// won't give the OTP. Allowed once the driver has handed over (waiting for the customer, or accepted).
function completeWithPhoto(o, extra) {
  if (!['awaiting_customer', 'accepted'].includes(o.status)) throw bad('Acknowledge the returns first, then you can complete this delivery');
  const d = driverOf(o), outlet = outletOf(o);
  o.status = 'completed'; o.completedAt = db.now(); o.otp = null;
  o.pod = { customerName: outlet.customerName, outletName: outlet.name, driverName: d ? d.name : null, acceptedAt: o.acceptedAt || null,
    completedAt: o.completedAt, otpVerified: false, completionMethod: 'photo', invoicePhoto: extra.invoicePhoto };
  if (extra.lat != null && extra.lng != null) o.pod.location = { lat: extra.lat, lng: extra.lng, accuracy: extra.accuracy ?? null, at: db.now() };
  o.pod.hmac = signPod(o);
  log(o, 'POD completed by driver with invoice photo (no OTP), invoice digitally signed');
  db.save();
  notify.send(outlet.customerPhone,
    `Delivery ${o.invoiceNo} to ${outlet.name} is complete. Thank you! Proof of delivery is recorded.`, 'pod_completed')
    .catch((e) => console.error(e));
}

// The driver finishes a delivery with EITHER the customer's OTP OR a photo of the invoice (a photo
// can also be sent with the OTP). Neither one is required if the other is given.
route('POST', '/api/driver/:token/orders/:oid/verify-otp', async (req, res, p, body) => {
  const o = driverOrder(driverByToken(p.token), p.oid);
  const hasOtp = String(body.otp || '').trim() !== '';
  if (!hasOtp && !body.invoicePhoto) throw bad('Enter the OTP, or take a photo of the invoice');
  if (body.invoicePhoto && (typeof body.invoicePhoto !== 'string' || !/^data:image\/\w+;base64,/.test(body.invoicePhoto))) throw bad('Invalid photo');
  if (body.invoicePhoto && body.invoicePhoto.length > 2_800_000) throw bad('Photo is too large; please retake it');
  const lat = body.lat != null && body.lat !== '' ? Number(body.lat) : null;
  const lng = body.lng != null && body.lng !== '' ? Number(body.lng) : null;
  const accuracy = body.accuracy != null && body.accuracy !== '' ? Number(body.accuracy) : null;
  if (hasOtp) verifyOtp(o, body.otp, { role: 'driver' }, { lat, lng, accuracy, invoicePhoto: body.invoicePhoto });
  else completeWithPhoto(o, { lat, lng, accuracy, invoicePhoto: body.invoicePhoto });
  return driverOrderView(o);
});

// ---- Customer API ----
// A customer link is the outlet's permanent token. Older per-order links (order.customerToken)
// still work and open the same outlet page.
function outletByToken(t) {
  const s = st();
  let out = s.outlets.find((x) => x.token === t);
  if (!out) { const o = s.orders.find((x) => x.customerToken === t); if (o) out = outletOf(o); }
  if (!out) throw notFound('This link is not valid');
  return out;
}
function customerOrder(t, oid) {
  const out = outletByToken(t);
  const o = st().orders.find((x) => x.id === oid && x.outletId === out.id && x.status !== 'unassigned');
  if (!o) throw notFound('Delivery not found');
  return o;
}
// Old order links used /api/customer/:token/accept with no order id.
function legacyOrder(t) { const o = st().orders.find((x) => x.customerToken === t); if (!o) throw bad('Open the delivery from the list'); return o; }
function customerView(o) {
  const out = outletOf(o); const d = driverOf(o);
  return { id: o.id, invoiceNo: o.invoiceNo, status: o.status, customerName: out.customerName, outletName: out.name,
    driverName: d ? d.name : null, driverPhone: d ? d.phone : null, lines: o.lines, otp: o.status === 'accepted' ? o.otp : null,
    completedAt: o.completedAt || null };
}

function invoiceView(o) {
  const out = outletOf(o);
  return { id: o.id, invoiceNo: o.invoiceNo, outletName: out.name, customerName: out.customerName, lines: o.lines,
    completedAt: o.completedAt, pod: podView(o) };
}

// The outlet's page: every delivery on the way or waiting on the customer (action needed first).
route('GET', '/api/customer/:token', (req, res, p) => {
  const out = outletByToken(p.token);
  const rank = { awaiting_customer: 0, accepted: 1, rejected: 2, assigned: 3 };
  const deliveries = st().orders.filter((o) => o.outletId === out.id && OPEN.includes(o.status))
    .sort((a, b) => rank[a.status] - rank[b.status] || a.createdAt.localeCompare(b.createdAt)).map(customerView);
  const completedCount = st().orders.filter((o) => o.outletId === out.id && o.status === 'completed').length;
  return { customerName: out.customerName, outletName: out.name, deliveries, completedCount };
});
route('GET', '/api/customer/:token/orders/:oid', (req, res, p) => customerView(customerOrder(p.token, p.oid)));

// All completed (signed) invoices for this customer's outlet, newest first.
route('GET', '/api/customer/:token/invoices', (req, res, p) => {
  const out = outletByToken(p.token);
  return st().orders.filter((x) => x.outletId === out.id && x.status === 'completed')
    .sort((a, b) => (b.completedAt || '').localeCompare(a.completedAt || '')).map(invoiceView);
});

function acceptOrder(o) {
  if (o.status === 'accepted') return customerView(o);
  if (o.status !== 'awaiting_customer') throw bad('There is nothing to accept right now');
  o.acceptedAt = db.now();
  o.otp = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  o.otpAttempts = 0;
  o.status = 'accepted';
  log(o, 'accepted by customer; OTP generated');
  db.save();
  return customerView(o);
}
function rejectOrder(o, body) {
  if (o.status !== 'awaiting_customer') throw bad('There is nothing to reject right now');
  o.status = 'rejected';
  o.rejectReason = String(body.reason || '').trim().slice(0, 300) || null;
  log(o, 'rejected by customer' + (o.rejectReason ? `: ${o.rejectReason}` : ''));
  db.save();
  return customerView(o);
}
route('POST', '/api/customer/:token/orders/:oid/accept', (req, res, p) => acceptOrder(customerOrder(p.token, p.oid)));
route('POST', '/api/customer/:token/orders/:oid/reject', (req, res, p, body) => rejectOrder(customerOrder(p.token, p.oid), body));
route('POST', '/api/customer/:token/accept', (req, res, p) => acceptOrder(legacyOrder(p.token)));
route('POST', '/api/customer/:token/reject', (req, res, p, body) => rejectOrder(legacyOrder(p.token), body));

// ---------- request handling ----------
// handle({ method, pathname, headers, readBody }) -> { status, headers, body }. Never throws.
async function handle({ method, pathname, headers, readBody }) {
  pathname = pathname.replace(/\/+$/, '') || '/';
  const json = (status, obj) => ({ status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) });
  if ((pathname === '/ops' || pathname.startsWith('/api/ops')) && !opsAuthorized(headers)) {
    return { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="POD Ops"', 'Content-Type': 'text/plain' }, body: 'Login required' };
  }
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = pathname.match(r.re);
    if (!m) continue;
    try {
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      let body = {};
      if (['POST', 'PUT'].includes(method)) {
        const text = await readBody();
        if (text) { try { body = JSON.parse(text); } catch { throw bad('Invalid JSON'); } }
      }
      const result = await r.handler(null, null, params, body);
      if (result && result[RAW]) return { status: result.status, headers: { 'Cache-Control': 'no-store', ...result.headers }, body: result.body };
      return json(200, result === undefined ? {} : result);
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      return json(e.status || 500, { error: e.status ? e.message : 'Something went wrong' });
    }
  }
  return json(404, { error: 'Not found' });
}

module.exports = { handle, baseUrl, opsAuthorized };
