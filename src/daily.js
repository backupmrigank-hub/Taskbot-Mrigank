// The daily checklist: the day's items from the digest, with positions 1, 2, 3 that stay fixed all
// day, which you can tick (done for today) or cross (skipping today). Ticks only describe the day:
// the task itself stays open until you /done it. The list rebuilds from scratch every day at 3 AM.
//
// Table `daily_items` creates itself on first use, so there is no SQL to run by hand.
import {
  CATEGORIES,
  COLORS,
  DAILY_SEND_TIMES,
  DAY_START_HOUR,
  DIGEST_PRIORITY_FIRST,
  HIGH_MARK,
  MAX_DAILY_ITEMS,
} from "./config.js";
import { deleteSetting, getSetting, listOpen, setSetting, showDaysFor, sortTasks } from "./tasks.js";
import { dateKeyLabel, dayDiffIST, dayMinute, formatIST, formatISTTime, istDateKey, istDayKey } from "./time.js";
import { packEmbeds } from "./render.js";
import { openDMChannel, sendMessage } from "./discord.js";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const HEADERS = {
  overdue: "**⚠️ Overdue**",
  today: "**📌 Coming today**",
  soon: "**👀 Coming up in the week**",
  added: "**➕ Added during the day**",
};
const MARK = { done: "✅ ", tick: "✅ ", cross: "❌ ", moved: "➡️ ", pending: "" };
export const DAILY_FOOTER = "Tick off: /daily tick:1,3 · skip today: /daily cross:2 · or just tell /t";

async function ensureDaily(env) {
  await env.DB
    .prepare(
      "CREATE TABLE IF NOT EXISTS daily_items (day TEXT NOT NULL, pos INTEGER NOT NULL, task_id INTEGER NOT NULL, title TEXT NOT NULL, section TEXT NOT NULL, state TEXT, PRIMARY KEY (day, pos), UNIQUE (day, task_id))"
    )
    .run();
}

// Brings today's list up to date and returns { day, items, open }.
// - First build of the day: every eligible task (overdue, due today, or inside its "show" window),
//   in section order, high priority first, so positions 1..n are handed out.
// - Later: nothing moves. Tasks that became eligible since are appended at the bottom.
// - Yesterday's list is deleted (the 3 AM reset), so every item comes back tomorrow, ticked or not.
export async function syncDaily(env, now = new Date()) {
  await ensureDaily(env);
  const day = istDayKey(now);
  await env.DB.prepare("DELETE FROM daily_items WHERE day < ?").bind(day).run();

  const open = await listOpen(env);
  const bySection = { overdue: [], today: [], soon: [] };
  for (const t of open) {
    if (!t.deadline) continue;
    const diff = dayDiffIST(t.deadline, now);
    if (diff < 0) bySection.overdue.push(t);
    else if (diff === 0) bySection.today.push(t);
    else if (diff <= showDaysFor(t)) bySection.soon.push(t);
  }

  const { results: rows } = await env.DB.prepare("SELECT pos, task_id FROM daily_items WHERE day = ?").bind(day).all();
  const have = new Set(rows.map((r) => r.task_id));
  let nextPos = rows.reduce((m, r) => Math.max(m, r.pos), 0) + 1;
  const sorter = (list) => sortTasks(list, { priorityFirst: DIGEST_PRIORITY_FIRST });

  const stmts = [];
  const push = (t, section) => {
    if (nextPos > MAX_DAILY_ITEMS) return;
    stmts.push(
      env.DB
        .prepare("INSERT OR IGNORE INTO daily_items (day, pos, task_id, title, section) VALUES (?, ?, ?, ?, ?)")
        .bind(day, nextPos++, t.id, t.title, section)
    );
  };
  if (rows.length === 0) {
    for (const s of ["overdue", "today", "soon"]) for (const t of sorter(bySection[s])) push(t, s);
  } else {
    const fresh = [...bySection.overdue, ...bySection.today, ...bySection.soon].filter((t) => !have.has(t.id));
    for (const t of sorter(fresh)) push(t, "added");
  }
  if (stmts.length) await env.DB.batch(stmts);

  return { day, items: await loadItems(env, day, now), open };
}

