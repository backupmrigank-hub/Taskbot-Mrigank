// /t — type what you want in plain English. An LLM (Cloudflare Workers AI, free tier)
// turns the sentence into options for the existing commands, which then run as usual.
import { InteractionResponseType } from "discord-interactions";
import { CATEGORIES } from "../config.js";
import { listOpen } from "../tasks.js";
import { addDaysKey, dateKeyLabel, formatIST, istNowParts, pad2, parseDeadlineIST } from "../time.js";
import { reply } from "../discord.js";
import { add, sub } from "./add.js";
import { today, todo } from "./lists.js";
import { delay, done, edit, note, priority, undo } from "./manage.js";
import { digest } from "./system.js";

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const MAX_ACTIONS = 8;
// /done permanently deletes all but the last 2 finished items, so never finish more than
// that from one message: a misread would otherwise be impossible to /undo.
const MAX_DONE = 2;

const TARGETS = { add, sub, todo, today, done, undo, edit, delay, note, priority, digest };
// The only options the AI is allowed to pass to each command
const ALLOWED = {
  add: ["title", "category", "deadline", "remind", "priority", "note", "show"],
  sub: ["parent", "title", "deadline", "remind", "priority", "note", "show"],
  todo: ["view", "id"],
  today: [],
  done: ["id"],
  undo: ["which"],
  edit: ["id", "title", "category", "deadline", "remind", "priority", "show", "note"],
  delay: ["id", "to", "by", "remind", "show"],
  note: ["id", "text"],
  priority: ["id", "level"],
  digest: ["time"],
};

const str = { type: "string" };
const int = { type: "integer" };
const SCHEMA = {
  type: "object",
  properties: {
    actions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          command: { type: "string", enum: Object.keys(TARGETS) },
          title: str, category: str, deadline: str, remind: str, priority: str,
          note: str, show: str, parent: int, id: int, which: int, view: str,
          to: str, by: str, text: str, level: str, time: str,
        },
        required: ["command"],
      },
    },
    question: str,
  },
  required: ["actions"],
};

function systemPrompt(open, now) {
  const { h, min, dateKey } = istNowParts(now);
  const days = Array.from({ length: 15 }, (_, i) => {
    const k = addDaysKey(dateKey, i);
    const [y, m, d] = k.split("-");
    return `${dateKeyLabel(k)} = ${d}-${m}-${y}${i === 0 ? " (today)" : i === 1 ? " (tomorrow)" : ""}`;
  }).join("\n");
  const [ty, tm, td] = addDaysKey(dateKey, 1).split("-");
  const tomorrow = `${td}-${tm}-${ty}`;
  const tasks = open.length
    ? open.map((t) => `#${t.num} ${t.title} [${t.category}]${t.deadline ? ` due ${formatIST(t.deadline)}` : ""}`).join("\n")
    : "(none)";

  return `You convert a message into commands for a personal to-do bot. Reply with JSON only.
It is now ${pad2(h)}:${pad2(min)} IST. Calendar:
${days}

Open tasks:
${tasks}

Commands:
- add: title, category, and optionally deadline, remind, priority, note, show
- sub: a sub-task. parent (number of the main task; use 0 for the task added earlier in this same message), title, and optionally deadline, remind, priority, note, show
- done: id
- undo: reopen a finished task. which = 1 for the most recently finished (default), 2 for the one before
- edit: id, plus only the fields to change: title, category, deadline, remind, priority, show, note. Use for renaming, changing category, setting a new exact deadline, changing reminders, or replacing a note. deadline "none" removes the deadline, note "none" clears the note, remind "none" turns reminders off
- delay: id, plus to (new deadline) OR by (relative shift like 2d, -1d, 3h, -30m). Can also change remind or show
- note: id, text (adds to the existing note)
- priority: id, level (normal or high)
- todo: show the list. Optional view ("expanded") or id
- today: show today's digest
- digest: time (e.g. 7:30am), changes when the next morning digest arrives

Formats:
- category is one of: ${Object.keys(CATEGORIES).join(", ")}
- deadline and to: DD-MM-YYYY HH:MM, 24-hour IST. Date but no time -> 23:59. "end of day" or "EOD" 23:59, "morning" 09:00, "afternoon" 15:00, "evening" 18:00, "night" 21:00. For meetings and events the deadline is the start time.
- remind: comma-separated. 6h / 30m / 2d = that long before the deadline; daily:3d = every day for 3 days before; daily:3d@18 = same at 6 PM; every:30m = repeat until the deadline; every:30m@3h = repeat only in the last 3 hours; +1d = after the deadline; none = off
- show: days before the deadline it appears in the daily list, e.g. 7d

Output format: {"actions": [{"command": "...", ...fields}], "question": "..."}
"actions" must contain at least one action whenever the message asks for anything. Leave it empty ONLY when you are asking a question in "question".

Examples:
"show me my to-do" -> {"actions":[{"command":"todo"}]}
"what's on today" -> {"actions":[{"command":"today"}]}
"stats assignment due tomorrow end of day" -> {"actions":[{"command":"add","title":"Stats assignment","category":"academics","deadline":"${tomorrow} 23:59"}]}
"club meeting tomorrow 4pm, important" -> {"actions":[{"command":"add","title":"Club meeting","category":"event","deadline":"${tomorrow} 16:00","priority":"high"}]}
"buy a notebook" -> {"actions":[{"command":"add","title":"Buy a notebook","category":"academics"}]}
"undo that" -> {"actions":[{"command":"undo"}]}
A message that just names a thing to do, with or without a date, is an add.

Rules:
- Only include a field if the message gives it or clearly implies it. Never invent a deadline, reminder or note. Leave remind out unless reminders are mentioned.
- title is short and clean, without the date or filler words.
- One action per thing to do; a message can contain several.
- For done, delay, note, priority: match the task by meaning to the open tasks above and use its number. If no task matches, or more than one could, return "actions": [] and put a short clarifying question in "question". Never guess which task.
- To remind about something at a specific clock time with no other deadline, make that time the deadline and set remind to 0m.`;
}

