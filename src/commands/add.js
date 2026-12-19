import { CATEGORIES, DEFAULT_REMIND, FALLBACK_SHOW_DAYS, HIGH_MARK, SHOW_DAYS } from "../config.js";
import { reply } from "../discord.js";
import { planReminders, saveReminders } from "../reminders.js";
import { summarizeTimes } from "../render.js";
import { getOpenByNum, insertTask } from "../tasks.js";
import { formatIST, parseDays, parseDeadlineIST, showFromLabel } from "../time.js";

// Optional fields, shared by /add and /sub (always listed after the required ones)
const OPTIONAL = [
  { name: "deadline", description: "IST, as DD-MM-YYYY HH:MM (e.g. 20-12-2026 18:00)", type: 3, required: false },
  {
    name: "remind",
    description: "e.g. daily:3d, 6h, every:30m, +1d. Blank = daily:3d, 6h, 3h, 30m. none = off",
    type: 3,
    required: false,
  },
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
  { name: "note", description: "Something to remember about this task", type: 3, required: false },
  {
    name: "show",
    description: "Days before the deadline it shows in your daily list, e.g. 7d (default by category)",
    type: 3,
    required: false,
  },
];

// Shared by /add and /sub
async function createTask({ opts, env }, { isSub }) {
  let parent = null;
  let category = opts.category;
  if (isSub) {
    parent = await getOpenByNum(env, opts.parent);
    if (!parent) return reply(`⚠️ I can't find an open task #${opts.parent} to attach this to.`);
    if (parent.parent_id) {
      return reply(`⚠️ #${parent.num} is itself a sub-task. Sub-tasks can't have sub-tasks — attach it to the main item instead.`);
    }
    category = parent.category; // sub-tasks inherit the main item's category
  }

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
  let plan = { times: [] };
  if (deadline) {
    spec = (opts.remind ?? "").trim() || DEFAULT_REMIND;
    plan = planReminders(spec, deadline);
    if (plan.problem) return reply(plan.problem);
    spec = plan.spec ?? spec; // "today 7pm" is saved as a real date, so rebuilding later doesn't move it
  } else if (opts.remind && opts.remind.trim().toLowerCase() !== "none") {
    return reply("⚠️ Reminders need a deadline. Add a deadline, or leave `remind` blank.");
  }

  const priority = opts.priority === "high" ? "high" : "normal";
  const note = opts.note?.trim() || null;

  const { id, num } = await insertTask(env, {
    title: opts.title,
    category,
    deadline,
    parentId: parent ? parent.id : null,
    note,
    remindSpec: spec,
    showDays,
    priority,
  });
  if (deadline) await saveReminders(env, id, plan.times);

  const times = plan.times;
  let msg = `✅ Added #${num}: ${priority === "high" ? `${HIGH_MARK} ` : ""}**${opts.title}** (${CATEGORIES[category]})`;
  if (parent) msg += `\n↳ sub-task of **${parent.title}** (#${parent.num})`;
  if (deadline) {
    const days = showDays ?? SHOW_DAYS[category] ?? FALLBACK_SHOW_DAYS;
    msg += `\n\n📅 Due ${formatIST(deadline)} IST`;
    msg += `\n👀 In your daily list from ${showFromLabel(deadline, days)}`;
  }
  if (times.length) {
    msg += `\n\n⏰ ${times.length} reminder${times.length > 1 ? "s" : ""} (IST):\n${summarizeTimes(times)}`;
  } else if (deadline) {
    msg += "\n\n🔕 No upcoming reminders.";
  }
  if (note) msg += `\n\n📝 ${note}`;
  return reply(msg);
}

export const add = {
  definition: {
    name: "add",
    description: "Add a task or event",
    type: 1,
    options: [
      { name: "title", description: "What needs doing", type: 3, required: true },
      {
        name: "category",
        description: "What it's for",
        type: 3,
        required: true,
        choices: Object.entries(CATEGORIES).map(([value, name]) => ({ name, value })),
      },
      ...OPTIONAL,
    ],
  },
  run: (c) => createTask(c, { isSub: false }),
};

export const sub = {
  definition: {
    name: "sub",
    description: "Add a sub-task under a main item",
    type: 1,
    options: [
      { name: "parent", description: "Number of the main item (from /todo)", type: 4, required: true },
      { name: "title", description: "What needs doing", type: 3, required: true },
      ...OPTIONAL,
    ],
  },
  run: (c) => createTask(c, { isSub: true }),
};
