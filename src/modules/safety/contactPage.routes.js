import express, { Router } from 'express';
import { consume } from '../../common/rateLimit.js';
import { answerInvitation, invitationFor } from './trustedContact.js';

/**
 * /safety-contact/<key>: where someone outside the app answers "will you be my safety contact?" and can stop
 * the emails. Plain HTML without scripts. Opening the link changes nothing (mail scanners open links too);
 * only pressing a button does.
 */
export const contactPageRouter = Router();

const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · Zuneio</title>
<style>
:root{color-scheme:light dark;--bg:#faf7fd;--card:#fff;--ink:#2a2233;--soft:#6b6375;--line:#e6dff0;--brand:#8b3df5}
@media(prefers-color-scheme:dark){:root{--bg:#15101c;--card:#211a2b;--ink:#f3eef9;--soft:#b5abc2;--line:#3a3047;--brand:#8b3df5}}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.5 system-ui,sans-serif;display:grid;min-height:100vh;place-items:center;padding:20px;box-sizing:border-box}
main{background:var(--card);border:1px solid var(--line);border-radius:24px;padding:28px;max-width:440px}
h1{font-size:24px;line-height:1.25;margin:0 0 12px}p{margin:0 0 16px}.soft{color:var(--soft);font-size:15px}
button{font:inherit;font-weight:600;width:100%;min-height:48px;border-radius:24px;border:1px solid var(--line);background:none;color:inherit;margin-top:10px;cursor:pointer}
button.main{background:var(--brand);border-color:var(--brand);color:#fff}button:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;

const button = (answer, label, main) => `<button name="answer" value="${answer}"${main ? ' class="main"' : ''}>${esc(label)}</button>`;

function render(invitation, stopped) {
  if (!invitation) return page('This link no longer works', '<p>The person who chose you has changed or removed their safety contact. You don’t need to do anything.</p>');
  const { member, name, status } = invitation;
  if (stopped) return page('We won’t email you again', '<p>Your address is now on our do-not-email list, whoever adds it. You can close this page.</p>');
  if (status === 'confirmed') {
    return page(
      'You’re set, thank you',
      `<p>We’ll email you if ${esc(member)} asks for help or misses a check-in after a date. Look out for emails from Zuneio, also in your spam folder.</p>
<p class="soft">Changed your mind? You can stop at any time.</p>
<form method="post">${button('no', `Stop being ${member}’s contact`)}${button('stop', 'Never email me again')}</form>`,
    );
  }
  if (status === 'declined') {
    return page('You’re not a contact', `<p>We won’t email you about ${esc(member)}.</p><form method="post">${button('yes', 'I’ve changed my mind', true)}${button('stop', 'Never email me again')}</form>`);
  }
  return page(
    `Will you be ${member}’s safety contact?`,
    `<p>Hi ${esc(name)}. ${esc(member)} uses Zuneio, a dating app, and would like us to email you if they ask for help or don’t check in after a date.</p>
<p>If that happens, the email tells you when and where the date was planned. Your part is to call them, and to call the emergency services if you’re worried. Zuneio doesn’t do that for you.</p>
<form method="post">${button('yes', 'Yes, I’ll do it', true)}${button('no', 'No, thanks')}${button('stop', 'Never email me again')}</form>
<p class="soft" style="margin:18px 0 0">We use your name and email address only for this, and delete them when ${esc(member)} removes you.</p>`,
  );
}

contactPageRouter.use(async (req, res, next) => {
  await consume(`contact:page:${req.ip}`, 60, 3600);
  res.set('Cache-Control', 'no-store');
  next();
});

contactPageRouter.get('/:token', async (req, res) => {
  const invitation = await invitationFor(req.params.token);
  res.status(invitation ? 200 : 404).type('html').send(render(invitation));
});

contactPageRouter.post('/:token', express.urlencoded({ extended: false, limit: '1kb' }), async (req, res) => {
  const answer = req.body?.answer;
  const invitation = ['yes', 'no', 'stop'].includes(answer) ? await answerInvitation(req.params.token, answer) : await invitationFor(req.params.token);
  res.status(invitation ? 200 : 404).type('html').send(render(invitation, answer === 'stop'));
});
