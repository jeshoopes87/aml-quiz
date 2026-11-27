// The whole web app. Runs on Vercel (api/index.js) or locally (server.js).
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const store = require('./store');
const { sendSms, smsEnabled } = require('./sms');
const { fmtPhone, esc, layout, employeesFromCsv, normalizePhone, token, csvCell, fmtTime } = require('./lib');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ORG = process.env.ORG_NAME || 'Training Quiz';
const LETTERS = ['A', 'B', 'C', 'D'];
const DEFAULT_MSG = `${ORG}: Please complete your required training quiz: {link}`;

const app = express();
app.set('trust proxy', true);
app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use((req, res, next) => {
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Cache-Control', 'no-store');
  next();
});
// Lets async route handlers report errors.
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Public address used to build quiz links. Uses BASE_URL if set, else the address the admin is using.
const baseUrl = (req) => (process.env.BASE_URL || process.env.URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
const quizLink = (req, tok) => `${baseUrl(req)}/q/${tok}`;
const fillMsg = (tpl, a, link) => {
  let t = String(tpl || DEFAULT_MSG);
  if (!t.includes('{link}')) t += ' {link}';
  if (smsEnabled && !/stop/i.test(t)) t += ' Reply STOP to opt out.';
  return t.replace(/\{first\}/g, a.name.split(/\s+/)[0]).replace(/\{name\}/g, a.name).replace(/\{link\}/g, link);
};

/* ---------------- admin auth (one shared password) ---------------- */
const sessionKey = crypto.createHash('sha256').update('session:' + ADMIN_PASSWORD).digest();
const sign = (v) => crypto.createHmac('sha256', sessionKey).update(v).digest('hex');
const cookies = (req) =>
  Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=').map(decodeURIComponent)).filter((p) => p[0]));

function isAdmin(req) {
  const [ts, mac] = (cookies(req).adm || '').split('.');
  if (!ts || !mac || mac.length !== 64) return false;
  return crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(sign(ts))) && Date.now() - Number(ts) < 12 * 3600 * 1000;
}
function requireAdmin(req, res, next) {
  if (ADMIN_PASSWORD.length < 10) return res.status(500).send(layout('Setup needed', '<div class="card narrow"><h1>Setup needed</h1><p>Set the <code>ADMIN_PASSWORD</code> environment variable (at least 10 characters) and redeploy.</p></div>'));
  if (isAdmin(req)) return next();
  res.redirect('/admin/login');
}
const failedLogins = new Map();

app.get('/', (req, res) => res.redirect('/admin'));

app.get('/admin/login', (req, res) => {
  res.send(layout('Admin login', `
    <div class="card narrow"><h1>Admin login</h1>
    ${req.query.e ? '<p class="err">Wrong password, or too many attempts. Try again in a few minutes.</p>' : ''}
    <form method="post" action="/admin/login">
      <label>Password <input type="password" name="password" autofocus required></label>
      <button>Log in</button></form></div>`));
});

app.post('/admin/login', (req, res) => {
  const f = failedLogins.get(req.ip) || { n: 0, t: Date.now() };
  if (Date.now() - f.t > 15 * 60 * 1000) { f.n = 0; f.t = Date.now(); }
  const ok = ADMIN_PASSWORD.length >= 10 &&
    crypto.timingSafeEqual(Buffer.from(sign(String(req.body.password || ''))), Buffer.from(sign(ADMIN_PASSWORD)));
  if (f.n >= 10 || !ok) { f.n++; failedLogins.set(req.ip, f); return res.redirect('/admin/login?e=1'); }
  failedLogins.delete(req.ip);
  const ts = String(Date.now());
  const secure = req.secure ? '; Secure' : '';
  res.set('Set-Cookie', `adm=${ts}.${sign(ts)}; HttpOnly; SameSite=Lax; Path=/${secure}`);
  res.redirect('/admin');
});

app.post('/admin/logout', (req, res) => {
  res.set('Set-Cookie', 'adm=; Max-Age=0; Path=/');
  res.redirect('/admin/login');
});

app.use('/admin', requireAdmin);

