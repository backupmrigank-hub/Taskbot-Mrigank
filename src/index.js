import {
  verifyKey,
  InteractionType,
  InteractionResponseType,
} from "discord-interactions";

const IST_OFFSET_MS = 330 * 60 * 1000; // IST = UTC + 5:30
const DEFAULT_REMIND = "daily:3d, 6h, 3h, 30m"; // used when a task has a deadline but no `remind`
const DAILY_DEFAULT_HOUR = 9; // IST hour for "daily:" reminders (override with @H)
const MAX_TASKS_PER_RUN = 10; // tasks reminded per minute-tick
const UNIT_MS = { m: 60000, h: 3600000, d: 86400000 };

// Order here = order of sections in /todo. Meetings & Events stays last.
const CATEGORIES = {
  academics: "📚 Academics",
  club: "🏛️ Club",
  internship: "💼 Internships/Applications",
  social: "🎉 Social",
  event: "🗓️ Meetings & Events",
};

// ---- To add a feature later: add it here, add a handler below, then visit /register ----
const COMMANDS = [
  { name: "ping", description: "Check the bot is alive", type: 1 },
  {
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
      {
        name: "deadline",
        description: "IST, as DD-MM-YYYY HH:MM (e.g. 20-12-2026 18:00)",
        type: 3,
        required: false,
      },
      {
        name: "remind",
        description: "e.g. daily:3d, 6h, 1h, +1d (+ = after deadline). Blank = daily:3d, 6h, 3h, 30m. none = off",
        type: 3,
        required: false,
      },
    ],
  },
  { name: "todo", description: "Show your to-do list", type: 1 },
  {
    name: "done",
    description: "Mark a task as done",
    type: 1,
    options: [
      { name: "id", description: "Task number from /todo", type: 4, required: true },
    ],
  },
];

// ---- Helpers ----
function reply(content) {
  return Response.json({
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: { content },
  });
}

// Discord messages max out at 2000 characters
function fit(text, max = 1900) {
  if (text.length <= max) return text;
  return text.slice(0, text.lastIndexOf("\n", max)) + "\n\n…(list too long, showing the first part)";
}

// "20-12-2026 18:00" (IST) -> ISO string in UTC, or null if invalid
function parseDeadlineIST(text) {
  const m = text.trim().match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const [, d, mo, y, h, mi] = m.map(Number);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59) return null;
  if (new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d) return null;
  return new Date(Date.UTC(y, mo - 1, d, h, mi) - IST_OFFSET_MS).toISOString();
}

// UTC ISO string -> "20 Dec, 6:00 PM" in IST
function formatIST(iso) {
  const d = new Date(new Date(iso).getTime() + IST_OFFSET_MS);
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  let h = d.getUTCHours();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]}, ${h}:${min} ${ampm}`;
}

// 90 minutes -> "1h 30m"
function formatDuration(ms) {
  const mins = Math.round(Math.abs(ms) / 60000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

// Turns "daily:3d, 6h, 1h, +1d" into a list of UTC Date objects, or { error: "bad token" }
function buildReminderTimes(spec, deadlineIso) {
  const deadline = new Date(deadlineIso);
  const times = [];
  for (const raw of spec.split(",")) {
    const tok = raw.trim().toLowerCase();
    if (!tok) continue;
    if (tok === "none") return { times: [] };
    let m;
    if ((m = tok.match(/^daily:(\d+)d(?:@(\d{1,2}))?$/))) {
      const days = Number(m[1]);
      const hour = m[2] === undefined ? DAILY_DEFAULT_HOUR : Number(m[2]);
      if (hour > 23) return { error: tok };
      const ist = new Date(deadline.getTime() + IST_OFFSET_MS);
      for (let k = days; k >= 1; k--) {
        times.push(
          new Date(
            Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - k, hour, 0) -
              IST_OFFSET_MS
          )
        );
      }
    } else if ((m = tok.match(/^\+(\d+)([mhd])$/))) {
      times.push(new Date(deadline.getTime() + Number(m[1]) * UNIT_MS[m[2]]));
    } else if ((m = tok.match(/^(\d+)([mhd])$/))) {
      times.push(new Date(deadline.getTime() - Number(m[1]) * UNIT_MS[m[2]]));
    } else {
      return { error: tok };
    }
  }
  return { times };
}

// ---- Reminder sending (runs every minute from the Cron Trigger) ----
async function sendDM(env, dmChannelId, content) {
  const res = await fetch(`https://discord.com/api/v10/channels/${dmChannelId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  if (!res.ok) throw new Error(`DM failed: ${res.status} ${await res.text()}`);
}

async function openDMChannel(env) {
  const res = await fetch("https://discord.com/api/v10/users/@me/channels", {
    method: "POST",
    headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ recipient_id: env.MY_USER_ID }),
  });
  if (!res.ok) throw new Error(`Could not open DM: ${res.status} ${await res.text()}`);
  return (await res.json()).id;
}

