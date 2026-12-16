import {
  verifyKey,
  InteractionType,
  InteractionResponseType,
} from "discord-interactions";

const IST_OFFSET_MS = 330 * 60 * 1000; // IST = UTC + 5:30

const CATEGORIES = {
  academics: "📚 Academics",
  club: "🏛️ Club",
  internship: "💼 Internships/Applications",
  social: "🎉 Social",
};

// ---- To add a feature later: add it here, add a handler below, then visit /register ----
const COMMANDS = [
  { name: "ping", description: "Check the bot is alive", type: 1 },
  {
    name: "add",
    description: "Add a task",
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
    const res = await env.DB
      .prepare("INSERT INTO tasks (title, category, deadline) VALUES (?, ?, ?)")
      .bind(opts.title, opts.category, deadline)
      .run();
    const id = res.meta.last_row_id;
    return reply(
      `✅ Added #${id}: **${opts.title}** (${CATEGORIES[opts.category]})` +
        (deadline ? ` — due ${formatIST(deadline)} IST` : "")
    );
  },

  async todo(opts, env) {
    const { results } = await env.DB
      .prepare("SELECT id, title, category, deadline FROM tasks WHERE done = 0 ORDER BY deadline IS NULL, deadline")
      .all();
    if (!results.length) return reply("🎉 Nothing pending!");
    let out = "";
    for (const [key, label] of Object.entries(CATEGORIES)) {
      const rows = results.filter((r) => r.category === key);
      if (!rows.length) continue;
      out += `**${label}**\n`;
      for (const r of rows) {
        out += `• #${r.id} ${r.title}` + (r.deadline ? ` — ${formatIST(r.deadline)}` : "") + "\n";
      }
      out += "\n";
    }
    return reply(out.slice(0, 1900));
  },

  async done(opts, env) {
    const res = await env.DB
      .prepare("UPDATE tasks SET done = 1 WHERE id = ? AND done = 0")
      .bind(opts.id)
      .run();
    return reply(
      res.meta.changes ? `✔️ Marked #${opts.id} done.` : `Couldn't find an open task #${opts.id}.`
    );
  },
};

// ---- Entry point ----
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
};
