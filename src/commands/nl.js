// /t — type what you want in plain English. An LLM (Cloudflare Workers AI, free tier)
// turns the sentence into options for the existing commands, which then run as usual.
import { InteractionResponseType } from "discord-interactions";
import { CATEGORIES } from "../config.js";
import { syncDaily } from "../daily.js";
import { clearedNotes, getOpenByNum, getTask, listNotes, listOpen, recentClears, recentFinished } from "../tasks.js";
import { addDaysKey, dateKeyLabel, dayDiffIST, formatIST, istNowParts, pad2, parseDeadlineIST, parseShift } from "../time.js";
import { reply } from "../discord.js";
import { add, sub } from "./add.js";
import { daily, today, todo } from "./lists.js";
import { delay, done, edit, note, notes, priority, undo } from "./manage.js";
import { digest } from "./system.js";

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

// Discord is told "thinking..." straight away and the real answer is edited in later. Cloudflare only keeps a
// Worker alive for about 30 seconds after it has answered Discord, so the whole job gets a hard budget and
// every path ends in an edit, never a message stuck on "thinking...".
const BUDGET_MS = 24000; // the whole job
const FIRST_TRY_MS = 14000; // the first AI call, so a slow one still leaves time for a retry
const budgetOf = (env) => Number(env.T_BUDGET_MS) || BUDGET_MS; // T_BUDGET_MS: optional override (used by tests)

function timeLimit(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${(ms / 1000).toFixed(ms < 3000 ? 1 : 0)}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
const MAX_ACTIONS = 8;
// /done permanently deletes all but the last 2 finished items, so never finish more than
// that from one message: a misread would otherwise be impossible to /undo.
const MAX_DONE = 2;
// Finished tasks are shown to the model as #901, #902, ... so it can refer to them
const FINISHED_REF = 900;

const TARGETS = { add, sub, todo, today, daily, done, undo, edit, delay, note, notes, priority, digest };
// The only options the AI is allowed to pass to each command
const ALLOWED = {
  add: ["title", "category", "deadline", "remind", "priority", "note", "show"],
  sub: ["parent", "title", "deadline", "remind", "priority", "note", "show"],
  todo: ["view", "id"],
  today: [],
  daily: ["tick", "cross", "untick"],
  done: ["id"],
  undo: ["which", "id"],
  edit: ["id", "title", "category", "deadline", "remind", "priority", "show", "note"],
  delay: ["id", "to", "by", "remind", "show"],
  note: ["id", "text"],
  notes: ["clear", "undo", "restore"],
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
          to: str, by: str, text: str, clear: str, undo: int, restore: int, level: str, time: str, tick: str, cross: str, untick: str,
        },
        required: ["command"],
      },
    },
    question: str,
  },
  required: ["actions"],
};

