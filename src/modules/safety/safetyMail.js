import { env } from '../../config/env.js';

/**
 * The emails a trusted contact can get. They are written to people who are not members, so names and places
 * (typed by members) are reduced to plain words first: no links, no markup, no line breaks.
 */
export const plain = (value, max) =>
  (value ?? '')
    .replace(/[\p{Cc}\p{Cf}<>]/gu, ' ')
    .replace(/\S*(?::\/\/|www\.)\S*/gi, ' ')
    .replace(/(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?:\/\S*)?/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Paragraphs (and at most one button) as both a text and an HTML email. */
export function mail(subject, parts) {
  const text = parts.map((p) => (typeof p === 'string' ? p : `${p.label}: ${p.url}`)).join('\n\n');
  const html = parts
    .map((p) =>
      typeof p === 'string'
        ? `<p style="margin:0 0 16px">${esc(p)}</p>`
        : `<p style="margin:0 0 16px"><a href="${esc(p.url)}" style="${p.quiet ? 'color:#6b6375' : 'display:inline-block;padding:12px 22px;border-radius:24px;background:#8b3df5;color:#ffffff;text-decoration:none;font-weight:bold'}">${esc(p.label)}</a></p>`,
    )
    .join('');
  return { subject, text, html: `<div style="font-family:sans-serif;font-size:16px;line-height:1.5;color:#2a2233;max-width:520px">${html}</div>` };
}

export const contactLink = (token) => `${env.PUBLIC_BASE_URL.replace(/\/$/, '')}/safety-contact/${token}`;

const ACTIVITY = { coffee: 'Coffee', drinks: 'Drinks', dinner: 'Dinner', walk: 'A walk', activity: 'An activity' };

/** "Coffee on Sat, 20 Dec, 7:30 pm at Cafe X", in the member's own local time. */
export function planLine({ activity, startsAt, place, utcOffsetMinutes }) {
  const local = new Date(new Date(startsAt).getTime() + utcOffsetMinutes * 60_000);
  const when = new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' }).format(local);
  const where = plain(place, 120);
  return `${ACTIVITY[activity] ?? 'A date'} on ${when} (their local time)${where ? ` at ${where}` : ''}`;
}

export const inviteMail = ({ member, contact, token }) =>
  mail(`${member} chose you as a safety contact`, [
    `Hi ${contact},`,
    `${member} uses Zuneio, a dating app, and chose you as the person to tell if they don't check in after a date.`,
    `If you say yes, we email you only when ${member} asks for help or misses a check-in. The email says when and where the date was planned.`,
    { label: 'Answer', url: contactLink(token) },
    `Don't know ${member}? Ignore this email, or use the same link to stop these emails for good.`,
  ]);

export const alertMail = ({ member, contact, token, plan, asked }) =>
  mail(asked ? `${member} asked for help` : `Please check on ${member}`, [
    `Hi ${contact},`,
    asked
      ? `${member} pressed “I need help” in Zuneio after a date and asked us to tell you.`
      : `${member} asked us to email you if they didn't tell us they were safe after a date. They haven't answered yet.`,
    `The plan: ${planLine(plan)}.`,
    `Call or message ${member} now.${asked ? '' : ' They may only have forgotten to answer.'}`,
    `If you can't reach them and you're worried, call the emergency services where they are (${env.EMERGENCY_NUMBER} in India). Zuneio hasn't contacted anyone else.`,
    { label: 'Stop these emails', url: contactLink(token), quiet: true },
  ]);

export const allClearMail = ({ member, contact, token }) =>
  mail(`${member} is safe`, [
    `Hi ${contact},`,
    `${member} has now told us they're safe. You don't need to do anything.`,
    { label: 'Stop these emails', url: contactLink(token), quiet: true },
  ]);