/* ---------------- quizzes ---------------- */
app.get('/admin', h(async (req, res) => {
  const [quizzes, empCount] = await Promise.all([store.listQuizzes(), store.employeeCount()]);
  const counts = await Promise.all(quizzes.map((q) => store.quizCounts(q.id)));
  res.send(layout('Quizzes', `
    ${smsEnabled ? '' : '<p class="warn"><b>Text-it-yourself mode:</b> automatic texting (Twilio) isn\'t connected, so each quiz page gives you a <b>Copy link</b> and <b>Text</b> button per employee to send from your own phone.</p>'}
    <div class="row"><h1>Quizzes</h1><a class="btn" href="/admin/quiz/new">+ New quiz</a></div>
    <p class="muted">${empCount} employees on file. <a href="/admin/employees">Manage employees</a></p>
    ${quizzes.length ? `<table><tr><th>Quiz</th><th>Links</th><th>Completed</th><th></th></tr>
      ${quizzes.map((q, i) => `<tr><td><a href="/admin/quiz/${q.id}">${esc(q.title)}</a></td>
        <td>${counts[i].assigned}</td><td>${counts[i].done} of ${counts[i].assigned}</td>
        <td><a href="/admin/quiz/${q.id}">Results</a></td></tr>`).join('')}</table>`
      : '<p>No quizzes yet. Create one to get started.</p>'}`, { admin: true }));
}));

function quizForm(quiz, action, locked) {
  const qs = Array.from({ length: 10 }, (_, i) => (quiz.questions || [])[i] || { text: '', a: '', b: '', c: '', d: '', correct: 0 });
  return `
  <form method="post" action="${action}" class="quiz-form">
    <div class="card">
      <label>Quiz title <input name="title" required maxlength="120" value="${esc(quiz.title || '')}" placeholder="Anti-Money Laundering Annual Training"></label>
      <label>Instructions shown to employees (optional)
        <textarea name="intro" rows="2" maxlength="1000">${esc(quiz.intro || '')}</textarea></label>
      <label>Passing score (out of 10) <input type="number" name="pass_score" min="0" max="10" value="${quiz.pass_score ?? 8}"></label>
    </div>
    ${locked ? '<p class="warn">Employees have already submitted this quiz, so questions are locked to keep results consistent. You can still change the title and instructions.</p>' : ''}
    ${qs.map((q, i) => `
    <fieldset class="card" ${locked ? 'disabled' : ''}>
      <legend>Question ${i + 1}</legend>
      <textarea name="q${i}" rows="2" required maxlength="500" placeholder="Question text">${esc(q.text)}</textarea>
      ${['a', 'b', 'c', 'd'].map((k, j) => `
        <div class="answer-edit">
          <label class="radio" title="Mark as correct answer"><input type="radio" name="c${i}" value="${j}" ${q.correct === j ? 'checked' : ''} required> Correct</label>
          <span class="letter">${LETTERS[j]}</span>
          <input name="q${i}${k}" required maxlength="300" value="${esc(q[k])}" placeholder="Answer ${LETTERS[j]}">
        </div>`).join('')}
    </fieldset>`).join('')}
    <button>Save quiz</button>
  </form>`;
}

app.get('/admin/quiz/new', (req, res) => {
  res.send(layout('New quiz', `<h1>New quiz</h1><p class="muted">10 multiple-choice questions, 4 answers each. Pick the correct answer for every question.</p>${quizForm({}, '/admin/quiz', false)}`, { admin: true }));
});

function readQuestions(body) {
  const out = [];
  for (let i = 0; i < 10; i++) {
    const q = { text: body[`q${i}`], a: body[`q${i}a`], b: body[`q${i}b`], c: body[`q${i}c`], d: body[`q${i}d`], correct: Number(body[`c${i}`]) };
    if (![q.text, q.a, q.b, q.c, q.d].every((s) => s && s.trim()) || !(q.correct >= 0 && q.correct <= 3)) return null;
    for (const k of ['text', 'a', 'b', 'c', 'd']) q[k] = q[k].trim();
    out.push(q);
  }
  return out;
}
const passScore = (v) => Math.min(10, Math.max(0, parseInt(v, 10) || 0));
const formError = (res) => res.status(400).send(layout('Error', '<p class="err">Every question needs text, four answers and a correct answer. <a href="javascript:history.back()">Go back</a> and fill in the missing ones.</p>', { admin: true }));