function systemPrompt({ open, finished, savedNotes, cleared, checklist }, now) {
  const finishedList = finished.length
    ? finished.map((t, i) => `#${FINISHED_REF + i + 1} ${t.title}`).join("\n")
    : "(none)";
  const clearedList = cleared.length ? cleared.map((n) => `#${n.id} ${n.text.slice(0, 200)}`).join("\n") : "(none)";
  const noteList = savedNotes.length ? savedNotes.map((n) => `#${n.id} ${n.text.slice(0, 200)}`).join("\n") : "(none)";
  const { h, min, dayKey: dateKey } = istNowParts(now); // days change at 3 AM, so "today" is the 3 AM-to-3 AM day
  const days = Array.from({ length: 15 }, (_, i) => {
    const k = addDaysKey(dateKey, i);
    const [y, m, d] = k.split("-");
    return `${dateKeyLabel(k)} = ${d}-${m}-${y}${i === 0 ? " (today)" : i === 1 ? " (tomorrow)" : ""}`;
  }).join("\n");
  const [ty, tm, td] = addDaysKey(dateKey, 1).split("-");
  const tomorrow = `${td}-${tm}-${ty}`;
  const [dy, dm, dd] = addDaysKey(dateKey, 2).split("-");
  const dayAfter = `${dd}-${dm}-${dy}`;
  const stateWord = { done: " (finished)", tick: " (ticked)", cross: " (crossed)", moved: " (moved away)", pending: "" };
  const checklistList = checklist.length
    ? checklist.map((i) => `${i.pos}) ${i.title}${i.parent_title ? ` (${i.parent_title})` : ""}${stateWord[i.status] ?? ""}`).join("\n")
    : "(empty)";
  const tasks = open.length
    ? open.map((t) => `#${t.num} ${t.title} [${t.category}]${t.deadline ? ` due ${formatIST(t.deadline)}` : ""}`).join("\n")
    : "(none)";

  return `You convert a message into commands for a personal to-do bot. Reply with JSON only.
It is now ${pad2(h)}:${pad2(min)} IST. Days change at 3 AM, so before 3 AM "today" is still the previous date. Calendar:
${days}

Open tasks:
${tasks}

Recently finished tasks (not open, but can be brought back with undo):
${finishedList}

Recently cleared notes (can be brought back):
${clearedList}

Saved notes (separate from tasks, with their own numbers):
${noteList}

Today's checklist (the digest items, with fixed POSITION numbers; these are not task numbers):
${checklistList}

Commands:
- add: title, category, and optionally deadline, remind, priority, note, show
- sub: a sub-task. parent (number of the main task; use 0 for the task added earlier in this same message), title, and optionally deadline, remind, priority, note, show
- done: id
- undo: reopens a finished task. If the message names or describes the task, set id to its number (901, 902, ...) from the recently finished list. With no fields at all ("undo that"), it reverses the last thing: a finished task or cleared notes. which = 1 for "the last task I finished", 2 for the one before. To bring back a task AND change it, do the undo first and use the same 9xx number as id in the later action. undo is ONLY for tasks in the recently finished list above (or cleared notes). A checklist item that is ticked or crossed is NOT a finished task: to put it back use daily untick
- edit: id, plus only the fields to change: title, category, deadline, remind, priority, show, note. Use for renaming, changing category, setting a new exact deadline, changing reminders, or replacing a note. deadline "none" removes the deadline, note "none" clears the note, remind "none" turns reminders off
- delay: id, plus to (new deadline) OR by (relative shift like 2d, -1d, 3h, -30m). Can also change remind or show
- note: text, and optionally id. WITHOUT id it is a standalone note that stays in the digest until cleared ("take a note ...", "note down ..."). WITH id it is added to that task, only when the message says it is about one of the open tasks
- notes: show the saved notes: both the standalone notes and the notes attached to tasks. To delete some (standalone notes only), add clear: the note number(s) from the saved notes list, e.g. "3" or "3,5", in ONE action. clear "all" only if the message explicitly says all notes. If it's unclear which note, ask in "question". To bring back cleared notes: restore: the note's number from the recently cleared list if the message says which one, otherwise undo: 1 (last clear) or 2 (the one before)
- priority: id, level (normal or high)
- todo: show the list. Optional view ("expanded") or id
- today: show today's digest
- daily: today's checklist. With no fields it shows the checklist. tick / cross / untick take POSITION numbers from today's checklist above (not task numbers), e.g. "1,3", "1-3" or "all". tick = done for today (the task itself stays open), cross = skipping it today, untick = put it back ("open X again for today", "unfinished", "bring back X" or "undo the tick" for an item that is ticked or crossed on the checklist). Use it ONLY when the message says "for today", "today's", "tick", "cross off", "skip", "not today" or similar about an item on the checklist. A plain "done with X" / "finished X" means finish the whole task (done). If it is unclear which of the two is meant, ask in "question"
- digest: time (e.g. 7:30am), changes when the next morning digest arrives

Formats:
- category is one of: ${Object.keys(CATEGORIES).join(", ")}
- deadline and to: DD-MM-YYYY HH:MM, 24-hour IST. Date but no time -> 23:59. "end of day" or "EOD" 23:59, "morning" 09:00, "afternoon" 15:00, "evening" 18:00, "night" 21:00. For meetings and events the deadline is the start time.
- remind: a comma-separated list, mix freely. 6h / 30m / 2d = that long before the deadline; +1d = after the deadline; daily:3d = every day for the 3 days before the deadline at 9 AM, daily:3d@18 = same at 6 PM; daily@15:00 = every day from today until the deadline at 3 PM; every:30m = repeat every 30 minutes until the deadline, every:30m@3h = repeat only in the last 3 hours; a clock time like 18:00 or 6pm = that time on the DEADLINE's day; today 19:00 or tomorrow 14:00 = that time today or tomorrow; DD-MM-YYYY HH:MM = one exact moment (use this for any other specific day, e.g. "7pm the day after tomorrow": read the date from the calendar above); none = off. Always write clock times in 24-hour form
- show: when the task starts appearing in the daily digest/list. "today" = from today; a date DD-MM-YYYY = from that date; 7d = 7 days before the deadline; "default" = back to normal (edit only). Don't do the date math yourself.

Output format: {"actions": [{"command": "...", ...fields}], "question": "..."}
"actions" must contain at least one action whenever the message asks for anything. Leave it empty ONLY when you are asking a question in "question".

Examples:
"show me my to-do" -> {"actions":[{"command":"todo"}]}
"what's on today" -> {"actions":[{"command":"today"}]}
"stats assignment due tomorrow end of day" -> {"actions":[{"command":"add","title":"Stats assignment","category":"academics","deadline":"${tomorrow} 23:59"}]}
"club meeting tomorrow 4pm, important" -> {"actions":[{"command":"add","title":"Club meeting","category":"event","deadline":"${tomorrow} 16:00","priority":"high"}]}
"buy a notebook" -> {"actions":[{"command":"add","title":"Buy a notebook","category":"academics"}]}
"undo that" -> {"actions":[{"command":"undo"}]}
"reopen the last task I finished" -> {"actions":[{"command":"undo","which":1}]}
"bring back the note I deleted" -> {"actions":[{"command":"notes","undo":1}]}
The next examples also assume a recently finished task "#901 Finance essay".
"mark the quiz as done, bring back the finance essay" -> {"actions":[{"command":"undo","id":901},{"command":"done","id":41}]}
"reopen finance essay and make it urgent" -> {"actions":[{"command":"undo","id":901},{"command":"priority","id":901,"level":"high"}]}
"bring back the one I finished before that" -> {"actions":[{"command":"undo","which":2}]}
The next examples assume today's checklist is "1) Macro exam", "2) Stats quiz" and "3) Read chapter 4".
"I'm done with the macro exam for today" -> {"actions":[{"command":"daily","tick":"1"}]}
"tick off macro and the stats quiz" -> {"actions":[{"command":"daily","tick":"1,2"}]}
"skip the stats quiz today" -> {"actions":[{"command":"daily","cross":"2"}]}
"tick 1 and 3, cross 2" -> {"actions":[{"command":"daily","tick":"1,3","cross":"2"}]}
"untick macro" -> {"actions":[{"command":"daily","untick":"1"}]}
"actually open the stats quiz again for today (unfinished)" -> {"actions":[{"command":"daily","untick":"2"}]}
"bring back the macro exam I crossed off today" -> {"actions":[{"command":"daily","untick":"1"}]}
"tick everything" -> {"actions":[{"command":"daily","tick":"all"}]}
"what's left on my daily to-do" -> {"actions":[{"command":"daily"}]}
The next examples assume an open task "#41 Marketing quiz". Always take the real number from the open tasks list.
"show the marketing quiz on my digest from today itself" -> {"actions":[{"command":"edit","id":41,"show":"today"}]}
"start showing the quiz 5 days before" -> {"actions":[{"command":"edit","id":41,"show":"5d"}]}
"rename the quiz to marketing midterm" -> {"actions":[{"command":"edit","id":41,"title":"Marketing midterm"}]}
"move the quiz to club" -> {"actions":[{"command":"edit","id":41,"category":"club"}]}
"quiz has no deadline anymore" -> {"actions":[{"command":"edit","id":41,"deadline":"none"}]}
"quiz is now due tomorrow 5pm" -> {"actions":[{"command":"edit","id":41,"deadline":"${tomorrow} 17:00"}]}
"remind me 2 hours before the quiz" -> {"actions":[{"command":"edit","id":41,"remind":"2h"}]}
"stop reminding me about the quiz" -> {"actions":[{"command":"edit","id":41,"remind":"none"}]}
"remind me at 12pm and 1pm on the day of the quiz" -> {"actions":[{"command":"edit","id":41,"remind":"12:00, 13:00"}]}
"remind me every day at 3pm and 11pm" -> {"actions":[{"command":"edit","id":41,"remind":"daily@15:00, daily@23:00"}]}
"remind me every day at 3pm, and once at 7pm the day after tomorrow" -> {"actions":[{"command":"edit","id":41,"remind":"daily@15:00, ${dayAfter} 19:00"}]}
"remind me at 7pm today" -> {"actions":[{"command":"edit","id":41,"remind":"today 19:00"}]}
"add stats quiz due tomorrow 2pm, remind me at 12pm and 1pm" -> {"actions":[{"command":"add","title":"Stats quiz","category":"academics","deadline":"${tomorrow} 14:00","remind":"12:00, 13:00"}]}
"push the quiz by a week" -> {"actions":[{"command":"delay","id":41,"by":"7d"}]}
"done with the quiz" -> {"actions":[{"command":"done","id":41}]}
"take a note: ask prof about the internship letter" -> {"actions":[{"command":"note","text":"ask prof about the internship letter"}]}
"note down that I need to carry my ID card tomorrow" -> {"actions":[{"command":"note","text":"Carry my ID card"}]}
"show my notes" -> {"actions":[{"command":"notes"}]}
"do I have any notes for my to-dos?" -> {"actions":[{"command":"notes"}]}
"clear note 3 and 5" -> {"actions":[{"command":"notes","clear":"3,5"}]}
"clear all my notes" -> {"actions":[{"command":"notes","clear":"all"}]}
"note on the quiz: chapters 3 to 5" -> {"actions":[{"command":"note","id":41,"text":"chapters 3 to 5"}]}
"the quiz is urgent" -> {"actions":[{"command":"priority","id":41,"level":"high"}]}
"add revise slides under the quiz" -> {"actions":[{"command":"sub","parent":41,"title":"Revise slides"}]}
"show me everything about the quiz" -> {"actions":[{"command":"todo","id":41}]}
"show my full list with reminders" -> {"actions":[{"command":"todo","view":"expanded"}]}
"send tomorrow's digest at 7:30" -> {"actions":[{"command":"digest","time":"7:30"}]}
A message that just names a thing to do, with or without a date, is an add. But if it says "take a note" or "note down", it is a note, not an add.

Rules:
- Only include a field if the message gives it or clearly implies it. Never invent a deadline, reminder or note. Leave remind out unless reminders are mentioned.
- title is short and clean, without the date or filler words.
- One action per thing to do; a message can contain several.
- For done, edit, delay, priority, and notes that are about a task: match the task by meaning to the open tasks above and use its number. If no task matches, or more than one could, don't guess: leave that action out and put a short clarifying question in "question". Still return the actions for the parts of the message that are clear.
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

// Exact dates inside a reminder list ("2026-12-19 12:00", "19/12/2026 12:00") -> DD-MM-YYYY HH:MM
function fixRemindDates(text) {
  return text
    .split(",")
    .map((tok) => {
      const t = tok.trim();
      return /\d{4}/.test(t) && /\d{1,2}:\d{2}/.test(t) ? fixDeadline(t) : t;
    })
    .join(", ");
}

// "2 days" -> "2d", "1 week" -> "7d", "30 minutes before" -> "30m"
function shortDurations(text) {
  return text
    .replace(/\b(?:a|an|one)\s+(?=week|day|hour|hr|minute|min)/gi, "1 ")
    .replace(/(\d+)\s*(?:weeks?|w)\b/gi, (_, n) => `${n * 7}d`)
    .replace(/(\d+)\s*days?\b/gi, "$1d")
    .replace(/(\d+)\s*(?:hours?|hrs?)\b/gi, "$1h")
    .replace(/(\d+)\s*(?:minutes?|mins?)\b/gi, "$1m")
    .replace(/\s+before\b/gi, "")
    .trim();
}

// What a command still needs before it can run, or null if it's complete
function problemWith(action) {
  const c = action.command;
  if (!TARGETS[c]) return `"${c}" is not a command`;
  const o = cleanOpts(action);
  const has = (...keys) => keys.some((k) => o[k] !== undefined);
  if (["done", "edit", "delay", "priority"].includes(c) && !has("id")) return `${c} needs id`;
  if (["add", "sub"].includes(c) && !has("title")) return `${c} needs title`;
  if (c === "sub" && !has("parent") && action.parent !== 0) return "sub needs parent";
  if (c === "note" && !has("text")) return "note needs text";
  if (c === "priority" && !["normal", "high"].includes(o.level)) return "priority needs level: normal or high";
  if (c === "edit" && !has("title", "category", "deadline", "remind", "priority", "show", "note"))
    return "edit needs at least one field to change (title, category, deadline, remind, priority, show or note) with its new value";
  if (c === "delay" && !has("to", "by", "remind", "show")) return "delay needs to, by, remind or show";
  return null;
}

// Turns show: "today" or a date into the "Nd before the deadline" the commands expect
async function resolveShow(env, command, opts) {
  if (opts.show === undefined) return null;
  const v = opts.show.toLowerCase();
  const dated = fixDeadline(v).match(/^(\d{1,2})-(\d{1,2})-(\d{4}) /);
  if (v !== "today" && !dated) {
    opts.show = v === "default" ? v : shortDurations(v);
    return null;
  }
  let deadline = null;
  const given = opts.deadline ?? opts.to;
  if (given) {
    if (given.toLowerCase() !== "none") {
      deadline = parseDeadlineIST(given);
      if (!deadline) return null; // the command will report the bad deadline
    }
  } else if (command === "edit" || command === "delay") {
    const task = await getOpenByNum(env, opts.id);
    if (!task) {
      delete opts.show;
      return `Couldn't find an open task #${opts.id}.`;
    }
    deadline = task.deadline;
    if (deadline && opts.by) deadline = new Date(new Date(deadline).getTime() + (parseShift(opts.by) ?? 0)).toISOString();
  }
  if (!deadline) return "⚠️ Only tasks with a deadline appear in the digest. Give it a deadline first, e.g. `/t macro exam is on 22nd dec 10am, show it from today`.";
  let from = new Date();
  if (dated) from = new Date(Date.UTC(dated[3], dated[2] - 1, dated[1], 6));
  opts.show = `${Math.max(0, dayDiffIST(deadline, from))}d`;
  return null;
}

