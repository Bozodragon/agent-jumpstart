// The lock that says an Installer is running, which the Bootstrap reads before it starts another
// (see places.js's `pageAddress`): its first line is the Installer page's address, empty for a
// run kept in the window, and its second the Installer's process id. Within the Installer it's
// written and removed only here; the Bootstrap (bootstrap/*.ps1) also reads it, and removes one
// left by an Installer that has stopped.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Writes a file under another name and renames it, so whoever looks for it (the Bootstrap, a
 * test) never reads it empty or half-written.
 * @param {string} path @param {string} text
 */
export async function writeWhole(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const writing = `${path}.${process.pid}.partial`;
  await writeFile(writing, text);
  await rename(writing, path);
}

/**
 * Who holds the lock now: its address (empty for a run kept in the window) and process id, if
 * that process is still running. Nothing, when there's no lock or its Installer has gone.
 * @param {string} file
 * @returns {Promise<{ address: string, pid: number } | undefined>}
 */
export async function lockHolder(file) {
  const text = await readFile(file, 'utf8').catch(() => undefined);
  if (text === undefined) return undefined;
  const [address = '', id = ''] = text.split(/\r?\n/).map((line) => line.trim());
  const pid = Number(id);
  return Number.isInteger(pid) && pid > 0 && running(pid) ? { address, pid } : undefined;
}

/**
 * Whether a process is still running. One that can't be signalled (EPERM) is running, as the
 * Bootstrap's Get-Process counts it: it may be an Installer started from an elevated PowerShell.
 * A process id taken since by something else is caught by whether its page answers.
 * @param {number} pid
 */
export function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * Takes the lock for this process, with the page's address, if it has one.
 * @param {string} file @param {string} [address] none for a run kept in the window
 * @returns {Promise<{ release: () => Promise<void> }>} `release` removes it, as the run ends,
 *   unless another Installer has taken it since: its lock is its own.
 */
export async function holdLock(file, address = '') {
  await writeWhole(file, `${address}\n${process.pid}\n`);
  return {
    async release() {
      const text = await readFile(file, 'utf8').catch(() => undefined);
      if (text === undefined || text.split(/\r?\n/)[1]?.trim() !== String(process.pid)) return;
      await rm(file, { force: true });
    },
  };
}