async function sendDueReminders(env) {
  const nowIso = new Date().toISOString();
  const { results } = await env.DB
    .prepare(
      `SELECT r.task_id, t.title, t.category, t.deadline
       FROM reminders r JOIN tasks t ON t.id = r.task_id
       WHERE r.sent = 0 AND r.remind_at <= ? AND t.done = 0
       GROUP BY r.task_id
       ORDER BY MIN(r.remind_at)
       LIMIT ?`
    )
    .bind(nowIso, MAX_TASKS_PER_RUN)
    .all();
  if (!results.length) return;

  const dmChannelId = await openDMChannel(env);
  for (const t of results) {
    const diff = new Date(t.deadline).getTime() - Date.now();
    const rel = diff >= 0 ? `due in ${formatDuration(diff)}` : `overdue by ${formatDuration(diff)}`;
    const text =
      `⏰ **${t.title}** (${CATEGORIES[t.category] ?? t.category})\n\n` +
      `Due ${formatIST(t.deadline)} IST — ${rel}\n\n` +
      `Finished? \`/done id:${t.task_id}\``;
    try {
      await sendDM(env, dmChannelId, text);
      // One message per task, even if several of its reminders were due: mark them all sent
      await env.DB
        .prepare("UPDATE reminders SET sent = 1 WHERE task_id = ? AND sent = 0 AND remind_at <= ?")
        .bind(t.task_id, nowIso)
        .run();
    } catch (e) {
      console.error(e.message); // stays unsent, retried next minute
    }
  }
}

// ---- Command handlers ----
const handlers = {
  async ping() {
    return reply("Pong from Cloudflare! 🏓");
  },

  async add(opts, env) {
    let deadline = null;
    if (opts.deadline) {
      deadline = parseDeadlineIST(opts.deadline);
      if (!deadline) {
        return reply("⚠️ Couldn't read that deadline. Use DD-MM-YYYY HH:MM in IST, e.g. 20-12-2026 18:00");
      }
    }

    let times = [];
    if (deadline) {
      const parsed = buildReminderTimes(opts.remind ?? DEFAULT_REMIND, deadline);
      if (parsed.error) {
        return reply(
          `⚠️ Couldn't read reminder "${parsed.error}". Examples: 6h, 30m, 2d, daily:3d, daily:3d@18, +1d, none`
        );
      }
      const now = Date.now();
      times = [...new Set(parsed.times.map((t) => t.toISOString()))]
        .filter((iso) => new Date(iso).getTime() > now)
        .sort();
    } else if (opts.remind && opts.remind.trim().toLowerCase() !== "none") {
      return reply("⚠️ Reminders need a deadline. Add a deadline, or leave `remind` blank.");
    }

    const res = await env.DB
      .prepare("INSERT INTO tasks (title, category, deadline) VALUES (?, ?, ?)")
      .bind(opts.title, opts.category, deadline)
      .run();
    const id = res.meta.last_row_id;

    if (times.length) {
      await env.DB.batch(
        times.map((iso) =>
          env.DB.prepare("INSERT INTO reminders (task_id, remind_at) VALUES (?, ?)").bind(id, iso)
        )
      );
    }

    let msg = `✅ Added #${id}: **${opts.title}** (${CATEGORIES[opts.category]})`;
    if (deadline) msg += `\n\nDue ${formatIST(deadline)} IST`;
    if (times.length) {
      msg += `\n\n⏰ ${times.length} reminder${times.length > 1 ? "s" : ""} (IST):\n` + times.map(formatIST).join(" · ");
    } else if (deadline) {
      msg += "\n\n🔕 No upcoming reminders.";
    }
    return reply(msg);
  },

  async todo(opts, env) {
    const { results } = await env.DB
      .prepare("SELECT id, title, category, deadline FROM tasks WHERE done = 0 ORDER BY deadline IS NULL, deadline")
      .all();
    if (!results.length) return reply("🎉 Nothing pending!");

    const sections = [];
    for (const [key, label] of Object.entries(CATEGORIES)) {
      const rows = results.filter((r) => r.category === key);
      if (!rows.length) continue;
      const lines = rows.map(
        (r) => `${r.id}) ${r.title}` + (r.deadline ? ` — ${formatIST(r.deadline)}` : "")
      );
      sections.push(`**${label}**\n${lines.join("\n")}`);
    }

    return reply(
      fit(`📝 **To-Do**\n\n${sections.join("\n\n")}\n\n_Finished one? Use /done with its number._`)
    );
  },

  async done(opts, env) {
    const res = await env.DB
      .prepare("UPDATE tasks SET done = 1 WHERE id = ? AND done = 0")
      .bind(opts.id)
      .run();
    if (!res.meta.changes) return reply(`Couldn't find an open task #${opts.id}.`);
    await env.DB.prepare("DELETE FROM reminders WHERE task_id = ? AND sent = 0").bind(opts.id).run();
    return reply(`✔️ Marked #${opts.id} done.`);
  },
};

// ---- Entry points ----
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/register") {
      if (url.searchParams.get("key") !== env.REGISTER_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const res = await fetch(
        `https://discord.com/api/v10/applications/${env.DISCORD_APP_ID}/commands`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bot ${env.DISCORD_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(COMMANDS),
        }
      );
      return new Response(`Discord replied: ${res.status}`);
    }

    if (request.method !== "POST") return new Response("Taskbot is running");

    const signature = request.headers.get("x-signature-ed25519");
    const timestamp = request.headers.get("x-signature-timestamp");
    const body = await request.text();
    const valid =
      signature &&
      timestamp &&
      (await verifyKey(body, signature, timestamp, env.DISCORD_PUBLIC_KEY));
    if (!valid) return new Response("Bad signature", { status: 401 });

    const interaction = JSON.parse(body);

    if (interaction.type === InteractionType.PING) {
      return Response.json({ type: InteractionResponseType.PONG });
    }

    if (interaction.type === InteractionType.APPLICATION_COMMAND) {
      const handler = handlers[interaction.data.name];
      if (!handler) return new Response("Unknown command", { status: 400 });
      const opts = Object.fromEntries(
        (interaction.data.options ?? []).map((o) => [o.name, o.value])
      );
      return handler(opts, env);
    }

    return new Response("Unknown interaction", { status: 400 });
  },

  // Cloudflare calls this every minute (see "triggers" in wrangler.jsonc)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDueReminders(env));
  },
};
