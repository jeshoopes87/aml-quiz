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
ALTER TABLE amlquiz.quizzes ENABLE ROW LEVEL SECURITY;
ALTER TABLE amlquiz.employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE amlquiz.assignments ENABLE ROW LEVEL SECURITY;
`;

let ready;
async function q(sql, params) {
  ready ||= pool.query(SCHEMA).catch((e) => { ready = null; throw e; });
  await ready;
  return (await pool.query(sql, params)).rows;
}
const one = async (sql, params) => (await q(sql, params))[0] || null;
const str = (r) => r && { ...r, id: String(r.id), quiz_id: r.quiz_id === undefined ? undefined : String(r.quiz_id) };

module.exports = {
  /* quizzes */
  async listQuizzes() {
    return (await q('SELECT id, title, pass_score, created_at FROM amlquiz.quizzes ORDER BY created_at DESC')).map(str);
  },
  async getQuiz(id) {
    if (!/^\d+$/.test(String(id))) return null;
    return str(await one('SELECT * FROM amlquiz.quizzes WHERE id = $1', [id]));
  },
  async createQuiz(d) {
    const r = await one('INSERT INTO amlquiz.quizzes (title, intro, pass_score, sms_message, questions) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [d.title, d.intro, d.pass_score, d.sms_message, JSON.stringify(d.questions)]);
    return String(r.id);
  },
  async updateQuiz(id, d) {
    const cols = Object.keys(d);
    const vals = cols.map((c) => (c === 'questions' ? JSON.stringify(d[c]) : d[c]));
    await q(`UPDATE amlquiz.quizzes SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...vals]);
  },
  async deleteQuiz(id) {
    await q('DELETE FROM amlquiz.quizzes WHERE id = $1', [id]);
  },
  async quizCounts(id) {
    const r = await one('SELECT count(*)::int AS assigned, count(*) FILTER (WHERE completed)::int AS done FROM amlquiz.assignments WHERE quiz_id = $1', [id]);
    return r;
  },

  /* employees */
  async listEmployees() {
    return q('SELECT * FROM amlquiz.employees ORDER BY name');
  },
  async listGroups() {
    return (await q(`SELECT group_name AS name, count(*)::int AS n FROM amlquiz.employees WHERE group_name IS NOT NULL GROUP BY 1 ORDER BY 1`));
  },
  async setGroup(phone, group) {
    await q('UPDATE amlquiz.employees SET group_name = $2 WHERE phone = $1', [phone, (group || '').trim() || null]);
  },
  // Removes people in a group who aren't in the given list (past results are kept).
  async removeFromGroupExcept(group, phones) {
    const r = await q('DELETE FROM amlquiz.employees WHERE group_name = $1 AND NOT (phone = ANY($2::text[])) RETURNING phone', [group, phones]);
    return r.length;
  },
  async employeeCount() {
    return (await one('SELECT count(*)::int AS n FROM amlquiz.employees')).n;
  },
  // A blank group leaves an existing person's group as it was.
  async upsertEmployees(list) {
    const byPhone = new Map(list.map((e) => [e.phone, e])); // last one wins on duplicates
    if (!byPhone.size) return { added: 0, updated: 0 };
    const people = [...byPhone.values()];
    const rows = await q(`
      INSERT INTO amlquiz.employees (phone, name, group_name)
      SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
      ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name,
        group_name = COALESCE(EXCLUDED.group_name, amlquiz.employees.group_name)
        WHERE amlquiz.employees.name IS DISTINCT FROM EXCLUDED.name
           OR (EXCLUDED.group_name IS NOT NULL AND amlquiz.employees.group_name IS DISTINCT FROM EXCLUDED.group_name)
      RETURNING (xmax = 0) AS inserted`,
      [people.map((e) => e.phone), people.map((e) => e.name), people.map((e) => (e.group || '').trim() || null)]);
    // Keep the name copied onto existing quiz links in step with the employee list.
    await q(`UPDATE amlquiz.assignments a SET name = e.name FROM amlquiz.employees e WHERE a.phone = e.phone AND a.name <> e.name`);
    const added = rows.filter((r) => r.inserted).length;
    return { added, updated: rows.length - added };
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
