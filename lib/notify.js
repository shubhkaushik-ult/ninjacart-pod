// Sends SMS and WhatsApp. SMS_PROVIDER picks the SMS service: gupshup (default), twilio or bird.
// WhatsApp goes through Twilio (optional).
// Configure in pod-app/.env (see .env.example). When a channel isn't configured,
// the message is recorded in the Ops "Message log" as "not_sent" so nothing fails silently.
const db = require('./db');

const env = (k) => (process.env[k] || '').trim();
const cfg = {
  gs: {
    userid: env('GUPSHUP_USERID'),
    password: env('GUPSHUP_PASSWORD'),
    mask: env('GUPSHUP_SENDER_ID'),
    entityId: env('GUPSHUP_DLT_ENTITY_ID'),
    templates: {
      driver_link: env('GUPSHUP_DLT_TEMPLATE_DRIVER_LINK'),
      customer_confirm: env('GUPSHUP_DLT_TEMPLATE_CUSTOMER_CONFIRM'),
      pod_completed: env('GUPSHUP_DLT_TEMPLATE_POD_COMPLETED'),
    },
  },
  tw: { sid: env('TWILIO_ACCOUNT_SID'), auth: env('TWILIO_AUTH_TOKEN'), smsFrom: env('TWILIO_SMS_FROM'), waFrom: env('TWILIO_WHATSAPP_FROM') },
  bird: { key: env('BIRD_API_KEY'), from: env('BIRD_SMS_FROM') },
};
const SMS_PROVIDER = (env('SMS_PROVIDER') || 'gupshup').toLowerCase();
const PROVIDER_NAMES = { gupshup: 'Gupshup', twilio: 'Twilio', bird: 'Bird' };

function providerStatus() {
  return {
    sms: SMS_PROVIDER === 'twilio' ? Boolean(cfg.tw.sid && cfg.tw.auth && cfg.tw.smsFrom)
      : SMS_PROVIDER === 'bird' ? Boolean(cfg.bird.key && cfg.bird.from)
      : Boolean(cfg.gs.userid && cfg.gs.password),
    smsProvider: PROVIDER_NAMES[SMS_PROVIDER] || SMS_PROVIDER,
    whatsapp: Boolean(cfg.tw.sid && cfg.tw.auth && cfg.tw.waFrom),
  };
}

async function gupshupSms(to, body, purpose) {
  const params = new URLSearchParams({
    method: 'SendMessage', v: '1.1', auth_scheme: 'plain', format: 'text', msg_type: 'TEXT',
    userid: cfg.gs.userid, password: cfg.gs.password,
    send_to: to.replace(/^\+/, ''), msg: body,
  });
  if (cfg.gs.mask) params.set('mask', cfg.gs.mask);
  if (cfg.gs.entityId) params.set('principalEntityId', cfg.gs.entityId);
  if (cfg.gs.templates[purpose]) params.set('dltTemplateId', cfg.gs.templates[purpose]);
  const res = await fetch('https://enterprise.smsgupshup.com/GatewayAPI/rest', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params,
  });
  const text = (await res.text()).trim();
  // Success looks like: success | 919800000000 | 1234567890-...
  if (!res.ok || !/^success/i.test(text)) throw new Error(text || `HTTP ${res.status}`);
  return text.split('|').pop().trim();
}

async function birdSms(to, body) {
  // Bird keys look like bk_us1_... or bk_eu1_...; the region picks the host.
  const region = (cfg.bird.key.match(/^bk_([a-z]+\d)_/) || [])[1] || 'us1';
  const res = await fetch(`https://${region}.platform.bird.com/v1/sms/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.bird.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, from: cfg.bird.from, text: body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || (data.error && data.error.message) || `HTTP ${res.status}`);
  return data.id || data.status || 'accepted';
}

async function twilioMessage(to, from, body) {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${cfg.tw.sid}/Messages.json`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${cfg.tw.sid}:${cfg.tw.auth}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: from, Body: body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return data.sid;
}

// On Netlify, messages are recorded first and only sent after the data is saved, so a request
// that is retried (two people saving at once) never sends the same SMS twice. See netlify/functions/api.mjs.
let deferred = null;
function deferSends() { deferred = []; }
function takeDeferred() { const q = deferred || []; deferred = null; return q; }

async function sendOne(channel, to, body, purpose) {
  const st = db.get();
  const entry = { id: db.id('msg'), at: db.now(), channel, to, purpose, body, status: 'not_sent', detail: '' };
  st.messages.unshift(entry);
  st.messages = st.messages.slice(0, 300);
  if (deferred && to && providerStatus()[channel]) {
    entry.status = 'sending';
    deferred.push({ entry, run: () => deliver(entry, channel, to, body, purpose) });
    return entry;
  }
  return deliver(entry, channel, to, body, purpose);
}

async function deliver(entry, channel, to, body, purpose) {
  if (!to) {
    entry.detail = 'No phone number on file';
  } else if (!providerStatus()[channel]) {
    entry.detail = channel === 'sms' ? `${PROVIDER_NAMES[SMS_PROVIDER] || SMS_PROVIDER} SMS not configured` : 'WhatsApp not configured';
  } else {
    try {
      if (channel === 'whatsapp') entry.detail = await twilioMessage(`whatsapp:${to}`, `whatsapp:${cfg.tw.waFrom}`, body);
      else if (SMS_PROVIDER === 'twilio') entry.detail = await twilioMessage(to, cfg.tw.smsFrom, body);
      else if (SMS_PROVIDER === 'bird') entry.detail = await birdSms(to, body);
      else entry.detail = await gupshupSms(to, body, purpose);
      entry.status = 'sent';
    } catch (e) {
      entry.status = 'failed';
      entry.detail = e.message.slice(0, 300);
    }
  }
  console.log(`[notify] ${channel.toUpperCase()} -> ${to} [${entry.status}] ${body}`);
  db.save();
  return entry;
}

// Sends on SMS and WhatsApp.
async function send(to, body, purpose) {
  return Promise.all([sendOne('sms', to, body, purpose), sendOne('whatsapp', to, body, purpose)]);
}

module.exports = { send, providerStatus, deferSends, takeDeferred };