app.post('/admin/quiz', h(async (req, res) => {
  const questions = readQuestions(req.body);
  if (!req.body.title || !questions) return formError(res);
  const id = await store.createQuiz({ title: req.body.title.trim(), intro: (req.body.intro || '').trim(), pass_score: passScore(req.body.pass_score), sms_message: DEFAULT_MSG, questions });
  res.redirect(`/admin/quiz/${id}`);
}));

const hasSubmissions = async (id) => (await store.quizCounts(id)).done > 0;

app.get('/admin/quiz/:id/edit', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  res.send(layout('Edit quiz', `<h1>Edit quiz</h1>${quizForm(quiz, `/admin/quiz/${quiz.id}/edit`, await hasSubmissions(quiz.id))}`, { admin: true }));
}));

app.post('/admin/quiz/:id/edit', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz || !req.body.title) return res.sendStatus(400);
  const data = { title: req.body.title.trim(), intro: (req.body.intro || '').trim(), pass_score: passScore(req.body.pass_score) };
  if (!(await hasSubmissions(quiz.id))) {
    data.questions = readQuestions(req.body);
    if (!data.questions) return formError(res);
  }
  await store.updateQuiz(quiz.id, data);
  res.redirect(`/admin/quiz/${quiz.id}`);
}));

app.post('/admin/quiz/:id/delete', h(async (req, res) => {
  await store.deleteQuiz(req.params.id);
  res.redirect('/admin');
}));

