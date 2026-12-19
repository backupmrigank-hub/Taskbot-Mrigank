// To add a command: create it in one of these files (or a new one), add it to the list below,
// push to GitHub, then visit /register?key=YOUR_REGISTER_KEY once.
import { add, sub } from "./add.js";
import { daily, today, todo } from "./lists.js";
import { delay, done, edit, note, notes, priority, undo } from "./manage.js";
import { digest, ping } from "./system.js";
import { t } from "./nl.js";

const COMMANDS = [t, add, sub, todo, today, daily, done, undo, edit, delay, note, notes, priority, digest, ping];

export const DEFINITIONS = COMMANDS.map((c) => c.definition);
export const HANDLERS = Object.fromEntries(COMMANDS.map((c) => [c.definition.name, c.run]));
