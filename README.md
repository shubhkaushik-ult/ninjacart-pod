# POD (Proof of Delivery) system

Three web portals in one small Node.js app, with no packages to install:

| Portal | URL | Who uses it |
|---|---|---|
| Ops dashboard | `/ops` | Ops team: drivers, outlets, trips, links |
| Driver portal | `/d/<driver-token>` | Driver: one private link per driver |
| Customer portal | `/c/<outlet-token>` | Customer: one permanent link per outlet, listing all its deliveries and invoices (old per-order links still work) |

## Run it

Needs Node.js 18 or newer (https://nodejs.org).

```
cd "D:\PHD POD flow\pod-app"
node server.js
```

Open http://localhost:3000/ops. Sample outlets, orders and two drivers are created on first run.
To clear all deliveries and activity and reload the sample orders, click **Reset test data** in the Ops dashboard
(or start with `node server.js --reset`). Drivers and their links are kept.

Data is kept in `data/db.json`.

## Hosting on Netlify

The same code runs on Netlify with no changes to the portals:

- `public/` is served as the website. `netlify.toml` maps `/d/...` to the driver page, `/c/...` to the customer page and `/static/...` to the files.
- All `/api/...` routes and the `/ops` password check run in one Netlify Function, `netlify/functions/api.js`, which uses the same code as `server.js` (`lib/app.js`).
- **Data is kept in Netlify Blobs** (store `pod`, key `state`), Netlify's built-in storage, instead of `data/db.json`. It survives restarts and redeploys. Two saves at the same moment are handled safely (the second one is re-run on the latest data). SMS/WhatsApp are sent only after the change is saved, so nothing is sent twice.
- Links use the site's main Netlify address automatically. If you add your own domain, set `BASE_URL` to it **before** sharing driver links.
- Settings that go in `.env` on your PC go in **Netlify > Site configuration > Environment variables** instead. Set `OPS_PASSWORD`, because the dashboard is on the public internet.

Deploy from your PC (Node.js 18+):

```
cd "D:\PHD POD flow\pod-app"
npm install
npx netlify-cli login
npx netlify-cli deploy --prod
```

The first `deploy` asks to create or link a site. Data on your PC (`data/db.json`) is not copied to Netlify: the hosted site starts with the sample data, and **Reset test data** works the same way.
Storage note: everything is one JSON document, which is fine for hundreds of deliveries a day. For much larger volumes move to a database (for example Netlify DB / Postgres).

## Demo the full flow (one computer)

1. In the Ops dashboard, open the **Trips** tab, click **Auto-generate trips**, and assign a trip to *Suresh Gowda*. Then click **Open** next to him in the Drivers tab to open his driver portal. (No trip is assigned to anyone by default.)
2. In the driver portal, click **Click here** on an outlet, enter returns, click **Acknowledge**. The screen shows *Waiting for customer confirmation*.
3. In Ops, go to **Orders & Outlets** and click **Open customer view** on that invoice (or open the outlet's link under **Outlets**, which lists all its deliveries).
4. As the customer, click **Reject** (the driver screen goes back to the returns form with the reason), or **Accept** (a 4-digit OTP pops up).
5. Back on the driver screen, the **Enter OTP** popup appears. Enter the OTP. The POD is completed, and the customer screen changes to *Delivery completed* with a link to the signed invoice (also under **My invoices**).

## Trips (auto-grouped outlets)

Instead of picking individual outlets for a driver, Ops can work with **trips**: an outlet is
grouped into a trip automatically, and the whole trip is assigned to a driver in one go.

- Click **Auto-generate trips** on the **Trips** tab. Every unassigned order (not yet on any trip)
  is grouped into a draft trip by **area** — the default rule is the text after the last "-" in the
  outlet's name (e.g. "Fresh Mart **- Koramangala**" → area "Koramangala"). An outlet with no "-" in
  its name gets its own one-outlet trip. Click it again any time: new unassigned orders join the
  matching draft trip; trips that already have a driver are untouched.
- Each trip lists its stops in **priority order** (1, 2, 3…). Use the ↑/↓ arrows to reorder them;
  Ops decides the delivery sequence before or after handing the trip to a driver.
- **Assign trip to driver** moves every outlet in the trip to that driver at once (same checks as
  assigning one outlet: an outlet already in progress with someone else can't be moved). This is
  also the moment the driver is sent a message (SMS/WhatsApp) listing the trip's stops in order and
  their driver portal link — the link and the outlet list are generated fresh and only sent then,
  not when the trip is first grouped.
- A draft trip (no driver yet) can be **dissolved** (its outlets go back to the unassigned pool) or
  have its outlets changed via the API; once a trip has a driver its outlets are fixed but the order
  can still be changed.
- Two draft trips can be **merged** — e.g. combining a Koramangala trip and an Indiranagar trip into
  one before assigning it to a driver. Pick the trip to pull in from the dropdown under either draft
  trip and click **Merge**; its stops move to the end of the trip you merged into (keeping their
  relative order, reorderable afterwards) and the now-empty trip is removed. Only draft trips can be
  merged — once a trip has a driver, merge into a different draft trip instead.
- The **Drivers** tab's **Add trip** button still works the old way (pick individual outlets by
  hand) if you'd rather not use auto-grouping for a particular driver.
- The driver portal always shows stops in their trip's priority order; trip-less orders (added to a
  driver the old way) come after, oldest first.
- Trips can also be **premade outside the app** by uploading a trip plan (see below).

## Trip plan upload (.xlsx or .csv)

On the Trips tab, **Upload trip plan (Excel / CSV)** takes a pre-filled route-plan sheet, one row per
stop, in the same layout as the route planner's export (`Trip.xlsx`). **Download trip plan template**
gives a CSV with the same columns and made-up rows.

| Column | Used for |
|---|---|
| `Vehicle` (required) | Groups rows into trips: one draft trip per vehicle, named after it |
| `Customer` (required) | Outlet name. Matched to an existing outlet by `CustomerId`, then by name; new outlets are created |
| `Latitude`, `Longitude` (required columns) | Saved on the outlet; the driver's navigation icon opens Google Maps at this exact point |
| `StopNumber` | Stop order inside the trip. If a trip has no stop numbers, stops are ordered nearest-next from the first row using lat/long |
| `CustomerId` | Stable outlet id, so a renamed outlet still matches |
| `Tonnage` | Becomes the order line `Produce (kg)` with that quantity (returns work on it as usual) |
| `MDC`, `VehicleType`, `DeliveryWindow`, `CumulativeDistance_km` | Shown on the trip card (hub, vehicle, window, total km, total kg) |
| `EstimatedArrival`, `LegDistance_km` | Shown per stop (ETA on the driver's list too) |
| `TotalStops` | Checked against the rows found; a mismatch is reported as a note |
| `Case` | Stored with the trip |
| optional `Phone`, `ContactName`, `InvoiceNo` | Customer phone/name for SMS, invoice number (auto-generated otherwise) |

Header names are matched loosely (case, spaces and underscores ignored). Stops within 50 m of the
previous stop (e.g. two outlets in one mall) are marked "Same location as the previous stop" for the
driver. One order is created per stop, unless the outlet already has an open unassigned order, which
is reused. Rows for an outlet that already has an open delivery on a trip are skipped and listed
(so uploading the same file twice doesn't duplicate deliveries); dissolve the draft trips first to
re-upload a corrected plan. The sheet has no customer phone numbers, so outlets created from it get
no SMS until a phone is added (the message log says "No phone number on file").

The older `Outlet,Trip,Priority` CSV still imports (matched to existing open orders by outlet name).

## Finishing a delivery: OTP or invoice photo (either one)

After the driver acknowledges the returns, the delivery can be completed with **either** the customer's
4-digit OTP **or** a photo of the physical invoice. A photo can also be sent with the OTP. Neither is
required if the other is given, so a driver is never stuck (no OTP from the customer, or no camera).
While the customer has not accepted yet, the driver screen offers **Complete with invoice photo instead**.
A photo-only delivery is still digitally stamped by Ninjacart POD (marked as not OTP-verified), and the
customer's invoice says it was confirmed by the driver with a photo.

## Navigation icon (driver)

Each pending outlet in the driver portal has a round blue navigation-arrow icon beside its name (icon only, no text,
44 px tap target), also shown beside the name at the top of the returns screen. It opens Google Maps directions (the Maps app on Android/iPhone) to the outlet's
saved latitude/longitude, or searches the outlet name if no location is saved. Locations come from
the trip plan upload, or from the optional "Location" field when adding an outlet in Ops (paste
`lat, long` from Google Maps). Ops sees the same link as **📍 Map** on each trip stop.

## Driver location and invoice photo (at OTP entry)

When the **driver** enters the OTP to complete a delivery, the driver portal also:

- **Captures GPS location** (latitude/longitude, best-effort via the phone's browser geolocation).
  If the driver's browser/device doesn't support or allow it, the delivery still completes — the
  location is just left blank. Needs `https://` (or `localhost`) to work; plain `http://` on most
  phones blocks geolocation.
- **Requires a photo of the physical invoice**, taken with the phone's camera (the file picker opens
  the camera directly on mobile). The photo is resized in the browser before upload (about 1000px
  wide, JPEG) so it stays small.

Both are shown in Ops, in **Orders & Outlets**, next to a completed order: **📍 Driver's location at
OTP** (opens Google Maps) and **🧾 Download invoice photo**.
When **Ops** enters the OTP on the driver's behalf (driver's phone is dead, see below), neither is
captured — Ops isn't physically at the delivery, so there is nothing to capture.
Photos are stored inside the same JSON document as everything else (Netlify Blobs, or `data/db.json`
on your PC), so a large volume of photos will grow that document; fine for normal use, but for heavy
volume move photos to separate file storage.

## Driver's phone number on the customer page

The customer portal shows the driver's name next to a tap-to-call phone number (`tel:` link) once
a driver is assigned, on the delivery list, the "on the way" screen, the returns/accept screen and
the OTP screen.

## Digitally signed invoices

- The customer doesn't sign anything by hand. When they **Accept** and the driver enters the right OTP, the invoice is
  **digitally signed automatically**: it shows the customer's name as an e-signature, the accept and OTP-verified times,
  and a verification code (HMAC-SHA256) computed over the invoice number, outlet, customer, driver, every SKU/qty/return
  and those times. If any of that is changed afterwards, the invoice shows "Signature check failed".
- The customer link has a **My invoices** tab listing every completed invoice for that outlet. Each one opens as a
  printable invoice with the e-signature, the verification code and a **Print / Save PDF** button.
- Ops can open a completed invoice from **Orders & Outlets > View signed invoice**.
- The signing key is created automatically and kept in `data/db.json`. To set your own, put `SIGNING_SECRET=...` in `.env`
  (changing it later makes older invoices fail the check).

## Invoices saved on the customer's phone

Each time the customer opens their link, their completed invoices are saved in the browser (localStorage). With no
internet, the **My invoices** tab shows the saved copies with an "offline" note. On `https://` the page itself is also
saved (service worker, `public/sw.js`), so the link opens without internet.
On plain `http://` (e.g. your Wi-Fi address) only the saved invoice data works offline, not the page itself.

## Ninjacart branding

All three portals show a "ninjacart" wordmark in the header and a "Powered by Ninjacart" footer. To use the official
logo instead, save it as `public/logo.png` (about 24 px high works best). It replaces the wordmark automatically.

## Flow and statuses

`unassigned` → `assigned` (Ops puts it on a driver's trip) → `awaiting_customer` (driver acknowledged) →
`accepted` (customer accepted, OTP generated) → `completed` (driver entered the right OTP).
A customer **Reject** moves it to `rejected`, and the driver edits returns and acknowledges again.

Rules:
- Returns must be a number from 0 up to the line's quantity (up to 2 decimals, for kg). Empty means 0. Checked on the screen and again on the server.
- The OTP is 4 digits, made when the customer accepts. It is never sent to the driver's screen.
- After 5 wrong OTP attempts, the OTP is cancelled and the customer must accept again to get a new one.
- **Edit** on a driver replaces their current outlets. **Add trip** adds a new trip with more outlets. An outlet that is waiting on its customer can't be moved.

## Driver links are permanent

Each driver gets one link when they are added, and it never changes: editing the driver, changing
their outlets, adding trips and restarts all keep the same link. Only the data behind it
changes, and the driver screen refreshes itself every few seconds. Even `--reset` keeps existing drivers' links.
The link does include the server address (`BASE_URL`), so keep that fixed once you host the app.

## Settings (.env file)

Copy `.env.example` to `.env` in the same folder, fill it in, and restart the server.

| Variable | Purpose |
|---|---|
| `BASE_URL` | Address used inside the links sent to drivers and customers, e.g. `http://192.168.1.169:3000` on Wi-Fi, or your public URL once hosted |
| `PORT` | Port to listen on (default 3000) |
| `OPS_PASSWORD` | If set, the Ops dashboard asks for this password (any username) |

## SMS and WhatsApp

Messages are sent when:
- a driver is added, or Ops clicks **Resend** (driver gets their portal link),
- a driver acknowledges (customer gets their confirmation link),
- the POD is completed (customer gets a confirmation).

Until a channel is set up, its messages are listed in the **Message log** tab as *not sent*, and Ops can copy links by hand.
All settings go in `.env`; restart the server after changing it. `SMS_PROVIDER` picks the SMS service.

### For testing: Twilio free trial (`SMS_PROVIDER=twilio`)

1. Sign up at twilio.com **with an Indian mobile number** (trial SMS only goes to your sign-up country). No card needed.
2. In the console, get a Twilio phone number, and add up to 5 **verified caller IDs** (your test phones). Trial SMS only reaches verified numbers.
3. In `.env` set `SMS_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_SMS_FROM` (your Twilio number).
4. Optional WhatsApp: in the console open Messaging > Try it out > WhatsApp sandbox. Each test phone sends the shown `join <code>` message
   to +1 415 523 8886 once. Then set `TWILIO_WHATSAPP_FROM=+14155238886`.

The trial includes about 100 free SMS and 100 WhatsApp messages for 30 days. Trial SMS starts with "Sent from your Twilio trial account".

### For production in India: Gupshup (`SMS_PROVIDER=gupshup`)

Fill these in `.env`: `GUPSHUP_USERID`, `GUPSHUP_PASSWORD`, `GUPSHUP_SENDER_ID` (6-letter header), `GUPSHUP_DLT_ENTITY_ID`,
and one DLT template ID per message. In India each SMS text must match a template registered on DLT. Register these three (`{#var#}` = variable):

| Setting | Template text |
|---|---|
| `GUPSHUP_DLT_TEMPLATE_DRIVER_LINK` | `Hi {#var#}, your delivery (POD) portal is ready. Open it to see your outlets and complete deliveries: {#var#}` |
| `GUPSHUP_DLT_TEMPLATE_CUSTOMER_CONFIRM` | `Dear {#var#}, your delivery {#var#} has arrived. Please verify the items and returns, then accept to get your OTP: {#var#}` |
| `GUPSHUP_DLT_TEMPLATE_POD_COMPLETED` | `Delivery {#var#} to {#var#} is complete. Thank you! Proof of delivery is recorded.` |

If your registered wording differs, change the matching text in `server.js` (search for `notify.send`).

### Bird (`SMS_PROVIDER=bird`)

Set `BIRD_API_KEY` (starts with `bk_us1_` or `bk_eu1_`) and `BIRD_SMS_FROM`. Bird has no free trial: the workspace wallet needs a balance.
This option is written from Bird's API docs but hasn't been tested against a live account yet.

## Files

- `server.js`: web server for your PC (`node server.js`)
- `lib/app.js`: all pages and API routes (used by `server.js` and by Netlify)
- `netlify/functions/api.js`, `netlify.toml`: Netlify hosting
- `lib/db.js`: JSON data store and sample data
- `lib/sheet.js`: reads uploaded .xlsx / .csv files (no dependencies)
- `lib/notify.js`: SMS (Gupshup, Twilio or Bird) / WhatsApp sending
- `lib/env.js`: reads the `.env` file
- `.env.example`: settings template
- `public/ops.html`, `public/driver.html`, `public/customer.html`: the three portals
- `public/logo.png` (optional): your logo
