import { FALLBACK_SHOW_DAYS, FINISHED_BUFFER, SHOW_DAYS } from "./config.js";

// `id` is the internal key (never changes). `num` is the number you see and type;
// it is freed when a task is done, so new tasks reuse the lowest free number.
const COLUMNS = "id, num, title, category, deadline, parent_id, done, done_at, priority, note, remind_spec, show_days";

// By internal id (used for parent links)
export async function getTask(env, id) {
  return env.DB.prepare(`SELECT ${COLUMNS} FROM tasks WHERE id = ?`).bind(id).first();
}

// By the number shown in /todo (open tasks only)
export async function getOpenByNum(env, num) {
  return env.DB.prepare(`SELECT ${COLUMNS} FROM tasks WHERE num = ? AND done = 0`).bind(num).first();
}

export async function listOpen(env) {
  const { results } = await env.DB.prepare(`SELECT ${COLUMNS} FROM tasks WHERE done = 0`).all();
  return results;
}

// SQL expression: the lowest number not used by any open task
const NEXT_NUM_SQL = `(
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM tasks WHERE done = 0 AND num = 1) THEN 1
    ELSE (SELECT MIN(a.num) + 1 FROM tasks a
          WHERE a.done = 0
            AND NOT EXISTS (SELECT 1 FROM tasks b WHERE b.done = 0 AND b.num = a.num + 1))
  END
)`;

// Inserts a task and gives it the lowest free number. Returns { id, num }.
export async function insertTask(env, f) {
  const res = await env.DB
    .prepare(
      `INSERT INTO tasks (title, category, deadline, parent_id, note, remind_spec, show_days, priority, num)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${NEXT_NUM_SQL})`
    )
    .bind(f.title, f.category, f.deadline, f.parentId, f.note, f.remindSpec, f.showDays, f.priority)
    .run();
  const id = res.meta.last_row_id;
  const row = await env.DB.prepare("SELECT num FROM tasks WHERE id = ?").bind(id).first();
  return { id, num: row.num };
}

// Finished items you can still /undo, newest first: main/standalone tasks, plus
// finished sub-tasks whose main item is still open. (Sub-tasks closed along with a
// finished main item come back with it.)
export async function recentFinished(env, limit = 10) {
  const { results } = await env.DB
    .prepare(
      `SELECT ${COLUMNS} FROM tasks
       WHERE done = 1 AND (parent_id IS NULL OR parent_id IN (SELECT id FROM tasks WHERE done = 0))
       ORDER BY done_at DESC, id DESC
       LIMIT ?`
    )
    .bind(limit)
    .all();
  return results;
}

// Sub-tasks that were closed in the same moment as their main item
export async function batchClosedSubs(env, parent) {
  if (!parent.done_at) return [];
  const { results } = await env.DB
    .prepare(`SELECT ${COLUMNS} FROM tasks WHERE parent_id = ? AND done = 1 AND done_at = ? ORDER BY id`)
    .bind(parent.id, parent.done_at)
    .all();
  return results;
}

// Reopens a finished task with the lowest free number. Returns the refreshed row.
export async function reopenTask(env, id) {
  await env.DB
    .prepare(`UPDATE tasks SET done = 0, done_at = NULL, num = ${NEXT_NUM_SQL} WHERE id = ?`)
    .bind(id)
    .run();
  return getTask(env, id);
}

