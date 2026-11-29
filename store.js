// All data lives in Postgres (Supabase). Tables are created automatically on first use,
// in their own "amlquiz" schema with row-level security on, so Supabase's public API
// can't read them. Only this app (using the database connection string) can.
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
const local = !url || /localhost|127\.0\.0\.1/.test(url);
const pool = new Pool({
  connectionString: url || 'postgres://postgres@127.0.0.1:5433/postgres',
  ssl: local ? false : { rejectUnauthorized: false },
  max: 3,
});

const SCHEMA = `
CREATE SCHEMA IF NOT EXISTS amlquiz;
CREATE TABLE IF NOT EXISTS amlquiz.quizzes (
  id bigserial PRIMARY KEY,
  title text NOT NULL,
  intro text NOT NULL DEFAULT '',
  pass_score int NOT NULL DEFAULT 8,
  sms_message text,
  questions jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Only name and phone number are stored for employees.
CREATE TABLE IF NOT EXISTS amlquiz.employees (
  phone text PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- One personal link (token) per employee per quiz.
CREATE TABLE IF NOT EXISTS amlquiz.assignments (
  id text PRIMARY KEY,
  quiz_id bigint NOT NULL REFERENCES amlquiz.quizzes(id) ON DELETE CASCADE,
  phone text NOT NULL REFERENCES amlquiz.employees(phone) ON DELETE CASCADE,
  name text NOT NULL,
  send_status text NOT NULL DEFAULT 'not-sent',
  send_error text,
  message_sid text,
  texts int NOT NULL DEFAULT 0,
  sent_at timestamptz,
  opened_at timestamptz,
  completed boolean NOT NULL DEFAULT false,
  completed_at timestamptz,
  score int,
  answers jsonb,
  signed_name text,
  signature_type text,
  signature_data text,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (quiz_id, phone)
);
CREATE INDEX IF NOT EXISTS assignments_quiz ON amlquiz.assignments (quiz_id);
-- Added later (safe to run on existing data): optional group per employee,
-- and past results are kept when someone is removed from the employee list.
ALTER TABLE amlquiz.employees ADD COLUMN IF NOT EXISTS group_name text;
ALTER TABLE amlquiz.assignments DROP CONSTRAINT IF EXISTS assignments_phone_fkey;
-- Update 7: saved (master) quizzes vs sent quizzes, and employees in several groups.
ALTER TABLE amlquiz.quizzes ADD COLUMN IF NOT EXISTS kind text;
ALTER TABLE amlquiz.quizzes ADD COLUMN IF NOT EXISTS source_id bigint REFERENCES amlquiz.quizzes(id) ON DELETE SET NULL;
ALTER TABLE amlquiz.quizzes ADD COLUMN IF NOT EXISTS label text;
-- Update 8: one shared link per sent quiz (employees enter their phone number to get their own quiz).
ALTER TABLE amlquiz.quizzes ADD COLUMN IF NOT EXISTS share_token text;
CREATE UNIQUE INDEX IF NOT EXISTS quizzes_share_token ON amlquiz.quizzes (share_token);
CREATE TABLE IF NOT EXISTS amlquiz.groups (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS groups_name_lower ON amlquiz.groups (lower(name));
CREATE TABLE IF NOT EXISTS amlquiz.employee_groups (
  phone text NOT NULL REFERENCES amlquiz.employees(phone) ON DELETE CASCADE ON UPDATE CASCADE,
  group_id bigint NOT NULL REFERENCES amlquiz.groups(id) ON DELETE CASCADE,
  PRIMARY KEY (phone, group_id)
);
-- Move the old single group per employee into the new groups tables (runs once; the old column is then cleared).
INSERT INTO amlquiz.groups (name) SELECT DISTINCT ON (lower(group_name)) group_name FROM amlquiz.employees WHERE group_name IS NOT NULL ON CONFLICT DO NOTHING;
INSERT INTO amlquiz.employee_groups (phone, group_id) SELECT e.phone, g.id FROM amlquiz.employees e JOIN amlquiz.groups g ON lower(g.name) = lower(e.group_name) ON CONFLICT DO NOTHING;
UPDATE amlquiz.employees SET group_name = NULL WHERE group_name IS NOT NULL;
ALTER TABLE amlquiz.groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE amlquiz.employee_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE amlquiz.quizzes ENABLE ROW LEVEL SECURITY;
ALTER TABLE amlquiz.employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE amlquiz.assignments ENABLE ROW LEVEL SECURITY;
`;

