import { COLORS, DIGEST_DEFAULT_TIME } from "./config.js";
import { DAILY_FOOTER, dailyTitle, renderDaily, syncDaily } from "./daily.js";
import { deleteSetting, getSetting, listNotes, setSetting } from "./tasks.js";
import { istNowParts } from "./time.js";
import { packEmbeds } from "./render.js";
import { openDMChannel, sendMessage } from "./discord.js";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Builds the digest and returns it as messages of embeds (see packEmbeds).
// mode "morning" = the 9 AM DM, "today" = the /today command.
// The task part IS today's daily checklist (see daily.js), so the numbering and ticks match /daily.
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

  const blocks = [];
  let open = [];
  try {
    const snap = await syncDaily(env, now);
    open = snap.open;
    blocks.push(...renderDaily(snap.items, now, snap.day).blocks);
  } catch (e) {
    console.error("daily:", e.message);
    blocks.push("⚠️ Couldn't build today's checklist this time. Try /todo.");
  }

  if (notes.length) {
    blocks.push(`**🗒️ Notes**\n${notes.map((n) => `• ${n.text.replace(/\n/g, "\n  ")} \`#${n.id}\``).join("\n")}\n_Clear with /notes_`);
  }
  if (notesFailed) blocks.push("_⚠️ Couldn't load your notes this time. Try /notes._");

  const hasChildren = new Set(open.filter((t) => t.parent_id).map((t) => t.parent_id));
  const undated = open.filter((t) => !t.deadline && !hasChildren.has(t.id)).length; // a main item with no deadline is just a container
  if (undated) blocks.push(`_📋 ${plural(undated, "undated task")} — see /todo_`);

  return packEmbeds(blocks, {
    title: dailyTitle(mode === "morning" ? "☀️ Good morning" : "📅 Today", now),
    color: COLORS.digest,
    footer: DAILY_FOOTER,
  });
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
