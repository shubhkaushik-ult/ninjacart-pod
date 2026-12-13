// Tiny JSON data store. On your PC every change is written to data/db.json atomically.
// On Netlify the function loads the state from Netlify Blobs with use(), and saves it after each request.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = typeof __dirname === 'string' ? path.join(__dirname, '..', 'data') : path.join(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const id = (prefix) => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
const token = () => crypto.randomBytes(12).toString('base64url');
const now = () => new Date().toISOString();

function seed() {
  const outlets = [
    { name: 'Fresh Mart - Koramangala', customerName: 'Ramesh Kumar', customerPhone: '+919800000001' },
    { name: 'Green Basket - Indiranagar', customerName: 'Priya Sharma', customerPhone: '+919800000002' },
    { name: 'Daily Needs - HSR Layout', customerName: 'Anil Reddy', customerPhone: '+919800000003' },
    { name: 'Veggie Hub - Jayanagar', customerName: 'Sunita Rao', customerPhone: '+919800000004' },
    { name: 'Nature Fresh - Whitefield', customerName: 'Mohammed Irfan', customerPhone: '+919800000005' },
  ].map((o) => ({ id: id('out'), token: token(), createdAt: now(), ...o }));

  const catalog = [
    ['Tomato Hybrid (kg)', 25], ['Onion Nashik (kg)', 40], ['Potato Agra (kg)', 30],
    ['Banana Robusta (dozen)', 12], ['Carrot Ooty (kg)', 10], ['Cucumber (kg)', 8],
    ['Capsicum Green (kg)', 6], ['Apple Shimla (kg)', 15],
  ];
  let inv = 1001;
  const orders = outlets.map((o, i) => ({
    id: id('ord'),
    invoiceNo: `INV-${inv++}`,
    outletId: o.id,
    driverId: null,
    tripId: null,
    customerToken: token(),
    lines: catalog.slice(i, i + 3 + (i % 2)).map(([sku, qty]) => ({ sku, qty, returns: null })),
    status: 'unassigned',
    otp: null,
    otpAttempts: 0,
    rejectReason: null,
    history: [{ at: now(), event: 'created' }],
    createdAt: now(),
  }));

  const drivers = [
    { name: 'Suresh Gowda', phone: '+919811111111' },
    { name: 'Manjunath K', phone: '+919822222222' },
  ].map((d) => ({ id: id('drv'), token: token(), createdAt: now(), ...d }));

  return { drivers, outlets, orders, trips: [], messages: [] };
}

let state;
let external = false; // true on Netlify: the function persists the state itself

// Fresh sample outlets/orders/trips and an empty message log. Drivers (matched by phone) and outlets
// (matched by name) keep their links unchanged, so links already shared still work.
function freshState(old) {
  const next = seed();
  if (old) {
    for (const d of next.drivers) {
      const prev = old.drivers.find((x) => x.phone === d.phone);
      if (prev) d.token = prev.token;
    }
    for (const prev of old.drivers) {
      if (!next.drivers.some((d) => d.phone === prev.phone)) {
        const { location, ...keep } = prev;
        next.drivers.push(keep);
      }
    }
    // Outlets keep their permanent customer link (matched by name); outlets added in Ops are kept.
    for (const o of next.outlets) {
      const prev = (old.outlets || []).find((x) => x.name === o.name);
      if (prev && prev.token) o.token = prev.token;
    }
    for (const prev of old.outlets || []) {
      if (!next.outlets.some((o) => o.name === prev.name)) next.outlets.push(prev);
    }
    if (old.meta) next.meta = old.meta;
  }
  return next;
}

function load({ reset = false } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!reset && fs.existsSync(DB_FILE)) {
    state = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } else {
    const old = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : null;
    state = freshState(old);
    save();
  }
  return state;
}

function reset() {
  state = freshState(state);
  save();
  return state;
}

function save() {
  if (external) return;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

// Netlify: work on a state object loaded from storage (null = start with sample data).
function use(s) {
  external = true;
  state = s || freshState(null);
  return state;
}

module.exports = { load, use, save, reset, get: () => state, id, token, now };
