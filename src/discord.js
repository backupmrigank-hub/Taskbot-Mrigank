import { InteractionResponseType } from "discord-interactions";

const API = "https://discord.com/api/v10";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Plain text reply
export function reply(content) {
  return Response.json({
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: { content },
  });
}

// Embed reply. `groups` = list of messages, each a list of embeds.
// The first message is the reply; any others go out as follow-ups.
export function replyEmbeds(c, groups, content) {
  const [first, ...rest] = groups;
  if (rest.length) {
    c.ctx.waitUntil(
      (async () => {
        await sleep(1500); // let Discord register the first reply
        for (const embeds of rest) await followUp(c.env, c.interaction, { embeds });
      })()
    );
  }
  return Response.json({
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: content ? { content, embeds: first } : { embeds: first },
  });
}

async function followUp(env, interaction, payload) {
  const res = await fetch(`${API}/webhooks/${env.DISCORD_APP_ID}/${interaction.token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) console.error("follow-up failed", res.status, await res.text());
}

export async function openDMChannel(env) {
  const res = await fetch(`${API}/users/@me/channels`, {
    method: "POST",
    headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ recipient_id: env.MY_USER_ID }),
  });
  if (!res.ok) throw new Error(`Could not open DM: ${res.status} ${await res.text()}`);
  return (await res.json()).id;
}

// payload = { content } or { embeds: [...] }
export async function sendMessage(env, channelId, payload) {
  const res = await fetch(`${API}/channels/${channelId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Message failed: ${res.status} ${await res.text()}`);
}
