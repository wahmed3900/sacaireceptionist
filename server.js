// Missed-Call Text-Back + AI Receptionist — one server, many clients.
// Each client business gets its own Twilio number from CLIENTS_JSON, clients.json, or MongoDB.
require('dotenv').config({ quiet: true });
const http = require('http');
const express = require('express');
const twilio = require('twilio');
const { WebSocketServer } = require('ws');
const path = require('path');
const crypto = require('crypto');
const { handleSession } = require('./receptionist');
const outreach = require('./outreach');
const { clients, getBiz, firstClient, hydrateClientsFromMongo } = require('./clients');

const app = express();

const CANONICAL_ORIGIN = 'https://sacaireceptionist.com';
const REDIRECT_HOSTS = new Set(['getsacreceptionist.com', 'www.getsacreceptionist.com']);

// Read a single-valued header. Multi-value / comma-joined values are ignored so a
// client cannot spoof Host or X-Forwarded-Host behind the Render/Cloudflare proxy.
function singleHeaderValue(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(',')) return '';
  return trimmed;
}

function normalizeHost(value) {
  const raw = singleHeaderValue(value);
  if (!raw) return '';
  return raw.replace(/:\d+$/, '').toLowerCase();
}

function requestHost(req) {
  const host = normalizeHost(req.headers.host);
  // A usable Host wins. This keeps sacaireceptionist.com, onrender, and localhost
  // from being redirected by a spoofed X-Forwarded-Host.
  if (host) return host;
  return normalizeHost(req.headers['x-forwarded-host']);
}

// Keep the redirect on the canonical origin even if the path looks protocol-relative.
function canonicalRedirectUrl(originalUrl) {
  let pathAndQuery = typeof originalUrl === 'string' && originalUrl ? originalUrl : '/';
  if (!pathAndQuery.startsWith('/')) pathAndQuery = '/' + pathAndQuery;
  pathAndQuery = pathAndQuery.replace(/\\/g, '/').replace(/^\/+/, '/');
  return CANONICAL_ORIGIN + pathAndQuery;
}

app.use((req, res, next) => {
  if (!REDIRECT_HOSTS.has(requestHost(req))) return next();
  return res.redirect(301, canonicalRedirectUrl(req.originalUrl));
});

app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use((req, res, next) => {
  // Body parsers leave req.body undefined when the request has no payload.
  if (!req.body || typeof req.body !== 'object') req.body = {};
  // Log method and path only: avoid query-string secrets and caller phone numbers.
  console.log(`>>> ${req.method} ${req.path}`);
  next();
});

const {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  PUBLIC_URL = '', // e.g. https://your-app.onrender.com
  PORT = 3000,
  SKIP_SIGNATURE_CHECK, // "true" only for local testing
} = process.env;

const client = TWILIO_ACCOUNT_SID ? twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN) : null;
console.log(`[BOOT] Twilio client: ${client ? 'ACTIVE (SID=' + TWILIO_ACCOUNT_SID?.slice(0,8) + '...)' : 'MISSING — TWILIO_ACCOUNT_SID not set, SMS disabled'}`);

const { VoiceResponse, MessagingResponse } = twilio.twiml;

// Remembers the last customer who texted each business, so the owner can just reply.
const lastCustomer = {};

function twilioRequestParams(req) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return req.query && typeof req.query === 'object' ? req.query : {};
  }
  return req.body && typeof req.body === 'object' ? req.body : {};
}

// Only accept requests that really come from Twilio
function verifyTwilio(req, res, next) {
  // Signature bypass is allowed only outside production (e.g. local simulated tests).
  if (SKIP_SIGNATURE_CHECK === 'true' && process.env.NODE_ENV !== 'production') return next();
  if (!TWILIO_AUTH_TOKEN || !PUBLIC_URL) {
    console.error('Twilio signature validation is not configured.');
    return res.status(503).send('Webhook validation unavailable');
  }
  let ok = false;
  try {
    ok = twilio.validateRequest(
      TWILIO_AUTH_TOKEN,
      req.headers['x-twilio-signature'] || '',
      PUBLIC_URL.replace(/\/$/, '') + req.originalUrl,
      twilioRequestParams(req)
    );
  } catch (e) {
    console.warn('Twilio signature validation failed:', e.message);
    ok = false;
  }
  return ok ? next() : res.status(403).send('Forbidden');
}

