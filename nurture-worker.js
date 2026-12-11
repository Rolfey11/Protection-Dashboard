/* ============================================================================
   Nurture & Retention texting and website enquiries for MUHub: a Cloudflare Worker.

   The tracker is a static site, so it can't hold the text provider's keys. This
   Worker holds them and does three things:

   1. POST /sms/send       Sends a text for a signed-in Admin or Management
                           colleague (the tracker sends their Firebase sign-in
                           token; the Worker checks their role in the tracker's
                           own database before sending anything).
   2. POST /sms/inbound    The text provider calls this when a client replies.
                           The reply goes into the tracker's Nurture inbox, and
                           the tracker files it onto the case with that phone
                           number (and on Today).
   3. POST /enquiry        Optional: for a website or form service that can only
                           send to an address with an API key in a header
                           (X-Api-Key). The enquiry goes into the same inbox and
                           shows on Today to be allocated. (A website that can
                           post JSON can also use the enquiry address shown in
                           Nurture → Set up directly, with no Worker.)

   The text provider here is Twilio (UK numbers, two-way). Set up
   (Cloudflare dashboard → Workers & Pages → Create → Worker):
     1. Paste this whole file in as the Worker's code and Deploy.
     2. Settings → Variables and Secrets:
          FIREBASE_DB_URL     (Text)    https://protection-dashboard-6aa9a-default-rtdb.europe-west1.firebasedatabase.app
          ALLOWED_ORIGINS     (Text)    https://rolfey11.github.io
          INBOX_KEY           (Secret)  the key from Nurture → Set up (the last part of the enquiry address, before .json)
          TWILIO_ACCOUNT_SID  (Secret)  from the Twilio console
          TWILIO_AUTH_TOKEN   (Secret)  from the Twilio console
          TWILIO_FROM         (Text)    your Twilio UK mobile number (e.g. +447…) or Messaging Service SID (MG…)
          ENQUIRY_API_KEY     (Secret)  optional: a long random key for /enquiry
     3. In Twilio, on the number: "A message comes in" → Webhook, HTTP POST,
        https://<this worker>.workers.dev/sms/inbound
     4. Copy the Worker's address (…workers.dev) into the tracker:
        Nurture → Set up → Texting Worker address.

   Updating: paste the new version of this file over the old one and Deploy.
   The variables and secrets stay as they are. A different text provider needs
   only sendSms() and the /sms/inbound reading changed.
   ============================================================================ */

