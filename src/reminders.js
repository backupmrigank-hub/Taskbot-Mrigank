import {
  CATEGORIES,
  DAILY_REMINDER_HOUR,
  EVERY_MIN_MINUTES,
  HIGH_MARK,
  IST_OFFSET_MS,
  MAX_REMINDERS_PER_TASK,
  MAX_TASKS_PER_RUN,
  UNIT_MS,
} from "./config.js";
import { sortTasks } from "./tasks.js";
import { formatDuration, formatIST } from "./time.js";
import { openDMChannel, sendMessage } from "./discord.js";

const EXAMPLES = "6h, 30m, 2d, daily:3d, daily:3d@18, +1d, every:30m, every:30m@3h, hourly, none";

// Turns "daily:3d, 6h, every:30m@3h, +1d" into UTC Date objects, or { error, hint }
//   6h / 30m / 2d       -> that long BEFORE the deadline
//   daily:3d            -> every day for the 3 days before, at 9:00 AM IST (daily:3d@18 = 6 PM)
//   every:30m           -> repeats every 30 minutes from now until the deadline
//   every:30m@3h        -> repeats every 30 minutes, only during the last 3 hours before the deadline
//   hourly              -> same as every:1h
//   +1d                 -> that long AFTER the deadline
//   none                -> no reminders
export function buildReminderTimes(spec, deadlineIso, now = new Date()) {
  const deadline = new Date(deadlineIso);
  const end = deadline.getTime();
  const nowMs = now.getTime();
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
      const ist = new Date(end + IST_OFFSET_MS);
      for (let k = days; k >= 1; k--) {
        times.push(
          new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - k, hour, 0) - IST_OFFSET_MS)
        );
      }
    } else if (tok === "hourly" || (m = tok.match(/^every:(\d+)([mhd])(?:@(\d+)([mhd]))?$/))) {
      const step = tok === "hourly" ? UNIT_MS.h : Number(m[1]) * UNIT_MS[m[2]];
      const windowMs = tok !== "hourly" && m[3] !== undefined ? Number(m[3]) * UNIT_MS[m[4]] : null;
      if (step < EVERY_MIN_MINUTES * 60000) {
        return { error: tok, hint: `⚠️ \`every:\` needs at least ${EVERY_MIN_MINUTES} minutes between reminders.` };
      }
      // Start of the repeating stretch: the window start, or one step from now
      let t = windowMs !== null ? end - windowMs : nowMs + step;
      if (t <= nowMs) t += (Math.floor((nowMs - t) / step) + 1) * step; // skip past times
      for (; t < end; t += step) {
        times.push(new Date(t));
        if (times.length > MAX_REMINDERS_PER_TASK * 2) {
          return { error: tok, hint: "⚠️ That repeats too often over too long a stretch. Narrow it, e.g. `every:30m@6h`." };
        }
      }
    } else if ((m = tok.match(/^\+(\d+)([mhd])$/))) {
      times.push(new Date(end + Number(m[1]) * UNIT_MS[m[2]]));
    } else if ((m = tok.match(/^(\d+)([mhd])$/))) {
      times.push(new Date(end - Number(m[1]) * UNIT_MS[m[2]]));
    } else {
      return { error: tok };
    }
  }
  return { times };
}

// Checks a spec and returns the future reminder times (sorted ISO strings),
// or { problem } holding a message to show the user.
export function planReminders(spec, deadlineIso, now = new Date()) {
  const r = buildReminderTimes(spec, deadlineIso, now);
  if (r.error) {
    return { problem: r.hint ?? `⚠️ Couldn't read reminder "${r.error}". Examples: ${EXAMPLES}` };
  }
  const times = [...new Set(r.times.map((t) => t.toISOString()))]
    .filter((iso) => new Date(iso).getTime() > now.getTime())
    .sort();
  if (times.length > MAX_REMINDERS_PER_TASK) {
    return {
      problem: `⚠️ That makes ${times.length} reminders (the limit is ${MAX_REMINDERS_PER_TASK}). Narrow it, e.g. \`every:30m@6h\` repeats only in the last 6 hours.`,
    };
  }
  return { times };
}