// Tidy up near-misses in dates: 20/12/2026, 2026-12-20 18:00, a date with no time
export function fixDeadline(text) {
  const s = String(text).trim().replace(/[/.]/g, "-").replace("T", " ");
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}:\d{2}).*)?$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]} ${m[4] ?? "23:59"}`;
  m = s.match(/^(\d{1,2}-\d{1,2}-\d{4})(?:\s+(\d{1,2}:\d{2}))?$/);
  if (m) return `${m[1]} ${m[2] ?? "23:59"}`;
  return s;
}

function cleanOpts(action) {
  const opts = {};
  for (const key of ALLOWED[action.command]) {
    let v = action[key];
    if (v === undefined || v === null || v === "") continue;
    if (key === "id" || key === "parent" || key === "which") {
      v = Number(v);
      if (!Number.isInteger(v)) continue;
    } else {
      v = String(v).trim();
      if (!v) continue;
    }
    if (key === "deadline" || key === "to") v = fixDeadline(v);
    opts[key] = v;
  }
  if (action.command === "add" && !(opts.category in CATEGORIES)) opts.category = "academics";
  if (action.command === "edit") {
    if (opts.category !== undefined && !(opts.category in CATEGORIES)) delete opts.category;
    if (opts.priority !== undefined && !["normal", "high"].includes(opts.priority)) delete opts.priority;
  }
  if (action.command === "undo" && ![1, 2].includes(opts.which)) delete opts.which;
  return opts;
}

function readJSON(raw) {
  if (raw && typeof raw === "object") return raw;
  const m = String(raw ?? "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

async function understand(env, text) {
  const open = await listOpen(env);
  const messages = [
    { role: "system", content: systemPrompt(open, new Date()) },
    { role: "user", content: text },
  ];
  // First try with JSON mode; if that errors or comes back empty, try once more without it.
  const attempts = [{ response_format: { type: "json_schema", json_schema: SCHEMA } }, {}];
  const seen = [];
  for (const extra of attempts) {
    try {
      const out = await env.AI.run(MODEL, { messages, temperature: 0, max_tokens: 800, ...extra });
      const raw = out.response ?? out.choices?.[0]?.message?.content;
      let parsed = readJSON(raw);
      if (parsed?.command) parsed = { actions: [parsed] }; // a single action without the wrapper
      if (Array.isArray(parsed?.actions) && (parsed.actions.length || parsed.question)) return parsed;
      seen.push((typeof raw === "string" ? raw : JSON.stringify(raw ?? out)).slice(0, 300));
    } catch (e) {
      seen.push(`error: ${e.message.slice(0, 300)}`);
    }
  }
  throw new Error(seen.map((x, i) => `try ${i + 1}: ${x}`).join(" | "));
}

async function runAction(c, action, lastAdded) {
  const cmd = TARGETS[action.command];
  if (!cmd) return { content: `⚠️ I don't know how to do "${action.command}".` };
  const opts = cleanOpts(action);

  if (action.command === "sub" && !opts.parent) {
    if (!lastAdded) return { content: `⚠️ I wasn't sure which task "${opts.title}" goes under.` };
    opts.parent = lastAdded;
  }
  const required = cmd.definition.options?.filter((o) => o.required).map((o) => o.name) ?? [];
  const missing = required.filter((k) => opts[k] === undefined);
  if (missing.length) return { content: `⚠️ I couldn't work out the ${missing.join(", ")} for \`/${action.command}\`. Try saying it with a bit more detail.` };
  if (action.command === "priority" && !["normal", "high"].includes(opts.level)) {
    return { content: "⚠️ Priority can only be normal or high." };
  }
  const when = opts.deadline ?? opts.to;
  const iso = when && parseDeadlineIST(when);
  if (iso && new Date(iso) < new Date()) {
    return { content: `⚠️ I read the deadline as ${formatIST(iso)}, which has already passed, so I didn't save it. Try again with the date.` };
  }

  const res = await cmd.run({ ...c, opts });
  return (await res.json()).data;
}

