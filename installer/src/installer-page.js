// The page front end: the Installer in a page of the person's own browser, served by
// page-server.js. Each front-end call sends the page one event, which the page shows at its own
// pace; the run waits only for answers.
//
// The events, each with `type` (and an `id` the server numbers them by, from 1):
//   start    { title, setupPage?, shareLogLine?, sendLog? }   the profile's setup page and share-log
//                                            line, and who Send the log goes to: { name, email }
//   step     { text }
//   busy     { message }                     something slow under way; its id is the busy's id
//   progress { busy, received, total? }     how far it has got (bytes), a few times a second at most
//   ended    { busy, text, ok? }             how it ended: done (ok true), failed (false), or
//                                            neither, with no ok (a step that gave way quietly)
//   problem  { text }
//   summary  { title, rows: [label, value][] }
//   notice   { title, text }
//   question { question, kind, key, message, options?, initial?, placeholder?, back? }
//            kind is folder, choose, confirm, pick, or done (waitForDone: `what` in place of a
//            message, answered with anything). `back`: true for a question asked while Back and
//            Change last, which the person may go back to once it's answered (and from, while
//            it's open)
//   answered { question, answer }           the first answer, which counts; the page moves on
//   refused  { question, answer?, reason }  a folder that won't do; the question is still open
//                                            (no `answer` for a code box: a code is never sent back)
//   back     { to }                         the person went back to question `to`: it and
//                                            everything since are asked again, as new questions
//   fixed    {}                              Back and Change are gone for good: the questions are
//                                            over, or something has acted on the answers
//   signIn   {}                              a sign-in under way in the browser; its id is the
//                                            sign-in's id, and the notice just before it explains it
//   signInShows { signIn, link?, code?, codeBox? }  what the person needs for it, as its program
//                                            prints it: `link` { url, label }, a `code` to copy,
//                                            and `codeBox`, the id a pasted code is posted to as
//                                            an answer (answered with 'sent' once it's gone to the
//                                            program's input, or refused with the reason)
//   signInEnded { signIn }                   its program has finished, whichever way
//   output   { text, busy? }                what a program printed; with `busy`, what the skills
//                                            installer printed during that busy (the one program
//                                            whose own output the page shows), as it printed it,
//                                            escape codes and all. A sign-in's program keeps its
//                                            output: the page's screen relays none of it
//   finish   { text }                       the run's last words
//   stopping { after? }                     the run is stopping (Stop was pressed, or the page was
//                                            closed and none came back): nothing before this is
//                                            waited on any more, but for the busy `after`, if
//                                            given, which the run finishes first; then the stop
//                                            screen follows
//   again    { log? }                        the run is over, without everything working, and the
//                                            Installer stays while a page is open, to start again
//                                            when Start again is pressed (POST again); `log`: the
//                                            log's path, for Send the log to name
//   goTo     { address }                     a new Installer has started (or another was already
//                                            running): the page moves to its address
//   againFailed { text }                    the new Installer couldn't be started, and why
//
// Starting again: a run that ends without everything working (a stop, a failure, a step that
// didn't work, or an end the person chose) gives up the lock, says `again`, and waits while a
// page is open (a page gone for a minute, or the machine's `staysForAgain`, ends the wait). Start
// again starts a new Installer, as the pasted line would, and the page moves to it; if another is
// running by then (the line pasted again), the page moves to that one instead. Not offered while
// a step left to finish after a stop may still be installing. The log is served to the page as it
// is (GET log), for Send the log.
//
// Stopping: Stop on the page throws `Stop('Stopped at your request.')` from whichever call the
// run is waiting on (a question; a program on the screen, such as a sign-in, which is ended), or
// from the next one it makes, if it's waiting on none. A busy that changes something (an
// install) is waited for, up to 10 minutes: it ends as its task ended, then throws the Stop, so
// nothing after it starts. One that changes nothing (a look, a wait for the person, a download)
// throws at once, its task left to itself. A
// run whose every page has gone finishes the step it's on, then waits at the next question (or
// program on the screen, which needs the page) about 10 minutes for a page to come back (a
// reload, the Bootstrap reopening it, a second window), and stops the same way if none does.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { backAndChange } from './back-and-change.js';
import { holdLock, writeWhole } from './lock.js';
import { openPageServer } from './page-server.js';
import { GoBack } from './questions.js';
import { Stop } from './stop.js';

/**
 * How often, at most, a busy's progress is sent: a download reports every piece it gets, far
 * more often than a page can show.
 */