// Replaces a task's unsent reminders with these times
export async function saveReminders(env, taskId, times) {
  await env.DB.prepare("DELETE FROM reminders WHERE task_id = ? AND sent = 0").bind(taskId).run();
  if (!times.length) return;
  // Values are generated here (an integer and ISO timestamps), so inlining them is safe
  const stmts = [];
  for (let i = 0; i < times.length; i += 100) {
    const values = times.slice(i, i + 100).map((iso) => `(${Number(taskId)}, '${iso}')`).join(", ");
    stmts.push(env.DB.prepare(`INSERT INTO reminders (task_id, remind_at) VALUES ${values}`));
  }
  await env.DB.batch(stmts);
}

const mark = (t) => (t.priority === "high" ? `${HIGH_MARK} ` : "");
const label = (t) =>
  `${mark(t)}**${t.title}**${t.parent_title ? ` (${t.parent_title})` : ""} — ${CATEGORIES[t.category] ?? t.category}`;

function dueText(t) {
  const diff = new Date(t.deadline).getTime() - Date.now();
  return diff >= 0 ? `due in ${formatDuration(diff)}` : `overdue by ${formatDuration(diff)}`;
}

// Tasks whose reminders go out at the same moment -> one or more message texts.
// One task gets the roomy layout; several are listed together (split if too long for Discord).
export function buildReminderMessages(tasks) {
  if (tasks.length === 1) {
    const t = tasks[0];
    let text = `⏰ ${label(t)}\n\nDue ${formatIST(t.deadline)} IST — ${dueText(t)}`;
    if (t.note) text += `\n\n📝 ${t.note.slice(0, 500)}`;
    text += `\n\nFinished? \`/done id:${t.num}\``;
    return [text];
  }
  const blocks = tasks.map((t) => {
    let b = `${label(t)}\nDue ${formatIST(t.deadline)} IST — ${dueText(t)} · \`/done id:${t.num}\``;
    if (t.note) b += `\n📝 ${t.note.slice(0, 200)}`;
    return b;
  });
  const messages = [];
  let cur = `⏰ **${tasks.length} reminders**`;
  for (const b of blocks) {
    if (`${cur}\n\n${b}`.length > 1900) {
      messages.push(cur);
      cur = "⏰ **Reminders (continued)**";
    }
    cur += `\n\n${b}`;
  }
  messages.push(cur);
  return messages;
}

// Runs every minute from the Cron Trigger.
// Reminders due in the same minute go out together as ONE message (the morning digest is
// always its own, separate message). Sent reminders are deleted, so the table never grows.
export async function sendDueReminders(env) {
  const nowIso = new Date().toISOString();
  const { results } = await env.DB
    .prepare(
      `SELECT r.task_id, MAX(r.remind_at) AS remind_at,
              t.num, t.title, t.category, t.deadline, t.priority, t.note, p.title AS parent_title
       FROM reminders r
       JOIN tasks t ON t.id = r.task_id
       LEFT JOIN tasks p ON p.id = t.parent_id
       WHERE r.sent = 0 AND r.remind_at <= ? AND t.done = 0
       GROUP BY r.task_id
       ORDER BY MAX(r.remind_at)
       LIMIT ?`
    )
    .bind(nowIso, MAX_TASKS_PER_RUN)
    .all();
  if (!results.length) return;

  // Same minute = same moment. (If the bot fell behind, a task's older missed reminders
  // collapse into its latest one.)
  const groups = new Map();
  for (const t of results) {
    const key = t.remind_at.slice(0, 16); // "YYYY-MM-DDTHH:MM"
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  const dmChannelId = await openDMChannel(env);
  for (const tasks of groups.values()) {
    try {
      for (const text of buildReminderMessages(sortTasks(tasks))) {
        await sendMessage(env, dmChannelId, { content: text });
      }
      const ids = tasks.map((t) => Number(t.task_id)).join(","); // integers from the database
      await env.DB.prepare(`DELETE FROM reminders WHERE task_id IN (${ids}) AND remind_at <= ?`).bind(nowIso).run();
    } catch (e) {
      console.error(e.message); // stays in the table, retried next minute
    }
  }
}
