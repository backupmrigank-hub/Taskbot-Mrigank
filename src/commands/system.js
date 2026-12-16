import { DIGEST_DEFAULT_TIME } from "../config.js";
import { reply } from "../discord.js";
import { getSetting, setSetting } from "../tasks.js";
import { addDaysKey, dateKeyLabel, formatClock, istNowParts, pad2, parseTimeOfDay } from "../time.js";

const defaultTimeLabel = () => {
  const [h, m] = DIGEST_DEFAULT_TIME.split(":").map(Number);
  return formatClock(h, m);
};

export const ping = {
  definition: { name: "ping", description: "Check the bot is alive", type: 1 },
  async run() {
    return reply("Pong from Cloudflare! 🏓");
  },
};

export const digest = {
  definition: {
    name: "digest",
    description: "Change when the NEXT morning digest arrives (one time only)",
    type: 1,
    options: [
      {
        name: "time",
        description: "IST, e.g. 7:30, 7:30am or 19:00 (leave blank to see the current setting)",
        type: 3,
        required: false,
      },
    ],
  },

  async run({ opts, env }) {
    const now = istNowParts();
    const override = await getSetting(env, "digest_override");

    if (opts.time === undefined) {
      if (override) {
        const [d, t] = override.split(" ");
        const [h, m] = t.split(":").map(Number);
        return reply(`☀️ Next digest: **${formatClock(h, m)} IST** on ${dateKeyLabel(d)}, then back to ${defaultTimeLabel()}.`);
      }
      return reply(`☀️ Your digest arrives at **${defaultTimeLabel()} IST** each morning. Use \`/digest time:7:30\` to change just the next one.`);
    }

    const t = parseTimeOfDay(opts.time);
    if (!t) return reply("⚠️ Couldn't read that time. Try 7:30, 7:30am or 19:00.");

    // If today's digest is already out, or that time has passed, it applies to tomorrow's
    const alreadySent = (await getSetting(env, "last_digest_date")) === now.dateKey;
    const passed = t.h * 60 + t.min <= now.h * 60 + now.min;
    const date = alreadySent || passed ? addDaysKey(now.dateKey, 1) : now.dateKey;

    await setSetting(env, "digest_override", `${date} ${pad2(t.h)}:${pad2(t.min)}`);
    return reply(
      `☀️ Next digest: **${formatClock(t.h, t.min)} IST** on ${dateKeyLabel(date)}.\n\nAfter that it goes back to ${defaultTimeLabel()}.`
    );
  },
};
