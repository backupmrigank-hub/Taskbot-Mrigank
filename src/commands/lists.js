import { COLORS } from "../config.js";
import { allHandled, dailyEmbeds, dailyTitle, parsePositions, recordChange, setStates, syncDaily } from "../daily.js";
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

// Today's checklist: the items from the digest, tickable for the day
export const daily = {
  definition: {
    name: "daily",
    description: "Today's checklist: see it, tick things off, or cross them off",
    type: 1,
    options: [
      { name: "tick", description: "Done for today: positions (1,3 · 1-3 · all) or words from the title (maybank)", type: 3, required: false },
      { name: "cross", description: "Skipping today: positions or words from the title", type: 3, required: false },
      { name: "untick", description: "Put back to untouched: positions or words from the title (e.g. maybank)", type: 3, required: false },
    ],
  },

  async run(c) {
    const { opts, env } = c;
    const now = new Date();
    let snap = await syncDaily(env, now);

    const changes = [
      ["tick", "tick", "✅ Ticked"],
      ["cross", "cross", "❌ Crossed off"],
      ["untick", null, "↩️ Put back"],
    ].filter(([key]) => opts[key] !== undefined);

    let content;
    if (changes.length) {
      if (!snap.items.length) return reply("Your checklist is empty today, so there's nothing to tick.");
      const valid = new Set(snap.items.map((i) => i.pos));
      const parsed = [];
      for (const [key, state, label] of changes) {
        const p = parsePositions(opts[key], valid, snap.items);
        if (p.error) {
          return reply(`⚠️ I couldn't read ${p.error} for \`${key}\`. Use position numbers like \`1,3\` or \`1-3\` or \`all\`, or words from an item's title like \`maybank\`.`);
        }
        if (p.noMatch) return reply(`⚠️ Nothing on today's checklist matches "${p.noMatch}". Nothing was changed.`);
        if (p.ambiguous) {
          return reply(`⚠️ "${p.ambiguous}" matches more than one item (${p.options.join("; ")}). Be more specific or use the number. Nothing was changed.`);
        }
        if (p.missing) {
          return reply(`⚠️ There's no item ${p.missing.join(", ")} on today's checklist (it has 1–${Math.max(...valid)}). Nothing was changed.`);
        }
        parsed.push({ state, label, positions: p.positions });
      }
      const seen = new Set();
      for (const p of parsed) {
        for (const n of p.positions) {
          if (seen.has(n)) return reply(`⚠️ Item ${n} is in more than one of tick / cross / untick. Nothing was changed.`);
          seen.add(n);
        }
      }
      // Remember what these items were before, so /undo can reverse this change
      const before = [...seen].sort((a, b) => a - b).map((pos) => {
        const it = snap.items.find((i) => i.pos === pos);
        return { pos, title: it.title, state: it.state ?? null };
      });
      for (const p of parsed) await setStates(env, snap.day, p.positions, p.state);
      await recordChange(env, snap.day, before);
      content = parsed
        .map((p) => `${p.label}: ${p.positions.map((n) => `${n}) ${snap.items.find((i) => i.pos === n).title}`).join(", ")}`)
        .join("\n");
      snap = await syncDaily(env, now);
    }

    const note = !changes.length && snap.items.length && allHandled(snap.items) ? "🎉 Everything on today's list is handled." : content;
    return replyEmbeds(c, dailyEmbeds(snap, now, dailyTitle("🗓️ Today's checklist", now)), note);
  },
};