// Today's rows joined with the live task, plus a status:
//   done (finished with /done, or already cleaned up), tick, cross, moved (no longer due soon), pending
async function loadItems(env, day, now) {
  const { results } = await env.DB
    .prepare(
      `SELECT d.pos, d.task_id, d.title AS snap_title, d.section, d.state,
              t.id AS tid, t.num, t.title, t.deadline, t.priority, t.category, t.done, t.show_days,
              p.title AS parent_title
       FROM daily_items d
       LEFT JOIN tasks t ON t.id = d.task_id
       LEFT JOIN tasks p ON p.id = t.parent_id
       WHERE d.day = ?
       ORDER BY d.pos`
    )
    .bind(day)
    .all();
  return results.map((r) => {
    const finished = r.tid == null || r.done === 1;
    let status = finished ? "done" : r.state === "tick" ? "tick" : r.state === "cross" ? "cross" : "pending";
    if (
      status === "pending" &&
      (!r.deadline || dayDiffIST(r.deadline, now) > showDaysFor({ show_days: r.show_days, category: r.category }))
    ) {
      status = "moved";
    }
    return { ...r, title: r.title ?? r.snap_title, status };
  });
}

export const allHandled = (items) => items.every((i) => i.status !== "pending");

// What you typed after tick / cross / untick -> checklist positions.
//   "1,3"  "1-3"  "#2"  "all"            position numbers
//   "maybank"  "macro exam, stats"       words from an item's title (must match exactly one item)
//   "1, maybank"                         both kinds mixed
// Returns { positions } or { error } / { missing } / { noMatch } / { ambiguous, options }
export function parsePositions(text, valid, items = []) {
  const want = String(text).trim().toLowerCase();
  if (want === "all") return { positions: [...valid].sort((a, b) => a - b) };
  const hasWords = /[a-z]/.test(want);
  const parts = (hasWords ? want.split(",") : want.replace(/#/g, "").split(/[\s,]+/)).map((x) => x.trim()).filter(Boolean);
  const out = new Set();
  for (const raw of parts) {
    const m = raw.replace(/^#/, "").match(/^(\d+)(?:-(\d+))?$/);
    if (m) {
      const a = Number(m[1]);
      const b = m[2] === undefined ? a : Number(m[2]);
      if (b < a || b - a > 100) return { error: `"${raw}"` };
      for (let n = a; n <= b; n++) out.add(n);
      continue;
    }
    if (!hasWords) return { error: `"${raw}"` };
    const hits = items.filter((i) => i.title.toLowerCase().includes(raw));
    if (hits.length === 0) return { noMatch: raw };
    if (hits.length > 1) return { ambiguous: raw, options: hits.map((i) => `${i.pos}) ${i.title}`) };
    out.add(hits[0].pos);
  }
  if (!out.size) return { error: "nothing" };
  const missing = [...out].filter((n) => !valid.has(n));
  if (missing.length) return { missing };
  return { positions: [...out].sort((a, b) => a - b) };
}

// ---- "undo the last tick/cross" ----
// /daily remembers what the last change replaced, so a plain /undo (or /t "undo that") can reverse it.
export async function recordChange(env, day, before) {
  await setSetting(env, "daily_last_change", JSON.stringify({ at: new Date().toISOString(), day, before }));
}

export async function lastChange(env) {
  const raw = await getSetting(env, "daily_last_change");
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// Puts the items back as they were. Returns the restored entries, or null if that change belonged to
// an earlier day (the 3 AM reset has already cleared it).
export async function undoLastChange(env, change, now = new Date()) {
  await deleteSetting(env, "daily_last_change");
  if (change.day !== istDayKey(now)) return null;
  await env.DB.batch(
    change.before.map((b) =>
      env.DB.prepare("UPDATE daily_items SET state = ? WHERE day = ? AND pos = ?").bind(b.state ?? null, change.day, b.pos)
    )
  );
  return change.before;
}

// state: "tick", "cross" or null (back to untouched)
export async function setStates(env, day, positions, state) {
  if (!positions.length) return;
  const list = positions.map(Number).join(","); // integers
  await env.DB.prepare(`UPDATE daily_items SET state = ? WHERE day = ? AND pos IN (${list})`).bind(state, day).run();
}

function whenText(i, now, day) {
  const diff = dayDiffIST(i.deadline, now);
  if (diff < 0) return `${plural(-diff, "day")} overdue · ${formatIST(i.deadline)}`;
  if (diff === 0) return istDateKey(i.deadline) === day ? formatISTTime(i.deadline) : formatIST(i.deadline); // 1 AM counts as the day before
  return `${diff === 1 ? "tomorrow" : `in ${diff} days`} · ${formatIST(i.deadline)}`;
}

function lineFor(i, now, day) {
  const icon = (CATEGORIES[i.category] ?? "📌").split(" ")[0];
  let s = `${MARK[i.status]}${icon} ${i.pos}) ${i.priority === "high" ? `${HIGH_MARK} ` : ""}${i.title}${i.parent_title ? ` (${i.parent_title})` : ""}`;
  if (i.status === "done") return `${s} — finished`;
  if (i.status === "moved") return `${s} — ${i.deadline ? `moved to ${formatIST(i.deadline)}` : "no deadline now"}`;
  if (i.deadline) s += ` — ${whenText(i, now, day)}`;
  return `${s} · #${i.num}`;
}

// Text blocks for the checklist (headers, numbered lines, progress)
export function renderDaily(items, now, day) {
  const n = { done: 0, skipped: 0, moved: 0, left: 0 };
  for (const i of items) {
    if (i.status === "done" || i.status === "tick") n.done++;
    else if (i.status === "cross") n.skipped++;
    else if (i.status === "moved") n.moved++;
    else n.left++;
  }
  if (!items.length) return { blocks: ["Nothing on your plate today 🎉"], counts: n };

  const blocks = [];
  if (n.done || n.skipped || n.moved) {
    const parts = [];
    if (n.done) parts.push(`✅ ${n.done} done`);
    if (n.skipped) parts.push(`❌ ${n.skipped} skipped`);
    if (n.moved) parts.push(`➡️ ${n.moved} moved`);
    parts.push(n.left ? `⬜ ${n.left} left` : "🎉 all handled");
    blocks.push(`**Progress:** ${parts.join(" · ")}`);
  }
  for (const sec of ["overdue", "today", "soon", "added"]) {
    const list = items.filter((i) => i.section === sec);
    if (sec === "today" && !list.length) blocks.push(`${HEADERS.today}\nNothing due today ✅`);
    else if (list.length) blocks.push(`${HEADERS[sec]}\n${list.map((i) => lineFor(i, now, day)).join("\n")}`);
  }
  return { blocks, counts: n };
}

export const dailyTitle = (prefix, now = new Date()) => `${prefix} — ${dateKeyLabel(istDayKey(now))}`;

// The checklist as embed messages (no notes: those are only in the digest)
export function dailyEmbeds(snapshot, now, title) {
  const { blocks } = renderDaily(snapshot.items, now, snapshot.day);
  return packEmbeds(blocks, { title, color: COLORS.digest, footer: DAILY_FOOTER });
}

// Called every minute: re-sends the checklist at DAILY_SEND_TIMES (6 PM and 11:50 PM by default).
// Skipped when everything is already handled. If the bot was down and several slots have passed,
// only the latest one is sent.
export async function sendDailyIfDue(env, now = new Date()) {
  const m = dayMinute(now);
  const day = istDayKey(now);
  const slots = DAILY_SEND_TIMES.map((s) => {
    const [h, mi] = s.time.split(":").map(Number);
    return { ...s, key: `daily_sent_${s.time.replace(":", "")}`, minute: (h * 60 + mi - DAY_START_HOUR * 60 + 1440) % 1440 };
  })
    .filter((s) => m >= s.minute)
    .sort((a, b) => a.minute - b.minute);
  if (!slots.length) return;

  const latest = slots[slots.length - 1];
  if ((await getSetting(env, latest.key)) === day) return;

  const snapshot = await syncDaily(env, now);
  if (snapshot.items.length && !allHandled(snapshot.items)) {
    const groups = dailyEmbeds(snapshot, now, dailyTitle(latest.title, now));
    const channel = await openDMChannel(env);
    for (const embeds of groups) await sendMessage(env, channel, { embeds });
  }
  // Mark every slot that has passed, so a late start never sends two
  await env.DB.batch(
    slots.map((s) =>
      env.DB
        .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(s.key, day)
    )
  );
}