async function sendSms(from, to, body) {
  if (!client) return console.log(`[DRY RUN] SMS ${from} -> ${to}: ${body}`);
  try {
    const msg = await client.messages.create({ messagingServiceSid: 'MG3827e87eac3e40791a9d3a6b495a5e12', to, body });
    console.log(`[SMS SENT] to=${to} sid=${msg.sid} status=${msg.status}`);
  } catch (e) {
    console.error(`[SMS ERROR] to=${to} code=${e.code} status=${e.status} msg=${e.message}`);
    throw e;
  }
}

// Hand the call to the AI receptionist
function connectAI(twiml, biz) {
  const connect = twiml.connect({ action: '/relay-end' });
  connect.conversationRelay({
    url: PUBLIC_URL.replace(/^http/, 'ws') + '/relay',
    welcomeGreeting: biz.aiGreeting || `Thanks for calling ${biz.name}! How can I help you today?`,
    ...(biz.aiVoice ? { voice: biz.aiVoice } : {}),
  });
}

// 1) Incoming call
app.post('/voice', verifyTwilio, (req, res) => {
  const biz = getBiz(req.body.To);
  const twiml = new VoiceResponse();
  if (!biz) {
    twiml.say('Sorry, this number is not set up.');
  } else if (biz.aiMode === 'always') {
    connectAI(twiml, biz);
  } else {
    const dial = twiml.dial({ timeout: biz.ringSeconds || 20, action: '/call-status', callerId: req.body.From });
    dial.number(biz.ownerPhone);
  }
  res.type('text/xml').send(twiml.toString());
});

// 2) Owner's phone finished ringing
app.post('/call-status', verifyTwilio, async (req, res) => {
  const { To, From, DialCallStatus } = req.body;
  const biz = getBiz(To);
  const twiml = new VoiceResponse();

  if (biz && DialCallStatus !== 'completed') {
    if (biz.aiMode === 'after-missed') {
      connectAI(twiml, biz);
      try {
        await sendSms(To, From, biz.textBackMessage);
        await sendSms(To, biz.ownerPhone, `Missed call from ${From}. AI receptionist is handling it.`);
        lastCustomer[To] = From;
      } catch (e) {
        console.error('SMS error:', e.message);
      }
      console.log(`[${biz.name}] missed call from ${From} -> AI receptionist`);
    } else {
      twiml.say(`Sorry we missed your call. We'll text you right away.`);
      twiml.hangup();
      try {
        await sendSms(To, From, biz.textBackMessage);
        await sendSms(To, biz.ownerPhone, `Missed call from ${From}. Auto-text sent. Reply to this number to text them.`);
        lastCustomer[To] = From;
        console.log(`[${biz.name}] missed call from ${From} (${DialCallStatus}) -> texted back`);
      } catch (e) {
        console.error('SMS error:', e.message);
      }
    }
  } else {
    twiml.hangup();
  }
  res.type('text/xml').send(twiml.toString());
});

// 3) AI conversation ended
app.post('/relay-end', verifyTwilio, (req, res) => {
  const biz = getBiz(req.body.To);
  const twiml = new VoiceResponse();
  let handoff = {};
  try { handoff = JSON.parse(req.body.HandoffData || '{}'); } catch (e) {
    console.error('[Handoff] Failed to parse HandoffData JSON:', e.message);
  }

  if (biz && handoff.reason === 'transfer') {
    const dial = twiml.dial({ timeout: biz.ringSeconds || 20, callerId: req.body.From });
    dial.number(biz.ownerPhone);
    sendSms(req.body.To, biz.ownerPhone, `AI is transferring a caller to you: ${req.body.From}. Reason: ${handoff.detail || 'n/a'}`).catch(() => {});
  } else {
    twiml.hangup();
  }
  if (biz) lastCustomer[req.body.To] = req.body.From;
  res.type('text/xml').send(twiml.toString());
});