// Quizzes from before update 7 have no kind yet. Ones with links become "sent" (they show on Results);
// the rest become "saved" quizzes. Each sent one is matched to a saved quiz with the same questions,
// or a saved copy is made, so every quiz can still be edited and sent again from Admin.
const sameTexts = (a, b) => JSON.stringify(a.map((x) => x.text).sort()) === JSON.stringify(b.map((x) => x.text).sort());
const cleanTitle = (t) => t.replace(/\s+[–-]\s+Retake\b.*$/i, '').replace(/\s*\((copy|v\d+|[A-Z][a-z]+ \d{4})\)\s*$/g, '').trim() || t;
async function migrateQuizzes() {
  const changed = (await pool.query(`UPDATE amlquiz.quizzes q SET kind = CASE WHEN EXISTS (SELECT 1 FROM amlquiz.assignments a WHERE a.quiz_id = q.id) THEN 'sent' ELSE 'saved' END
    WHERE kind IS NULL RETURNING id, kind`)).rows;
  const sentIds = changed.filter((r) => r.kind === 'sent').map((r) => r.id);
  if (!sentIds.length) return;
  const sent = (await pool.query('SELECT * FROM amlquiz.quizzes WHERE id = ANY($1) ORDER BY created_at', [sentIds])).rows;
  const saved = (await pool.query(`SELECT * FROM amlquiz.quizzes WHERE kind = 'saved' ORDER BY created_at`)).rows;
  for (const s of sent) {
    let m = saved.find((x) => sameTexts(x.questions, s.questions));
    if (!m) {
      m = (await pool.query(`INSERT INTO amlquiz.quizzes (title, intro, pass_score, sms_message, questions, kind, created_at) VALUES ($1,$2,$3,$4,$5,'saved',$6) RETURNING *`,
        [saved.some((x) => x.title.toLowerCase() === cleanTitle(s.title).toLowerCase()) ? s.title : cleanTitle(s.title), s.intro, s.pass_score, s.sms_message, JSON.stringify(s.questions), s.created_at])).rows[0];
      saved.push(m);
    }
    await pool.query(`UPDATE amlquiz.quizzes SET source_id = $2, label = COALESCE(label, CASE WHEN title ~* 'retake' THEN 'Retake' END) WHERE id = $1`, [s.id, m.id]);
  }
}

let ready;
async function q(sql, params) {
  ready ||= pool.query(SCHEMA).then(migrateQuizzes).catch((e) => { ready = null; throw e; });
  await ready;
  return (await pool.query(sql, params)).rows;
}
const one = async (sql, params) => (await q(sql, params))[0] || null;
const str = (r) => r && { ...r, id: String(r.id), quiz_id: r.quiz_id === undefined ? undefined : String(r.quiz_id) };

