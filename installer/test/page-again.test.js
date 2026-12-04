// Seam 2: what a run that's over without everything working offers on the page. It stays while a
// page is open, offering Start again, which starts a new Installer as the pasted line would and
// moves the page to it, and serves its log for Send the log. A run where everything worked
// offers neither, and closes as it always has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fakeMachine, makeHome, stateFolder } from './harness.js';
import { addressFile, runOnPage } from './page-harness.js';

/**
 * Ends a process by its id, if it's still there: the Installer that Start again started isn't
 * the test's child, so the test's own kill doesn't reach it.
 * @param {number} pid
 */
function endIt(pid) {
  try {
    process.kill(pid);
  } catch {}
}

/** The lock's two lines: the page's address and the Installer's process id. @param {string} home */
async function lockOf(home) {
  const [address = '', pid = ''] = (await readFile(addressFile(home), 'utf8').catch(() => '')).split(/\r?\n/);
  return { address: address.trim(), pid: Number(pid) };
}

test('after Stop, the run offers Start again, gives up the lock, serves its log, and Start again starts a new Installer that the page moves to', async (t) => {
  const where = await makeHome(t, {});
  await fakeMachine(where.home).setWaiting({ again: 30_000 });
  const run = await runOnPage(where, 'york');
  t.after(run.kill);
  // The Installer Start again starts, ended at the end. Its id is taken from the lock as soon as it
  // has one, because the home (and its lock) is removed before this runs.
  /** @type {number | undefined} */
  let started;
  t.after(() => started && endIt(started));
  const page = run.connect();
  await page.next((event) => event.type === 'question');
  const early = await run.request(`${run.url.pathname}again`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: run.url.origin }, body: '{}' });
  assert.equal(early.status, 409, 'Start again is refused while the run is under way');

  assert.equal((await run.stop()).status, 200);
  const start = page.events.find((event) => event.type === 'start');
  assert.deepEqual(start?.sendLog, { name: 'Jacob', email: 'jacob.hamood@york.ac.uk' }, "the page knows who Send the log goes to: the profile's logGoesTo and logEmail");
  await page.next((event) => event.type === 'again');
  assert.equal(await lockOf(where.home).then(({ address }) => address), '', 'the lock is given up once the run is over, so a pasted line or Start again can start another');

  const log = await fetch(new URL('log', run.address));
  assert.equal(log.status, 200);
  assert.match(log.headers.get('content-type') ?? '', /^text\/plain/);
  assert.match(await log.text(), /Stopped: Stopped at your request\./, 'the log as it is now');

  const pressed = await run.request(`${run.url.pathname}again`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: run.url.origin }, body: '{}' });
  assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
  const goTo = await page.next((event) => event.type === 'goTo');
  const lock = await lockOf(where.home);
  if (lock.pid && lock.pid !== run.pid) started = lock.pid;
  assert.equal(goTo.address, lock.address, "the page is sent to the new Installer's address, which its lock holds");
  assert.notEqual(lock.pid, run.pid, 'by a new Installer');
  await page.seen(page.events.at(-1)?.id ?? 0);
  const result = await run.ended;
  assert.equal(result.code, 1, result.stdout + result.stderr);

  // The new Installer outlives the one that started it, and its page carries on from the start.
  const again = await fetch(new URL('events', goTo.address), { signal: AbortSignal.timeout(20_000) });
  assert.equal(again.status, 200);
  const reader = again.body?.getReader();
  let text = '';
  while (!/"type":"start"/.test(text)) {
    const chunk = await reader?.read();
    if (!chunk || chunk.done) break;
    text += new TextDecoder().decode(chunk.value);
  }
  await reader?.cancel();
  assert.match(text, /"type":"start"/, 'the new run has started, and its page is served');
  // Each run has a log of its own; the first is this run's.
  const logs = join(stateFolder(where.home), 'logs');
  const [oldest] = (await readdir(logs)).sort();
  const first = await readFile(join(logs, oldest), 'utf8');
  assert.match(first, /Installer page: Start again was pressed/);
  assert.match(first, /Installer page: a new Installer started, on 127\.0\.0\.1 port \d+\n/);
  assert.equal(first.includes(new URL(goTo.address).pathname), false, "the new page's secret isn't in the log, which is sent on");
});

test('Start again, pressed once the line has been pasted again, moves the page to that Installer instead of starting another', async (t) => {
  const where = await makeHome(t, {});
  await fakeMachine(where.home).setWaiting({ again: 30_000 });
  const run = await runOnPage(where, 'york');
  t.after(run.kill);
  const page = run.connect();
  await page.next((event) => event.type === 'question');
  await run.stop();
  await page.next((event) => event.type === 'again');
  // Another Installer has the lock now, and its page answers: this test's own process and a
  // server of its own stand in for it.
  const other = createServer((_, response) => response.end('its page'));
  await new Promise((resolve) => other.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => other.close());
  const theirs = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (other.address()).port}/another-installer/`;
  await writeFile(addressFile(where.home), `${theirs}\n${process.pid}\n`);

  const pressed = await run.request(`${run.url.pathname}again`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: run.url.origin }, body: '{}' });
  assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
  const goTo = await page.next((event) => event.type === 'goTo');
  await page.seen(page.events.at(-1)?.id ?? 0);
  await run.ended;

  assert.equal(goTo.address, theirs);
  assert.deepEqual(await lockOf(where.home), { address: theirs, pid: process.pid }, "the other Installer's lock is left as it is");
  assert.equal((await readdir(join(stateFolder(where.home), 'logs'))).length, 1, 'no other Installer was started');
});

test('a page that closes and comes back while the run offers Start again is offered it again', async (t) => {
  const where = await makeHome(t, {});
  await fakeMachine(where.home).setWaiting({ again: 30_000 });
  const run = await runOnPage(where, 'york');
  t.after(run.kill);
  const page = run.connect();
  await page.next((event) => event.type === 'question');
  await run.stop();
  await page.next((event) => event.type === 'again');
  page.close();
  // It has a minute of real time to come back in.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const back = run.connect();
  await back.next((event) => event.type === 'again');
  back.close();
  run.kill();
  await run.ended;
});
