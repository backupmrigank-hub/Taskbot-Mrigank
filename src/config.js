// Everything you might want to tweak lives here.

export const IST_OFFSET_MS = 330 * 60 * 1000; // IST = UTC + 5:30
export const UNIT_MS = { m: 60000, h: 3600000, d: 86400000 };

// Order here = order of sections in /todo (Meetings & Events stays last)
export const CATEGORIES = {
  academics: "📚 Academics",
  club: "🏛️ Club",
  internship: "💼 Internships/Applications",
  social: "🎉 Social",
  event: "🗓️ Meetings & Events",
};

// How many days before a deadline a task starts showing in the daily digest.
// Override per task with `show:` on /add or /delay.
export const SHOW_DAYS = { academics: 7, internship: 7, club: 3, social: 1, event: 2 };
export const FALLBACK_SHOW_DAYS = 3;

// Reminders used when /add has a deadline but no `remind`
export const DEFAULT_REMIND = "daily:3d, 6h, 3h, 30m";
export const DAILY_REMINDER_HOUR = 9; // IST hour for "daily:" reminders (override with @H)
export const MAX_TASKS_PER_RUN = 25; // tasks reminded per minute-tick

// Morning digest
export const DIGEST_DEFAULT_TIME = "09:00"; // IST, 24-hour
export const DIGEST_PRIORITY_FIRST = true; // high priority first inside each digest section (false = pure chronological)

export const HIGH_MARK = "🔴";
export const COLORS = { digest: 0xf5a623, list: 0x5865f2, expanded: 0x2ecc71 };

// Discord embed limits (kept safely under the real ones)
export const EMBED_DESC_MAX = 3800;
export const MESSAGE_EMBED_CHARS_MAX = 5600;

// Recurring reminders ("every:30m")
export const EVERY_MIN_MINUTES = 5; // shortest allowed gap between repeats
export const MAX_REMINDERS_PER_TASK = 300; // safety cap per task

// Finished items kept before older ones are deleted for good (/undo works on these)
export const FINISHED_BUFFER = 2;

// A "day" runs from 3 AM to 3 AM (IST). "Today", "overdue" and the daily checklist all roll over
// at this hour instead of midnight.
export const DAY_START_HOUR = 3;

// The daily checklist is sent again at these times (IST, 24-hour). A send is skipped when
// everything on the list is already ticked, crossed or finished. /daily always works.
export const DAILY_SEND_TIMES = [
  { time: "18:00", title: "🌆 Evening check" },
  { time: "23:50", title: "🌙 Last call" },
];
export const MAX_DAILY_ITEMS = 60; // safety cap on one day's checklist
