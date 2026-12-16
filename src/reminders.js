import {
  CATEGORIES,
  DAILY_REMINDER_HOUR,
  HIGH_MARK,
  IST_OFFSET_MS,
  MAX_TASKS_PER_RUN,
  UNIT_MS,
} from "./config.js";
import { formatDuration, formatIST } from "./time.js";
import { openDMChannel, sendMessage } from "./discord.js";

// Turns "daily:3d, 6h, 1h, +1d" into a list of UTC Date objects, or { error: "bad token" }
//   6h / 30m / 2d    -> that long BEFORE the deadline
//   daily:3d         -> every day for the 3 days before, at 9:00 AM IST (daily:3d@18 = 6 PM)
//   +1d              -> that long AFTER the deadline
//   none             -> no reminders
export function buildReminderTimes(spec, deadlineIso) {
  const deadline = new Date(deadlineIso);
  const times = [];
  for (const raw of spec.split(",")) {
    const tok = raw.trim().toLowerCase();
    if (!tok) continue;
    if (tok === "none") return { times: [] };
    let m;
    if ((m = tok.match(/^daily:(\d+)d(?:@(\d{1,2}))?$/))) {
      const days = Number(m[1]);
      const hour = m[2] === undefined ? DAILY_REMINDER_HOUR : Number(m[2]);
      if (hour > 23) return { error: tok };
      const ist = new Date(deadline.getTime() + IST_OFFSET_MS);
      for (let k = days; k >= 1; k--) {
        times.push(
          new Date(
            Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - k, hour, 0) - IST_OFFSET_MS
          )
        );
      }
    } else if ((m = tok.match(/^\+(\d+)([mhd])$/))) {
      times.push(new Date(deadline.getTime() + Number(m[1]) * UNIT_MS[m[2]]));
    } else if ((m = tok.match(/^(\d+)([mhd])$/))) {
      times.push(new Date(deadline.getTime() - Number(m[1]) * UNIT_MS[m[2]]));
    } else {
      return { error: tok };
    }
  }
  return { times };
}

// Returns the offending token, or null if the whole spec is fine
export function validateReminderSpec(spec) {
  return buildReminderTimes(spec, new Date().toISOString()).error ?? null;
}

// Replaces a task's unsent reminders with ones built from `spec`. Returns the future times (ISO).
export async function scheduleReminders(env, taskId, spec, deadlineIso) {
  await env.DB.prepare("DELETE FROM reminders WHERE task_id = ? AND sent = 0").bind(taskId).run();
  if (!deadlineIso) return [];
  const parsed = buildReminderTimes(spec, deadlineIso);
  if (parsed.error) throw new Error(`Bad reminder "${parsed.error}"`);
  const now = Date.now();
  const times = [...new Set(parsed.times.map((t) => t.toISOString()))]
    .filter((iso) => new Date(iso).getTime() > now)
    .sort();
  if (times.length) {
    await env.DB.batch(
      times.map((iso) =>
        env.DB.prepare("INSERT INTO reminders (task_id, remind_at) VALUES (?, ?)").bind(taskId, iso)
      )
    );
  }
  return times;
}

// Runs every minute from the Cron Trigger
export async function sendDueReminders(env) {
  const nowIso = new Date().toISOString();
  const { results } = await env.DB
    .prepare(
      `SELECT r.task_id, t.title, t.category, t.deadline, t.priority, t.note, p.title AS parent_title
       FROM reminders r
       JOIN tasks t ON t.id = r.task_id
       LEFT JOIN tasks p ON p.id = t.parent_id
       WHERE r.sent = 0 AND r.remind_at <= ? AND t.done = 0
       GROUP BY r.task_id
       ORDER BY MIN(r.remind_at)
       LIMIT ?`
    )
    .bind(nowIso, MAX_TASKS_PER_RUN)
    .all();
  if (!results.length) return;

  const dmChannelId = await openDMChannel(env);
  for (const t of results) {
    const diff = new Date(t.deadline).getTime() - Date.now();
    const rel = diff >= 0 ? `due in ${formatDuration(diff)}` : `overdue by ${formatDuration(diff)}`;
    const parent = t.parent_title ? ` (${t.parent_title})` : "";
    let text =
      `⏰ ${t.priority === "high" ? `${HIGH_MARK} ` : ""}**${t.title}**${parent} — ${CATEGORIES[t.category] ?? t.category}\n\n` +
      `Due ${formatIST(t.deadline)} IST — ${rel}`;
    if (t.note) text += `\n\n📝 ${t.note.slice(0, 500)}`;
    text += `\n\nFinished? \`/done id:${t.task_id}\``;
    try {
      await sendMessage(env, dmChannelId, { content: text });
      // One message per task, even if several of its reminders were due: mark them all sent
      await env.DB
        .prepare("UPDATE reminders SET sent = 1 WHERE task_id = ? AND sent = 0 AND remind_at <= ?")
        .bind(t.task_id, nowIso)
        .run();
    } catch (e) {
      console.error(e.message); // stays unsent, retried next minute
    }
  }
}
