import {
  CATEGORIES,
  DAILY_REMINDER_HOUR,
  EVERY_MIN_MINUTES,
  HIGH_MARK,
  MAX_REMINDERS_PER_TASK,
  MAX_TASKS_PER_RUN,
  UNIT_MS,
} from "./config.js";
import { sortTasks } from "./tasks.js";
import {
  addDaysKey,
  dayTimeToDate,
  formatDeadlineInput,
  formatDuration,
  formatIST,
  istDayKey,
  pad2,
  parseDeadlineIST,
  parseTimeOfDay,
} from "./time.js";
import { openDMChannel, sendMessage } from "./discord.js";

const EXAMPLES =
  "6h, 30m, daily:3d, daily@15:00, 6pm, today 7pm, 19-12-2026 19:00, +1d, every:30m, every:30m@3h, hourly, none";

// A clock time that must be spelled clearly: "18:00", "6pm", "6:30pm" (a bare "6" is not accepted)
const parseClock = (text) => (/[:ap]/.test(text) ? parseTimeOfDay(text) : null);

// Turns "daily@15:00, 6h, 6pm, 19-12-2026 19:00, every:30m@3h, +1d" into UTC Date objects.
// Returns { times, spec } or { error, hint }. `spec` is the same schedule with today/tomorrow turned into
// real dates, so rebuilding the reminders later (after /delay, /undo...) doesn't move them.
//
//   BEFORE the deadline:   6h  30m  2d
//   AFTER the deadline:    +1d  +2h
//   Daily:                 daily:3d          each of the 3 days before the deadline, at 9:00 AM
//                          daily:3d@18:30    same, at 6:30 PM (also @18 or @6pm)
//                          daily@15:00       every day from today up to the deadline, at 3 PM
//                          daily             same, at 9:00 AM
//   Repeating:             every:30m         every 30 minutes from now until the deadline
//                          every:30m@3h      every 30 minutes, only during the last 3 hours
//                          hourly            same as every:1h
//   A clock time:          18:00  6pm        that time on the DEADLINE's day
//                          today 19:00  tomorrow 2pm
//   An exact moment:       19-12-2026 19:00  (or 19-12-2026 7pm)
//   Nothing:               none
export function buildReminderTimes(spec, deadlineIso, now = new Date()) {
  const deadline = new Date(deadlineIso);
  const end = deadline.getTime();
  const nowMs = now.getTime();
  const deadlineDay = istDayKey(deadline);
  const todayKey = istDayKey(now);
  const times = [];
  const kept = [];
  for (const raw of spec.split(",")) {
    const tok = raw.trim().toLowerCase().replace(/^at\s+/, "");
    if (!tok) continue;
    if (tok === "none") return { times: [], spec: "none" };
    let keep = tok;
    let m;
    if ((m = tok.match(/^daily:(\d+)d(?:@(.+))?$/))) {
      const t = m[2] === undefined ? { h: DAILY_REMINDER_HOUR, min: 0 } : parseTimeOfDay(m[2]);
      if (!t) return { error: tok };
      for (let k = Number(m[1]); k >= 1; k--) times.push(dayTimeToDate(addDaysKey(deadlineDay, -k), t.h, t.min));
    } else if ((m = tok.match(/^daily(?:@(.+))?$/))) {
      const t = m[1] === undefined ? { h: DAILY_REMINDER_HOUR, min: 0 } : parseTimeOfDay(m[1]);
      if (!t) return { error: tok };
      const span = Math.round((Date.parse(deadlineDay) - Date.parse(todayKey)) / 86400000);
      if (span > 400) return { error: tok, hint: "⚠️ That deadline is too far away for a daily reminder. Use `daily:7d` to limit it to the last week." };
      for (let k = 0; k <= span; k++) {
        const d = dayTimeToDate(addDaysKey(todayKey, k), t.h, t.min);
        if (d.getTime() < end) times.push(d);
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
    } else if ((m = tok.match(/^(today|tomorrow)\s+(.+)$/))) {
      const t = parseClock(m[2]);
      if (!t) return { error: tok };
      const d = dayTimeToDate(m[1] === "today" ? todayKey : addDaysKey(todayKey, 1), t.h, t.min);
      times.push(d);
      keep = formatDeadlineInput(d); // pinned to a real date
    } else if ((m = tok.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(.+)$/))) {
      const t = parseClock(m[4]);
      const iso = t && parseDeadlineIST(`${m[1]}-${m[2]}-${m[3]} ${pad2(t.h)}:${pad2(t.min)}`);
      if (!iso) return { error: tok };
      times.push(new Date(iso));
    } else if (parseClock(tok)) {
      const t = parseClock(tok);
      times.push(dayTimeToDate(deadlineDay, t.h, t.min));
    } else {
      return { error: tok };
    }
    kept.push(keep);
  }
  return { times, spec: kept.join(", ") };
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
  return { times, spec: r.spec };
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