// 4) Texts to the business number
app.post('/sms', verifyTwilio, async (req, res) => {
  const { To, From, Body = '' } = req.body;
  const biz = getBiz(To);
  if (!biz) return res.type('text/xml').send(new MessagingResponse().toString());

  try {
    if (From === biz.ownerPhone) {
      const m = Body.match(/^(\+\d{10,15})\s+([\s\S]+)/);
      const target = m ? m[1] : lastCustomer[To];
      const text = m ? m[2] : Body;
      if (target) await sendSms(To, target, text);
      else await sendSms(To, biz.ownerPhone, 'No customer to reply to yet.');
    } else {
      lastCustomer[To] = From;
      await sendSms(To, biz.ownerPhone, `From ${From}: ${Body}`);
    }
  } catch (e) {
    console.error('SMS error:', e.message);
  }
  res.type('text/xml').send(new MessagingResponse().toString());
});

// Admin Authentication Middleware
function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_KEY;
  const supplied = req.get('x-admin-key') || (req.body && req.body.key) || req.query.key;
  if (!expected || !supplied) return res.status(403).send('Forbidden');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const suppliedBuffer = Buffer.from(supplied, 'utf8');
  if (expectedBuffer.length !== suppliedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
    return res.status(403).send('Forbidden');
  }
  next();
}

// Owner can see upcoming bookings
app.get('/bookings', requireAdmin, async (req, res) => {
  try {
    const now = new Date().toISOString();
    const all = await require('./calendar').load();
    res.json(all.filter(b => b.start >= now).sort((a, b) => a.start.localeCompare(b.start)));
  } catch (e) {
    console.error('Bookings load failed:', e.message);
    res.status(500).json({ error: 'Unable to load bookings' });
  }
});

// Landing page (public/index.html) + its demo form
app.use(express.static(__dirname + '/public'));
app.get('/', (_, res) => res.sendFile(__dirname + '/public/index.html'));
app.get('/health', (_, res) => res.send('Missed-call text-back + AI receptionist is running.'));

// Privacy and Terms pages
app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

app.get('/terms', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'terms.html'));
});

// Trade-specific SEO landing pages
app.get('/sacramento-hvac', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sacramento-hvac.html'));
});

app.get('/sacramento-plumbing', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sacramento-plumbing.html'));
});

app.get('/sacramento-electricians', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sacramento-electricians.html'));
});

app.get('/sacramento-roofing', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sacramento-roofing.html'));
});

// ─── MONDAY.COM LEAD CAPTURE ────────────────────────────────────────────────
// Push each demo form submission into the monday.com pipeline board
async function createMondayLead(lead) {
  const token = process.env.MONDAY_API_TOKEN;
  if (!token) return;
  const tradeMap = {
    hvac: 'HVAC', 'air conditioning': 'HVAC', plumbing: 'Plumbing',
    electrical: 'Electrical', electrician: 'Electrical',
    roofing: 'Roofing', 'auto repair': 'Auto Repair', auto: 'Auto Repair',
  };
  const bizType = tradeMap[(lead.trade || '').toLowerCase()] || 'Other';
  const today = new Date().toISOString().slice(0, 10);
  const noteText = [
    lead.missedCalls ? `Missed calls/week: ${lead.missedCalls}` : '',
    lead.notes,
    'Source: sacaireceptionist.com demo form',
  ].filter(Boolean).join('\n');
  const colVals = JSON.stringify({
    text_mm90hyms:     lead.name,
    phone_mm90fbd7:    { phone: lead.phone.replace(/[^\d+]/g, ''), countryShortName: 'US' },
    email_mm90jwx2:    lead.email ? { email: lead.email, text: lead.email } : null,
    dropdown_mm90madz: { labels: [bizType] },
    color_mm901zem:    { label: 'New Lead' },
    date_mm90a5q:      { date: today },
    long_text_mm906k4g: { text: noteText },
  });
  const q = `mutation { create_item(board_id: 18439440348, group_id: "topics", item_name: ${JSON.stringify(lead.business)}, column_values: ${JSON.stringify(colVals)}, create_labels_if_missing: true) { id } }`;
  try {
    const r = await fetch('https://api.monday.com/v2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: token },
      body: JSON.stringify({ query: q }),
    });
    const data = await r.json();
    if (data.errors) console.error('[Monday] API error:', JSON.stringify(data.errors));
    else console.log('[Monday] Lead created, item id:', data?.data?.create_item?.id);
  } catch (e) {
    console.error('[Monday] Failed to create lead:', e.message);
  }
}
// ─────────────────────────────────────────────────────────────────────────────