const SEND_ROLES = ['admin', 'management'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const allowed = String(env.ALLOWED_ORIGINS || 'https://rolfey11.github.io').split(',').map(s => s.trim()).filter(Boolean);
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const reply = (obj, status = 200) => new Response(JSON.stringify(obj), {status, headers: {...cors, 'Content-Type': 'application/json'}});
    const db = String(env.FIREBASE_DB_URL || '').replace(/\/$/, '');

    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: cors});
    if (request.method === 'GET' && path === '/') return new Response('MUHub Nurture texting is running.', {headers: {'Content-Type': 'text/plain'}});
    if (request.method !== 'POST') return reply({error: 'Use POST.'}, 405);
    if (!db) return reply({error: 'The texting Worker is not set up yet (missing FIREBASE_DB_URL).'}, 500);

    // ---- 1. Send a text (signed-in Admin or Management only)
    if (path === '/sms/send') {
      if (!allowed.includes(origin)) return reply({error: 'This website is not allowed to send texts.'}, 403);
      const token = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const uid = uidFromToken(token);
      if (!uid) return reply({error: 'Please sign in to the tracker again.'}, 401);
      let member = null, role = '';
      try {
        const m = await fetch(`${db}/members/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(token)}`);
        if (m.ok) member = await m.json();
        if (member) {
          const u = await fetch(`${db}/users/${encodeURIComponent(String(member))}/role.json?auth=${encodeURIComponent(token)}`);
          if (u.ok) role = await u.json();
        }
      } catch (e) { /* treated as not signed in */ }
      if (!member) return reply({error: 'Please sign in to the tracker again.'}, 401);
      if (!SEND_ROLES.includes(role)) return reply({error: 'Texting clients is for Admin and Management.'}, 403);
      let body;
      try { body = await request.json(); } catch (e) { return reply({error: 'Bad request.'}, 400); }
      const to = ukE164(body && body.to), text = String(body && body.body || '').trim();
      if (!to) return reply({error: "That phone number doesn't look like a UK mobile."}, 400);
      if (!text || text.length > 640) return reply({error: 'The message is empty or too long (640 characters at most).'}, 400);
      try {
        const sent = await sendSms(env, to, text);
        return reply({ok: true, sid: sent.sid || null, status: sent.status || null});
      } catch (e) {
        return reply({error: e.message || 'The text could not be sent.'}, 502);
      }
    }

    // ---- 2. A client's reply (from Twilio)
    if (path === '/sms/inbound') {
      if (!env.INBOX_KEY) return twiml(500);
      const form = await request.formData().catch(() => null);
      if (!form) return twiml(400);
      const params = {};
      for (const [k, v] of form.entries()) params[k] = String(v);
      if (env.TWILIO_AUTH_TOKEN) {
        const ok = await twilioSignatureOk(env.TWILIO_AUTH_TOKEN, request.url, params, request.headers.get('X-Twilio-Signature') || '');
        if (!ok) return twiml(403);
      }
      const item = {kind: 'sms', from: params.From || '', to: params.To || '', body: String(params.Body || '').slice(0, 1600), sid: params.MessageSid || '', at: Date.now()};
      const r = await fetch(`${db}/nurture/inbox/${encodeURIComponent(env.INBOX_KEY)}.json`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(item)});
      return twiml(r.ok ? 200 : 502);
    }

    // ---- 3. A website enquiry with an API key
    if (path === '/enquiry') {
      if (!env.ENQUIRY_API_KEY || !env.INBOX_KEY) return reply({error: 'Website enquiries are not set up on this Worker.'}, 500);
      const key = request.headers.get('X-Api-Key') || '';
      if (!(await sameText(key, env.ENQUIRY_API_KEY))) return reply({error: 'Wrong API key.'}, 401);
      let fields = {};
      const type = request.headers.get('Content-Type') || '';
      try {
        if (/json/i.test(type)) fields = await request.json();
        else { const f = await request.formData(); for (const [k, v] of f.entries()) fields[k] = String(v); }
      } catch (e) { return reply({error: 'Bad request.'}, 400); }
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return reply({error: 'Send the enquiry as an object of fields.'}, 400);
      // Strings only, kept short, at most 40 fields.
      const clean = {};
      Object.entries(fields).slice(0, 40).forEach(([k, v]) => { if (v != null && typeof v !== 'object') clean[String(k).slice(0, 60).replace(/[.$#[\]/]/g, '_')] = String(v).slice(0, 4000); });
      const r = await fetch(`${db}/nurture/inbox/${encodeURIComponent(env.INBOX_KEY)}.json`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({kind: 'enquiry', fields: clean, at: Date.now()})});
      return r.ok ? reply({ok: true}) : reply({error: 'Could not save the enquiry.'}, 502);
    }

    return reply({error: 'Not found.'}, 404);
  },
};

// Twilio: send one text. From is a number (+44…) or a Messaging Service (MG…).
async function sendSms(env, to, text) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_FROM) throw new Error('Texting is not set up yet (missing the Twilio details on the Worker).');
  const form = new URLSearchParams({To: to, Body: text});
  if (/^MG/.test(env.TWILIO_FROM)) form.set('MessagingServiceSid', env.TWILIO_FROM); else form.set('From', env.TWILIO_FROM);
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Messages.json`, {
    method: 'POST',
    headers: {'Authorization': 'Basic ' + btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`), 'Content-Type': 'application/x-www-form-urlencoded'},
    body: form.toString(),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`The text provider said no${j && j.message ? ': ' + j.message : ` (${res.status})`}`);
  return j;
}

// Twilio signs each webhook: HMAC-SHA1 of the full URL followed by every posted field (sorted by name, name then value), base64.
async function twilioSignatureOk(token, url, params, signature) {
  if (!signature) return false;
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token), {name: 'HMAC', hash: 'SHA-1'}, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return sameText(expected, signature);
}
// Compares two strings without giving away how much of them matched.
async function sameText(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(String(a))), crypto.subtle.digest('SHA-256', enc.encode(String(b)))]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}
// An empty TwiML reply (Twilio sends nothing back to the client).
function twiml(status) {
  return new Response('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', {status, headers: {'Content-Type': 'text/xml'}});
}
// UK numbers in +44 form: 07700 900123 → +447700900123. Anything else already in + form is passed on as it is.
function ukE164(p) {
  const t = String(p || '').trim().replace(/[\s()-]/g, '');
  if (/^\+\d{8,15}$/.test(t)) return t;
  if (/^0044\d{9,10}$/.test(t)) return '+' + t.slice(2);
  if (/^44\d{9,10}$/.test(t)) return '+' + t;
  if (/^0\d{9,10}$/.test(t)) return '+44' + t.slice(1);
  return '';
}

// The Firebase user id inside the sign-in token. Not trusted on its own:
// the database checks the token itself when the Worker looks the user up.
function uidFromToken(token) {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((part.length + 3) % 4));
    const claims = JSON.parse(json);
    const uid = claims.user_id || claims.sub;
    return typeof uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(uid) ? uid : null;
  } catch (e) { return null; }
}
