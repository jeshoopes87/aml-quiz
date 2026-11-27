// Sends texts through Twilio's REST API. With no Twilio credentials set,
// runs in DRY RUN mode: nothing is texted, links are logged and shown in the admin.
const SID = process.env.TWILIO_ACCOUNT_SID;
const TOKEN = process.env.TWILIO_AUTH_TOKEN;
const MSG_SERVICE = process.env.TWILIO_MESSAGING_SERVICE_SID; // preferred (handles 10DLC + STOP)
const FROM = process.env.TWILIO_FROM_NUMBER; // alternative to a messaging service

const enabled = Boolean(SID && TOKEN && (MSG_SERVICE || FROM));

async function sendSms(to, body) {
  if (!enabled) {
    console.log(`[DRY RUN] SMS to ${to}: ${body}`);
    return { ok: true, dryRun: true, sid: null };
  }
  const params = new URLSearchParams({ To: to, Body: body });
  if (MSG_SERVICE) params.set('MessagingServiceSid', MSG_SERVICE);
  else params.set('From', FROM);

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${SID}:${TOKEN}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, error: data.message || `HTTP ${res.status}` };
  return { ok: true, sid: data.sid };
}

module.exports = { sendSms, smsEnabled: enabled };
