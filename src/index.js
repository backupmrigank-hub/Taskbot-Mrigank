import { verifyKey, InteractionType, InteractionResponseType } from "discord-interactions";
import { DEFINITIONS, HANDLERS } from "./commands/index.js";
import { sendDailyIfDue } from "./daily.js";
import { sendDigestIfDue } from "./digest.js";
import { reply } from "./discord.js";
import { sendDueReminders } from "./reminders.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Registers the slash commands with Discord. Visit once after adding/changing a command.
    if (request.method === "GET" && url.pathname === "/register") {
      if (url.searchParams.get("key") !== env.REGISTER_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const res = await fetch(`https://discord.com/api/v10/applications/${env.DISCORD_APP_ID}/commands`, {
        method: "PUT",
        headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(DEFINITIONS),
      });
      const detail = res.ok ? "" : `\n${await res.text()}`;
      return new Response(`Discord replied: ${res.status}${detail}`);
    }

    if (request.method !== "POST") return new Response("Taskbot is running");

    // Discord signs every request; reject anything that isn't from Discord
    const signature = request.headers.get("x-signature-ed25519");
    const timestamp = request.headers.get("x-signature-timestamp");
    const body = await request.text();
    const valid =
      signature && timestamp && (await verifyKey(body, signature, timestamp, env.DISCORD_PUBLIC_KEY));
    if (!valid) return new Response("Bad signature", { status: 401 });

    const interaction = JSON.parse(body);

    if (interaction.type === InteractionType.PING) {
      return Response.json({ type: InteractionResponseType.PONG });
    }

    if (interaction.type === InteractionType.APPLICATION_COMMAND) {
      const run = HANDLERS[interaction.data.name];
      if (!run) return new Response("Unknown command", { status: 400 });
      const opts = Object.fromEntries((interaction.data.options ?? []).map((o) => [o.name, o.value]));
      try {
        return await run({ opts, env, ctx, interaction });
      } catch (e) {
        console.error(e);
        return reply(`⚠️ Something broke: ${e.message}`);
      }
    }

    return new Response("Unknown interaction", { status: 400 });
  },

  // Cloudflare calls this every minute (see "triggers" in wrangler.jsonc)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          await sendDueReminders(env);
        } catch (e) {
          console.error("reminders:", e.message);
        }
        try {
          await sendDigestIfDue(env);
        } catch (e) {
          console.error("digest:", e.message);
        }
        try {
          await sendDailyIfDue(env);
        } catch (e) {
          console.error("daily:", e.message);
        }
      })()
    );
  },
};
