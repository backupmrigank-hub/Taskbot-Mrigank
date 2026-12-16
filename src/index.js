import {
  verifyKey,
  InteractionType,
  InteractionResponseType,
} from "discord-interactions";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // One-time-per-new-command: visit /register?key=YOUR_REGISTER_KEY in a browser
    if (request.method === "GET" && url.pathname === "/register") {
      if (url.searchParams.get("key") !== env.REGISTER_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const commands = [
        { name: "ping", description: "Check the bot is alive", type: 1 },
      ];
      const res = await fetch(
        `https://discord.com/api/v10/applications/${env.DISCORD_APP_ID}/commands`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bot ${env.DISCORD_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(commands),
        }
      );
      return new Response(`Discord replied: ${res.status}`);
    }

    if (request.method !== "POST") {
      return new Response("Taskbot is running");
    }

    // Discord signs every request; reject anything that isn't from Discord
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
      if (interaction.data.name === "ping") {
        return Response.json({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: "Pong from Cloudflare! 🏓" },
        });
      }
    }

    return new Response("Unknown interaction", { status: 400 });
  },
};