function cleanOpts(action) {
  const opts = {};
  for (const key of ALLOWED[action.command]) {
    let v = action[key];
    if (v === undefined || v === null || v === "") continue;
    if (key === "id" || key === "parent" || key === "which" || key === "undo" || key === "restore") {
      v = Number(v);
      if (!Number.isInteger(v)) continue;
    } else {
      v = String(v).trim();
      if (!v) continue;
    }
    if (key === "deadline" || key === "to") v = fixDeadline(v);
    if (key === "by") v = shortDurations(v);
    if (key === "remind") v = fixRemindDates(shortDurations(v));
    if (key === "level" || key === "priority") {
      v = v.toLowerCase();
      if (["urgent", "important"].includes(v)) v = "high";
    }
    opts[key] = v;
  }
  if (action.command === "add" && !(opts.category in CATEGORIES)) opts.category = "academics";
  if (action.command === "edit") {
    if (opts.category !== undefined && !(opts.category in CATEGORIES)) delete opts.category;
    if (opts.priority !== undefined && !["normal", "high"].includes(opts.priority)) delete opts.priority;
  }
  if (action.command === "undo" && ![1, 2].includes(opts.which)) delete opts.which;
  if (action.command === "notes" && ![1, 2].includes(opts.undo)) delete opts.undo;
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
  // What exists *before* anything runs. Every number the model returns refers to this.
  const snapshot = {
    open: await listOpen(env),
    finished: await recentFinished(env, 10),
    savedNotes: await listNotes(env),
    cleared: await clearedNotes(env),
    clears: await recentClears(env),
    checklist: await syncDaily(env, new Date()).then((r) => r.items).catch(() => []),
  };
  const messages = [
    { role: "system", content: systemPrompt(snapshot, new Date()) },
    { role: "user", content: text },
  ];
  // First try with JSON mode; if that errors or comes back empty, try once more without it.
  const attempts = [{ response_format: { type: "json_schema", json_schema: SCHEMA } }, {}];
  const seen = [];
  let incomplete = null;
  const startedAt = Date.now();
  // The AI part gets a little less than the whole job, so its own (informative) message wins and the outer backstop only fires if something else hangs
  const budget = budgetOf(env) * 0.75;
  for (const [attempt, extra] of attempts.entries()) {
    const left = budget - (Date.now() - startedAt);
    if (left < Math.min(3000, budget / 4)) {
      seen.push("ran out of time");
      break;
    }
    try {
      const out = await timeLimit(
        env.AI.run(MODEL, { messages, temperature: 0, max_tokens: 800, ...extra }),
        attempt === 0 ? Math.min(FIRST_TRY_MS, left, budget * 0.6) : left,
        "The AI"
      );
      const raw = out.response ?? out.choices?.[0]?.message?.content;
      let parsed = readJSON(raw);
      if (parsed?.command) parsed = { actions: [parsed] }; // a single action without the wrapper
      if (Array.isArray(parsed?.actions) && (parsed.actions.length || parsed.question)) {
        const problems = parsed.actions.map(problemWith).filter(Boolean);
        if (!problems.length) return { ...parsed, snapshot };
        incomplete = { ...parsed, snapshot };
        messages.push(
          { role: "assistant", content: JSON.stringify(parsed) },
          { role: "user", content: `That answer is incomplete: ${problems.join("; ")}. Send the full corrected JSON for my original message. If I really didn't give the information, return "actions": [] and ask me for it in "question".` }
        );
        continue;
      }
      seen.push((typeof raw === "string" ? raw : JSON.stringify(raw ?? out)).slice(0, 300));
    } catch (e) {
      seen.push(`error: ${e.message.slice(0, 300)}`);
    }
  }
  if (incomplete) return incomplete; // runAction explains what's missing
  throw new Error(seen.map((x, i) => `try ${i + 1}: ${x}`).join(" | "));
}