/* ---------------- quiz dashboard: links, texting, results ---------------- */
app.get('/admin/quiz/:id', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  const [rows, emps] = await Promise.all([store.listAssignments(quiz.id), store.listEmployees()]);
  rows.sort((a, b) => (a.completed === b.completed ? a.name.localeCompare(b.name) : a.completed ? -1 : 1));
  const filter = req.query.show || 'all';
  const shown = rows.filter((r) =>
    filter === 'done' ? r.completed : filter === 'notdone' ? !r.completed : filter === 'notsent' ? !r.completed && !r.sent_at : filter === 'failed' ? r.send_status === 'failed' : true);
  const done = rows.filter((r) => r.completed);
  const passed = done.filter((r) => r.score >= quiz.pass_score).length;
  const avg = done.length ? (done.reduce((s, r) => s + r.score, 0) / done.length).toFixed(1) : '–';
  const linked = new Set(rows.map((r) => r.phone));
  const missing = emps.filter((e) => !linked.has(e.phone)).length;
  const unsent = rows.filter((r) => !r.completed && !r.sent_at).length;
  const remindable = rows.filter((r) => !r.completed && r.sent_at).length;
  const failed = rows.filter((r) => r.send_status === 'failed').length;
  const perQ = (quiz.questions || []).map((q, i) => ({
    q, pct: done.length ? Math.round((100 * done.filter((r) => r.answers[i] === q.correct).length) / done.length) : null,
  }));

  const status = (r) => r.completed
    ? `<span class="pill ${r.score >= quiz.pass_score ? 'ok' : 'bad'}">${r.score}/10 ${r.score >= quiz.pass_score ? 'Passed' : 'Failed'}</span>`
    : r.send_status === 'failed' ? `<span class="pill bad" title="${esc(r.send_error)}">Text failed</span>`
    : r.opened_at ? '<span class="pill warnp">Opened</span>'
    : r.sent_at ? `<span class="pill">${r.send_status === 'manual' ? 'Texted by you' : 'Texted'}</span>` : '<span class="pill">Not sent yet</span>';

  const actions = (r) => {
    if (r.completed) return `<a href="/admin/result/${r.id}">View &amp; signature</a>`;
    const link = quizLink(req, r.id);
    const body = fillMsg(quiz.sms_message, r, link);
    return `<span class="acts">
      <button type="button" class="mini" data-copy="${esc(link)}" data-tok="${r.id}">Copy link</button>
      <a class="mini btn" href="sms:${esc(r.phone)}?&body=${encodeURIComponent(body)}" data-tok="${r.id}">Text</a></span>`;
  };

  res.send(layout(quiz.title, `
    <div class="row"><h1>${esc(quiz.title)}</h1>
      <span><a class="btn ghost" href="/admin/quiz/${quiz.id}/edit">Edit quiz</a>
      <a class="btn ghost" href="/q/preview/${quiz.id}" target="_blank">Preview</a></span></div>

    <div class="stats">
      <div><b>${rows.filter((r) => r.sent_at).length}</b>texted</div>
      <div><b>${done.length}</b>completed</div>
      <div><b>${passed}</b>passed (${quiz.pass_score}+)</div>
      <div><b>${avg}</b>average score</div>
    </div>

    <div class="card">
      <h2>Send</h2>
      <form method="post" action="/admin/quiz/${quiz.id}/message">
        <label>Text message (<code>{link}</code> becomes each person's own link, <code>{first}</code> their first name)
          <textarea name="message" rows="2" maxlength="300">${esc(quiz.sms_message || DEFAULT_MSG)}</textarea></label>
        <button class="ghost">Save message</button>
      </form>
      ${missing ? `
        <form method="post" action="/admin/quiz/${quiz.id}/links">
          <button>${smsEnabled ? `Text the quiz to ${missing} employee${missing === 1 ? '' : 's'}` : `Create quiz links for ${missing} employee${missing === 1 ? '' : 's'}`}</button>
        </form>` : rows.length ? '' : '<p>No employees yet. <a href="/admin/employees">Add employees</a> first.</p>'}
      ${smsEnabled ? `
        ${unsent ? `<form method="post" action="/admin/quiz/${quiz.id}/send?which=unsent" onsubmit="return confirm('Text ${unsent} people now?')"><button>Text ${unsent} not sent yet</button></form>` : ''}
        ${remindable ? `<form method="post" action="/admin/quiz/${quiz.id}/send?which=remind" onsubmit="return confirm('Send a reminder to ${remindable} people who haven\\'t finished?')"><button class="ghost">Remind ${remindable} who haven't finished</button></form>` : ''}
        ${failed ? `<form method="post" action="/admin/quiz/${quiz.id}/send?which=failed"><button class="ghost">Retry ${failed} failed</button></form>` : ''}`
      : `<p class="muted">To text from your own phone: open this page on your phone and tap <b>Text</b> next to a name. Your Messages app opens with the number and message filled in. Or tap <b>Copy link</b> and paste it anywhere. Either one marks the person as texted.</p>`}
    </div>

    <div class="row"><h2>People</h2><a class="btn ghost" href="/admin/quiz/${quiz.id}/export.csv">Download CSV</a></div>
    <p class="filters">Show:
      ${[['all', 'All'], ['done', 'Completed'], ['notdone', 'Not completed'], ['notsent', 'Not texted yet'], ...(smsEnabled ? [['failed', 'Text failed']] : [])].map(([k, l]) =>
        `<a href="?show=${k}" class="${filter === k ? 'on' : ''}">${l}</a>`).join('')}</p>
    <table class="results">
      <tr><th>Name</th><th>Phone</th><th>Status</th><th>Completed</th><th></th></tr>
      ${shown.map((r) => `<tr id="r-${r.id}">
        <td>${esc(r.name)}</td><td>${esc(fmtPhone(r.phone))}</td><td class="st">${status(r)}</td><td>${fmtTime(r.completed_at)}</td>
        <td>${actions(r)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nobody here yet.</td></tr>'}
    </table>

    <h2>How each question went</h2>
    <table>${perQ.map(({ q, pct }, i) => `<tr><td>${i + 1}. ${esc(q.text)}</td><td>${pct === null ? '–' : pct + '% correct'}</td></tr>`).join('')}</table>

    <form method="post" action="/admin/quiz/${quiz.id}/delete" onsubmit="return confirm('Delete this quiz and ALL of its results and signatures? This cannot be undone.')">
      <button class="danger">Delete quiz</button></form>
    <script src="/admin.js"></script>`, { admin: true }));
}));

app.post('/admin/quiz/:id/message', h(async (req, res) => {
  await store.updateQuiz(req.params.id, { sms_message: String(req.body.message || DEFAULT_MSG).trim().slice(0, 300) });
  res.redirect(`/admin/quiz/${req.params.id}`);
}));

// Text a list of assignments through Twilio, several at a time.
async function textAll(req, quiz, list) {
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const a = list[i++];
      let r;
      try { r = await sendSms(a.phone, fillMsg(quiz.sms_message, a, quizLink(req, a.id))); } catch (e) { r = { ok: false, error: e.message }; }
      await store.updateAssignment(a.id, r.ok
        ? { send_status: 'sent', send_error: null, message_sid: r.sid, sent_at: store.now(), texts: (a.texts || 0) + 1 }
        : { send_status: 'failed', send_error: r.error || 'unknown error' });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}

// Creates a personal link for every employee who doesn't have one for this quiz (and texts them if Twilio is on).
app.post('/admin/quiz/:id/links', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  const [rows, emps] = await Promise.all([store.listAssignments(quiz.id), store.listEmployees()]);
  const have = new Set(rows.map((r) => r.phone));
  await store.createAssignments(quiz.id, emps.filter((e) => !have.has(e.phone)), () => token());
  if (smsEnabled) return res.send(continuePage(`/admin/quiz/${quiz.id}/send?which=unsent`, 'Starting to send texts…'));
  res.redirect(`/admin/quiz/${quiz.id}`);
}));

// Hosting functions have short time limits, so texts go out in batches of 50; the page keeps going on its own.
const BATCH = 50;
const continuePage = (action, msg) => layout('Sending', `<div class="card narrow"><h1>Sending texts</h1><p>${esc(msg)}</p>
  <p class="muted">Keep this page open until it finishes.</p>
  <form method="post" action="${action}" id="go"></form><script>setTimeout(() => document.getElementById('go').submit(), 300)</script></div>`, { admin: true });

app.post('/admin/quiz/:id/send', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz || !smsEnabled) return res.redirect(`/admin/quiz/${req.params.id}`);
  const which = ['remind', 'failed'].includes(req.query.which) ? req.query.which : 'unsent';
  const started = req.query.started || store.now(); // so a reminder round texts each person once
  const rows = (await store.listAssignments(quiz.id)).filter((r) => !r.completed);
  const todo = rows.filter((r) => which === 'remind' ? r.sent_at && new Date(r.sent_at) < new Date(started) && r.send_status !== 'failed'
    : which === 'failed' ? r.send_status === 'failed' : !r.sent_at && r.send_status !== 'failed');
  await textAll(req, quiz, todo.slice(0, BATCH));
  const left = todo.length - Math.min(BATCH, todo.length);
  if (left > 0 && which !== 'failed') {
    return res.send(continuePage(`/admin/quiz/${quiz.id}/send?which=${which}&started=${encodeURIComponent(started)}`, `${left} texts left to send…`));
  }
  res.redirect(`/admin/quiz/${quiz.id}`);
}));

// Called from the page when the admin taps "Text" or "Copy link".
app.post('/admin/a/:token/manual-sent', h(async (req, res) => {
  const a = await store.getAssignment(req.params.token);
  if (!a) return res.sendStatus(404);
  if (!a.sent_at) await store.updateAssignment(a.id, { send_status: 'manual', sent_at: store.now() });
  res.sendStatus(204);
}));

app.get('/admin/quiz/:id/export.csv', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  const qs = quiz.questions;
  const rows = (await store.listAssignments(quiz.id)).sort((a, b) => a.name.localeCompare(b.name));
  const head = ['Name', 'Phone', 'Quiz link', 'Texted at', 'Completed at', 'Score', 'Passed', 'Signed name', 'Signature type', ...qs.map((_, i) => `Q${i + 1}`)];
  const lines = rows.map((r) => {
    const ans = r.answers || [];
    return [r.name, fmtPhone(r.phone), quizLink(req, r.id), fmtTime(r.sent_at), fmtTime(r.completed_at), r.score ?? '', r.completed ? (r.score >= quiz.pass_score ? 'Yes' : 'No') : '',
      r.signed_name || '', r.signature_type || '', ...qs.map((q, i) => (ans[i] === undefined ? '' : LETTERS[ans[i]] + (ans[i] === q.correct ? ' (correct)' : ' (wrong)')))];
  });
  res.set('Content-Type', 'text/csv');
  res.set('Content-Disposition', `attachment; filename="quiz-results.csv"`);
  res.send([head, ...lines].map((l) => l.map(csvCell).join(',')).join('\r\n'));
}));

/* ---------------- one person's result with signature ---------------- */
app.get('/admin/result/:token', h(async (req, res) => {
  const r = await store.getAssignment(req.params.token);
  if (!r || !r.completed) return res.sendStatus(404);
  const quiz = await store.getQuiz(r.quiz_id);
  const ans = r.answers;
  res.send(layout(`${r.name} – ${quiz.title}`, `
    <p class="noprint"><a href="/admin/quiz/${quiz.id}">← Back to results</a> · <a href="#" onclick="print();return false">Print / save as PDF</a></p>
    <div class="card">
      <h1>${esc(quiz.title)}</h1>
      <p><b>${esc(r.name)}</b> · ${esc(fmtPhone(r.phone))}</p>
      <p>Score: <b>${r.score}/10</b> (${r.score >= quiz.pass_score ? 'Passed' : 'Did not pass'}, passing is ${quiz.pass_score})<br>
      Completed: ${fmtTime(r.completed_at)}</p>
    </div>
    <div class="card">
      ${quiz.questions.map((q, i) => `<div class="qres"><p><b>${i + 1}. ${esc(q.text)}</b></p>
        <p class="${ans[i] === q.correct ? 'ok' : 'bad'}">Answered ${LETTERS[ans[i]]}: ${esc(q['abcd'[ans[i]]])} ${ans[i] === q.correct ? '✓' : `✗ (correct: ${LETTERS[q.correct]}: ${esc(q['abcd'[q.correct]])})`}</p></div>`).join('')}
    </div>
    <div class="card attest">
      <p>“I, <b>${esc(r.signed_name)}</b>, confirm that I personally completed this quiz.”</p>
      ${r.signature_type === 'drawn'
        ? `<img class="sig" src="${esc(r.signature_data)}" alt="Signature of ${esc(r.signed_name)}">`
        : `<p class="typed-sig">${esc(r.signature_data)}</p>`}
      <p class="muted">Signed ${fmtTime(r.completed_at)} · ${r.signature_type === 'drawn' ? 'Drawn' : 'Typed'} signature · IP ${esc(r.ip)}<br>Device: ${esc(r.user_agent)}</p>
    </div>
    <form method="post" action="/admin/result/${r.id}/reset" class="noprint" onsubmit="return confirm('Erase this submission so ${esc(r.name)} can take the quiz again with the same link?')">
      <button class="danger">Let them retake (erases this submission)</button></form>`, { admin: true }));
}));

app.post('/admin/result/:token/reset', h(async (req, res) => {
  const r = await store.getAssignment(req.params.token);
  if (!r) return res.sendStatus(404);
  await store.resetAssignment(r.id);
  res.redirect(`/admin/quiz/${r.quiz_id}`);
}));

/* ---------------- employees (name + phone only) ---------------- */
app.get('/admin/employees', h(async (req, res) => {
  const emps = await store.listEmployees();
  const msg = req.query.added !== undefined
    ? `<p class="okbox">Added ${Number(req.query.added)} new, updated ${Number(req.query.updated)} existing.${Number(req.query.bad) ? ` ${Number(req.query.bad)} lines were skipped (listed below).` : ''}</p>` : '';
  const bad = req.query.badlines ? String(req.query.badlines).split('|').slice(0, 50) : [];
  res.send(layout('Employees', `
    <h1>Employees <span class="muted">(${emps.length})</span></h1>
    ${msg}${bad.length ? `<div class="warn"><b>Skipped lines</b> (missing name or not a valid US phone number):<ul>${bad.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>` : ''}
    <div class="card">
      <h2>Bulk upload</h2>
      <p class="muted">Upload a CSV (from Excel: File → Save As → CSV) with a <b>name</b> column and a <b>phone</b> column. "First name" and "Last name" columns also work. Only names and phone numbers are kept; any other columns are ignored. Uploading the same phone number again updates that person's name instead of adding a duplicate.</p>
      <form method="post" action="/admin/employees/import" id="imp">
        <input type="file" accept=".csv,text/csv,.txt" id="csvfile">
        <label>…or paste rows here
          <textarea name="csv" id="csvtext" rows="6" placeholder="name,phone&#10;Jane Smith,(555) 123-4567&#10;John Doe,555-987-6543"></textarea></label>
        <button>Import</button>
      </form>
      <p class="muted"><a href="/sample-employees.csv">Download a sample CSV</a></p>
    </div>
    <div class="card">
      <h2>Add one person</h2>
      <form method="post" action="/admin/employees/add" class="inline">
        <input name="name" placeholder="Full name" required maxlength="100">
        <input name="phone" placeholder="Phone" required maxlength="20" inputmode="tel">
        <button>Add</button></form>
    </div>
    <table><tr><th>Name</th><th>Phone</th><th></th></tr>
      ${emps.map((e) => `<tr><td>${esc(e.name)}</td><td>${esc(fmtPhone(e.phone))}</td><td>
        <form method="post" action="/admin/employees/${encodeURIComponent(e.phone)}/delete" onsubmit="return confirm('Remove ${esc(e.name)}? Their quiz results are removed too.')"><button class="link">Remove</button></form></td></tr>`).join('')}
    </table>
    ${emps.length ? `<form method="post" action="/admin/employees/delete-all" onsubmit="return prompt('This removes ALL employees and ALL their results. Type DELETE to confirm.') === 'DELETE'">
      <button class="danger">Remove all employees</button></form>` : ''}
    <script>
      document.getElementById('csvfile').addEventListener('change', (e) => {
        const f = e.target.files[0]; if (!f) return;
        f.text().then((t) => { document.getElementById('csvtext').value = t; });
      });
    </script>`, { admin: true }));
}));

app.post('/admin/employees/import', h(async (req, res) => {
  const { good, bad } = employeesFromCsv(String(req.body.csv || ''));
  const { added, updated } = await store.upsertEmployees(good);
  const badlines = bad.map((b) => `Line ${b.line}: ${b.text}`.slice(0, 120)).slice(0, 50).join('|');
  res.redirect(`/admin/employees?added=${added}&updated=${updated}&bad=${bad.length}&badlines=${encodeURIComponent(badlines)}`);
}));

app.post('/admin/employees/add', h(async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const name = String(req.body.name || '').trim().slice(0, 100);
  if (!phone || !name) return res.redirect(`/admin/employees?added=0&updated=0&bad=1&badlines=${encodeURIComponent(`${name}, ${req.body.phone}`)}`);
  const { added, updated } = await store.upsertEmployees([{ name, phone }]);
  res.redirect(`/admin/employees?added=${added}&updated=${updated}&bad=0`);
}));

app.post('/admin/employees/:phone/delete', h(async (req, res) => {
  await store.deleteEmployee(req.params.phone);
  res.redirect('/admin/employees');
}));
app.post('/admin/employees/delete-all', h(async (req, res) => {
  await store.deleteAllEmployees();
  res.redirect('/admin/employees');
}));

/* ---------------- employee-facing quiz ---------------- */
function quizPage(quiz, { name, action, preview }) {
  return layout(quiz.title, `
    ${preview ? '<p class="warn">Preview: this is what employees see. Submitting is disabled.</p>' : ''}
    <h1>${esc(quiz.title)}</h1>
    ${name ? `<p>Hi ${esc(name.split(/\s+/)[0])}. This quiz is for <b>${esc(name)}</b>. If that isn't you, please don't continue.</p>` : ''}
    ${quiz.intro ? `<p>${esc(quiz.intro).replace(/\n/g, '<br>')}</p>` : ''}
    <form method="post" action="${action}" id="quiz">
      ${quiz.questions.map((q, i) => `
      <fieldset class="card q">
        <legend>${i + 1}. ${esc(q.text)}</legend>
        ${['a', 'b', 'c', 'd'].map((k, j) => `
          <label class="choice"><input type="radio" name="a${i}" value="${j}" required> <span><b>${LETTERS[j]}.</b> ${esc(q[k])}</span></label>`).join('')}
      </fieldset>`).join('')}

      <fieldset class="card">
        <legend>Sign to confirm</legend>
        <label>Your full name <input name="signed_name" required maxlength="100" autocomplete="name"></label>
        <div class="sig-tabs">
          <button type="button" data-mode="drawn" class="on">Draw signature</button>
          <button type="button" data-mode="typed">Type signature</button>
        </div>
        <div id="draw-box">
          <canvas id="pad" width="600" height="200" aria-label="Signature pad"></canvas>
          <button type="button" class="link" id="clear">Clear</button>
        </div>
        <div id="type-box" hidden>
          <input id="typed" maxlength="100" placeholder="Type your name as your signature" class="typed-sig-input">
        </div>
        <input type="hidden" name="signature_type" id="sigtype" value="drawn">
        <input type="hidden" name="signature_data" id="sigdata">
        <label class="radio"><input type="checkbox" name="attest" value="1" required>
          I confirm that I personally completed this quiz and that the signature above is mine.</label>
      </fieldset>
      <p class="err" id="formerr" hidden></p>
      <button ${preview ? 'disabled' : ''}>Submit quiz</button>
    </form>
    <script src="/sign.js"></script>`);
}

app.get('/q/preview/:quizId', requireAdmin, h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.quizId);
  if (!quiz) return res.sendStatus(404);
  res.send(quizPage(quiz, { name: 'Jane Sample', action: '#', preview: true }));
}));

const notFound = (res) => res.status(404).send(layout('Link not found', '<div class="card narrow"><h1>Link not found</h1><p>This quiz link isn\'t valid. Please use the exact link from your text message, or contact your manager.</p></div>'));
const validToken = (t) => /^[A-Za-z0-9]{6,20}$/.test(t);

function donePage(quiz, a, justNow) {
  const pass = a.score >= quiz.pass_score;
  return layout('Quiz complete', `<div class="card narrow">
    <h1>${justNow ? 'Thank you!' : 'Already completed'}</h1>
    <p>${justNow ? 'Your quiz has been submitted and signed.' : `You completed this quiz on ${fmtTime(a.completed_at)}.`}</p>
    <p>Your score: <b>${a.score} out of 10</b>${pass ? '. You passed.' : `. A passing score is ${quiz.pass_score}. Your manager may ask you to retake it.`}</p>
    <p class="muted">You can close this page.</p></div>`);
}

app.get('/q/:token', h(async (req, res) => {
  if (!validToken(req.params.token)) return notFound(res);
  const a = await store.getAssignment(req.params.token);
  if (!a) return notFound(res);
  const quiz = await store.getQuiz(a.quiz_id);
  if (!quiz) return notFound(res);
  if (a.completed) return res.send(donePage(quiz, a, false));
  if (!a.opened_at) await store.markOpened(a.id);
  res.send(quizPage(quiz, { name: a.name, action: `/q/${a.id}` }));
}));

app.post('/q/:token', h(async (req, res) => {
  if (!validToken(req.params.token)) return notFound(res);
  const a = await store.getAssignment(req.params.token);
  if (!a) return notFound(res);
  const quiz = await store.getQuiz(a.quiz_id);
  if (a.completed) return res.send(donePage(quiz, a, false));
  const b = req.body;
  const answers = quiz.questions.map((_, i) => Number(b[`a${i}`]));
  const signedName = String(b.signed_name || '').trim().slice(0, 100);
  const type = b.signature_type === 'typed' ? 'typed' : 'drawn';
  const sig = String(b.signature_data || '');
  // Drawn signatures are small PNGs; cap the size to keep the database tidy.
  const sigOk = type === 'typed' ? sig.trim().length >= 2 && sig.length <= 100 : /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(sig) && sig.length < 700_000;
  if (answers.some((x) => !(x >= 0 && x <= 3)) || !signedName || !sigOk || b.attest !== '1') {
    return res.status(400).send(layout('Something is missing', '<div class="card narrow"><h1>Something is missing</h1><p>Please go back, answer every question, type your name, sign, and tick the confirmation box.</p><p><a href="javascript:history.back()">← Go back</a></p></div>'));
  }
  const score = answers.filter((x, i) => x === quiz.questions[i].correct).length;
  await store.complete(a.id, {
    score, answers, signed_name: signedName, signature_type: type, signature_data: type === 'typed' ? sig.trim() : sig,
    ip: req.ip || '', user_agent: String(req.headers['user-agent'] || '').slice(0, 300),
  });
  res.send(donePage(quiz, await store.getAssignment(a.id), true));
}));

app.get('/healthz', (req, res) => res.send('ok'));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send(layout('Error', `<div class="card narrow"><h1>Something went wrong</h1><p>${esc(err.message)}</p><p class="muted">If this says something about credentials or permissions, check the DATABASE_URL setting.</p></div>`));
});

module.exports = app;
