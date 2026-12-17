import {
  CATEGORIES,
  EMBED_DESC_MAX,
  HIGH_MARK,
  MESSAGE_EMBED_CHARS_MAX,
} from "./config.js";
import { formatIST } from "./time.js";
import { sortTasks } from "./tasks.js";

const mark = (t) => (t.priority === "high" ? `${HIGH_MARK} ` : "");

function progressText(prog) {
  return prog && prog.total ? ` — ${prog.done}/${prog.total} done` : "";
}

// ---- Default view: category, task, deadline ----
function defaultTop(t, prog, subs) {
  let out = `${t.num}) ${mark(t)}${t.title}${progressText(prog)}`;
  if (t.deadline) out += ` — ${formatIST(t.deadline)}`;
  for (const s of sortTasks(subs)) {
    out += `\n↳ ${s.num}) ${mark(s)}${s.title}`;
    if (s.deadline) out += ` — ${formatIST(s.deadline)}`;
  }
  return out;
}

// ---- Expanded view: + sub-tasks, deadlines, reminders, notes ----
function detail(t, reminders) {
  const lines = [];
  if (t.deadline) lines.push(`📅 ${formatIST(t.deadline)} IST`);
  const rem = reminders.get(t.id);
  if (rem && rem.length) {
    const shown = rem.slice(0, 6).map(formatIST).join(" · ");
    lines.push(`⏰ ${shown}${rem.length > 6 ? ` (+${rem.length - 6} more)` : ""}`);
  }
  if (t.note) {
    t.note.split("\n").forEach((l, i) => lines.push(i === 0 ? `📝 ${l}` : l));
  }
  return lines.map((l) => `> ${l}`).join("\n");
}

function expandedTop(t, prog, subs, reminders) {
  let out = `**${t.num})** ${mark(t)}**${t.title}**${progressText(prog)}`;
  const d = detail(t, reminders);
  if (d) out += `\n${d}`;
  for (const s of sortTasks(subs)) {
    out += `\n↳ **${s.num})** ${mark(s)}${s.title}`;
    const sd = detail(s, reminders);
    if (sd) out += `\n${sd}`;
  }
  return out;
}

// Returns one text block per category. `open` = open tasks to show (mains and their sub-tasks).
export function buildTodoBlocks(open, progress, { expanded = false, reminders = new Map() } = {}) {
  const ids = new Set(open.map((t) => t.id));
  const subsOf = new Map();
  const tops = [];
  for (const t of open) {
    if (t.parent_id && ids.has(t.parent_id)) {
      if (!subsOf.has(t.parent_id)) subsOf.set(t.parent_id, []);
      subsOf.get(t.parent_id).push(t);
    } else {
      tops.push(t);
    }
  }

  const known = Object.keys(CATEGORIES);
  const sections = Object.entries(CATEGORIES);
  if (tops.some((t) => !known.includes(t.category))) sections.push(["__other", "📌 Other"]);

  const blocks = [];
  for (const [key, label] of sections) {
    const inCat = sortTasks(
      tops.filter((t) => (key === "__other" ? !known.includes(t.category) : t.category === key))
    );
    if (!inCat.length) continue;
    const parts = inCat.map((t) =>
      expanded
        ? expandedTop(t, progress.get(t.id), subsOf.get(t.id) ?? [], reminders)
        : defaultTop(t, progress.get(t.id), subsOf.get(t.id) ?? [])
    );
    blocks.push(`**${label}**\n${parts.join(expanded ? "\n\n" : "\n")}`);
  }
  return blocks;
}

// Packs text blocks into embed boxes, and boxes into messages.
// Returns a list of messages, each a list of embeds (almost always exactly one message).
export function packEmbeds(blocks, { title, color, footer } = {}) {
  // 1) split any oversized block by lines
  const pieces = [];
  for (const b of blocks) {
    if (b.length <= EMBED_DESC_MAX) {
      pieces.push(b);
      continue;
    }
    let buf = "";
    for (const line of b.split("\n")) {
      const next = buf ? `${buf}\n${line}` : line;
      if (next.length > EMBED_DESC_MAX) {
        if (buf) pieces.push(buf);
        buf = line;
      } else {
        buf = next;
      }
    }
    if (buf) pieces.push(buf);
  }

  // 2) pack pieces into embed descriptions
  const chunks = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && cur.length + 2 + p.length > EMBED_DESC_MAX) {
      chunks.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) chunks.push(cur);

  const embeds = chunks.map((description, i) => {
    const e = { description, color };
    if (i === 0 && title) e.title = title;
    if (i === chunks.length - 1 && footer) e.footer = { text: footer };
    return e;
  });

  // 3) group embeds into messages (Discord: max 10 embeds and ~6000 characters per message)
  const groups = [];
  let group = [];
  let size = 0;
  for (const e of embeds) {
    const s = e.description.length + (e.title?.length ?? 0) + (e.footer?.text.length ?? 0);
    if (group.length && (size + s > MESSAGE_EMBED_CHARS_MAX || group.length >= 10)) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(e);
    size += s;
  }
  if (group.length) groups.push(group);
  return groups;
}

// "6 Dec, 9:00 AM · 7 Dec, 9:00 AM · …" — long recurring lists are shortened
export function summarizeTimes(times) {
  if (times.length <= 8) return times.map(formatIST).join(" · ");
  const head = times.slice(0, 4).map(formatIST).join(" · ");
  const tail = times.slice(-2).map(formatIST).join(" · ");
  return `${head} · … · ${tail}`;
}