async function call(c, method, path, payload) {
  const res = await fetch(`https://discord.com/api/v10/webhooks/${c.env.DISCORD_APP_ID}/${c.interaction.token}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) console.error("discord", method, res.status, await res.text());
}

async function work(c) {
  const text = c.opts.text;
  const quote = `> ${text.slice(0, 300).replace(/\n/g, " ")}\n`;
  let parsed;
  try {
    parsed = await understand(c.env, text);
  } catch (e) {
    console.error("nl:", e.message);
    return call(c, "PATCH", "/messages/@original", {
      content: `${quote}⚠️ The AI didn't come back with something usable (${e.message.slice(0, 700)}). Nothing was changed. Try again, or use the normal commands.`,
    });
  }

  const texts = [];
  const embeds = [];
  let lastAdded = null;
  let dones = 0;
  for (const action of parsed.actions.slice(0, MAX_ACTIONS)) {
    if (action.command === "done" && ++dones > MAX_DONE) {
      texts.push(`⚠️ Left #${action.id} open. I only finish ${MAX_DONE} tasks per message, because only the last ${MAX_DONE} can be undone. Send it again if you meant it.`);
      continue;
    }
    let data;
    try {
      data = await runAction(c, action, lastAdded);
    } catch (e) {
      console.error(e);
      data = { content: `⚠️ Something broke on \`/${action.command}\`: ${e.message}` };
    }
    if (data.content) {
      texts.push(data.content);
      const m = action.command === "add" && data.content.match(/^✅ Added #(\d+)/);
      if (m) lastAdded = Number(m[1]);
    }
    if (data.embeds) embeds.push(data.embeds);
  }
  if (parsed.actions.length > MAX_ACTIONS) texts.push(`⚠️ I only did the first ${MAX_ACTIONS}. Send the rest separately.`);
  if (!texts.length && !embeds.length) texts.push(parsed.question || "🤔 I couldn't find anything to do in that. Could you rephrase it?");

  // Discord caps a message at 2000 characters, so split long replies
  const messages = [];
  let cur = quote;
  for (const t of texts) {
    const piece = t.slice(0, 1900);
    if (cur.length + piece.length + 2 > 2000) {
      messages.push({ content: cur });
      cur = piece;
    } else {
      cur += cur === quote ? piece : `\n\n${piece}`;
    }
  }
  messages.push({ content: cur });
  embeds.forEach((e, i) => {
    if (i === 0) messages[0].embeds = e;
    else messages.push({ embeds: e });
  });

  await call(c, "PATCH", "/messages/@original", messages[0]);
  for (const m of messages.slice(1)) await call(c, "POST", "", m);
}

export const t = {
  definition: {
    name: "t",
    description: "Tell the bot what you want in plain English",
    type: 1,
    options: [{ name: "text", description: "e.g. micro assignment due friday 6pm, high priority", type: 3, required: true }],
  },
  run(c) {
    const userId = c.interaction.member?.user?.id ?? c.interaction.user?.id;
    if (userId !== c.env.MY_USER_ID) return reply("This bot is private.");
    // The AI takes longer than Discord's 3-second limit: say "thinking…" now, edit the reply when done
    c.ctx.waitUntil(work(c));
    return Response.json({ type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
  },
};
