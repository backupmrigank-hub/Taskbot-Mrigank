import { CATEGORIES, DEFAULT_REMIND, FALLBACK_SHOW_DAYS, HIGH_MARK, SHOW_DAYS } from "../config.js";
import { reply } from "../discord.js";
import { scheduleReminders, validateReminderSpec } from "../reminders.js";
import { getTask } from "../tasks.js";
import { formatIST, parseDays, parseDeadlineIST, showFromLabel } from "../time.js";

export const add = {
  definition: {
    name: "add",
    description: "Add a task, event or sub-task",
    type: 1,
    options: [
      { name: "title", description: "What needs doing", type: 3, required: true },
      {
        name: "category",
        description: "What it's for (not needed for sub-tasks)",
        type: 3,
        required: false,
        choices: Object.entries(CATEGORIES).map(([value, name]) => ({ name, value })),
      },
      { name: "deadline", description: "IST, as DD-MM-YYYY HH:MM (e.g. 20-12-2026 18:00)", type: 3, required: false },
      {
        name: "remind",
        description: "e.g. daily:3d, 6h, 1h, +1d (+ = after). Blank = daily:3d, 6h, 3h, 30m. none = off",
        type: 3,
        required: false,
      },
      { name: "parent", description: "Make this a sub-task of this task number", type: 4, required: false },
      { name: "note", description: "Something to remember about this task", type: 3, required: false },
      {
        name: "priority",
        description: "Normal (default) or high",
        type: 3,
        required: false,
        choices: [
          { name: "Normal", value: "normal" },
          { name: "🔴 High", value: "high" },
        ],
      },
      {
        name: "show",
        description: "Days before the deadline it shows in your daily list, e.g. 7d (default by category)",
        type: 3,
        required: false,
      },
    ],
  },

  async run({ opts, env }) {
    // Sub-task? It inherits the parent's category.
    let parent = null;
    let category = opts.category;
    if (opts.parent !== undefined) {
      parent = await getTask(env, opts.parent);
      if (!parent || parent.done) return reply(`⚠️ I can't find an open task #${opts.parent} to attach this to.`);
      if (parent.parent_id) {
        return reply(`⚠️ #${parent.id} is itself a sub-task. Attach this to its main item (#${parent.parent_id}) instead.`);
      }
      category = parent.category;
    }
    if (!category) return reply("⚠️ Pick a category — or use `parent:` to make this a sub-task.");

    let deadline = null;
    if (opts.deadline) {
      deadline = parseDeadlineIST(opts.deadline);
      if (!deadline) return reply("⚠️ Couldn't read that deadline. Use DD-MM-YYYY HH:MM in IST, e.g. 20-12-2026 18:00");
    }

    let showDays = null;
    if (opts.show !== undefined) {
      showDays = parseDays(opts.show);
      if (showDays === null) return reply("⚠️ Couldn't read `show`. Use a number of days, e.g. 7d");
    }

    let spec = null;
    if (deadline) {
      spec = (opts.remind ?? "").trim() || DEFAULT_REMIND;
      const bad = validateReminderSpec(spec);
      if (bad) {
        return reply(`⚠️ Couldn't read reminder "${bad}". Examples: 6h, 30m, 2d, daily:3d, daily:3d@18, +1d, none`);
      }
    } else if (opts.remind && opts.remind.trim().toLowerCase() !== "none") {
      return reply("⚠️ Reminders need a deadline. Add a deadline, or leave `remind` blank.");
    }

    const priority = opts.priority === "high" ? "high" : "normal";
    const note = opts.note?.trim() || null;

    const res = await env.DB
      .prepare(
        "INSERT INTO tasks (title, category, deadline, parent_id, note, remind_spec, show_days, priority) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .bind(opts.title, category, deadline, parent ? parent.id : null, note, spec, showDays, priority)
      .run();
    const id = res.meta.last_row_id;
    const times = deadline ? await scheduleReminders(env, id, spec, deadline) : [];

    let msg = `✅ Added #${id}: ${priority === "high" ? `${HIGH_MARK} ` : ""}**${opts.title}** (${CATEGORIES[category]})`;
    if (parent) msg += `\n↳ sub-task of **${parent.title}** (#${parent.id})`;
    if (deadline) {
      const days = showDays ?? SHOW_DAYS[category] ?? FALLBACK_SHOW_DAYS;
      msg += `\n\n📅 Due ${formatIST(deadline)} IST`;
      msg += `\n👀 In your daily list from ${showFromLabel(deadline, days)}`;
    }
    if (times.length) {
      msg += `\n\n⏰ ${times.length} reminder${times.length > 1 ? "s" : ""} (IST):\n${times.map(formatIST).join(" · ")}`;
    } else if (deadline) {
      msg += "\n\n🔕 No upcoming reminders.";
    }
    if (note) msg += `\n\n📝 ${note}`;
    return reply(msg);
  },
};