app.post('/demo-request', async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // spam bot filled the hidden field
  const clean = (v, n) => String(v || '').trim().slice(0, n);
  const lead = {
    name: clean(b.name, 80), business: clean(b.business, 120), phone: clean(b.phone, 25),
    email: clean(b.email, 120), trade: clean(b.trade, 40), missedCalls: clean(b.missedCalls, 40),
    notes: clean(b.notes, 1000),
  };
  if (!lead.name || !lead.business || lead.phone.replace(/\D/g, '').length < 10) {
    return res.status(400).json({ ok: false, error: 'Missing name, business or phone' });
  }
  console.log('[DEMO REQUEST]', JSON.stringify(lead));
  try {
    const demoEntry = Object.entries(clients).find(([, c]) => c.demo) || Object.entries(clients)[0];
    if (demoEntry) {
      const [from, biz] = demoEntry;
      const text = `New demo request (sacaireceptionist.com)\n${lead.name} - ${lead.business}\n${lead.phone}` +
        (lead.email ? `\n${lead.email}` : '') + `\nTrade: ${lead.trade}` +
        (lead.missedCalls ? `\nMissed calls: ${lead.missedCalls}` : '') + (lead.notes ? `\n${lead.notes}` : '');
      await sendSms(from, biz.ownerPhone, text.slice(0, 1500));
    } else {
      console.warn('[DEMO REQUEST] No client configured; skipping owner SMS');
    }
  } catch (e) {
    console.error('Demo request text failed:', e.message);
  }
  createMondayLead(lead).catch(e => console.error('[Monday] Unhandled:', e.message));

  // Fire Make webhook for lead follow-up sequence
  const MAKE_WEBHOOK = process.env.MAKE_LEAD_WEBHOOK || 'https://hook.us2.make.com/a4suor2a087uw9hq1myxw7dc24admig6';
  fetch(MAKE_WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: lead.name,
      business: lead.business,
      phone: lead.phone.replace(/[^\d]/g, ''),
      email: lead.email,
      trade: lead.trade,
      missedCalls: lead.missedCalls,
      notes: lead.notes,
      source: 'website-form',
      submittedAt: new Date().toISOString(),
    }),
  }).catch(e => console.error('[Make] Webhook failed:', e.message));

  res.json({ ok: true });
});

// ─── OUTREACH ROUTES ────────────────────────────────────────────────────────

