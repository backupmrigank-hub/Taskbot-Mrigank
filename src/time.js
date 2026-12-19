import { DAY_START_HOUR, IST_OFFSET_MS } from "./config.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const pad2 = (n) => String(n).padStart(2, "0");

// A Date whose UTC fields read as IST wall-clock time
const toIST = (x) => new Date(new Date(x).getTime() + IST_OFFSET_MS);

export function istNowParts(now = new Date()) {
  const d = toIST(now);
  return {
    h: d.getUTCHours(),
    min: d.getUTCMinutes(),
    dateKey: d.toISOString().slice(0, 10), // "YYYY-MM-DD" in IST (calendar date)
    dayKey: istDayKey(now), // "YYYY-MM-DD" of the 3 AM-to-3 AM day
  };
}

export const istDateKey = (iso) => toIST(iso).toISOString().slice(0, 10);

// The "day" key: the IST date, but a day starts at DAY_START_HOUR (3 AM), not midnight.
// So 1 AM on the 20th still belongs to the 19th.
export const istDayKey = (x = new Date()) =>
  new Date(new Date(x).getTime() + IST_OFFSET_MS - DAY_START_HOUR * 3600000).toISOString().slice(0, 10);

// The moment of a clock time (h, min) on a given 3 AM-to-3 AM day. Times before 3 AM belong to the
// next calendar date (1 AM "on the 19th" is the night after the 19th).
export function dayTimeToDate(dayKey, h, min) {
  const [y, m, d] = dayKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + (h < DAY_START_HOUR ? 1 : 0), h, min) - IST_OFFSET_MS);
}

// Date -> "DD-MM-YYYY HH:MM" in IST: the same format you type deadlines in
export function formatDeadlineInput(x) {
  const d = toIST(x);
  return `${pad2(d.getUTCDate())}-${pad2(d.getUTCMonth() + 1)}-${d.getUTCFullYear()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

// Minutes since the day started (0 = 3:00 AM, 1439 = 2:59 AM the next morning)
export function dayMinute(now = new Date()) {
  const { h, min } = istNowParts(now);
  return (h * 60 + min - DAY_START_HOUR * 60 + 1440) % 1440;
}

export function addDaysKey(dateKey, n) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// "2026-12-18" -> "Fri 18 Dec"
export function dateKeyLabel(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${WEEKDAYS[dt.getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
}

export function formatClock(h, min) {
  return `${h % 12 || 12}:${pad2(min)} ${h >= 12 ? "PM" : "AM"}`;
}

export function formatISTTime(iso) {
  const d = toIST(iso);
  return formatClock(d.getUTCHours(), d.getUTCMinutes());
}

// UTC ISO string -> "20 Dec, 6:00 PM" (IST)
export function formatIST(iso) {
  const d = toIST(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${formatClock(d.getUTCHours(), d.getUTCMinutes())}`;
}

// UTC ISO string -> "Sat 20 Dec, 6:00 PM" (IST)
export function formatISTLong(iso) {
  return `${dateKeyLabel(istDateKey(iso))}, ${formatISTTime(iso)}`;
}

// Days from today to the deadline's day, where a day runs 3 AM to 3 AM (IST). Negative = past.
export function dayDiffIST(iso, now = new Date()) {
  return Math.round((Date.parse(istDayKey(iso)) - Date.parse(istDayKey(now))) / 86400000);
}

// "20-12-2026 18:00" (IST) -> ISO string in UTC, or null if invalid
export function parseDeadlineIST(text) {
  const m = text.trim().match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const [, d, mo, y, h, mi] = m.map(Number);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59) return null;
  if (new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d) return null;
  return new Date(Date.UTC(y, mo - 1, d, h, mi) - IST_OFFSET_MS).toISOString();
}

// "7:30", "7:30am", "7pm", "19:00" -> { h, min } or null
export function parseTimeOfDay(text) {
  const m = text.trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  const ap = m[3];
  if (min > 59) return null;
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === "pm" && h !== 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
  } else if (h > 23) {
    return null;
  }
  return { h, min };
}

// "7d" or "7" -> 7, or null
export function parseDays(text) {
  const m = text.trim().toLowerCase().match(/^(\d{1,3})d?$/);
  return m ? Number(m[1]) : null;
}

// "2d", "-1d", "+3h", "-30m" -> signed milliseconds, or null
export function parseShift(text) {
  const m = text.trim().toLowerCase().match(/^([+-]?)(\d+)([mhd])$/);
  if (!m) return null;
  const unit = { m: 60000, h: 3600000, d: 86400000 }[m[3]];
  return (m[1] === "-" ? -1 : 1) * Number(m[2]) * unit;
}

// 90 minutes -> "1h 30m"
export function formatDuration(ms) {
  const mins = Math.round(Math.abs(ms) / 60000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

// When a task enters the daily list, as a friendly label
export function showFromLabel(deadlineIso, days, now = new Date()) {
  const key = addDaysKey(istDayKey(deadlineIso), -days);
  return key <= istDayKey(now) ? "today" : dateKeyLabel(key);
}
