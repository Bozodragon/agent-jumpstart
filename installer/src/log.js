import { appendFileSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @typedef {object} Log
 * @property {string} path
 * @property {boolean} debug Whether this is a debug run, which `detail` writes in.
 * @property {(line: string) => void} write Writes a line, in every run.
 * @property {(text: string) => void} detail Writes only in a debug run, which the debug pasted
 *   line starts. Each line of a text with several is written as a log line of its own.
 */

/** @param {number} n */
const twoDigits = (n) => String(n).padStart(2, '0');

/** @param {Date} when */
const localDate = (when) => `${when.getFullYear()}-${twoDigits(when.getMonth() + 1)}-${twoDigits(when.getDate())}`;

/** @param {Date} when @param {string} [separator] */
const localTime = (when, separator = ':') =>
  [when.getHours(), when.getMinutes(), when.getSeconds()].map(twoDigits).join(separator);

/**
 * Opens a new log named for the local date and time the run started, and
 * writes each line as it happens so a run that stops early still leaves one.
 * @param {string} folder
 * @param {{ debug?: boolean, now?: Date }} [options]
 * @returns {Log}
 */
export function openLog(folder, { debug = false, now = new Date() } = {}) {
  mkdirSync(folder, { recursive: true });
  // A run started in the same second as another (Start again can be that quick) gets a log of its
  // own, named with a letter after the time (b, c, ...), which sorts after the other's in every
  // PowerShell, as share-log.ps1 takes the last by name as the newest. The name is claimed by
  // creating the file, so two runs can't both take it.
  const stem = `install-${localDate(now)}-${localTime(now, '')}`;
  const named = (/** @type {number} */ count) => join(folder, `${stem}${count === 0 ? '' : String.fromCharCode(97 + count)}.log`);
  let count = 0;
  let path = named(count);
  for (;;) {
    try {
      closeSync(openSync(path, 'wx'));
      break;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
      // Past z, which no person's runs reach in one second, the process id makes it its own.
      path = ++count < 26 ? named(count) : join(folder, `${stem}z${process.pid}-${count}.log`);
    }
  }
  /** @param {string[]} lines */
  const append = (lines) => {
    const when = localTime(new Date());
    appendFileSync(path, lines.map((line) => `${when} ${line}\n`).join(''));
  };
  return {
    path,
    debug,
    write: (line) => append([line]),
    detail: (text) => {
      if (debug) append(text.split(/\r?\n/));
    },
  };
}