const progressEvery = 200;

/** How long a run with no page open waits at a question for one to come back, before it stops. */
const comeBackWithin = 10 * 60_000;

/** How long a run offering Start again waits for a page to come back, once none is open. */
const againComeBackWithin = 60_000;

/**
 * How long, after Stop, the run waits for a step that's installing something to finish, before it
 * stops without it: an installer that has hung mustn't keep the run from stopping.
 */
const finishWithin = 10 * 60_000;

/**
 * Waits for something from outside the Installer for at most `ms`, and says whether it happened:
 * the machine's `waitFor`, once `use` has given it.
 * @typedef {(happens: Promise<unknown>, ms: number) => Promise<boolean>} WaitFor
 */

/**
 * @typedef {(answer: unknown) => Promise<{ value: unknown } | { refused: string }>} Check What an
 *   answer means, or why it won't do.
 */

/**
 * @typedef {object} OpenQuestion
 * @property {Check} check
 * @property {(value: unknown) => void} resolve
 * @property {(error: Stop | GoBack) => void} reject Ends the wait for it, as the run stops or the
 *   person goes back.
 * @property {boolean} checking Whether an answer to it is being checked now.
 * @property {boolean} [secret] Whether what's posted is kept from the events (a sign-in code).
 */

/**
 * Ends a program on the screen, and whatever it started (cmd.exe's child, say). Resolves once
 * taskkill has finished, or after 5 seconds at most.
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<void>}
 */
function endProgram(child) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return Promise.resolve();
  if (process.platform !== 'win32') return Promise.resolve(void child.kill());
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 5_000);
    spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      .once('error', () => {
        child.kill();
        done();
      })
      .once('close', done);
  });
}

/**
 * What a sign-in's code box does with a code posted to it: refuses it, with why, unless the
 * sign-in's own check (`codeBox`) takes it, then writes it to the program's input, with a line
 * break, while the program is still there to read it.
 * @param {(code: string) => string | undefined} codeBox
 * @param {() => import('node:stream').Writable | undefined} input the program's input, while it runs
 * @returns {Check}
 */
function codeBoxCheck(codeBox, input) {
  return async (posted) => {
    const code = typeof posted === 'string' ? posted.trim() : '';
    const why = code === '' ? 'Paste the code first.' : codeBox(code);
    if (why !== undefined) return { refused: why };
    const typing = input();
    if (!typing?.writable) return { refused: 'The sign-in has already finished.' };
    typing.write(`${code}\n`);
    return { value: 'sent' };
  };
}

/**
 * Opens the page front end: starts the page's server and writes its address to `addressFile`,
 * where the Bootstrap finds it, with this process's id on the line after. That file is the lock
 * that says an Installer is running, and it's removed again as the front end closes. Once a page
 * first connects, its address is written to `connectedFile`, which tells the Bootstrap it can
 * close the window. `connected` resolves once it's written, and rejects if it can't be.
 * @param {{ addressFile: string, connectedFile: string, page?: string }} options `page`: the built
 *   page's folder, for tests
 * @returns {Promise<import('./front-end.js').FrontEnd & { address: string, connected: Promise<void>, use: (tools: { waitFor: WaitFor, say: (line: string) => void, logPath?: string, staysForAgain?: number }) => void, offerAgain: (startAnother: () => Promise<{ address: string, already: boolean }>) => Promise<void> }>}
 *   `use` gives it the machine's clock, which counts the wait for a page to come back, a way to
 *   log, the log's path, for Send the log, and how long to stay for Start again, once `main` has
 *   them. `offerAgain` is for a run that's over without everything working: it waits for Start
 *   again while a page is open, and if it's pressed, runs `startAnother`, which starts a new
 *   Installer and gives its page's address, and moves the page there.
 */
