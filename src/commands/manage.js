import { CATEGORIES, COLORS, DEFAULT_REMIND, HIGH_MARK } from "../config.js";
import { reply, replyEmbeds } from "../discord.js";
import { lastChange, undoLastChange } from "../daily.js";
import { planReminders, saveReminders } from "../reminders.js";
import { packEmbeds, summarizeTimes } from "../render.js";
import {
  addNote,
  batchClosedSubs,
  clearNotes,
  listNotes,
  recentClears,
  restoreNotes,
  getOpenByNum,
  getTask,
  listOpen,
  purgeFinished,
  recentFinished,
  reopenTask,
} from "../tasks.js";
import { formatIST, parseDays, parseDeadlineIST, parseShift } from "../time.js";

const BAD_DEADLINE = "⚠️ Couldn't read that deadline. Use DD-MM-YYYY HH:MM in IST, e.g. 20-12-2026 18:00";
const notFound = (n) => `Couldn't find an open task #${n}.`;
const remindersLine = (times) =>
  `⏰ ${times.length} reminder${times.length > 1 ? "s" : ""} (IST):\n${summarizeTimes(times)}`;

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

    // Finishing a task frees its number (num = NULL) so a new task can reuse it.
    // Sub-tasks closed along with a main item get the exact same timestamp, so /undo can bring them back together.
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE tasks SET done = 1, num = NULL, done_at = ? WHERE id = ?").bind(now, t.id).run();
    await env.DB.prepare("DELETE FROM reminders WHERE task_id = ? AND sent = 0").bind(t.id).run();

    let extra = "";
    if (!t.parent_id) {
      const subs = await env.DB.prepare("SELECT id FROM tasks WHERE parent_id = ? AND done = 0").bind(t.id).all();
      const n = subs.results.length;
      if (n) {
        await env.DB
          .prepare("UPDATE tasks SET done = 1, num = NULL, done_at = ? WHERE parent_id = ? AND done = 0")
          .bind(now, t.id)
          .run();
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

    await purgeFinished(env); // keep only the most recent finished items

    return reply(`✔️ Marked #${t.num} **${t.title}** done.${extra}\n\n↩️ Changed your mind? \`/undo\``);
  },
};

async function restoredReply(env, clear) {
  const back = await restoreNotes(env, clear.batch);
  const lines = back.map((n) => `#${n.id} ${n.text}`).join("\n");
  const msg = `↩️ Restored ${back.length} note${back.length > 1 ? "s" : ""}:\n${lines}`;
  return reply(msg.length <= 1800 ? msg : `↩️ Restored ${back.length} notes. See them with \`/notes\`.`);
}