// Keeps the most recently finished main/standalone items (the buffer) and deletes the rest,
// together with their sub-tasks and reminders. Finished sub-tasks of an OPEN main item are
// kept, because they feed its "2/5 done" count. Returns how many items were deleted.
export async function purgeFinished(env, keep = FINISHED_BUFFER) {
  const { results } = await env.DB
    .prepare(
      "SELECT id FROM tasks WHERE done = 1 AND parent_id IS NULL ORDER BY done_at DESC, id DESC LIMIT -1 OFFSET ?"
    )
    .bind(keep)
    .all();
  const ids = results.map((r) => Number(r.id));
  // ids come straight from the database (integers), so inlining them is safe
  for (let i = 0; i < ids.length; i += 100) {
    const list = ids.slice(i, i + 100).join(",");
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM reminders WHERE task_id IN (SELECT id FROM tasks WHERE id IN (${list}) OR parent_id IN (${list}))`
      ),
      env.DB.prepare(`DELETE FROM tasks WHERE id IN (${list}) OR parent_id IN (${list})`),
    ]);
  }
  // Safety sweep for anything left dangling
  await env.DB.batch([
    env.DB.prepare("DELETE FROM tasks WHERE done = 1 AND parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM tasks)"),
    env.DB.prepare("DELETE FROM reminders WHERE task_id NOT IN (SELECT id FROM tasks)"),
  ]);
  return ids.length;
}

// internal parent id -> { total, done } across all of its sub-tasks (open and finished)
export async function progressByParent(env) {
  const { results } = await env.DB
    .prepare("SELECT parent_id, COUNT(*) AS total, SUM(done) AS done FROM tasks WHERE parent_id IS NOT NULL GROUP BY parent_id")
    .all();
  return new Map(results.map((r) => [r.parent_id, { total: r.total, done: r.done ?? 0 }]));
}

// High priority first (optional), then earliest deadline, undated last, then lowest number
export function sortTasks(list, { priorityFirst = true } = {}) {
  return [...list].sort((a, b) => {
    if (priorityFirst) {
      const pa = a.priority === "high" ? 0 : 1;
      const pb = b.priority === "high" ? 0 : 1;
      if (pa !== pb) return pa - pb;
    }
    if (a.deadline && b.deadline && a.deadline !== b.deadline) return a.deadline < b.deadline ? -1 : 1;
    if (a.deadline && !b.deadline) return -1;
    if (!a.deadline && b.deadline) return 1;
    return (a.num ?? 0) - (b.num ?? 0);
  });
}

export const showDaysFor = (t) => t.show_days ?? SHOW_DAYS[t.category] ?? FALLBACK_SHOW_DAYS;

// internal task id -> list of upcoming (unsent) reminder times
export async function upcomingReminderMap(env) {
  const { results } = await env.DB
    .prepare(
      "SELECT r.task_id, r.remind_at FROM reminders r JOIN tasks t ON t.id = r.task_id WHERE r.sent = 0 AND t.done = 0 ORDER BY r.remind_at"
    )
    .all();
  const map = new Map();
  for (const r of results) {
    if (!map.has(r.task_id)) map.set(r.task_id, []);
    map.get(r.task_id).push(r.remind_at);
  }
  return map;
}

export async function getSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}

export async function setSetting(env, key, value) {
  await env.DB
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

export async function deleteSetting(env, key) {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

// ---- Standalone notes ----
// They show in every digest until cleared. Clearing moves them to `cleared_notes`, which keeps
// the last FINISHED_BUFFER clears for undo (notes cleared together count as one, and come back together).
// Both tables create themselves on first use, so there's no SQL to run by hand.
async function ensureNotes(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL)"),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS cleared_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL, batch TEXT NOT NULL, cleared_at TEXT NOT NULL)"
    ),
  ]);
}

export async function addNote(env, text) {
  await ensureNotes(env);
  const res = await env.DB.prepare("INSERT INTO notes (text) VALUES (?)").bind(text).run();
  return res.meta.last_row_id;
}

export async function listNotes(env) {
  await ensureNotes(env);
  const { results } = await env.DB.prepare("SELECT id, text FROM notes ORDER BY id").all();
  return results;
}

// Moves notes into the undo buffer and drops clears older than the last FINISHED_BUFFER.
// One D1 batch = one transaction, so a note is never deleted without being saved first.
export async function clearNotes(env, notes) {
  if (!notes.length) return;
  await ensureNotes(env);
  const ids = notes.map((n) => Number(n.id)).join(","); // integers from the database
  await env.DB.batch([
    env.DB
      .prepare(`INSERT INTO cleared_notes (id, text, batch, cleared_at) SELECT id, text, ?, ? FROM notes WHERE id IN (${ids})`)
      .bind(crypto.randomUUID(), new Date().toISOString()),
    env.DB.prepare(`DELETE FROM notes WHERE id IN (${ids})`),
    env.DB
      .prepare(
        `DELETE FROM cleared_notes WHERE batch NOT IN (
           SELECT batch FROM cleared_notes GROUP BY batch ORDER BY MAX(cleared_at) DESC, MAX(rowid) DESC LIMIT ?)`
      )
      .bind(FINISHED_BUFFER),
  ]);
}

// Undoable clears, newest first: [{ batch, cleared_at }]
export async function recentClears(env) {
  await ensureNotes(env);
  const { results } = await env.DB
    .prepare("SELECT batch, MAX(cleared_at) AS cleared_at FROM cleared_notes GROUP BY batch ORDER BY cleared_at DESC, MAX(rowid) DESC")
    .all();
  return results;
}

// Every note that can still be restored: [{ id, text, batch }]
export async function clearedNotes(env) {
  await ensureNotes(env);
  const { results } = await env.DB.prepare("SELECT id, text, batch FROM cleared_notes ORDER BY id").all();
  return results;
}

// Puts one clear's notes back, with their old numbers. Returns the restored notes.
export async function restoreNotes(env, batch) {
  const { results } = await env.DB.prepare("SELECT id, text FROM cleared_notes WHERE batch = ? ORDER BY id").bind(batch).all();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO notes (id, text) SELECT id, text FROM cleared_notes WHERE batch = ?").bind(batch),
    env.DB.prepare("DELETE FROM cleared_notes WHERE batch = ?").bind(batch),
  ]);
  return results;
}