module.exports = {
  /* quizzes */
  // kind: 'saved' (master quizzes under Admin) or 'sent' (copies that collect results). Includes link counts.
  async listQuizzes(kind) {
    return (await q(`SELECT q.id, q.title, q.pass_score, q.created_at, q.kind, q.source_id, q.label, jsonb_array_length(q.questions)::int AS n,
        count(a.id)::int AS assigned, count(a.id) FILTER (WHERE a.completed)::int AS done,
        count(a.id) FILTER (WHERE a.completed AND a.score >= q.pass_score)::int AS passed,
        (SELECT count(*)::int FROM amlquiz.quizzes s WHERE s.source_id = q.id) AS times_sent
      FROM amlquiz.quizzes q LEFT JOIN amlquiz.assignments a ON a.quiz_id = q.id
      WHERE ($1::text IS NULL OR q.kind = $1) GROUP BY q.id ORDER BY q.created_at DESC`, [kind || null]))
      .map((r) => ({ ...str(r), source_id: r.source_id && String(r.source_id) }));
  },
  async getQuiz(id) {
    if (!/^\d+$/.test(String(id))) return null;
    const r = str(await one('SELECT * FROM amlquiz.quizzes WHERE id = $1', [id]));
    if (r && r.source_id) r.source_id = String(r.source_id);
    return r;
  },
  async createQuiz(d) {
    const r = await one('INSERT INTO amlquiz.quizzes (title, intro, pass_score, sms_message, questions, kind, source_id, label) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [d.title, d.intro, d.pass_score, d.sms_message, JSON.stringify(d.questions), d.kind || 'saved', d.source_id || null, d.label || null]);
    return String(r.id);
  },
  async updateQuiz(id, d) {
    const cols = Object.keys(d);
    const vals = cols.map((c) => (c === 'questions' ? JSON.stringify(d[c]) : d[c]));
    await q(`UPDATE amlquiz.quizzes SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...vals]);
  },
  // The quiz's shared-link code, created the first time it's needed.
  async shareToken(id, makeToken) {
    await q('UPDATE amlquiz.quizzes SET share_token = $2 WHERE id = $1 AND share_token IS NULL', [id, makeToken()]);
    return (await one('SELECT share_token FROM amlquiz.quizzes WHERE id = $1', [id])).share_token;
  },
  async getQuizByShare(tok) {
    return str(await one("SELECT * FROM amlquiz.quizzes WHERE share_token = $1 AND kind = 'sent'", [String(tok)]));
  },
  async getAssignmentByPhone(quizId, phone) {
    return str(await one('SELECT * FROM amlquiz.assignments WHERE quiz_id = $1 AND phone = $2', [quizId, phone]));
  },
  // Marks people as texted from your own phone (skips anyone already marked).
  async markManualSent(quizId, tokens) {
    await q(`UPDATE amlquiz.assignments SET send_status = 'manual', sent_at = now(), texts = texts + 1
      WHERE quiz_id = $1 AND id = ANY($2::text[]) AND NOT completed AND sent_at IS NULL`, [quizId, tokens]);
  },
  async deleteQuiz(id) {
    await q('DELETE FROM amlquiz.quizzes WHERE id = $1', [id]);
  },
  async quizCounts(id) {
    const r = await one('SELECT count(*)::int AS assigned, count(*) FILTER (WHERE completed)::int AS done FROM amlquiz.assignments WHERE quiz_id = $1', [id]);
    return r;
  },

  /* employees */
  // Each employee comes with groups: [{ id, name }].
  async listEmployees() {
    return q(`SELECT e.phone, e.name, e.created_at,
        COALESCE(json_agg(json_build_object('id', g.id::text, 'name', g.name) ORDER BY lower(g.name)) FILTER (WHERE g.id IS NOT NULL), '[]') AS groups
      FROM amlquiz.employees e LEFT JOIN amlquiz.employee_groups eg ON eg.phone = e.phone LEFT JOIN amlquiz.groups g ON g.id = eg.group_id
      GROUP BY e.phone ORDER BY lower(e.name)`);
  },
  async getEmployee(phone) {
    return (await this.listEmployees()).find((e) => e.phone === phone) || null;
  },

  /* groups */
  async listGroups() {
    return (await q(`SELECT g.id::text AS id, g.name, count(eg.phone)::int AS n FROM amlquiz.groups g
      LEFT JOIN amlquiz.employee_groups eg ON eg.group_id = g.id GROUP BY g.id ORDER BY lower(g.name)`));
  },
  async getGroup(id) {
    if (!/^\d+$/.test(String(id))) return null;
    return one('SELECT id::text AS id, name FROM amlquiz.groups WHERE id = $1', [id]);
  },
  // Returns the group's id, creating it if no group has that name (any capitalization).
  async ensureGroup(name) {
    name = String(name || '').trim().slice(0, 60);
    if (!name) return null;
    await q('INSERT INTO amlquiz.groups (name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
    return (await one('SELECT id::text AS id FROM amlquiz.groups WHERE lower(name) = lower($1)', [name])).id;
  },
  // Returns false if another group already has that name.
  async renameGroup(id, name) {
    const clash = await one('SELECT 1 FROM amlquiz.groups WHERE lower(name) = lower($1) AND id <> $2', [name, id]);
    if (clash) return false;
    await q('UPDATE amlquiz.groups SET name = $2 WHERE id = $1', [id, name]);
    return true;
  },
  async deleteGroup(id) {
    await q('DELETE FROM amlquiz.groups WHERE id = $1', [id]);
  },
  async addToGroup(groupId, phones) {
    if (!groupId || !phones.length) return 0;
    return (await q(`INSERT INTO amlquiz.employee_groups (phone, group_id) SELECT p, $1 FROM unnest($2::text[]) p
      WHERE EXISTS (SELECT 1 FROM amlquiz.employees e WHERE e.phone = p) ON CONFLICT DO NOTHING RETURNING phone`, [groupId, phones])).length;
  },
  async removeFromGroup(groupId, phone) {
    await q('DELETE FROM amlquiz.employee_groups WHERE group_id = $1 AND phone = $2', [groupId, phone]);
  },
  // Takes people out of the group (not off the employee list) if they aren't in the given list.
  async removeFromGroupExcept(groupId, phones) {
    return (await q('DELETE FROM amlquiz.employee_groups WHERE group_id = $1 AND NOT (phone = ANY($2::text[])) RETURNING phone', [groupId, phones])).length;
  },
  async employeeCount() {
    return (await one('SELECT count(*)::int AS n FROM amlquiz.employees')).n;
  },
  // Adds or updates people by phone number. Each person's groups (names) are added to the groups they're
  // already in; nobody is taken out of a group here.
  async upsertEmployees(list) {
    const byPhone = new Map(list.map((e) => [e.phone, e])); // last one wins on duplicates
    if (!byPhone.size) return { added: 0, updated: 0 };
    const people = [...byPhone.values()];
    const rows = await q(`
      INSERT INTO amlquiz.employees (phone, name)
      SELECT * FROM unnest($1::text[], $2::text[])
      ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name
        WHERE amlquiz.employees.name IS DISTINCT FROM EXCLUDED.name
      RETURNING (xmax = 0) AS inserted`,
      [people.map((e) => e.phone), people.map((e) => e.name)]);
    const byGroup = new Map();
    for (const e of people) for (const g of e.groups || []) {
      const k = g.trim().toLowerCase(); if (!k) continue;
      if (!byGroup.has(k)) byGroup.set(k, { name: g.trim(), phones: [] });
      byGroup.get(k).phones.push(e.phone);
    }
    for (const { name, phones } of byGroup.values()) await this.addToGroup(await this.ensureGroup(name), phones);
    // Keep the name copied onto existing quiz links in step with the employee list.
    await q(`UPDATE amlquiz.assignments a SET name = e.name FROM amlquiz.employees e WHERE a.phone = e.phone AND a.name <> e.name`);
    const added = rows.filter((r) => r.inserted).length;
    return { added, updated: rows.length - added };
  },
  // Changes name, phone and groups. A new phone number carries over to the person's past results.
  // Returns an error message, or null when saved.
  async updateEmployee(oldPhone, { name, phone, groupIds }) {
    await q('SELECT 1');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      if (phone !== oldPhone) {
        if ((await c.query('SELECT 1 FROM amlquiz.employees WHERE phone = $1', [phone])).rowCount) { await c.query('ROLLBACK'); return 'Another employee already has that phone number.'; }
        const clash = await c.query('SELECT 1 FROM amlquiz.assignments a JOIN amlquiz.assignments b ON a.quiz_id = b.quiz_id WHERE a.phone = $1 AND b.phone = $2 LIMIT 1', [oldPhone, phone]);
        if (clash.rowCount) { await c.query('ROLLBACK'); return 'That phone number already has results for one of the same quizzes (from someone removed earlier), so it can\'t be moved over.'; }
        await c.query('UPDATE amlquiz.employees SET phone = $2 WHERE phone = $1', [oldPhone, phone]);
        await c.query('UPDATE amlquiz.assignments SET phone = $2 WHERE phone = $1', [oldPhone, phone]);
      }
      await c.query('UPDATE amlquiz.employees SET name = $2 WHERE phone = $1', [phone, name]);
      await c.query('UPDATE amlquiz.assignments SET name = $2 WHERE phone = $1', [phone, name]);
      if (groupIds) {
        await c.query('DELETE FROM amlquiz.employee_groups WHERE phone = $1 AND NOT (group_id = ANY($2::bigint[]))', [phone, groupIds]);
        await c.query('INSERT INTO amlquiz.employee_groups (phone, group_id) SELECT $1, g FROM unnest($2::bigint[]) g ON CONFLICT DO NOTHING', [phone, groupIds]);
      }
      await c.query('COMMIT');
      return null;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  },
  async deleteEmployee(phone) {
    await q('DELETE FROM amlquiz.employees WHERE phone = $1', [phone]);
  },
  async deleteAllEmployees() {
    await q('DELETE FROM amlquiz.employees');
  },

  /* assignments */
  async listAssignments(quizId) {
    return (await q('SELECT * FROM amlquiz.assignments WHERE quiz_id = $1', [quizId])).map(str);
  },
  async getAssignment(token) {
    return str(await one('SELECT * FROM amlquiz.assignments WHERE id = $1', [String(token)]));
  },
  async createAssignments(quizId, people, makeToken) {
    if (!people.length) return [];
    const ids = people.map(() => makeToken());
    const rows = await q(`
      INSERT INTO amlquiz.assignments (id, quiz_id, phone, name)
      SELECT t.id, $1, t.phone, t.name FROM unnest($2::text[], $3::text[], $4::text[]) AS t(id, phone, name)
      ON CONFLICT (quiz_id, phone) DO NOTHING RETURNING *`,
      [quizId, ids, people.map((p) => p.phone), people.map((p) => p.name)]);
    return rows.map(str);
  },
  async updateAssignment(token, d) {
    const cols = Object.keys(d);
    await q(`UPDATE amlquiz.assignments SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [token, ...cols.map((c) => d[c])]);
  },
  async markOpened(token) {
    await q('UPDATE amlquiz.assignments SET opened_at = now() WHERE id = $1 AND opened_at IS NULL', [token]);
  },
  // Saves a submission once; returns false if it was already submitted.
  async complete(token, d) {
    const r = await q(`UPDATE amlquiz.assignments SET completed = true, completed_at = now(), score = $2, answers = $3,
      signed_name = $4, signature_type = $5, signature_data = $6, ip = $7, user_agent = $8
      WHERE id = $1 AND NOT completed RETURNING id`,
      [token, d.score, JSON.stringify(d.answers), d.signed_name, d.signature_type, d.signature_data, d.ip, d.user_agent]);
    return r.length > 0;
  },
  async resetAssignment(token) {
    await q(`UPDATE amlquiz.assignments SET completed = false, completed_at = NULL, score = NULL, answers = NULL, signed_name = NULL,
      signature_type = NULL, signature_data = NULL, ip = NULL, user_agent = NULL WHERE id = $1`, [token]);
  },
  now: () => new Date().toISOString(),
};
