import { DEFAULT_REMIND, HIGH_MARK } from "../config.js";
import { reply } from "../discord.js";
import { planReminders, saveReminders } from "../reminders.js";
import { summarizeTimes } from "../render.js";
import { getOpenByNum, getTask } from "../tasks.js";
import { formatIST, parseDays, parseDeadlineIST, parseShift } from "../time.js";

const BAD_DEADLINE = "⚠️ Couldn't read that deadline. Use DD-MM-YYYY HH:MM in IST, e.g. 20-12-2026 18:00";
const notFound = (n) => `Couldn't find an open task #${n}.`;

export const done = {
  definition: {
    name: "done",
    description: "Mark a task as done",
    type: 1,
    options: [{ name: "id", description: "Task number from /todo", type: 4, required: true }],
  },

  async run({ opts, env }) {
    const t = await getOpenByNum(env, opts.id);
    if (!t) return reply(notFound(opts.id));

    // Finishing a task frees its number (num = NULL) so a new task can reuse it
    await env.DB.prepare("UPDATE tasks SET done = 1, num = NULL WHERE id = ?").bind(t.id).run();
    await env.DB.prepare("DELETE FROM reminders WHERE task_id = ? AND sent = 0").bind(t.id).run();

    let extra = "";
    if (!t.parent_id) {
      // Finishing a main item also closes whatever is still open under it
      const subs = await env.DB.prepare("SELECT id FROM tasks WHERE parent_id = ? AND done = 0").bind(t.id).all();
      const n = subs.results.length;
      if (n) {
        await env.DB.prepare("UPDATE tasks SET done = 1, num = NULL WHERE parent_id = ? AND done = 0").bind(t.id).run();
        await env.DB
          .prepare("DELETE FROM reminders WHERE sent = 0 AND task_id IN (SELECT id FROM tasks WHERE parent_id = ?)")
          .bind(t.id)
          .run();
        extra = `\n\nAlso closed ${n} open sub-task${n > 1 ? "s" : ""}.`;
      }
    } else {
      const parent = await getTask(env, t.parent_id);
      const p = await env.DB
        .prepare("SELECT COUNT(*) AS total, SUM(done) AS done FROM tasks WHERE parent_id = ?")
        .bind(t.parent_id)
        .first();
      if (parent) extra = `\n\n↳ **${parent.title}**: ${p.done ?? 0}/${p.total} done`;
    }
    return reply(`✔️ Marked #${t.num} **${t.title}** done.${extra}`);
  },
};