export async function openInstallerPage({ addressFile, connectedFile, page }) {
  /** @type {Map<number, OpenQuestion>} */
  const open = new Map();
  let nextQuestion = 1;
  /** @type {WaitFor} */
  let waitFor = (happens, ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      happens.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  /** @type {(line: string) => void} */
  let say = () => {};
  /** The log's path, once `use` has given it. @type {string | undefined} */
  let logPath;
  /** How long, in real time, a run that's over stays for Start again. */
  let staysForAgain = 0;
  /** Presses Start again, while it's offered. @type {(() => void) | undefined} */
  let pressAgain;
  /** Whether a step that installs something was left to finish by itself after a stop: it may still be changing things. */
  let leftToFinish = false;
  /** Why the run is stopping, once it is: every call that waits throws it from then on. @type {Stop | undefined} */
  let stopped;
  /** @type {(error: Stop) => void} */
  let stopNow = () => {};
  /** Rejects as the run stops, for whatever it's waiting on then. @type {Promise<never>} */
  const stopping = new Promise((_, reject) => (stopNow = reject));
  stopping.catch(() => {});
  /** Whether the run has had its last words, after which there's nothing to stop. */
  let over = false;
  /** The programs on the screen now, which a stop ends. @type {Set<import('node:child_process').ChildProcess>} */
  const onScreen = new Set();
  /**
   * The ends a stop has set going, which the front end waits for as it closes. Were the
   * Installer to exit first, Windows would end taskkill and cmd.exe with it (Node's children share
   * its job), but not a program cmd.exe started in a window of its own, which `start` takes out
   * of that job: Claude's sign-in window would stay open after the run had stopped.
   * @type {Set<Promise<void>>}
   */
  const ending = new Set();
  /** The busies under way that a stop waits for, by id, each with its message. @type {Map<number, string>} */
  const finishing = new Map();

  /**
   * Stops the run: whatever it's waiting on throws `why`, and so does whatever it waits on next.
   * A program on the screen is ended: nobody can answer it now.
   * @param {Stop} why
   */
  const stop = (why) => {
    if (stopped || over) return;
    stopped = why;
    back.close();
    const after = [...finishing].at(-1);
    if (after) say(`the run stops once this step is done: ${after[1]}`);
    server.send({ type: 'stopping', ...(after ? { after: after[0] } : {}) });
    for (const asked of open.values()) asked.reject(why);
    open.clear();
    for (const child of onScreen) ending.add(endProgram(child));
    stopNow(why);
  };

  // Back and Change (see FrontEnd's `questions`), which send the page what they need to.
  const back = backAndChange((event) => server.send(event));

  const server = await openPageServer({
    page,
    stop() {
      if (stopped || over) return;
      say('Stop was pressed');
      stop(new Stop('Stopped at your request.'));
    },
    async answer(posted) {
      const { question, answer } = /** @type {{ question?: unknown, answer?: unknown }} */ (posted ?? {});
      const asked = typeof question === 'number' ? open.get(question) : undefined;
      // The first answer to a question wins; any other page has moved on by the time it's in.
      if (typeof question !== 'number' || !asked || asked.checking) return { status: 409, body: { ok: false, reason: 'That question has already been answered.' } };
      asked.checking = true;
      let checked;
      try {
        checked = await asked.check(answer);
      } finally {
        asked.checking = false;
      }
      // Stopped while it was being checked: the question isn't asked any more.
      if (!open.has(question)) return { status: 409, body: { ok: false, reason: 'The Installer has stopped.' } };
      if ('refused' in checked) {
        server.send({ type: 'refused', question, ...(asked.secret ? {} : { answer }), reason: checked.refused });
        return { status: 422, body: { ok: false, reason: checked.refused } };
      }
      open.delete(question);
      server.send({ type: 'answered', question, answer: checked.value });
      asked.resolve(checked.value);
      return { status: 200, body: { ok: true } };
    },
    again() {
      if (!pressAgain) return { status: 409, body: { ok: false, reason: "The Installer isn't waiting to start again." } };
      pressAgain();
      pressAgain = undefined;
      return { status: 200, body: { ok: true } };
    },
    log: async () => (logPath === undefined ? undefined : readFile(logPath, 'utf8').catch(() => undefined)),
    async back(posted) {
      const { to } = /** @type {{ to?: unknown }} */ (posted ?? {});
      if (!back.open) return { status: 409, body: { ok: false, reason: "Your answers can't be changed now: the Installer has started using them." } };
      const at = back.find(to);
      // A sign-in's code box isn't a question: nothing waits on it to go back from.
      const waiting = [...open].filter(([, asked]) => !asked.checking && !asked.secret);
      if (at < 0 || waiting.length !== 1) return { status: 409, body: { ok: false, reason: "That question can't be gone back to now." } };
      const [[id, asked]] = waiting;
      open.delete(id);
      asked.reject(new GoBack(back.goBack(at)));
      return { status: 200, body: { ok: true } };
    },
  });
  const held = await holdLock(addressFile, server.address);
  // Given up once: a run offering Start again gives it up before a new Installer takes it, and
  // mustn't remove the new one's as it closes.
  /** @type {Promise<void> | undefined} */
  let released;
  const lock = {
    // One that can't be removed (the Bootstrap reading it just then) is left for the Bootstrap,
    // which removes a lock whose Installer has gone: the run still closes as it should.
    release: () => (released ??= held.release().catch((error) => say(`the lock couldn't be removed: ${error instanceof Error ? error.message : String(error)}`))),
  };
  // For the first page only: the Bootstrap waits for it once, and knows a page has connected only
  // from it, so a page counts as connected only once it's written.
  let connectedWritten = Promise.resolve();
  /** @type {Promise<void>} */
  const connected = new Promise((resolve, reject) => {
    server.whenConnected().then(() => {
      connectedWritten = writeWhole(connectedFile, `${server.address}\n`).then(resolve, reject);
    });
  });
  // Whoever waits for it hears how it failed; nothing else need.
  connected.catch(() => {});

  /**
   * Sends a question and waits for its first answer that `check` accepts. After going back, a
   * question before the one gone back to is answered as it was, without being sent.
   * @param {Record<string, any>} question what the page is told
   * @param {Check} check
   * @returns {Promise<any>}
   */
  const ask = async (question, check) => {
    if (stopped) throw stopped;
    const again = await back.replayed(question, check);
    if (again) return again.value;
    back.asking();
    return new Promise((resolve, reject) => {
      const id = nextQuestion++;
      const inPass = back.open;
      /** @type {() => void} */
      let settle = () => {};
      /** Resolves once it's answered, or the run stops or goes back. @type {Promise<void>} */
      const settled = new Promise((done) => (settle = () => done(undefined)));
      open.set(id, {
        check,
        checking: false,
        resolve(value) {
          settle();
          back.answered(id, question, value, inPass);
          resolve(value);
        },
        reject(error) {
          settle();
          reject(error);
        },
      });
      server.send({ type: 'question', question: id, ...question, initial: back.defaultOf(question), ...(inPass ? { back: true } : {}) });
      waitForAPage(() => open.has(id), settled);
    });
  };

  /**
   * While the run waits on the person (`waiting()`: a question, or a program on the screen):
   * whenever no page is open, waits for one to come back, and stops the run if none does within
   * `comeBackWithin`.
   * @param {() => boolean} waiting @param {Promise<void>} settled resolves once it's over
   */
  const waitForAPage = async (waiting, settled) => {
    const minutes = comeBackWithin / 60_000;
    for (;;) {
      await Promise.race([server.whenNone(), settled]);
      if (!waiting() || stopped) return;
      say(`no page is open, so the run waits, up to ${minutes} minutes, for one to come back`);
      const back = await waitFor(Promise.race([server.whenConnected(), settled]), comeBackWithin);
      if (!waiting() || stopped) return;
      if (!back) {
        say(`no page came back within ${minutes} minutes`);
        return stop(new Stop(`The Installer page was closed, and wasn't opened again within ${minutes} minutes.`));
      }
      say('a page is open again');
    }
  };

  /** @param {string} reason */
  const refuse = async (reason) => ({ refused: reason });

  /**
   * An answer that must be one of the options' values.
   * @param {{ value: string }[]} options @param {unknown} answer
   */
  const oneOf = (options, answer) => options.some(({ value }) => value === answer);

  /** @param {import('./questions.js').Option<string>[]} options */
  const shown = (options) => options.map(({ value, label, hint }) => ({ value, label, ...(hint === undefined ? {} : { hint }) }));

  /** The input of the program on the screen now, while it runs: where a pasted code goes. @type {import('node:stream').Writable | undefined} */
  let typing;

  /** @type {import('./front-end.js').Screen} */
  const screen = {
    // Nothing on the page is a terminal: a program's input and output are always pipes. What it
    // prints is its caller's (a sign-in takes the link and code from it and logs the rest), so
    // none of it goes to the page; it's read anyway, so a program never waits on a full pipe. Its
    // input stays open while it runs, for a code pasted on the page.
    stdio: () => ['pipe', 'pipe', 'pipe'],
    attach(child) {
      for (const from of [child.stdout, child.stderr]) from?.resume();
      if (stopped) return void ending.add(endProgram(child));
      onScreen.add(child);
      const input = child.stdin ?? undefined;
      // A program that has gone before its code arrives mustn't take the Installer with it.
      input?.on('error', () => {});
      typing = input;
      child.once('close', () => {
        onScreen.delete(child);
        if (typing === input) typing = undefined;
      });
    },
    write() {},
    // A program on the page's screen waits on the person (a sign-in), like a question: a stop
    // throws from it at once, and with no page open it's waited on only so long.
    wait(running) {
      let finished = false;
      const settled = running.then(
        () => void (finished = true),
        () => void (finished = true),
      );
      waitForAPage(() => !finished, settled);
      return Promise.race([running, stopping]);
    },
  };

  return {
    address: server.address,
    connected,
    use(tools) {
      ({ waitFor, say } = tools);
      logPath = tools.logPath;
      staysForAgain = tools.staysForAgain ?? 0;
    },
    async offerAgain(startAnother) {
      over = true;
      // No time to stay for it (the fake machine's, unless a test gives some): it isn't offered.
      // Nor while a step left to finish after a stop may still be installing: another Installer
      // mustn't start under it, so the run ends, as it always did.
      if (staysForAgain <= 0 || leftToFinish) return;
      // The run is over, once what a stop ended has gone: a pasted line may start another now,
      // as may Start again.
      await Promise.all(ending);
      await lock.release();
      /** @type {Promise<void>} */
      const pressed = new Promise((resolve) => (pressAgain = () => resolve()));
      server.send({ type: 'again', ...(logPath === undefined ? {} : { log: logPath }) });
      const until = performance.now() + staysForAgain;
      /** Real time, as a page's coming and going is. @param {Promise<unknown>} happens @param {number} ms */
      const within = (happens, ms) =>
        new Promise((resolve) => {
          // Unref'd: a wait that's lost the race mustn't keep the Installer running.
          const timer = setTimeout(() => resolve(false), Math.max(ms, 0)).unref();
          happens.then(() => {
            clearTimeout(timer);
            resolve(true);
          });
        });
      let wanted = false;
      for (;;) {
        const left = until - performance.now();
        if (left <= 0) break;
        // While a page is open, it's waited on; once none is, one has a minute to come back.
        const open = server.connections() > 0;
        const next = await Promise.race([pressed.then(() => 'pressed'), within(open ? server.whenNone() : server.whenConnected(), open ? left : Math.min(left, againComeBackWithin)).then((came) => (came ? 'changed' : 'timeout'))]);
        if (next === 'pressed') {
          wanted = true;
          break;
        }
        if (next === 'timeout') break;
      }
      pressAgain = undefined;
      if (!wanted) return;
      say('Start again was pressed');
      try {
        const { address, already } = await startAnother();
        // Its port only: the secret in its address isn't for a log that's sent on.
        const port = new URL(address).port;
        say(already ? `another Installer was already running, on 127.0.0.1 port ${port}, so the page moves to it` : `a new Installer started, on 127.0.0.1 port ${port}`);
        server.send({ type: 'goTo', address });
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        say(`a new Installer couldn't be started: ${why}`);
        server.send({ type: 'againFailed', text: `The Installer couldn't start again (${why}). Paste the same line into PowerShell instead.` });
      }
    },
    start(title, links) {
      server.send({ type: 'start', title, ...links });
    },
    step(text) {
      if (!back.quiet) server.send({ type: 'step', text });
    },
    async busy(message, task, ended, { changesNothing = false } = {}) {
      if (stopped) throw stopped;
      // Going back, it was shown the first time through. A stop still doesn't wait for it.
      if (back.quiet) return Promise.race([task(() => {}, () => {}), stopping]);
      const busy = server.send({ type: 'busy', message });
      /** Whether it has ended, after which its task, if left to itself, says nothing more. */
      let gone = false;
      let last = -Infinity;
      let shownReceived = -1;
      /** @type {import('./front-end.js').Progress} */
      const progress = (received, total) => {
        if (gone) return;
        const now = performance.now();
        const whole = total !== undefined && received >= total;
        if (received === shownReceived || (!whole && now - last < progressEvery)) return;
        last = now;
        shownReceived = received;
        server.send({ type: 'progress', busy, received, ...(total === undefined ? {} : { total }) });
      };
      /** @type {import('./front-end.js').Output} */
      const output = (text) => {
        if (text !== '' && !gone) server.send({ type: 'output', busy, text });
      };
      let result;
      if (!changesNothing) finishing.set(busy, message);
      try {
        const running = task(progress, output);
        // A stop waits for a task that changes something, so what it started is done, and
        // counted, before the run stops; but not for ever. One that changes nothing is left to itself.
        const minutes = finishWithin / 60_000;
        const givenUp = stopping.catch(async (why) => {
          if (changesNothing) throw why;
          const settled = running.then(
            () => undefined,
            () => undefined,
          );
          if (await waitFor(settled, finishWithin)) return running;
          say(`the step wasn't done within ${minutes} minutes of the stop, so it's left to finish by itself: ${message}`);
          leftToFinish = true;
          throw why;
        });
        result = await Promise.race([running, givenUp]);
      } catch (error) {
        gone = true;
        // Stopped, it simply ended, with no mark of failure.
        server.send({ type: 'ended', busy, text: message, ...(error === stopped ? {} : { ok: false }) });
        throw error;
      } finally {
        finishing.delete(busy);
      }
      gone = true;
      const { text, ok } = ended?.(result) ?? { text: message, ok: true };
      server.send({ type: 'ended', busy, text, ok });
      // Stopped while it ran: the run stops now that it's done, before anything else is started.
      if (stopped) throw stopped;
      return result;
    },
    async signIn(task) {
      if (stopped) throw stopped;
      // A sign-in acts on the laptop, so there's no going back past it (it comes after the
      // questions anyway, which have fixed them already).
      back.fix();
      const signIn = server.send({ type: 'signIn' });
      /** The code box's id, while it's open. @type {number | undefined} */
      let box;
      try {
        // A stop throws from the program on the screen (screen.wait), so from the task too.
        // Its input is closed first, so a program waiting on a line (and the fake's stand-in, which
        // has nothing to end) gives up on it, then the program and what it started are ended.
        const end = () => {
          for (const child of onScreen) {
            child.stdin?.end();
            ending.add(endProgram(child));
          }
        };
        return await task(({ link, code, codeBox }) => {
          if (stopped) return;
          /** @type {Record<string, unknown>} */
          const shown = {};
          if (link) shown.link = { url: link.url, label: link.label };
          if (code !== undefined) shown.code = code;
          if (codeBox && box === undefined) {
            box = nextQuestion++;
            const id = box;
            open.set(id, {
              checking: false,
              secret: true,
              // Nothing waits on the box itself: the sign-in waits on its program.
              resolve: () => {},
              reject: () => {},
              check: codeBoxCheck(codeBox, () => typing),
            });
            shown.codeBox = id;
          }
          if (Object.keys(shown).length > 0) server.send({ type: 'signInShows', signIn, ...shown });
        }, end);
      } finally {
        if (box !== undefined) open.delete(box);
        server.send({ type: 'signInEnded', signIn });
      }
    },
    problem(text) {
      if (!back.quiet) server.send({ type: 'problem', text });
    },
    summary(rows, title) {
      if (!back.quiet) server.send({ type: 'summary', title, rows });
    },
    notice(text, title) {
      if (!back.quiet) server.send({ type: 'notice', title, text });
    },
    async waitForDone(what) {
      await ask({ kind: 'done', what }, async () => ({ value: 'done' }));
    },
    ask: {
      folder: ({ key, message, initial, placeholder, validate }) =>
        ask({ kind: 'folder', key, message, initial, placeholder }, async (answer) => {
          if (typeof answer !== 'string') return refuse('Type a folder.');
          const folder = answer.trim();
          const problem = await validate(folder);
          return problem ? { refused: problem } : { value: folder };
        }),
      choose: ({ key, message, options, initial }) =>
        ask({ kind: 'choose', key, message, options: shown(options), initial }, async (answer) =>
          oneOf(options, answer) ? { value: answer } : refuse('Choose one of the options.'),
        ),
      confirm: ({ key, message, initial }) =>
        ask({ kind: 'confirm', key, message, initial }, async (answer) => (typeof answer === 'boolean' ? { value: answer } : refuse('Choose Yes or No.'))),
      pick: ({ key, message, options, initial }) =>
        ask({ kind: 'pick', key, message, options: shown(options), initial }, async (answer) =>
          Array.isArray(answer) && answer.every((value) => oneOf(options, value))
            ? { value: options.map(({ value }) => value).filter((value) => answer.includes(value)) }
            : refuse('Tick only the options shown.'),
        ),
    },
    questions: {
      begin: () => back.begin(),
      fix: () => back.fix(),
    },
    comeBack: (from = 'the browser') => `Once you're done in ${from}, come back to the Installer page.`,
    inWindow: false,
    screen,
    description: `Front end: the Installer page, on 127.0.0.1 port ${server.port}`,
    finish(text) {
      over = true;
      server.send({ type: 'finish', text });
    },
    async close() {
      over = true;
      await Promise.all(ending);
      await server.close();
      await connectedWritten;
      await lock.release();
    },
  };
}
