import { COLORS } from "../config.js";
import { buildDigest } from "../digest.js";
import { reply, replyEmbeds } from "../discord.js";
import { buildTodoBlocks, packEmbeds } from "../render.js";
import { listOpen, progressByParent, upcomingReminderMap } from "../tasks.js";

export const todo = {
  definition: {
    name: "todo",
    description: "Show your to-do list",
    type: 1,
    options: [
      {
        name: "view",
        description: "Default (short) or expanded (sub-tasks, reminders, notes)",
        type: 3,
        required: false,
        choices: [
          { name: "Default", value: "default" },
          { name: "Expanded", value: "expanded" },
        ],
      },
      { name: "id", description: "Expand just this task number (and its sub-tasks)", type: 4, required: false },
    ],
  },

  async run(c) {
    const { opts, env } = c;
    const open = await listOpen(env);
    const progress = await progressByParent(env);
    const expanded = opts.view === "expanded" || opts.id !== undefined;

    let items = open;
    if (opts.id !== undefined) {
      const t = open.find((x) => x.num === opts.id);
      if (!t) return reply(`Couldn't find an open task #${opts.id}.`);
      items = t.parent_id ? [{ ...t, parent_id: null }] : [t, ...open.filter((x) => x.parent_id === t.id)];
    }
    if (!items.length) return reply("🎉 Nothing pending!");

    const reminders = expanded ? await upcomingReminderMap(env) : new Map();
    const blocks = buildTodoBlocks(items, progress, { expanded, reminders });
    const footer = "Finished one? Use /done with its number.";

    if (!expanded) {
      const text = `📝 **To-Do**\n\n${blocks.join("\n\n")}\n\n_${footer}_`;
      if (text.length <= 1900) return reply(text);
    }
    return replyEmbeds(
      c,
      packEmbeds(blocks, {
        title: expanded ? "📝 To-Do (expanded)" : "📝 To-Do",
        color: expanded ? COLORS.expanded : COLORS.list,
        footer,
      })
    );
  },
};

export const today = {
  definition: { name: "today", description: "Show today's digest (same as the morning one)", type: 1 },
  async run(c) {
    return replyEmbeds(c, await buildDigest(c.env, "today"));
  },
};
