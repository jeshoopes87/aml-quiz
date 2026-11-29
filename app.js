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
    <div class="row"><h1>Quizzes</h1><span><a class="btn ghost" href="/admin/quiz/import">Import quizzes</a> <a class="btn ghost" href="/admin/quiz/new#fromfile">Upload a quiz file</a> <a class="btn ghost" href="/admin/employees?open=bulk#bulk">Bulk upload employees</a> <a class="btn" href="/admin/quiz/new">+ New quiz</a></span></div>
    <p class="muted">${empCount} employees on file. <a href="/admin/employees">Manage employees</a></p>
    ${quizzes.length ? `<table class="quizlist"><tr><th>Quiz</th><th>Links</th><th>Completed</th><th></th></tr>
      ${quizzes.map((q, i) => `<tr><td><a href="/admin/quiz/${q.id}">${esc(q.title)}</a></td>
        <td>${counts[i].assigned}</td><td>${counts[i].done} of ${counts[i].assigned}</td>
        <td class="acts"><a href="/admin/quiz/${q.id}">Results</a> · <a href="/admin/quiz/${q.id}/edit">Edit</a> · ${deleteForm(q, counts[i].done, true)}</td></tr>`).join('')}</table>`
      : '<p>No quizzes yet. Create one to get started.</p>'}`, { admin: true }));
}));

// Delete button with a confirm step; quizzes with results need DELETE typed.
function deleteForm(q, done, small) {
  const ask = done
    ? `return prompt(${esc(JSON.stringify(`"${q.title}" has ${done} completed result${done === 1 ? '' : 's'} with signatures. Deleting removes them for good. Type DELETE to confirm.`))}) === 'DELETE'`
    : `return confirm(${esc(JSON.stringify(`Delete "${q.title}"? No one has completed it yet. This can't be undone.`))})`;
  return `<form method="post" action="/admin/quiz/${q.id}/delete" onsubmit="${ask}" class="${small ? 'inline-form' : ''}"><button class="${small ? 'link danger-link' : 'danger'}">Delete${small ? '' : ' quiz'}</button></form>`;
}

const KEYS = ['a', 'b', 'c', 'd'];
const MAX_QUESTIONS = 100;
const opts = (q) => KEYS.map((k, j) => ({ j, text: q[k] || '' })).filter((o) => o.text); // answers that aren't blank
const total = (quiz) => (quiz.questions || []).length;

function questionBlock(q, i, locked) {
  return `
    <fieldset class="card qedit" ${locked ? 'disabled' : ''}>
      <legend>Question <span class="qnum">${i + 1}</span></legend>
      <textarea name="q${i}" rows="2" maxlength="500" placeholder="Question text (leave blank to skip this question)">${esc(q.text)}</textarea>
      ${KEYS.map((k, j) => `
        <div class="answer-edit">
          <label class="radio" title="Mark as correct answer"><input type="radio" name="c${i}" value="${j}" ${q.text && q.correct === j ? 'checked' : ''}> Correct</label>
          <span class="letter">${LETTERS[j]}</span>
          <input name="q${i}${k}" maxlength="300" value="${esc(q[k])}" placeholder="Answer ${LETTERS[j]}${j >= 2 ? ' (optional)' : ''}">
        </div>`).join('')}
    </fieldset>`;
}

function quizForm(quiz, action, locked, note) {
  const have = quiz.questions || [];
  const blank = { text: '', a: '', b: '', c: '', d: '', correct: -1 };
  const slots = locked ? have : [...have, ...Array.from({ length: Math.max(have.length ? 2 : 10 - have.length, 0) }, () => blank)];
  const n = Math.max(total(quiz), 1);
  return `
  <form method="post" action="${action}" class="quiz-form">
    <div class="card">
      <label>Quiz title <input name="title" required maxlength="120" value="${esc(quiz.title || '')}" placeholder="Anti-Money Laundering Annual Training"></label>
      <label>Instructions shown to employees (optional)
        <textarea name="intro" rows="2" maxlength="1000">${esc(quiz.intro || '')}</textarea></label>
      <label>Passing score: number of correct answers needed to pass
        <input type="number" name="pass_score" min="0" max="${MAX_QUESTIONS}" value="${quiz.pass_score ?? 8}"></label>
      <p class="muted">${quiz.questions ? `This quiz has ${total(quiz)} questions, so the most it can be is ${n}.` : 'If this is higher than the number of questions, it\'s lowered to match.'}</p>
    </div>
    ${note || ''}
    <p class="muted">Blank questions are skipped. Each question needs at least two answers (C and D are optional) and a correct answer marked.</p>
    <div id="qlist">${slots.map((q, i) => questionBlock(q, i, locked)).join('')}</div>
    ${locked ? '' : `<button type="button" class="ghost" id="addq">+ Add another question</button>
    <template id="qtpl">${questionBlock(blank, '__I__', false)}</template>`}
    <button>Save quiz</button>
  </form>
  <script>
    (function () {
      const add = document.getElementById('addq'); if (!add) return;
      add.addEventListener('click', () => {
        const list = document.getElementById('qlist');
        const i = list.querySelectorAll('.qedit').length;
        if (i >= ${MAX_QUESTIONS}) return;
        const html = document.getElementById('qtpl').innerHTML.replace(/__I__/g, i);
        list.insertAdjacentHTML('beforeend', html);
        list.lastElementChild.querySelector('.qnum').textContent = i + 1;
        list.lastElementChild.querySelector('textarea').focus();
      });
    })();
  </script>`;
}

/* ---------------- import / export quizzes as a file ---------------- */
// File format: { "quizzes": [ { "title", "intro", "pass_score", "questions": [ { "text", "answers": [2-4 strings], "correct": index } ] } ] }
function quizFromFile(q, n) {
  const where = `Quiz ${n}${q && q.title ? ` ("${String(q.title).slice(0, 60)}")` : ''}`;
  if (!q || typeof q.title !== 'string' || !q.title.trim()) return { error: `${where} has no title.` };
  if (!Array.isArray(q.questions) || !q.questions.length) return { error: `${where} has no questions.` };
  if (q.questions.length > MAX_QUESTIONS) return { error: `${where} has more than ${MAX_QUESTIONS} questions.` };
  const questions = [];
  for (const [i, x] of q.questions.entries()) {
    const answers = Array.isArray(x && x.answers) ? x.answers.map((a) => String(a ?? '').trim()).filter(Boolean) : [];
    const text = String((x && x.text) || '').trim();
    if (!text) return { error: `${where}, question ${i + 1} has no text.` };
    if (answers.length < 2 || answers.length > 4) return { error: `${where}, question ${i + 1} needs 2 to 4 answers.` };
    const correct = Number(x.correct);
    if (!Number.isInteger(correct) || correct < 0 || correct >= answers.length) return { error: `${where}, question ${i + 1} has no valid correct answer.` };
    const out = { text: text.slice(0, 500), correct };
    KEYS.forEach((k, j) => { out[k] = (answers[j] || '').slice(0, 300); });
    questions.push(out);
  }
  return { quiz: {
    title: q.title.trim().slice(0, 120), intro: String(q.intro || '').trim().slice(0, 1000),
    pass_score: passScore(q.pass_score ?? Math.ceil(questions.length * 0.8), questions.length),
    sms_message: String(q.sms_message || DEFAULT_MSG).slice(0, 300), questions,
  } };
}

app.get('/admin/quiz/import', (req, res) => {
  res.send(layout('Import quizzes', `
    <h1>Import quizzes</h1>
    <div class="card">
      <p>Pick a quiz file (<code>.json</code>), or paste its contents below. A file can hold one quiz or several. Quizzes with the same name as one you already have are skipped, so importing the same file twice is safe.</p>
      <form method="post" action="/admin/quiz/import" id="impq">
        <input type="file" accept=".json,application/json,.txt" id="qfile">
        <label>…or paste here <textarea name="data" id="qtext" rows="8" required></textarea></label>
        <button>Import</button>
      </form>
    </div>
    <script>
      document.getElementById('qfile').addEventListener('change', (e) => {
        const f = e.target.files[0]; if (f) f.text().then((t) => { document.getElementById('qtext').value = t; });
      });
    </script>`, { admin: true }));
});

app.post('/admin/quiz/import', h(async (req, res) => {
  let data;
  try { data = JSON.parse(String(req.body.data || '')); } catch { return formError(res, 'That file isn\'t a quiz file the app can read. Make sure you picked the .json quiz file.'); }
  const list = Array.isArray(data) ? data : Array.isArray(data && data.quizzes) ? data.quizzes : [data];
  const parsed = [];
  for (const [i, q] of list.entries()) {
    const r = quizFromFile(q, i + 1);
    if (r.error) return formError(res, `${r.error} Nothing was imported.`);
    parsed.push(r.quiz);
  }
  const existing = new Set((await store.listQuizzes()).map((q) => q.title.trim().toLowerCase()));
  const added = [], skipped = [];
  for (const q of parsed) {
    if (existing.has(q.title.toLowerCase())) { skipped.push(q.title); continue; }
    existing.add(q.title.toLowerCase());
    added.push({ id: await store.createQuiz(q), q });
  }
  res.send(layout('Imported', `<div class="card narrow"><h1>Import done</h1>
    ${added.length ? `<p>Added ${added.length} quiz${added.length === 1 ? '' : 'zes'}:</p><ul>${added.map(({ id, q }) => `<li><a href="/admin/quiz/${id}">${esc(q.title)}</a> (${q.questions.length} questions, pass with ${q.pass_score})</li>`).join('')}</ul>` : ''}
    ${skipped.length ? `<p class="muted">Skipped because a quiz with that name already exists: ${skipped.map(esc).join(', ')}</p>` : ''}
    <p><a href="/admin">← Back to quizzes</a></p></div>`, { admin: true }));
}));

app.get('/admin/quiz/:id/quiz.json', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  const out = { quizzes: [{
    title: quiz.title, intro: quiz.intro, pass_score: quiz.pass_score, sms_message: quiz.sms_message,
    questions: quiz.questions.map((q) => ({ text: q.text, answers: opts(q).map((o) => o.text), correct: q.correct })),
  }] };
  const name = quiz.title.replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-') || 'quiz';
  res.set('Content-Disposition', `attachment; filename="${name}.json"`);
  res.json(out);
}));

app.get('/admin/quiz/new', h(async (req, res) => {
  const quizzes = await store.listQuizzes();
  const from = req.query.from ? await store.getQuiz(req.query.from) : null;
  const start = from ? { ...from, title: `${from.title} (copy)`.slice(0, 120) } : {};
  res.send(layout('New quiz', `<h1>New quiz</h1>
    <div class="start-grid">
      <div class="card start ${from ? '' : 'on'}" id="typeit">
        <h2>✏️ Type it in</h2>
        <p class="muted">Fill in the questions below.</p>
        ${from ? '<a class="btn ghost" href="/admin/quiz/new">Start blank</a>' : ''}
      </div>
      <div class="card start" id="fromfile">
        <h2>📄 Upload a quiz file</h2>
        <p class="muted">A PDF, Word file (.docx) or photo of a paper quiz. The title, questions and choices are filled in below for you to check.</p>
        <label class="btn filebtn">Choose a file…
          <input type="file" id="quizfile" accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,image/*"
            onchange="var s=document.getElementById('filestatus');s.hidden=false;s.className='working';s.textContent='Reading your file…';">
        </label>
      </div>
      <div class="card start ${from ? 'on' : ''}" id="fromquiz">
        <h2>📋 Start from an existing quiz</h2>
        <p class="muted">Copies its questions and answers into a new quiz you can change. The original isn't touched.</p>
        <form method="get" action="/admin/quiz/new" class="inline">
          <select name="from" required aria-label="Existing quiz">
            <option value="">Pick a quiz…</option>
            ${quizzes.map((q) => `<option value="${q.id}" ${from && from.id === q.id ? 'selected' : ''}>${esc(q.title)}</option>`).join('')}
          </select>
          <button class="ghost">Use this quiz</button>
        </form>
      </div>
    </div>
    <p id="filestatus" hidden></p>
    ${from ? `<p class="okbox">Copied <b>${esc(from.title)}</b> (${total(from)} questions). Change anything you like, then save.</p>` : ''}
    ${quizForm(start, '/admin/quiz', false)}
    <script src="/quiz-from-file.js"></script>
    <script>
      // If the file reader script didn't load, say so instead of doing nothing.
      document.getElementById('quizfile').addEventListener('change', function () {
        if (window.QuizFromFile) return;
        var s = document.getElementById('filestatus');
        s.hidden = false; s.className = 'err';
        s.textContent = 'The file reader didn\\'t load, so the file can\\'t be read. Make sure public/quiz-from-file.js is uploaded to GitHub, then refresh this page.';
      });
    </script>`, { admin: true }));
}));

// Reads the questions from the form. Blank questions are skipped; blank answers are dropped and the rest re-lettered.
// Returns { questions } or { error }.
function readQuestions(body) {
  const out = [];
  for (let i = 0; i < MAX_QUESTIONS * 2; i++) {
    if (!(`q${i}` in body)) continue;
    const text = String(body[`q${i}`] || '').trim();
    const answers = KEYS.map((k, j) => ({ j, text: String(body[`q${i}${k}`] || '').trim() }));
    const filled = answers.filter((a) => a.text);
    if (!text) {
      if (filled.length) return { error: `Question ${i + 1} has answers but no question text. Add the question, or clear its answers to skip it.` };
      continue;
    }
    if (filled.length < 2) return { error: `Question ${i + 1} needs at least two answers.` };
    const chosen = Number(body[`c${i}`]);
    const correct = filled.findIndex((a) => a.j === chosen);
    if (correct < 0) return { error: `Question ${i + 1} needs a correct answer marked (next to an answer that isn't blank).` };
    const q = { text, correct };
    KEYS.forEach((k, j) => { q[k] = filled[j] ? filled[j].text : ''; });
    out.push(q);
  }
  if (!out.length) return { error: 'Add at least one question.' };
  if (out.length > MAX_QUESTIONS) return { error: `A quiz can have at most ${MAX_QUESTIONS} questions.` };
  return { questions: out };
}
const passScore = (v, n) => Math.min(n, Math.max(0, parseInt(v, 10) || 0));
const formError = (res, msg) => res.status(400).send(layout('Error', `<div class="card narrow"><p class="err">${esc(msg)}</p><p><a href="javascript:history.back()">← Go back</a> to fix it. Your entries are still there.</p></div>`, { admin: true }));

app.post('/admin/quiz', h(async (req, res) => {
  const { questions, error } = readQuestions(req.body);
  if (!req.body.title) return formError(res, 'Add a quiz title.');
  if (error) return formError(res, error);
  const id = await store.createQuiz({ title: req.body.title.trim().slice(0, 120), intro: (req.body.intro || '').trim(), pass_score: passScore(req.body.pass_score, questions.length), sms_message: DEFAULT_MSG, questions });
  res.redirect(`/admin/quiz/${id}`);
}));

const hasSubmissions = async (id) => (await store.quizCounts(id)).done > 0;

app.get('/admin/quiz/:id/edit', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  const done = (await store.quizCounts(quiz.id)).done;
  const note = done ? `<div class="warn"><b>${done} ${done === 1 ? 'person has' : 'people have'} already taken this quiz.</b> You can still change anything.
    If you change the questions or answers, saving creates a <b>new version</b> of the quiz with your changes, ready to send. This version and its results stay exactly as they are, so earlier results are still graded against the questions those people answered.
    Changing only the title, instructions or passing score updates this quiz in place.</div>` : '';
  res.send(layout('Edit quiz', `<h1>Edit quiz</h1>${quizForm(quiz, `/admin/quiz/${quiz.id}/edit`, false, note)}`, { admin: true }));
}));

// "Title (v2)", "Title (v3)", … based on the quizzes that already exist.
async function nextVersionTitle(title) {
  const base = title.replace(/\s*\(v\d+\)$/i, '').trim();
  const re = new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:\\s*\\(v(\\d+)\\))?$', 'i');
  let max = 1;
  for (const q of await store.listQuizzes()) { const m = q.title.match(re); if (m) max = Math.max(max, Number(m[1] || 1)); }
  return `${base} (v${max + 1})`.slice(0, 120);
}
const sameQuestions = (a, b) => JSON.stringify((a || []).map((q) => [q.text, q.a, q.b, q.c, q.d, q.correct])) === JSON.stringify((b || []).map((q) => [q.text, q.a, q.b, q.c, q.d, q.correct]));

app.post('/admin/quiz/:id/edit', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz || !req.body.title) return res.sendStatus(400);
  const { questions, error } = readQuestions(req.body);
  if (error) return formError(res, error);
  const data = { title: req.body.title.trim().slice(0, 120), intro: (req.body.intro || '').trim(), pass_score: passScore(req.body.pass_score, questions.length) };
  if ((await hasSubmissions(quiz.id)) && !sameQuestions(quiz.questions, questions)) {
    // People already answered the old questions: keep that quiz as it is and save the changes as a new version.
    const title = data.title === quiz.title ? await nextVersionTitle(quiz.title) : data.title;
    const id = await store.createQuiz({ ...data, title, sms_message: quiz.sms_message, questions });
    return res.redirect(`/admin/quiz/${id}?msg=newversion&from=${quiz.id}`);
  }
  data.questions = questions;
  await store.updateQuiz(quiz.id, data);
  res.redirect(`/admin/quiz/${quiz.id}?msg=saved`);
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
    filter === 'done' ? r.completed : filter === 'passed' ? r.completed && r.score >= quiz.pass_score : filter === 'failedq' ? r.completed && r.score < quiz.pass_score : filter === 'notdone' ? !r.completed : filter === 'notsent' ? !r.completed && !r.sent_at : filter === 'failed' ? r.send_status === 'failed' : true);
  const done = rows.filter((r) => r.completed);
  const passed = done.filter((r) => r.score >= quiz.pass_score).length;
  const avg = done.length ? (done.reduce((s, r) => s + r.score, 0) / done.length).toFixed(1) : '–';
  const linked = new Set(rows.map((r) => r.phone));
  const notYet = emps.filter((e) => !linked.has(e.phone));
  const missing = notYet.length;
  const groups = [...notYet.reduce((m, e) => (e.group_name ? m.set(e.group_name, (m.get(e.group_name) || 0) + 1) : m), new Map())].sort();
  const unsent = rows.filter((r) => !r.completed && !r.sent_at).length;
  const remindable = rows.filter((r) => !r.completed && r.sent_at).length;
  const failed = rows.filter((r) => r.send_status === 'failed').length;
  const N = total(quiz);
  const perQ = (quiz.questions || []).map((q, i) => ({
    q, counts: KEYS.map((_, j) => done.filter((r) => r.answers[i] === j).length),
    pct: done.length ? Math.round((100 * done.filter((r) => r.answers[i] === q.correct).length) / done.length) : null,
  }));
  // The questions a person got wrong, with what they picked.
  const misses = (r) => (quiz.questions || []).map((q, i) => ({ q, i, a: r.answers[i] })).filter((m) => m.a !== m.q.correct);
  const missList = (r) => {
    const m = misses(r);
    if (!m.length) return '<span class="muted">None</span>';
    return `<details><summary>${m.length} wrong</summary><ul class="misses">${m.map(({ q, i, a }) =>
      `<li><b>Q${i + 1}.</b> ${esc(q.text)}<br><span class="bad">Picked ${LETTERS[a]}: ${esc(q[KEYS[a]])}</span><br><span class="ok">Correct ${LETTERS[q.correct]}: ${esc(q[KEYS[q.correct]])}</span></li>`).join('')}</ul></details>`;
  };

  const status = (r) => r.completed
    ? `<span class="pill ${r.score >= quiz.pass_score ? 'ok' : 'bad'}">${r.score}/${N} ${r.score >= quiz.pass_score ? 'Passed' : 'Failed'}</span>`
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
      <span><a class="btn ghost" href="#again">Send again as a new round</a>
      <a class="btn ghost" href="/admin/quiz/${quiz.id}/edit">Edit quiz</a>
      <a class="btn ghost" href="/admin/quiz/${quiz.id}/quiz.json" title="Save the questions as a file you can import again later">Save as file</a>
      <a class="btn ghost" href="/q/preview/${quiz.id}" target="_blank">Preview</a>
      ${deleteForm(quiz, done.length, true)}</span></div>
    ${req.query.msg === 'newversion' ? `<p class="okbox">Saved as a new version because people had already taken the earlier one. The <a href="/admin/quiz/${esc(req.query.from || '')}">earlier version</a> keeps its results. This version is ready to send.</p>` : ''}
    ${req.query.msg === 'saved' ? '<p class="okbox">Changes saved.</p>' : ''}
    ${req.query.msg === 'retake' ? `<p class="okbox">Retake created with the answer choices shuffled. ${smsEnabled ? 'Texts are on their way.' : 'Tap <b>Text</b> next to each name below to send it.'}</p>` : ''}

    <div class="stats">
      <div><b>${rows.filter((r) => r.sent_at).length}</b>texted</div>
      <div><b>${done.length}</b>completed</div>
      <div><b>${passed}</b>passed (${quiz.pass_score} of ${N}+)</div>
      <div><b>${avg}</b>average score (of ${N})</div>
    </div>

    <div class="card">
      <h2>Send</h2>
      <form method="post" action="/admin/quiz/${quiz.id}/message">
        <label>Text message (<code>{link}</code> becomes each person's own link, <code>{first}</code> their first name)
          <textarea name="message" rows="2" maxlength="300">${esc(quiz.sms_message || DEFAULT_MSG)}</textarea></label>
        <button class="ghost">Save message</button>
      </form>
      ${missing ? `
        <form method="post" action="/admin/quiz/${quiz.id}/links" class="who" id="whoform">
          <p><b>${smsEnabled ? 'Who should get it?' : 'Who should get a link?'}</b> <span class="muted">${missing} employee${missing === 1 ? ' hasn\'t' : 's haven\'t'} been given this quiz yet.</span></p>
          <label class="radio"><input type="radio" name="who" value="all" checked> Everyone not given it yet (${missing})</label>
          ${groups.length ? `<label class="radio"><input type="radio" name="who" value="group"> A group:&nbsp;
            <select name="group">${groups.map(([g, n]) => `<option value="${esc(g)}">${esc(g)} (${n})</option>`).join('')}</select></label>` : ''}
          <label class="radio"><input type="radio" name="who" value="pick"> Pick people</label>
          <div id="pickbox" hidden>
            <input type="search" class="search" data-search="picklist" placeholder="Search by name, phone or group">
            <p class="muted"><button type="button" class="link" data-pick="all">Select all shown</button> · <button type="button" class="link" data-pick="none">Clear</button> · <span id="pickcount">0</span> selected</p>
            <div class="picklist-wrap"><table id="picklist">${notYet.map((e) => `<tr data-s="${esc((e.name + ' ' + e.phone.replace(/\D/g, '') + ' ' + (e.group_name || '')).toLowerCase())}">
              <td><label class="radio"><input type="checkbox" name="phones" value="${esc(e.phone)}"> ${esc(e.name)}</label></td><td>${esc(fmtPhone(e.phone))}</td><td class="muted">${esc(e.group_name || '')}</td></tr>`).join('')}</table></div>
          </div>
          <button>${smsEnabled ? 'Text the quiz to them' : 'Create their quiz links'}</button>
        </form>` : rows.length ? '<p class="muted">Everyone on the employee list has been given this quiz. To send it again to the same people, use <b>Send again as a new round</b> below.</p>' : '<p>No employees yet. <a href="/admin/employees">Add employees</a> first.</p>'}
      ${smsEnabled ? `
        ${unsent ? `<form method="post" action="/admin/quiz/${quiz.id}/send?which=unsent" onsubmit="return confirm('Text ${unsent} people now?')"><button>Text ${unsent} not sent yet</button></form>` : ''}
        ${remindable ? `<form method="post" action="/admin/quiz/${quiz.id}/send?which=remind" onsubmit="return confirm('Send a reminder to ${remindable} people who haven\\'t finished?')"><button class="ghost">Remind ${remindable} who haven't finished</button></form>` : ''}
        ${failed ? `<form method="post" action="/admin/quiz/${quiz.id}/send?which=failed"><button class="ghost">Retry ${failed} failed</button></form>` : ''}`
      : `<p class="muted">To text from your own phone: open this page on your phone and tap <b>Text</b> next to a name. Your Messages app opens with the number and message filled in. Or tap <b>Copy link</b> and paste it anywhere. Either one marks the person as texted.</p>`}
    </div>

    <div class="row"><h2>People</h2><a class="btn ghost" href="/admin/quiz/${quiz.id}/export.csv">Download CSV</a></div>
    <p class="filters">Show:
      ${[['all', 'All'], ['done', 'Completed'], ['passed', `Passed (${passed})`], ['failedq', `Failed (${done.length - passed})`], ['notdone', 'Not completed'], ['notsent', 'Not texted yet'], ...(smsEnabled ? [['failed', 'Text failed']] : [])].map(([k, l]) =>
        `<a href="?show=${k}" class="${filter === k ? 'on' : ''}">${l}</a>`).join('')}</p>
    <input type="search" class="search" data-search="people" placeholder="Search by name or phone number" aria-label="Search people">
    <table class="results" id="people">
      <tr><th>Name</th><th>Phone</th><th>Status</th><th>Wrong answers</th><th>Completed</th><th></th></tr>
      ${shown.map((r) => `<tr id="r-${r.id}" data-s="${esc((r.name + ' ' + r.phone.replace(/\D/g, '')).toLowerCase())}">
        <td>${r.completed ? `<a href="/admin/result/${r.id}" title="See ${esc(r.name)}'s answers">${esc(r.name)}</a>` : esc(r.name)}</td><td>${esc(fmtPhone(r.phone))}</td><td class="st">${status(r)}</td>
        <td>${r.completed ? missList(r) : ''}</td><td>${fmtTime(r.completed_at)}</td>
        <td>${actions(r)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">Nobody here yet.</td></tr>'}
    </table>
    <p class="muted none" hidden>No one matches that search.</p>

    <h2>How each question went</h2>
    <p class="muted">${done.length ? `Each question as employees saw it. The correct answer is green. Wrong answers people picked are red, with how many picked them.` : 'Shows here once people finish the quiz.'}</p>
    <div class="qreview">
    ${perQ.map(({ q, pct, counts }, i) => `<div class="card qr ${pct !== null && pct < 70 ? 'low' : ''}">
      <div class="qtext"><span class="qn">${i + 1}</span><span>${esc(q.text)}</span>${pct === null ? '' : `<span class="pct ${pct < 70 ? 'bad' : 'ok'}">${pct}% correct</span>`}</div>
      ${opts(q).map((o) => {
        const n = counts[o.j], right = o.j === q.correct, w = done.length ? Math.round((100 * n) / done.length) : 0;
        return `<div class="qopt ${right ? 'right' : n ? 'missed' : ''}"><span class="L">${LETTERS[o.j]}</span><span class="t">${esc(o.text)}${right ? ' <b>✓ Correct</b>' : ''}</span>
          ${done.length ? `<span class="n">${n} ${n === 1 ? 'person' : 'people'}</span><span class="bar" style="width:${w}%"></span>` : ''}</div>`;
      }).join('')}
    </div>`).join('')}
    </div>

    ${done.length - passed ? `<div class="card" id="retake">
      <h2>Retake for people who failed</h2>
      <p class="muted">Sends the people who failed a new round of this quiz: same questions and correct answers, but the answer choices are shuffled so the right answer is in a different spot (for example A becomes D). This quiz and their first results stay as they are.</p>
      <form method="post" action="/admin/quiz/${quiz.id}/retake" id="retakeform">
        <label class="radio"><input type="radio" name="who" value="all" checked> Everyone who failed (${done.length - passed})</label>
        <label class="radio"><input type="radio" name="who" value="pick"> Pick people</label>
        <div id="retakebox" hidden>
          <input type="search" class="search" data-search="retakelist" placeholder="Search by name or phone">
          <p class="muted"><button type="button" class="link" data-rpick="all">Select all shown</button> · <button type="button" class="link" data-rpick="none">Clear</button> · <span id="retakecount">0</span> selected</p>
          <div class="picklist-wrap"><table id="retakelist">${done.filter((r) => r.score < quiz.pass_score).map((r) => `<tr data-s="${esc((r.name + ' ' + r.phone.replace(/\D/g, '')).toLowerCase())}">
            <td><label class="radio"><input type="checkbox" name="ids" value="${r.id}"> ${esc(r.name)}</label></td><td>${esc(fmtPhone(r.phone))}</td><td><span class="pill bad">${r.score}/${N}</span></td></tr>`).join('')}</table></div>
        </div>
        <label>Title for the retake <input name="title" required maxlength="120" value="${esc(quiz.title.replace(/\s+–\s+Retake.*$/, ''))} – Retake (${new Date().toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: process.env.TIMEZONE || 'America/New_York' })})"></label>
        <button>${smsEnabled ? 'Text them the retake' : 'Create retake links'}</button>
      </form>
    </div>` : ''}

    <div class="card" id="again">
      <h2>Send again as a new round</h2>
      <p class="muted">Makes a fresh copy of this quiz (same questions, passing score and message) with no one sent yet. This quiz and its results stay as they are. Then pick who gets the new round: everyone, a group, or specific people. You can edit the copy's questions before sending.</p>
      <form method="post" action="/admin/quiz/${quiz.id}/copy" class="inline">
        <input name="title" required maxlength="120" value="${esc(quiz.title)} (${new Date().toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: process.env.TIMEZONE || 'America/New_York' })})" aria-label="Title for the new round">
        <button>Make new round</button>
      </form>
    </div>

    <div class="danger-zone">${deleteForm(quiz, done.length)}<span class="muted">Removes this quiz${done.length ? ` and its ${done.length} result${done.length === 1 ? '' : 's'}` : ''} for good.</span></div>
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

app.post('/admin/quiz/:id/copy', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  const title = String(req.body.title || '').trim().slice(0, 120) || `${quiz.title} (copy)`;
  const id = await store.createQuiz({ title, intro: quiz.intro, pass_score: quiz.pass_score, sms_message: quiz.sms_message, questions: quiz.questions });
  res.redirect(`/admin/quiz/${id}`);
}));

// Shuffle each question's choices so the correct answer moves to a different letter when possible.
function shuffleChoices(q) {
  const o = opts(q);
  const order = o.map((x) => x.j);
  for (let tries = 0; tries < 20; tries++) {
    for (let k = order.length - 1; k > 0; k--) { const m = crypto.randomInt(k + 1); [order[k], order[m]] = [order[m], order[k]]; }
    if (order.indexOf(q.correct) !== q.correct || order.length < 2) break;
  }
  const out = { text: q.text, a: '', b: '', c: '', d: '', correct: order.indexOf(q.correct) };
  order.forEach((j, k) => { out[KEYS[k]] = q[KEYS[j]]; });
  return out;
}

app.post('/admin/quiz/:id/retake', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  let failedRows = (await store.listAssignments(quiz.id)).filter((r) => r.completed && r.score < quiz.pass_score);
  if (req.body.who === 'pick') {
    const ids = new Set([].concat(req.body.ids || []));
    failedRows = failedRows.filter((r) => ids.has(r.id));
  }
  if (!failedRows.length) return res.redirect(`/admin/quiz/${quiz.id}#retake`);
  const title = String(req.body.title || '').trim().slice(0, 120) || `${quiz.title} – Retake`;
  const id = await store.createQuiz({ title, intro: quiz.intro, pass_score: quiz.pass_score, sms_message: quiz.sms_message, questions: quiz.questions.map(shuffleChoices) });
  await store.createAssignments(id, failedRows.map((r) => ({ phone: r.phone, name: r.name })), () => token());
  if (smsEnabled) return res.send(continuePage(`/admin/quiz/${id}/send?which=unsent`, 'Starting to send texts…'));
  res.redirect(`/admin/quiz/${id}?msg=retake`);
}));

// Creates personal links for the chosen employees who don't have one for this quiz yet (and texts them if Twilio is on).
app.post('/admin/quiz/:id/links', h(async (req, res) => {
  const quiz = await store.getQuiz(req.params.id);
  if (!quiz) return res.sendStatus(404);
  const [rows, emps] = await Promise.all([store.listAssignments(quiz.id), store.listEmployees()]);
  const have = new Set(rows.map((r) => r.phone));
  let people = emps.filter((e) => !have.has(e.phone));
  if (req.body.who === 'group') people = people.filter((e) => e.group_name === req.body.group);
  if (req.body.who === 'pick') {
    const picked = new Set([].concat(req.body.phones || []));
    people = people.filter((e) => picked.has(e.phone));
  }
  if (!people.length) return res.redirect(`/admin/quiz/${quiz.id}`);
  await store.createAssignments(quiz.id, people, () => token());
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
  const head = ['Name', 'Phone', 'Quiz link', 'Texted at', 'Completed at', `Score (of ${qs.length})`, 'Passed', 'Wrong answers', 'Signed name', 'Signature type', ...qs.map((_, i) => `Q${i + 1}`)];
  const lines = rows.map((r) => {
    const ans = r.answers || [];
    return [r.name, fmtPhone(r.phone), quizLink(req, r.id), fmtTime(r.sent_at), fmtTime(r.completed_at), r.score ?? '', r.completed ? (r.score >= quiz.pass_score ? 'Yes' : 'No') : '', r.completed ? qs.filter((q, i) => ans[i] !== q.correct).length : '',
      r.signed_name || '', r.signature_type || '', ...qs.map((q, i) => (ans[i] === undefined ? '' : LETTERS[ans[i]] + (ans[i] === q.correct ? ' (correct)' : ` (wrong; correct ${LETTERS[q.correct]})`)))];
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
      <p>Score: <b>${r.score}/${total(quiz)}</b> (${r.score >= quiz.pass_score ? 'Passed' : 'Did not pass'}, passing is ${quiz.pass_score})<br>
      Completed: ${fmtTime(r.completed_at)}</p>
    </div>
    ${(() => {
      const missed = quiz.questions.map((q, i) => i).filter((i) => ans[i] !== quiz.questions[i].correct);
      return `<div class="card ${missed.length ? 'missbox' : ''}">
      <h2>${missed.length ? `Missed ${missed.length} of ${total(quiz)}` : 'No questions missed'}</h2>
      ${missed.length ? `<ul class="misses">${missed.map((i) => { const q = quiz.questions[i]; return `<li><a href="#q${i + 1}"><b>Q${i + 1}.</b> ${esc(q.text)}</a><br>
        <span class="bad">Picked ${LETTERS[ans[i]]}: ${esc(q[KEYS[ans[i]]])}</span> · <span class="ok">Correct ${LETTERS[q.correct]}: ${esc(q[KEYS[q.correct]])}</span></li>`; }).join('')}</ul>` : ''}
    </div>`;
    })()}
    <h2>All answers</h2>
    ${quiz.questions.map((q, i) => `<div class="card qr ${ans[i] === q.correct ? '' : 'low'}" id="q${i + 1}">
      <div class="qtext"><span class="qn">${i + 1}</span><span>${esc(q.text)}</span><span class="pct ${ans[i] === q.correct ? 'ok' : 'bad'}">${ans[i] === q.correct ? '✓ Right' : '✗ Missed'}</span></div>
      ${opts(q).map((o) => `<div class="qopt ${o.j === q.correct ? 'right' : o.j === ans[i] ? 'missed' : ''}"><span class="L">${LETTERS[o.j]}</span><span class="t">${esc(o.text)}${o.j === ans[i] ? ' <b>← Their answer</b>' : ''}${o.j === q.correct && o.j !== ans[i] ? ' <b>✓ Correct</b>' : ''}</span></div>`).join('')}
    </div>`).join('')}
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

/* ---------------- employees (name, phone, optional group) ---------------- */
app.get('/admin/employees', h(async (req, res) => {
  const emps = await store.listEmployees();
  const q = req.query;
  const msg = q.added !== undefined
    ? `<p class="okbox">${q.one ? (Number(q.added) ? 'Added.' : Number(q.updated) ? 'That phone number was already on the list, so that person was updated.' : 'No changes: that person is already on the list.')
        : `Added ${Number(q.added)} new, updated ${Number(q.updated)} existing${q.group ? ` in the group <b>${esc(q.group)}</b>` : ''}.`}
      ${Number(q.removed) ? ` Removed ${Number(q.removed)} who weren't on the new list (their past results are kept).` : ''}
      ${Number(q.bad) ? ` ${Number(q.bad)} line${Number(q.bad) === 1 ? ' was' : 's were'} skipped (listed below).` : ''}</p>` : '';
  const bad = q.badlines ? String(q.badlines).split('|').slice(0, 50) : [];
  const groups = [...emps.reduce((m, e) => (e.group_name ? m.set(e.group_name, (m.get(e.group_name) || 0) + 1) : m), new Map())].sort((a, b) => a[0].localeCompare(b[0]));
  const ungrouped = emps.filter((e) => !e.group_name).length;
  res.send(layout('Employees', `
    <h1>Employees <span class="muted">(${emps.length})</span></h1>
    ${msg}${bad.length ? `<div class="warn"><b>Skipped lines</b> (missing name or not a valid US phone number):<ul>${bad.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>` : ''}

    <details class="panel" id="bulk" ${q.open === 'bulk' ? 'open' : ''}>
      <summary class="btn">Bulk upload employees</summary>
      <div class="card">
        <p>Upload an employee list from <b>Excel (.xlsx)</b> or a <b>CSV</b> file. It needs a <b>name</b> column (or "First name" and "Last name") and a <b>phone</b> column. Only name, phone and group are kept; other columns, like addresses, are ignored.</p>
        <p class="muted">People already on the list (same phone number) are updated, not duplicated.</p>
        <form method="post" action="/admin/employees/import" id="imp">
          <input type="file" accept=".csv,.xlsx,.xls,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" id="csvfile">
          <p id="filemsg" class="muted" hidden></p>
          <label>Put everyone in this upload into this group (optional)
            <input name="group_all" id="group_all" maxlength="60" list="grouplist" placeholder="e.g. Tellers, Cage, Night shift">
          </label>
          <p class="muted">Pick an existing group or type a new name. Leave it blank to use a group column from the file, if it has one.</p>
          <label class="radio"><input type="checkbox" name="replace" value="1" id="replace" disabled>
            &nbsp;This is the complete, current list for this group. Remove anyone in the group who isn't on it. (Their past quiz results are kept.)</label>
          <details class="paste"><summary>…or paste rows instead of choosing a file</summary>
            <textarea name="csv" id="csvtext" rows="6" placeholder="name,phone&#10;Jane Smith,(555) 123-4567&#10;John Doe,555-987-6543"></textarea>
          </details>
          <button>Upload list</button>
        </form>
        <p class="muted"><a href="/sample-employees.csv">Download a sample file</a></p>
      </div>
    </details>

    <details class="panel" id="addone" ${q.open === 'addone' ? 'open' : ''}>
      <summary class="btn ghost">Add one employee</summary>
      <div class="card">
        <form method="post" action="/admin/employees/add" class="inline">
          <input name="name" placeholder="Full name" required maxlength="100" autocomplete="off">
          <input name="phone" placeholder="Mobile phone" required maxlength="20" inputmode="tel" autocomplete="off">
          <input name="group" placeholder="Group (optional)" maxlength="60" list="grouplist">
          <button>Add employee</button></form>
        <p class="muted">For a new hire. If the phone number is already on the list, that person's name and group are updated instead.</p>
      </div>
    </details>

    <datalist id="grouplist">${groups.map(([g]) => `<option value="${esc(g)}">`).join('')}</datalist>
    ${groups.length ? `<p class="groups">Groups:
      <button type="button" class="chip" data-filter="">Everyone (${emps.length})</button>
      ${groups.map(([g, n]) => `<button type="button" class="chip" data-filter="${esc(g.toLowerCase())}">${esc(g)} (${n})</button>`).join('')}
      ${ungrouped ? `<span class="muted">· ${ungrouped} with no group</span>` : ''}</p>` : ''}
    <input type="search" class="search" data-search="emps" placeholder="Search by name, phone number or group" aria-label="Search employees">
    <table id="emps"><tr><th>Name</th><th>Phone</th><th>Group <span class="muted">(type to change)</span></th><th></th></tr>
      ${emps.map((e) => `<tr data-s="${esc((e.name + ' ' + e.phone.replace(/\D/g, '') + ' ' + (e.group_name || '')).toLowerCase())}"><td>${esc(e.name)}</td><td>${esc(fmtPhone(e.phone))}</td>
        <td><input class="groupin" data-group-phone="${esc(e.phone)}" value="${esc(e.group_name || '')}" maxlength="60" list="grouplist" aria-label="Group for ${esc(e.name)}"></td><td>
        <form method="post" action="/admin/employees/${encodeURIComponent(e.phone)}/delete" onsubmit="return confirm('Remove ${esc(e.name)} from the employee list? Their past quiz results are kept.')"><button class="link">Remove</button></form></td></tr>`).join('')}
    </table>
    <p class="muted none" hidden>No one matches that search.</p>
    ${emps.length ? `<form method="post" action="/admin/employees/delete-all" onsubmit="return prompt('This removes everyone from the employee list. Past quiz results are kept. Type DELETE to confirm.') === 'DELETE'">
      <button class="danger">Remove all employees</button></form>` : ''}
    <script src="/admin.js"></script>
    <script src="/employees.js"></script>`, { admin: true }));
}));

app.post('/admin/employees/import', h(async (req, res) => {
  const { good, bad } = employeesFromCsv(String(req.body.csv || ''));
  const group = String(req.body.group_all || '').trim().slice(0, 60);
  if (group) good.forEach((e) => { e.group = group; });
  const { added, updated } = await store.upsertEmployees(good);
  let removed = 0;
  // Only remove when a group is named and the upload actually had people in it.
  if (group && req.body.replace === '1' && good.length) removed = await store.removeFromGroupExcept(group, good.map((e) => e.phone));
  const badlines = bad.map((b) => `Line ${b.line}: ${b.text}`.slice(0, 120)).slice(0, 50).join('|');
  res.redirect(`/admin/employees?added=${added}&updated=${updated}&removed=${removed}&group=${encodeURIComponent(group)}&bad=${bad.length}&badlines=${encodeURIComponent(badlines)}`);
}));

app.post('/admin/employees/add', h(async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const name = String(req.body.name || '').trim().slice(0, 100);
  if (!phone || !name) return res.redirect(`/admin/employees?one=1&open=addone&added=0&updated=0&bad=1&badlines=${encodeURIComponent(`${name}, ${req.body.phone}`)}`);
  const { added, updated } = await store.upsertEmployees([{ name, phone, group: String(req.body.group || '').slice(0, 60) }]);
  res.redirect(`/admin/employees?one=1&open=addone&added=${added}&updated=${updated}&bad=0`);
}));

app.post('/admin/employees/:phone/delete', h(async (req, res) => {
  await store.deleteEmployee(req.params.phone);
  res.redirect('/admin/employees');
}));
app.post('/admin/employees/:phone/group', h(async (req, res) => {
  await store.setGroup(req.params.phone, String(req.body.group || '').slice(0, 60));
  res.sendStatus(204);
}));
app.post('/admin/employees/delete-all', h(async (req, res) => {
  await store.deleteAllEmployees();
  res.redirect('/admin/employees');
}));

/* ---------------- employee-facing quiz ---------------- */
function quizPage(quiz, { name, action, preview }) {
  return layout(quiz.title, `
    ${preview ? '<p class="warn">Preview: this is what employees see. Submitting is disabled.</p>' : ''}
    <div class="quiz-hero">
      <h1>${esc(quiz.title)}</h1>
      ${quiz.intro ? `<p>${esc(quiz.intro).replace(/\n/g, '<br>')}</p>` : ''}
      <p>${total(quiz)} questions · then sign to confirm · about ${Math.max(2, Math.round(total(quiz) * 0.6))} minutes</p>
      ${name ? `<span class="who-for">For <b>${esc(name)}</b>. If that isn't you, please stop here.</span>` : ''}
    </div>
    <div class="progress" aria-live="polite"><div class="bar"><span id="progbar"></span></div><small id="progtext">0 of ${total(quiz)} answered</small></div>
    <form method="post" action="${action}" id="quiz">
      ${quiz.questions.map((q, i) => `
      <fieldset class="card q" aria-labelledby="qt${i}">
        <div class="qtext" id="qt${i}"><span class="qn">${i + 1}</span>${esc(q.text)}</div>
        ${opts(q).map(({ j, text }) => `
          <label class="choice"><input type="radio" name="a${i}" value="${j}" required> <span><b>${LETTERS[j]}.</b> ${esc(text)}</span></label>`).join('')}
      </fieldset>`).join('')}

      <fieldset class="card sign-card" aria-labelledby="signh">
        <h2 id="signh">Sign to confirm</h2>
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
  return layout('Quiz complete', `<div class="card narrow done-card">
    <div class="big">${pass ? '✅' : '📝'}</div>
    <h1>${justNow ? 'Thank you!' : 'Already completed'}</h1>
    <p>${justNow ? 'Your quiz has been submitted and signed.' : `You completed this quiz on ${fmtTime(a.completed_at)}.`}</p>
    <div class="score">${a.score} / ${total(quiz)}</div>
    <p>${pass ? 'You passed.' : `A passing score is ${quiz.pass_score}. Your manager may ask you to retake it.`}</p>
    <p class="muted">${esc(quiz.title)} · You can close this page.</p></div>`);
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
  if (answers.some((x, i) => !opts(quiz.questions[i]).some((o) => o.j === x)) || !signedName || !sigOk || b.attest !== '1') {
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
