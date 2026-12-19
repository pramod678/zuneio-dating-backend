import express, { Router } from 'express';
import { esc, htmlPage as page } from '../../common/htmlPage.js';
import { AppError } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { NAME_MAX, QUALITIES, QUALITIES_MAX, RELATIONS, vouchFor, withdrawVouch, writeVouch } from './vouches.service.js';

/**
 * /vouch/<key>: where a friend writes about a member. Plain HTML without scripts; opening the link changes
 * nothing. The member's name is all it says about them.
 */
export const vouchPageRouter = Router();

const STYLE = `<style>
label{display:block;font-weight:600;margin:0 0 6px}input[type=text],select,textarea{font:inherit;width:100%;box-sizing:border-box;padding:12px 14px;border-radius:14px;border:1px solid var(--line);background:var(--bg);color:inherit;margin:0 0 18px}
textarea{min-height:130px;resize:vertical}fieldset{border:0;padding:0;margin:0 0 18px}legend{font-weight:600;padding:0;margin:0 0 8px}
.tick{display:inline-flex;align-items:center;gap:8px;font-weight:400;border:1px solid var(--line);border-radius:22px;padding:9px 14px;margin:0 6px 8px 0}.tick input,.sure input{width:20px;height:20px;accent-color:var(--brand);margin:0;flex:none}
.sure{display:flex;gap:10px;font-weight:400;align-items:flex-start}.error{border:1px solid #d6336c;border-radius:14px;padding:12px 14px}
blockquote{margin:0 0 16px;padding:14px 16px;border-radius:16px;background:var(--bg);white-space:pre-line;overflow-wrap:anywhere}input:focus-visible,select:focus-visible,textarea:focus-visible{outline:3px solid var(--brand);outline-offset:1px}
</style><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">`;
const view = (title, body) => page(title, body, STYLE);

const gone = () => view('This link no longer works', '<p>It may have run out, or your friend no longer needs it. Ask them for a new one.</p>');

function form(v, values = {}, error) {
  const picked = new Set([values.qualities ?? []].flat());
  const options = Object.entries(RELATIONS).map(([k, label]) => `<option value="${k}"${values.relation === k ? ' selected' : ''}>${label}</option>`).join('');
  const ticks = QUALITIES.map((q) => `<label class="tick"><input type="checkbox" name="qualities" value="${esc(q)}"${picked.has(q) ? ' checked' : ''}>${esc(q)}</label>`).join('');
  return view(
    `What makes ${v.member} great?`,
    `<p>${esc(v.member)} uses Zuneio, a dating app, and would like a friend to say a few words. Nothing shows on their profile until they have read it and agreed.</p>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<form method="post">
<label for="name">Your first name</label><input type="text" id="name" name="name" maxlength="${NAME_MAX}" autocomplete="given-name" required value="${esc(values.name ?? '')}">
<label for="relation">How do you know each other?</label><select id="relation" name="relation" required><option value="">Choose one</option>${options}</select>
<fieldset><legend>${esc(v.member)} is… (up to ${QUALITIES_MAX})</legend>${ticks}</fieldset>
<label for="text">In your own words</label><textarea id="text" name="text" maxlength="${v.textMax}" required placeholder="What should someone know before the first date?">${esc(values.text ?? '')}</textarea>
<label class="sure"><input type="checkbox" name="sure" value="yes" required${values.sure === 'yes' ? ' checked' : ''}><span>I know ${esc(v.member)} in person, and I’m 18 or older.</span></label>
<button name="do" value="send" class="main">Send to ${esc(v.member)}</button></form>
<p class="soft" style="margin:18px 0 0">Other members of Zuneio will see your first name and what you wrote. Leave out last names, phone numbers and places. You can take it back later with this same link, so keep it.</p>`,
  );
}

const written = (v) =>
  view(
    v.status === 'shown' ? `It’s on ${v.member}’s profile` : 'Thank you',
    `<p>${v.status === 'waiting' ? `${esc(v.member)} will read it and decide whether to show it.` : v.status === 'shown' ? 'This is what others see:' : `${esc(v.member)} isn’t showing it at the moment.`}</p>
<blockquote>${esc(v.text)}<br><span class="soft">${esc(v.name)} · ${esc(v.relation)}${v.qualities.length ? ` · ${esc(v.qualities.join(', '))}` : ''}</span></blockquote>
<form method="post"><button name="do" value="remove">Take it back</button></form>
<p class="soft" style="margin:18px 0 0">Taking it back deletes it, also from the profile. Keep this link if you may want to do that later.</p>`,
  );

const render = (res, v) => res.status(v ? 200 : 404).type('html').send(v ? (v.status === 'invited' ? form(v) : written(v)) : gone());

vouchPageRouter.use(async (req, res, next) => {
  await consume(`vouch:page:${req.ip}`, 60, 3600);
  res.set('Cache-Control', 'no-store');
  next();
});

vouchPageRouter.get('/:token', async (req, res) => render(res, await vouchFor(req.params.token)));

vouchPageRouter.post('/:token', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
  const { token } = req.params;
  const values = req.body ?? {};
  if (values.do === 'remove') {
    await withdrawVouch(token);
    return res.type('html').send(view('It’s gone', '<p>What you wrote has been deleted. You can close this page.</p>'));
  }
  try {
    return render(res, await writeVouch(token, values));
  } catch (err) {
    if (!(err instanceof AppError) || !/^VOUCH(ES)?_/.test(err.code)) throw err;
    const v = await vouchFor(token);
    return v?.status === 'invited' ? res.status(400).type('html').send(form(v, values, err.message)) : render(res, v);
  }
});