export const undo = {
  definition: {
    name: "undo",
    description: "Undo your last finished task, cleared note or checklist tick",
    type: 1,
    options: [
      {
        name: "which",
        description: "Tasks only: 1 = last finished task, 2 = the one before. Blank = last task or note",
        type: 4,
        required: false,
        min_value: 1,
        max_value: 2,
      },
    ],
  },

  async run({ opts, env }) {
    const which = opts.which ?? 1;
    const list = await recentFinished(env, 10);
    if (opts.which === undefined && opts.task_id === undefined) {
      // Plain /undo reverses whichever happened last: finishing a task, clearing notes, or a checklist tick/cross
      const [clear] = await recentClears(env);
      const change = await lastChange(env);
      const taskAt = list[0]?.done_at ?? "";
      if (change && change.at > taskAt && change.at > (clear?.cleared_at ?? "")) {
        const back = await undoLastChange(env, change);
        if (!back) return reply("That checklist change was from an earlier day, and the list has been reset since, so there's nothing to put back.");
        const label = { tick: "back to ✅ ticked", cross: "back to ❌ crossed", null: "back to untouched" };
        return reply(`↩️ Undid your last checklist change:\n${back.map((b) => `• ${b.pos}) ${b.title} → ${label[b.state ?? "null"]}`).join("\n")}`);
      }
      if (clear && clear.cleared_at > taskAt) return restoredReply(env, clear);
    }
    // task_id is internal: /t uses it to reopen one specific task
    const t = opts.task_id !== undefined ? list.find((x) => x.id === opts.task_id) : list[which - 1];
    if (!t) return reply("Nothing to undo — only the 2 most recently finished items are kept.");

    const subs = t.parent_id ? [] : await batchClosedSubs(env, t); // look these up before reopening
    const reopened = await reopenTask(env, t.id);
    const reopenedSubs = [];
    for (const s of subs) reopenedSubs.push(await reopenTask(env, s.id));

    // Rebuild the reminders that were cancelled when it was finished (future ones only)
    let times = [];
    for (const r of [reopened, ...reopenedSubs]) {
      if (!r.deadline) continue;
      const plan = planReminders(r.remind_spec || DEFAULT_REMIND, r.deadline);
      if (plan.problem) continue;
      await saveReminders(env, r.id, plan.times);
      if (r.id === reopened.id) times = plan.times;
    }

    let msg = `↩️ Reopened #${reopened.num} **${reopened.title}** (${CATEGORIES[reopened.category] ?? reopened.category})`;
    if (reopened.parent_id) {
      const parent = await getTask(env, reopened.parent_id);
      if (parent) msg += `\n↳ sub-task of **${parent.title}** (#${parent.num})`;
    }
    if (reopenedSubs.length) {
      msg += `\n\nAlso reopened ${reopenedSubs.length} sub-task${reopenedSubs.length > 1 ? "s" : ""}: ${reopenedSubs
        .map((s) => `#${s.num}`)
        .join(", ")}`;
    }
    if (times.length) msg += `\n\n${remindersLine(times)}`;
    else if (reopened.deadline) msg += "\n\n🔕 No upcoming reminders.";
    msg += "\n\nIt may have a different number than before — numbers are reused.";
    return reply(msg);
  },
};

export const edit = {
  definition: {
    name: "edit",
    description: "Edit a task you've added (title, deadline, priority, ...)",
    type: 1,
    options: [
      { name: "id", description: "Task number from /todo", type: 4, required: true },
      { name: "title", description: "New title", type: 3, required: false },
      {
        name: "category",
        description: "New category (main items only; sub-tasks follow their main item)",
        type: 3,
        required: false,
        choices: Object.entries(CATEGORIES).map(([value, name]) => ({ name, value })),
      },
      { name: "deadline", description: "New deadline, IST: DD-MM-YYYY HH:MM (none = remove it)", type: 3, required: false },
      { name: "remind", description: "New reminder schedule, e.g. daily:3d, every:30m (none = off)", type: 3, required: false },
      {
        name: "priority",
        description: "Normal or high",
        type: 3,
        required: false,
        choices: [
          { name: "Normal", value: "normal" },
          { name: "🔴 High", value: "high" },
        ],
      },
      { name: "show", description: "Daily-list window in days, e.g. 7d (default = back to the category's)", type: 3, required: false },
      { name: "note", description: "Replace the note (none = clear it)", type: 3, required: false },
    ],
  },

  async run({ opts, env }) {
    const t = await getOpenByNum(env, opts.id);
    if (!t) return reply(notFound(opts.id));

    const fields = ["title", "category", "deadline", "remind", "priority", "show", "note"];
    if (!fields.some((f) => opts[f] !== undefined)) {
      return reply("⚠️ Tell me what to change: `title`, `category`, `deadline`, `remind`, `priority`, `show` or `note`.");
    }

    const set = {}; // column -> new value
    const changes = []; // lines for the confirmation

    if (opts.title !== undefined) {
      const v = opts.title.trim();
      if (!v) return reply("⚠️ The title can't be empty.");
      set.title = v;
      changes.push(`Title: ${t.title} → ${v}`);
    }
    if (opts.category !== undefined) {
      if (t.parent_id) return reply("⚠️ Sub-tasks follow their main item's category — edit the main item instead.");
      if (opts.category !== t.category) {
        set.category = opts.category;
        changes.push(`Category: ${CATEGORIES[t.category] ?? t.category} → ${CATEGORIES[opts.category]}`);
      }
    }
    if (opts.priority !== undefined && opts.priority !== t.priority) {
      set.priority = opts.priority;
      changes.push(`Priority: ${opts.priority === "high" ? `${HIGH_MARK} high` : "normal"}`);
    }
    if (opts.show !== undefined) {
      const w = opts.show.trim().toLowerCase();
      if (w === "default") {
        set.show_days = null;
        changes.push("Daily-list window: back to the category default");
      } else {
        const n = parseDays(w);
        if (n === null) return reply("⚠️ Couldn't read `show`. Use a number of days like 7d, or `default`.");
        set.show_days = n;
        changes.push(`Daily-list window: ${n} days before the deadline`);
      }
    }
    if (opts.note !== undefined) {
      const v = opts.note.trim();
      if (v.toLowerCase() === "none") {
        set.note = null;
        changes.push("Note cleared");
      } else {
        set.note = v;
        changes.push(`Note replaced: ${v.slice(0, 200)}`);
      }
    }

    // Deadline + reminders are linked: changing either rebuilds the reminders
    let newDeadline = t.deadline;
    if (opts.deadline !== undefined) {
      const raw = opts.deadline.trim();
      if (raw.toLowerCase() === "none") newDeadline = null;
      else {
        newDeadline = parseDeadlineIST(raw);
        if (!newDeadline) return reply(BAD_DEADLINE);
      }
    }
    const deadlineChanged = newDeadline !== t.deadline;
    const remindGiven = opts.remind !== undefined;
    let spec = (remindGiven ? opts.remind.trim() : t.remind_spec) || DEFAULT_REMIND;
    if (remindGiven && !newDeadline && spec.toLowerCase() !== "none") {
      return reply("⚠️ Reminders need a deadline. Set one with `deadline:` first.");
    }
    const rebuild = Boolean(newDeadline) && (deadlineChanged || remindGiven);
    let plan = { times: [] };
    if (rebuild) {
      plan = planReminders(spec, newDeadline);
      if (plan.problem) return reply(plan.problem);
      spec = plan.spec ?? spec;
    }
    if (deadlineChanged) {
      set.deadline = newDeadline;
      if (newDeadline && !remindGiven && !t.remind_spec) set.remind_spec = spec; // first deadline: remember the schedule
      changes.push(
        `Deadline: ${t.deadline ? `${formatIST(t.deadline)} IST` : "none"} → ${newDeadline ? `${formatIST(newDeadline)} IST` : "none"}`
      );
    }
    if (remindGiven) {
      set.remind_spec = spec;
      changes.push(`Reminders: ${spec}`);
    }

    if (!changes.length) return reply(`Nothing to change — #${t.num} already looks like that.`);

    const cols = Object.keys(set);
    await env.DB
      .prepare(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
      .bind(...cols.map((c) => set[c]), t.id)
      .run();
    if (set.category) {
      await env.DB.prepare("UPDATE tasks SET category = ? WHERE parent_id = ?").bind(set.category, t.id).run();
    }
    if (rebuild) await saveReminders(env, t.id, plan.times);
    else if (deadlineChanged && !newDeadline) await saveReminders(env, t.id, []); // deadline removed

    let msg = `✏️ Edited #${t.num} **${set.title ?? t.title}**\n\n${changes.map((c) => `• ${c}`).join("\n")}`;
    if (rebuild) {
      msg += plan.times.length ? `\n\n${remindersLine(plan.times)}` : "\n\n🔕 No upcoming reminders.";
    }
    return reply(msg);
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

    let spec = (opts.remind !== undefined ? opts.remind.trim() : t.remind_spec) || DEFAULT_REMIND;
    let plan = { times: [] };
    if (newDeadline) {
      plan = planReminders(spec, newDeadline);
      if (plan.problem) return reply(plan.problem);
      spec = plan.spec ?? spec;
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
    if (times.length) msg += `\n\n${remindersLine(times)}`;
    else if (newDeadline) msg += "\n\n🔕 No upcoming reminders.";
    if (opts.show !== undefined) msg += `\n\n👀 Shows in your daily list ${showDays} days before the deadline.`;
    return reply(msg);
  },
};

export const note = {
  definition: {
    name: "note",
    description: "Take a note (stays in your digest until cleared), or add a note to a task",
    type: 1,
    options: [
      { name: "text", description: "The note", type: 3, required: true, max_length: 1500 },
      { name: "id", description: "Task number from /todo (leave blank for a standalone note)", type: 4, required: false },
      { name: "replace", description: "With id: replace the task's note instead of adding to it", type: 5, required: false },
    ],
  },

  async run({ opts, env }) {
    const text = opts.text.trim();
    if (!text) return reply("⚠️ The note can't be empty.");
    if (opts.id === undefined && opts.replace === true) {
      return reply("⚠️ `replace` is for a task's note, so it needs the task number in `id`. Nothing was saved.");
    }
    if (opts.id === undefined && text.length > 1500) return reply("⚠️ That note is over 1500 characters. Split it into two.");

    if (opts.id === undefined) {
      const id = await addNote(env, text);
      return reply(`🗒️ Noted as #${id}. It'll stay in your digest until you clear it.\n\n${text}`);
    }

    const t = await getOpenByNum(env, opts.id);
    if (!t) return reply(notFound(opts.id));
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

export const notes = {
  definition: {
    name: "notes",
    description: "See your notes (standalone and task notes), clear them, or undo a clear",
    type: 1,
    options: [
      { name: "clear", description: "Note number(s) to clear, e.g. 3 or 3, 5 — or all", type: 3, required: false },
      { name: "undo", description: "Bring back cleared notes: 1 = last clear, 2 = the one before", type: 4, required: false, min_value: 1, max_value: 2 },
    ],
  },

  async run(c) {
    const { opts, env } = c;
    // batch is internal: /t uses it to restore the clear that holds a specific note
    if (opts.batch !== undefined) return restoredReply(env, { batch: opts.batch });

    if (opts.undo !== undefined) {
      if (opts.clear !== undefined) return reply("⚠️ Use either `clear` or `undo`, not both.");
      const clear = (await recentClears(env))[opts.undo - 1];
      if (!clear) return reply("Nothing to undo — only your last 2 note clears are kept.");
      return restoredReply(env, clear);
    }

    const all = await listNotes(env);
    // Notes written on tasks (/add note:, /note id:, /edit note:) are listed here too
    const taskNotes = (await listOpen(env)).filter((t) => t.note).sort((a, b) => a.num - b.num);

    if (opts.clear === undefined) {
      if (!all.length && !taskNotes.length) return reply("🗒️ You have no notes.");
      const blocks = [];
      if (all.length) blocks.push(`**🗒️ Standalone notes**\n${all.map((n) => `**#${n.id}** ${n.text}`).join("\n")}`);
      if (taskNotes.length) {
        const lines = taskNotes.map((t) => `**#${t.num} ${t.title}**\n${t.note.split("\n").map((l) => `> ${l}`).join("\n")}`);
        blocks.push(`**📝 Task notes**\n${lines.join("\n\n")}`);
      }
      const footer = [
        all.length ? "Clear standalone notes: /notes clear: 3 (or 3, 5 or all)" : null,
        taskNotes.length ? "Change a task's note: /note or /edit" : null,
      ]
        .filter(Boolean)
        .join(" · ");
      return replyEmbeds(c, packEmbeds(blocks, { title: "🗒️ Notes", color: COLORS.list, footer }));
    }

    if (!all.length) {
      return reply(
        taskNotes.length
          ? "🗒️ You have no standalone notes to clear. Task notes are changed with `/edit id:N note:none`."
          : "🗒️ You have no notes."
      );
    }

    const want = opts.clear.trim().toLowerCase();
    let gone = all;
    if (want !== "all") {
      const parts = want.replace(/#/g, "").split(/[\s,]+/).filter(Boolean);
      if (!parts.length || !parts.every((x) => /^\d+$/.test(x))) {
        return reply("⚠️ Tell me which note number(s), e.g. `3` or `3, 5`, or `all`. See them with `/notes`.");
      }
      const ids = new Set(parts.map(Number));
      const missing = [...ids].filter((id) => !all.some((n) => n.id === id));
      if (missing.length) return reply(`⚠️ There's no note #${missing.join(", #")}. Nothing was cleared. See them with \`/notes\`.`);
      gone = all.filter((n) => ids.has(n.id));
    }

    await clearNotes(env, gone);
    const block = gone.map((n) => `#${n.id} ${n.text}`).join("\n");
    return replyEmbeds(
      c,
      packEmbeds([block], {
        title: `🧹 Cleared ${gone.length} note${gone.length > 1 ? "s" : ""}`,
        color: COLORS.list,
        footer: "Changed your mind? /undo",
      })
    );
  },
};
