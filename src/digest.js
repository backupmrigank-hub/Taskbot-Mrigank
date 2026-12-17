import {
  CATEGORIES,
  COLORS,
  DIGEST_DEFAULT_TIME,
  DIGEST_PRIORITY_FIRST,
  HIGH_MARK,
} from "./config.js";
import {
  deleteSetting,
  getSetting,
  listNotes,
  listOpen,
  setSetting,
  showDaysFor,
  sortTasks,
} from "./tasks.js";
import {
  dateKeyLabel,
  dayDiffIST,
  formatIST,
  formatISTTime,
  istNowParts,
} from "./time.js";
import { packEmbeds } from "./render.js";
import { openDMChannel, sendMessage } from "./discord.js";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Builds the digest and returns it as messages of embeds (see packEmbeds).
// mode "morning" = the 9 AM DM, "today" = the /today command.
export async function buildDigest(env, mode = "morning", now = new Date()) {
  // A problem with notes must never stop the task digest from going out
  let notes = [];
  let notesFailed = false;
  try {
    notes = await listNotes(env);
  } catch (e) {
    console.error("notes:", e.message);
    notesFailed = true;
  }
  const open = await listOpen(env);
  const byId = new Map(open.map((t) => [t.id, t]));
  const hasChildren = new Set(open.filter((t) => t.parent_id).map((t) => t.parent_id));

  const overdue = [];
  const today = [];
  const soon = [];
  let undated = 0;
  for (const t of open) {
    if (!t.deadline) {
      if (!hasChildren.has(t.id)) undated++; // a main item with no deadline is just a container
      continue;
    }
    const diff = dayDiffIST(t.deadline, now);
    t._diff = diff;
    if (diff < 0) overdue.push(t);
    else if (diff === 0) today.push(t);
    else if (diff <= showDaysFor(t)) soon.push(t);
  }

  const sorter = (list) => sortTasks(list, { priorityFirst: DIGEST_PRIORITY_FIRST });

  const line = (t, kind) => {
    const parent = t.parent_id ? byId.get(t.parent_id) : null;
    const icon = (CATEGORIES[t.category] ?? "📌").split(" ")[0];
    let s = `${icon} ${t.num}) ${t.priority === "high" ? `${HIGH_MARK} ` : ""}${t.title}${parent ? ` (${parent.title})` : ""}`;
    if (kind === "today") s += ` — ${formatISTTime(t.deadline)}`;
    if (kind === "soon") s += ` — ${t._diff === 1 ? "tomorrow" : `in ${t._diff} days`} · ${formatIST(t.deadline)}`;
    if (kind === "overdue") s += ` — ${plural(-t._diff, "day")} overdue · ${formatIST(t.deadline)}`;
    return s;
  };

  const blocks = [];
  if (overdue.length) blocks.push(`**⚠️ Overdue**\n${sorter(overdue).map((t) => line(t, "overdue")).join("\n")}`);
  const anything = overdue.length || today.length || soon.length;
  if (anything) {
    blocks.push(
      `**📌 Coming today**\n${today.length ? sorter(today).map((t) => line(t, "today")).join("\n") : "Nothing due today ✅"}`
    );
    if (soon.length) blocks.push(`**👀 Coming up in the week**\n${sorter(soon).map((t) => line(t, "soon")).join("\n")}`);
  } else {
    blocks.push("Nothing on your plate today 🎉");
  }
  if (notes.length) {
    blocks.push(`**🗒️ Notes**\n${notes.map((n) => `• ${n.text.replace(/\n/g, "\n  ")} \`#${n.id}\``).join("\n")}\n_Clear with /notes_`);
  }
  if (notesFailed) blocks.push("_⚠️ Couldn't load your notes this time. Try /notes._");
  if (undated) blocks.push(`_📋 ${plural(undated, "undated task")} — see /todo_`);

  const dayLabel = dateKeyLabel(istNowParts(now).dateKey);
  const title = mode === "morning" ? `☀️ Good morning — ${dayLabel}` : `📅 Today — ${dayLabel}`;
  return packEmbeds(blocks, { title, color: COLORS.digest });
}

export async function sendDigest(env) {
  const groups = await buildDigest(env, "morning");
  const channel = await openDMChannel(env);
  for (const embeds of groups) await sendMessage(env, channel, { embeds });
}

// Called every minute. Sends the digest once per day, at the default time
// or at the one-off time set with /digest.
export async function sendDigestIfDue(env, now = new Date()) {
  const { h, min, dateKey } = istNowParts(now);
  if ((await getSetting(env, "last_digest_date")) === dateKey) return;

  let target = DIGEST_DEFAULT_TIME;
  const override = await getSetting(env, "digest_override"); // "YYYY-MM-DD HH:MM" (IST)
  if (override) {
    const [odate, otime] = override.split(" ");
    if (odate === dateKey) target = otime;
    else if (odate < dateKey) await deleteSetting(env, "digest_override"); // stale
  }

  const [th, tm] = target.split(":").map(Number);
  if (h * 60 + min < th * 60 + tm) return;

  await sendDigest(env);
  await setSetting(env, "last_digest_date", dateKey);
  if (override && override.startsWith(dateKey)) await deleteSetting(env, "digest_override");
}
