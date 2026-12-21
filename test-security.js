// Unsigned Twilio webhooks must fail closed with 403, including empty POSTs.
process.env.NODE_ENV = 'test';
process.env.SKIP_SIGNATURE_CHECK = 'false';
process.env.TWILIO_AUTH_TOKEN = 'test_auth_token_for_signature_checks';
process.env.PUBLIC_URL = 'https://example.test';
process.env.CLIENTS_JSON = JSON.stringify({
  '+15550001111': {
    name: 'ABC Heating & Air',
    ownerPhone: '+15559998888',
    aiMode: 'always',
    timezone: 'America/Los_Angeles',
  },
});
process.env.ADMIN_KEY = 'test-admin-key';

const twilio = require('twilio');
const { app } = require('./server');

function sign(url, params) {
  return twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, url, params);
}

(async () => {
  const server = app.listen(3996);
  const base = 'http://127.0.0.1:3996';
  const results = {};

  const emptyVoice = await fetch(base + '/voice', { method: 'POST' });
  results.emptyVoice403 = emptyVoice.status === 403;

  const emptySms = await fetch(base + '/sms', { method: 'POST' });
  results.emptySms403 = emptySms.status === 403;

  const unsignedVoice = await fetch(base + '/voice', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: '+15550001111', From: '+15557776666' }),
  });
  results.unsignedVoice403 = unsignedVoice.status === 403;

  const unsignedSms = await fetch(base + '/sms', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: '+15550001111', From: '+15557776666', Body: 'hi' }),
  });
  results.unsignedSms403 = unsignedSms.status === 403;

  const openTwiml = await fetch(base + '/outreach-twiml');
  results.outreachTwiml403 = openTwiml.status === 403;
  const twimlBody = await openTwiml.text();
  results.outreachTwimlHidesGreeting = !/never miss a sales call/i.test(twimlBody);

  const bookings = await fetch(base + '/bookings');
  results.bookings403 = bookings.status === 403;

  const outreachLog = await fetch(base + '/outreach-log');
  results.outreachLog403 = outreachLog.status === 403;

  const voiceParams = { To: '+15550001111', From: '+15557776666', CallSid: 'CA123' };
  const voiceUrl = process.env.PUBLIC_URL + '/voice';
  const signedVoice = await fetch(base + '/voice', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': sign(voiceUrl, voiceParams),
    },
    body: new URLSearchParams(voiceParams),
  });
  const signedVoiceBody = await signedVoice.text();
  results.signedVoice200 = signedVoice.status === 200 && signedVoiceBody.includes('ConversationRelay');

  const smsParams = { To: '+15550001111', From: '+15557776666', Body: 'hello' };
  const smsUrl = process.env.PUBLIC_URL + '/sms';
  const signedSms = await fetch(base + '/sms', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': sign(smsUrl, smsParams),
    },
    body: new URLSearchParams(smsParams),
  });
  results.signedSms200 = signedSms.status === 200;

  const twimlUrl = process.env.PUBLIC_URL + '/outreach-twiml';
  const signedTwiml = await fetch(base + '/outreach-twiml', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': sign(twimlUrl, {}),
    },
    body: '',
  });
  const signedTwimlBody = await signedTwiml.text();
  results.signedOutreachTwiml200 = signedTwiml.status === 200 && signedTwimlBody.includes('ConversationRelay');

  const health = await fetch(base + '/health');
  results.health200 = health.status === 200;

  console.log(results);
  const pass = Object.values(results).every(Boolean);
  console.log(pass ? 'PASS' : 'FAIL');
  server.close();
  process.exit(pass ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
