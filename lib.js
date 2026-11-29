// Small helpers: HTML escaping, page layout, CSV parsing, phone normalizing.
const crypto = require('crypto');

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const SHIELD = '<svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5l-8-3Z" fill="currentColor" opacity=".18"/><path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5l-8-3Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m8.5 12 2.4 2.4 4.6-4.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// Bump with every update. Open admin pages compare it with /version and offer a refresh when it changes.
const APP_VERSION = '7';

function layout(title, body, { admin = false } = {}) {
  const org = esc(process.env.ORG_NAME || 'Training Quiz');
  const nav = admin
    ? `<nav><a href="/admin/results" data-nav="results">Results</a><a href="/admin/saved" data-nav="admin">Admin</a><form method="post" action="/admin/logout"><button class="link">Log out</button></form></nav>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0b2545">
<title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/style.css?v=${APP_VERSION}"><meta name="app-version" content="${APP_VERSION}"></head>
<body class="${admin ? 'admin' : 'public'}"><header class="top"><div class="top-in">
<a class="brand" href="${admin ? '/admin' : '#'}">${SHIELD}<span><b>${org}</b><small>${admin ? 'Compliance Training Admin' : 'Compliance Training'}</small></span></a>${nav}</div></header>
<main>${body}</main>
<footer class="foot">${org} · Title 31 / BSA compliance training${admin ? '' : ' · Questions? Ask your supervisor.'}</footer>
${admin ? `<script>(function(){var p=location.pathname,adm=/^\\/admin\\/(saved(?!\\/\\d+\\/send)|employees|groups|quiz\\/new|quiz\\/import|quiz\\/\\d+\\/edit)/.test(p)||/[?&]tab=admin/.test(location.search);document.querySelectorAll('[data-nav]').forEach(function(a){if((a.dataset.nav==='admin')===adm)a.classList.add('on')})})()</script>
<script src="/admin.js?v=${APP_VERSION}"></script>` : ''}
</body></html>`;
}

// Minimal RFC-4180 style CSV parser (handles quotes, commas, newlines in quotes).
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',' || c === '\t') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  row.push(field); rows.push(row);
  return rows.map((r) => r.map((f) => f.trim())).filter((r) => r.some((f) => f));
}

// US numbers to E.164 (+15551234567). Returns null when it doesn't look valid.
function normalizePhone(raw) {
  const s = String(raw || '').trim();
  const digits = s.replace(/\D/g, '');
  if (s.startsWith('+') && digits.length >= 10 && digits.length <= 15) return '+' + digits;
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits[0] === '1') return '+' + digits;
  return null;
}

// Turns CSV rows into [{name, phone}], plus a list of rejected lines.
function employeesFromCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) return { good: [], bad: [] };
  const header = rows[0].map((h) => h.toLowerCase());
  const hasHeader = header.some((h) => /name|phone|mobile|cell/.test(h));
  let nameIdx = 0, phoneIdx = 1, firstIdx = -1, lastIdx = -1, groupIdx = -1;
  if (hasHeader) {
    phoneIdx = header.findIndex((h) => /phone|mobile|cell|number/.test(h));
    firstIdx = header.findIndex((h) => /first/.test(h));
    lastIdx = header.findIndex((h) => /last/.test(h));
    nameIdx = header.findIndex((h) => /name/.test(h) && !/first|last|group|team|department/.test(h));
    groupIdx = header.findIndex((h) => /group|department|dept|team|branch|location|office/.test(h));
    if (groupIdx === nameIdx || groupIdx === phoneIdx) groupIdx = -1;
  }
  const good = [], bad = [];
  rows.slice(hasHeader ? 1 : 0).forEach((r, i) => {
    let name = firstIdx >= 0 || lastIdx >= 0
      ? [r[firstIdx], r[lastIdx]].filter(Boolean).join(' ')
      : r[nameIdx];
    const phone = normalizePhone(r[phoneIdx]);
    name = (name || '').trim();
    const group = groupIdx >= 0 ? (r[groupIdx] || '').trim().slice(0, 60) : '';
    if (name && phone) good.push({ name, phone, group });
    else bad.push({ line: i + (hasHeader ? 2 : 1), text: r.join(', ') });
  });
  return { good, bad };
}

const token = (len = 10) => {
  const abc = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(len);
  return Array.from(bytes, (b) => abc[b % abc.length]).join('');
};

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const fmtTime = (t) => (t ? new Date(t).toLocaleString('en-US', { timeZone: process.env.TIMEZONE || 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) : '');

const fmtPhone = (p) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p || ''); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : p; };

module.exports = { APP_VERSION, fmtPhone, esc, layout, parseCsv, normalizePhone, employeesFromCsv, token, csvCell, fmtTime };