app.post('/outreach', requireAdmin, async (req, res) => {
  const { phone, delay_hours = 24, skip_if_contacted = 'true' } = req.body;
  if (!phone) return res.status(400).json({ error: 'phone is required' });

  if (skip_if_contacted === 'true' && await outreach.alreadyContacted(phone)) {
    return res.json({ status: 'already_contacted', phone });
  }

  const biz = firstClient();
  if (!biz) return res.status(503).json({ error: 'No client configured' });
  const fromNumber = biz.twilioNumber;

  try {
    const smsSid = await outreach.smsProspect(client, fromNumber, phone, biz.name);
    console.log(`[Outreach] SMS sent to ${phone}, sid=${smsSid}`);

    const delayMs = parseFloat(delay_hours) * 60 * 60 * 1000;
    setTimeout(async () => {
      try {
        const callSid = await outreach.callProspect(client, fromNumber, phone, PUBLIC_URL);
        console.log(`[Outreach] Call to ${phone} started, sid=${callSid}`);
      } catch (e) {
        console.error(`[Outreach] Call to ${phone} failed:`, e.message);
      }
    }, delayMs);

    res.json({ status: 'outreach_started', phone, smsSid, call_in_hours: delay_hours });
  } catch (e) {
    console.error('[Outreach] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.all('/outreach-twiml', verifyTwilio, (req, res) => {
  const biz = firstClient();
  const twiml = new VoiceResponse();
  if (!biz) {
    twiml.say('Sorry, this number is not set up.');
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  }
  const connect = twiml.connect({ action: '/relay-end' });
  connect.conversationRelay({
    url: PUBLIC_URL.replace(/^http/, 'ws') + '/relay',
    welcomeGreeting:
      `Hi there! I'm calling from ${biz.name}. ` +
      `We help local businesses never miss a sales call — our AI answers when you're busy ` +
      `and automatically texts back missed callers. We also do professional website redesigns. ` +
      `Is this a good time to hear more? Just say yes or no.`,
    ...(biz.aiVoice ? { voice: biz.aiVoice } : {}),
  });
  res.type('text/xml').send(twiml.toString());
});

app.post('/outreach-status', verifyTwilio, async (req, res) => {
  const { To, CallStatus } = req.body;
  console.log(`[Outreach] Call to ${To} ended: ${CallStatus}`);
  try {
    const db = await outreach.getDb();
    await db.collection('outreach_log').updateOne(
      { phone: To },
      { $set: { call_status: CallStatus, call_updated_at: new Date().toISOString() } }
    );
  } catch (e) {
    console.error('[Outreach] Status save failed:', e.message);
  }
  res.sendStatus(200);
});

app.get('/outreach-log', requireAdmin, async (req, res) => {
  try {
    res.json(await outreach.loadLog());
  } catch (e) {
    console.error('Outreach log load failed:', e.message);
    res.status(500).json({ error: 'Unable to load outreach log' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// WebSocket for the AI receptionist with secure upgrade handling
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const requestUrl = req.url || '/';
  const pathname = requestUrl.split('?')[0];
  if (pathname !== '/relay') {
    socket.destroy();
    return;
  }

  const allowLocalBypass = SKIP_SIGNATURE_CHECK === 'true' && process.env.NODE_ENV !== 'production';

  if (!allowLocalBypass && (!TWILIO_AUTH_TOKEN || !PUBLIC_URL)) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  let valid = allowLocalBypass;
  if (!allowLocalBypass) {
    const signature = req.headers['x-twilio-signature'] || '';
    const signatureUrl = PUBLIC_URL.replace(/\/$/, '').replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:') + requestUrl;
    try {
      valid = twilio.validateRequest(TWILIO_AUTH_TOKEN, signature, signatureUrl, {});
    } catch (e) {
      valid = false;
    }
  }

  if (!valid) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  console.log('>>> WebSocket /relay connected');
  handleSession(ws, { getBiz, sendSms });
});

async function start() {
  if (!firstClient()) {
    await hydrateClientsFromMongo();
  }
  // Render requires binding to 0.0.0.0 and process.env.PORT.
  server.listen(PORT, '0.0.0.0', () => console.log(`Listening on ${PORT}`));
}

if (require.main === module) {
  start().catch((e) => {
    console.error('[BOOT] Failed to start:', e.message);
    process.exit(1);
  });
}
module.exports = { app, server, wss, lastCustomer, getBiz, sendSms, clients };
