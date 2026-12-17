import { SHOW_DAYS, FALLBACK_SHOW_DAYS } from "./config.js";

// `id` is the internal key (never changes). `num` is the number you see and type;
// it is freed when a task is done, so new tasks reuse the lowest free number.
const COLUMNS = "id, num, title, category, deadline, parent_id, done, priority, note, remind_spec, show_days";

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

// Inserts a task and gives it the lowest number not used by any open task. Returns { id, num }.
export async function insertTask(env, f) {
  const res = await env.DB
    .prepare(
      `INSERT INTO tasks (title, category, deadline, parent_id, note, remind_spec, show_days, priority, num)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, (
         SELECT CASE
           WHEN NOT EXISTS (SELECT 1 FROM tasks WHERE done = 0 AND num = 1) THEN 1
           ELSE (SELECT MIN(a.num) + 1 FROM tasks a
                 WHERE a.done = 0
                   AND NOT EXISTS (SELECT 1 FROM tasks b WHERE b.done = 0 AND b.num = a.num + 1))
         END
       ))`
    )
    .bind(f.title, f.category, f.deadline, f.parentId, f.note, f.remindSpec, f.showDays, f.priority)
    .run();
  const id = res.meta.last_row_id;
  const row = await env.DB.prepare("SELECT num FROM tasks WHERE id = ?").bind(id).first();
  return { id, num: row.num };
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
