import { prisma } from '../../common/prisma.js';
import { sha256 } from '../../common/crypto.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { pageOf } from '../../common/validate.js';
import { participantView } from '../chat/chat.service.js';
import { filterFor } from '../chat/messageFilter.js';
import { careOf, changed, line, noteSignals, open, pairToAddTo, seal, tell } from './pair.common.js';
import { lookUp, siteOf, songLink } from './songLinks.js';

/**
 * The playlist two matches build together: names and links. Songs open in the music app or website they come
 * from; nothing is played or stored here.
 */
export const TITLE_MAX = 120;
export const ARTIST_MAX = 80;

const cut = (text, max) => (text && [...text].length > max ? `${[...text].slice(0, max - 1).join('').trim()}…` : text);

export function songView(row, meId, filter) {
  const { title = null, artist = null, url = null } = open(row.conversation_id, 'song', row.details_enc) ?? {};
  const mine = row.added_by === meId;
  // The link is one of ours (songLinks.js), so only what the member typed is checked.
  return { songId: row.song_id.toString(), title, artist, url, site: url ? siteOf(url)?.name ?? null : null, mine, addedAt: row.created_date, ...careOf([title, artist].filter(Boolean).join('\n'), mine, filter) };
}

/** Newest first. */
export async function songs(user, conversationId, { cursor, limit }) {
  const meId = user.user_id;
  await participantView(meId, conversationId);
  const [rows, filter] = await Promise.all([
    prisma.tbl_shared_song.findMany({ where: { conversation_id: conversationId, ...(cursor ? { song_id: { lt: BigInt(cursor) } } : {}) }, orderBy: { song_id: 'desc' }, take: limit + 1 }),
    filterFor(meId),
  ]);
  const page = pageOf(rows, limit, (r) => r.song_id);
  return { nextCursor: page.nextCursor, items: page.items.map((r) => songView(r, meId, filter)) };
}

export async function songsSummary(meId, conversationId, filter) {
  const [count, latest] = await Promise.all([
    prisma.tbl_shared_song.count({ where: { conversation_id: conversationId } }),
    prisma.tbl_shared_song.findFirst({ where: { conversation_id: conversationId }, orderBy: { song_id: 'desc' } }),
  ]);
  return { count, latest: latest && songView(latest, meId, filter) };
}

/** Fills in the form from a pasted link. Nothing is saved. */
export async function findSong(user, conversationId, { link }, fetchImpl) {
  await pairToAddTo(user, conversationId, 'sharedPlaylist');
  const { url } = songLink(link);
  await consume(`pair:songs:look:${user.user_id}`, 60, 3600, 'PAIR_LIMIT', 'You’ve looked up a lot of songs. Try again in a while.');
  const found = await lookUp(url, fetchImpl);
  return { url, site: siteOf(url).name, title: cut(line(found.title), TITLE_MAX), artist: cut(line(found.artist), ARTIST_MAX) };
}

export async function addSong(user, conversationId, input) {
  const meId = user.user_id;
  const { conv, other, settings } = await pairToAddTo(user, conversationId, 'sharedPlaylist');
  const title = line(input.title);
  if (!title) throw badRequest('VALIDATION_FAILED', 'Add the song’s name');
  const artist = line(input.artist);
  const url = input.link ? songLink(input.link).url : null;
  await consume(`pair:songs:${meId}`, 100, 86_400, 'PAIR_LIMIT', 'You’ve added a lot of songs today. Try again tomorrow.');
  const max = settings['pair.items_max'];
  if ((await prisma.tbl_shared_song.count({ where: { conversation_id: conversationId } })) >= max) throw conflict('PAIR_FULL', `Your playlist can hold ${max} songs. Remove one to add another.`);
  let row;
  try {
    row = await prisma.tbl_shared_song.create({
      data: {
        conversation_id: conversationId,
        added_by: meId,
        details_enc: seal(conversationId, 'song', { title, artist, url }),
        song_key: sha256(`${conversationId}|${url ?? `${title}|${artist ?? ''}`.toLowerCase()}`),
      },
    });
  } catch (err) {
    if (err.code === 'P2002') throw conflict('SONG_ALREADY_ADDED', 'This song is already in your playlist');
    throw err;
  }
  await noteSignals(meId, conversationId, `song-${row.song_id}`, [title, artist].filter(Boolean).join('\n'));
  changed(conversationId, [meId, other.user_id], 'songs');
  await tell(conv, other.user_id, 'songs', { title: 'A new song for you both', body: 'A match added a song to the playlist you share.' }, 12);
  return songView(row, meId, null);
}

export async function removeSong(user, conversationId, songId) {
  const { other } = await participantView(user.user_id, conversationId);
  const { count } = await prisma.tbl_shared_song.deleteMany({ where: { song_id: songId, conversation_id: conversationId } });
  if (!count) throw notFound();
  changed(conversationId, [user.user_id, other.user_id], 'songs');
  return { removed: true };
}