const isRestore = (a) => a.command === "undo" || (a.command === "notes" && (a.undo || a.restore));

// Task numbers are reused and "the last finished task" changes as actions run, so work out
// which actual task or clear each action means *before* running any of them.
// Words in a message that could name a task (short and filler words ignored)
const STOP = new Set(["the", "and", "for", "with", "task", "this", "that", "from", "next", "today", "again", "bring", "back", "open", "mark", "list", "daily", "tick", "done", "unfinished", "actually", "crossed", "checklist", "undo"]);
const wordsOf = (s) => (String(s).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w));

// The one checklist item that is ticked or crossed and that the message names, or null
function checklistHit(text, checklist) {
  const said = new Set(wordsOf(text));
  const scored = (checklist ?? [])
    .filter((i) => i.status === "tick" || i.status === "cross")
    .map((i) => ({ i, score: wordsOf(i.title).filter((w) => said.has(w)).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length || (scored[1] && scored[1].score === scored[0].score)) return null;
  return scored[0].i;
}

function pin(action, snap, text = "") {
  const a = { ...action };
  const finishedAt = (n) => snap.finished[Number(n) - FINISHED_REF - 1];
  if (a.command === "undo") {
    const which = Number(a.which);
    const target = a.id != null ? finishedAt(a.id) : [1, 2].includes(which) ? snap.finished[which - 1] : null;
    // A ticked or crossed checklist item is not a finished task. "Open Maybank again for today" means untick,
    // whatever the AI picked, as long as the message names that item and no finished task.
    const said = new Set(wordsOf(text));
    const namesFinished = snap.finished.some((t) => wordsOf(t.title).some((w) => said.has(w)));
    const hit = !namesFinished ? checklistHit(text, snap.checklist) : null;
    if (hit && (!target || a.id == null) && a.task_id === undefined) {
      a.command = "daily";
      a.untick = String(hit.pos);
      delete a.id;
      delete a.which;
    } else if (target) a.taskId = target.id;
    else if (a.id != null || [1, 2].includes(which)) {
      a.problem = "⚠️ I couldn't find that in your recently finished tasks (only the last 2 are kept). If you meant something you ticked or crossed on today's checklist, say e.g. `/t untick maybank`.";
    }
  } else if (a.command === "notes") {
    let batch;
    if (a.restore != null) batch = snap.cleared.find((n) => n.id === Number(a.restore))?.batch;
    else if ([1, 2].includes(Number(a.undo))) batch = snap.clears[Number(a.undo) - 1]?.batch;
    if (batch) a.batch = batch;
    else if (a.restore != null || a.undo) a.problem = "⚠️ I couldn't find that in your recently cleared notes. Only the last 2 clears are kept.";
  } else {
    const key = a.command === "sub" ? "parent" : "id";
    if (a[key] != null && a.command !== "add") {
      const target = snap.open.find((t) => t.num === Number(a[key])) ?? finishedAt(a[key]);
      if (target) a.pinned = { key, id: target.id, title: target.title };
    }
  }
  return a;
}

async function runAction(c, action, lastAdded) {
  if (action.problem) return { content: action.problem };
  const cmd = TARGETS[action.command];
  if (!cmd) return { content: `⚠️ I don't know how to do "${action.command}".` };
  const opts = cleanOpts(action);
  if (action.taskId !== undefined) opts.task_id = action.taskId;
  if (action.batch !== undefined) opts.batch = action.batch;
  if (action.pinned) {
    // Look up the task's number as it is now
    const task = await getTask(c.env, action.pinned.id);
    if (!task || task.done) return { content: `⚠️ **${action.pinned.title}** is finished, so I didn't run \`/${action.command}\` on it. Bring it back first.` };
    opts[action.pinned.key] = task.num;
  }

  if (action.command === "notes" && opts.clear !== undefined) {
    // Don't trust the model alone with deleting notes: the message itself has to ask for it
    const said = c.opts.text.toLowerCase();
    if (!/\bnotes?\b/.test(said)) {
      return { content: "⚠️ That looked like it would clear notes, but I wasn't sure you meant to, so I didn't. Try `/t clear the ... note` or `/notes clear:3`." };
    }
    const saysAllNotes = /\b(all|every)( of)?( the| my)*( saved)? notes?\b|\bnotes?,? all\b|\beverything in( my)? notes\b/.test(said);
    if (opts.clear.trim().toLowerCase() === "all" && !saysAllNotes) {
      return { content: "⚠️ I didn't clear anything. If you want every note gone, say `/t clear all my notes`." };
    }
  }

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
  const showProblem = await resolveShow(c.env, action.command, opts);
  if (showProblem) return { content: showProblem };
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

async function workInner(c) {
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
  let clears = 0;
  // Restores run first, so a "done" in the same message can't push the wanted task out of the undo buffer
  const planned = parsed.actions.slice(0, MAX_ACTIONS).map((a) => pin(a, parsed.snapshot, text));
  planned.sort((a, b) => isRestore(b) - isRestore(a));
  for (const action of planned) {
    if (action.command === "done" && ++dones > MAX_DONE) {
      texts.push(`⚠️ Left #${action.id} open. I only finish ${MAX_DONE} tasks per message, because only the last ${MAX_DONE} can be undone. Send it again if you meant it.`);
      continue;
    }
    if (action.command === "notes" && action.clear && ++clears > MAX_DONE) {
      texts.push(`⚠️ I only do ${MAX_DONE} separate clears per message, because only the last ${MAX_DONE} can be undone. Send the rest again.`);
      continue;
    }
    let data;
    c.acted = true; // from here on, something may have changed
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
  if (parsed.question) texts.push(`🤔 ${parsed.question}`);
  if (!texts.length && !embeds.length) texts.push("🤔 I couldn't find anything to do in that. Could you rephrase it?");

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

// Runs the job and ALWAYS edits the "thinking..." message, whatever happens
async function work(c) {
  const quote = `> ${c.opts.text.slice(0, 300).replace(/\n/g, " ")}\n`;
  try {
    await timeLimit(workInner(c), budgetOf(c.env), "The job");
  } catch (e) {
    console.error("t failed:", e.message);
    const slow = /timed out/.test(e.message);
    const content = c.acted
      ? `${quote}⚠️ ${slow ? "That took too long" : "Something went wrong"} part-way, so I can't be sure everything finished. Check /todo before sending it again.`
      : slow
        ? `${quote}⚠️ The AI took too long to answer, so nothing was changed. Please send it again.`
        : `${quote}⚠️ Something went wrong on my side (${e.message.slice(0, 300)}). Nothing was changed. Please try again.`;
    await call(c, "PATCH", "/messages/@original", { content }).catch((err) => console.error("could not edit reply:", err.message));
  }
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
    c.ctx.waitUntil(work(c).catch((e) => console.error("t:", e.message)));
    return Response.json({ type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
  },
};