export const delay = {
  definition: {
    name: "delay",
    description: "Move a task's deadline (later or earlier)",
    type: 1,
    options: [
      { name: "id", description: "Task number from /todo", type: 4, required: true },
      { name: "to", description: "New deadline, IST: DD-MM-YYYY HH:MM", type: 3, required: false },
      { name: "by", description: "Shift it: 2d pushes back 2 days, -1d moves it a day earlier (also h, m)", type: 3, required: false },
      { name: "remind", description: "New reminder schedule (default: keep the existing one)", type: 3, required: false },
      { name: "show", description: "New 'show in daily list' window, e.g. 7d", type: 3, required: false },
    ],
  },

  async run({ opts, env }) {
    const t = await getOpenByNum(env, opts.id);
    if (!t) return reply(notFound(opts.id));
    if (opts.to !== undefined && opts.by !== undefined) return reply("⚠️ Use either `to:` or `by:`, not both.");

    let newDeadline = t.deadline;
    if (opts.to !== undefined) {
      newDeadline = parseDeadlineIST(opts.to);
      if (!newDeadline) return reply(BAD_DEADLINE);
    } else if (opts.by !== undefined) {
      if (!t.deadline) return reply("⚠️ That task has no deadline yet — use `to:` to set one.");
      const shift = parseShift(opts.by);
      if (shift === null) return reply("⚠️ Couldn't read `by`. Examples: 2d, -1d, 3h, -30m");
      newDeadline = new Date(new Date(t.deadline).getTime() + shift).toISOString();
    } else if (opts.remind === undefined && opts.show === undefined) {
      return reply(
        "⚠️ Tell me what to change: `to:` (new deadline) or `by:` (shift, e.g. 2d or -1d). You can also change `remind:` or `show:`."
      );
    }

    let showDays = t.show_days;
    if (opts.show !== undefined) {
      showDays = parseDays(opts.show);
      if (showDays === null) return reply("⚠️ Couldn't read `show`. Use a number of days, e.g. 7d");
    }

    const spec = (opts.remind !== undefined ? opts.remind.trim() : t.remind_spec) || DEFAULT_REMIND;
    let plan = { times: [] };
    if (newDeadline) {
      plan = planReminders(spec, newDeadline);
      if (plan.problem) return reply(plan.problem);
    } else if (opts.remind !== undefined && spec.toLowerCase() !== "none") {
      return reply("⚠️ Reminders need a deadline. Set one with `to:` first.");
    }

    await env.DB
      .prepare("UPDATE tasks SET deadline = ?, remind_spec = ?, show_days = ? WHERE id = ?")
      .bind(newDeadline, newDeadline ? spec : t.remind_spec, showDays, t.id)
      .run();
    if (newDeadline) await saveReminders(env, t.id, plan.times);

    const times = plan.times;
    let msg;
    if (newDeadline !== t.deadline) {
      const earlier = t.deadline && newDeadline < t.deadline;
      const verb = !t.deadline ? "deadline set" : earlier ? "moved up" : "pushed back";
      msg =
        `${earlier ? "⏪" : "⏩"} #${t.num} **${t.title}** — ${verb}\n\n` +
        `${t.deadline ? `${formatIST(t.deadline)} → ` : ""}**${formatIST(newDeadline)} IST**`;
    } else {
      msg = `🔧 Updated #${t.num} **${t.title}**`;
    }
    if (times.length) {
      msg += `\n\n⏰ ${times.length} reminder${times.length > 1 ? "s" : ""} (IST):\n${summarizeTimes(times)}`;
    } else if (newDeadline) {
      msg += "\n\n🔕 No upcoming reminders.";
    }
    if (opts.show !== undefined) msg += `\n\n👀 Shows in your daily list ${showDays} days before the deadline.`;
    return reply(msg);
  },
};

export const note = {
  definition: {
    name: "note",
    description: "Add a note to a task (added below any existing note)",
    type: 1,
    options: [
      { name: "id", description: "Task number from /todo", type: 4, required: true },
      { name: "text", description: "The note", type: 3, required: true },
      { name: "replace", description: "True = replace the whole note instead of adding to it", type: 5, required: false },
    ],
  },

  async run({ opts, env }) {
    const t = await getOpenByNum(env, opts.id);
    if (!t) return reply(notFound(opts.id));
    const text = opts.text.trim();
    const replacing = opts.replace === true || !t.note;
    const newNote = replacing ? text : `${t.note}\n${text}`;
    await env.DB.prepare("UPDATE tasks SET note = ? WHERE id = ?").bind(newNote, t.id).run();
    return reply(
      `📝 Note ${opts.replace === true ? "replaced" : "added"} on #${t.num} **${t.title}**\n\n${newNote.slice(0, 1500)}`
    );
  },
};

export const priority = {
  definition: {
    name: "priority",
    description: "Change a task's priority",
    type: 1,
    options: [
      { name: "id", description: "Task number from /todo", type: 4, required: true },
      {
        name: "level",
        description: "Normal or high",
        type: 3,
        required: true,
        choices: [
          { name: "Normal", value: "normal" },
          { name: "🔴 High", value: "high" },
        ],
      },
    ],
  },

  async run({ opts, env }) {
    const t = await getOpenByNum(env, opts.id);
    if (!t) return reply(notFound(opts.id));
    await env.DB.prepare("UPDATE tasks SET priority = ? WHERE id = ?").bind(opts.level, t.id).run();
    return reply(
      opts.level === "high"
        ? `${HIGH_MARK} #${t.num} **${t.title}** is now high priority — it goes to the top of its section.`
        : `#${t.num} **${t.title}** is back to normal priority.`
    );
  },
};
