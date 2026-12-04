// What a run that's over without everything working offers, under its last screen, while the
// Installer is still there (installer/src/installer-page.js's `again`):
//
// - Start again: a new Installer, as pasting the line into PowerShell again would start, which
//   skips what's already done and keeps the answers. The page moves to it by itself (app.js).
// - Send the log: copies the run's log, as it is now, and opens an email to whoever the profile
//   says helps (`logGoesTo` at `logEmail`), the same draft the setup page links to, ready for the
//   log to be pasted in. A page can't attach a file to an email, so pasting is the one step left.
//   The email is also a link, in case the browser didn't open it.
//
// Once the Installer has gone, the buttons go, but what they said stays.
import { useState } from 'react';
import { copy } from './parts.js';

/** The draft Send the log opens: the setup page's (page/build.js's `supportEmail`). @param {{ name: string, email: string }} to */
function draftTo({ name, email }) {
  const body = [
    `Hi ${name},`,
    '',
    'I have encountered a problem while going through the Jumpstart setup process.',
    '',
    'Installer logs',
    '```text',
    'Delete this line and paste the installer logs here (Ctrl+V).',
    '```',
    '',
  ].join('\n');
  const draft = new URLSearchParams({ view: 'cm', fs: '1', to: email, su: 'Jumpstart Support', body });
  return `https://mail.google.com/mail/?${draft.toString().replace(/\+/g, '%20')}`;
}

/**
 * @param {{ page: import('./pacing.js').Page, over: boolean }} props `over`: the Installer has
 *   gone, so neither can be done from here.
 */
export function AfterTheRun({ page, over }) {
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState(/** @type {string | undefined} */ (undefined));
  const [sent, setSent] = useState(/** @type {'copied' | 'not copied' | 'no log' | 'gone' | undefined} */ (undefined));
  const offer = page.events.find((event) => event.type === 'again');
  const failed = page.events.find((event) => event.type === 'againFailed');
  const moving = page.events.some((event) => event.type === 'goTo');
  if (!offer) return null;
  const to = page.sendLog;
  /** This run's log, by its path, for when it can't be copied. */
  const logFile = typeof offer.log === 'string' ? offer.log : 'the newest file in %LOCALAPPDATA%\\agent-jumpstart\\logs';

  const startAgain = async () => {
    setStarting(true);
    setRefused(undefined);
    const response = await fetch('again', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => undefined);
    if (response?.ok) return;
    setStarting(false);
    const reason = await response?.json().then((body) => body.reason, () => undefined);
    setRefused(reason ?? "The Installer has gone, so it can't start again from here. Paste the same line into PowerShell instead.");
  };

  const sendLog = async () => {
    if (!to) return;
    /** The log, or why there's none: the Installer has no log to give, or has gone. @type {string | 'no log' | 'gone'} */
    let text;
    try {
      const response = await fetch('log');
      text = response.ok ? await response.text() : 'no log';
    } catch {
      text = 'gone';
    }
    if (text === 'no log' || text === 'gone') setSent(text);
    // Copied before the email opens, while this page still has the focus the clipboard needs.
    else setSent((await copy(text)) ? 'copied' : 'not copied');
    window.open(draftTo(to), '_blank', 'noopener');
  };

  const email = to && (
    <a href={draftTo(to)} target="_blank" rel="noopener noreferrer">
      the email to {to.name}
    </a>
  );
  if (over && !failed && !refused && !sent) return null;
  return (
    <div className="again">
      {failed ? (
        <>
          <p className="lede">{failed.text}</p>
          {to && !sent && (
            <p className="lede small">
              If you need help, attach your log to {email}: it's {logFile}.
            </p>
          )}
        </>
      ) : (
        !over && (
          <>
            <p className="lede small">Start again does what pasting the same line into PowerShell would: it carries on from here, keeps your answers and skips everything that's already done.</p>
            <div className="actions">
              <button type="button" className="primary" onClick={startAgain} disabled={starting || moving}>
                {starting || moving ? 'Starting again' : 'Start again'}
              </button>
              {to && (
                <button type="button" className="secondary" onClick={sendLog}>
                  Send the log to {to.name}
                </button>
              )}
            </div>
          </>
        )
      )}
      {refused && <p className="lede small">{refused}</p>}
      <p className="lede small" role="status">
        {sent === 'copied' && <>Your log is copied. Paste it (Ctrl+V) where it says in {email}, then send it. If the email didn't open, open {email} here.</>}
        {sent === 'not copied' && <>Your log couldn't be copied from here. Attach it to {email} instead: it's {logFile}.</>}
        {sent === 'no log' && <>The Installer couldn't read your log just now. Attach it to {email} instead: it's {logFile}.</>}
        {sent === 'gone' && <>The Installer has gone, so your log couldn't be copied from here. Attach it to {email} instead: it's {logFile}.</>}
      </p>
    </div>
  );
}
