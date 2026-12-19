import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { pageOf } from '../../common/validate.js';
import { isVideo } from '../chat/chat.cards.js';
import { coverPhoto, messageInclude, messageView, participantView } from '../chat/chat.service.js';
import { applyFilter, filterFor } from '../chat/messageFilter.js';
import { coversChatPhotos } from '../privacy/privacy.service.js';
import { careOf, changed, line, noteSignals, open, pairToAddTo, seal, tell } from './pair.common.js';

/**
 * Shared memories: chat messages both members keep together. Nothing is copied: a memory shows the message as it
 * is in the chat, so "Delete for everyone" takes it out of the memories, and "Delete for me" does for that member.
 */
export const CAPTION_MAX = 140;

/** Messages this member still sees in the chat. */
const shownTo = (meId) => ({ is_deleted: false, unsent_at: null, NOT: { hidden_for_user_ids: { has: meId } } });

function memoryView(row, meId, { filter, cover }) {
  const mine = row.added_by === meId;
  const caption = open(row.conversation_id, 'memory', row.caption_enc);
  return {
    memoryId: row.memory_id.toString(),
    caption,
    mine,
    addedAt: row.created_date,
    ...careOf(caption, mine, filter),
    message: coverPhoto(applyFilter(messageView(row.message, meId, false), filter), cover),
  };
}

const viewing = async (meId) => {
  const [filter, cover] = await Promise.all([filterFor(meId), coversChatPhotos(meId)]);
  return { filter, cover };
};

/** Newest first. */
export async function memories(user, conversationId, { cursor, limit }) {
  const meId = user.user_id;
  await participantView(meId, conversationId);
  const [rows, v] = await Promise.all([
    prisma.tbl_shared_memory.findMany({
      where: { conversation_id: conversationId, message: shownTo(meId), ...(cursor ? { memory_id: { lt: BigInt(cursor) } } : {}) },
      include: { message: { include: messageInclude } },
      orderBy: { memory_id: 'desc' },
      take: limit + 1,
    }),
    viewing(meId),
  ]);
  const page = pageOf(rows, limit, (r) => r.memory_id);
  return { nextCursor: page.nextCursor, items: page.items.map((r) => memoryView(r, meId, v)) };
}

/** For the shared page: how many there are, and the newest few with a photo. */
export async function memoriesSummary(meId, conversationId) {
  const where = { conversation_id: conversationId, message: shownTo(meId) };
  const [count, rows, v] = await Promise.all([
    prisma.tbl_shared_memory.count({ where }),
    prisma.tbl_shared_memory.findMany({ where: { ...where, message: { ...where.message, kind: 'photo' } }, include: { message: { include: messageInclude } }, orderBy: { memory_id: 'desc' }, take: 4 }),
    viewing(meId),
  ]);
  return { count, photos: rows.map((r) => memoryView(r, meId, v)).filter((m) => m.message.attachment) };
}

/** Saving one that is already saved returns it, so two members saving the same message both succeed. */
export async function addMemory(user, conversationId, { messageId, caption }) {
  const meId = user.user_id;
  const { conv, other, settings } = await pairToAddTo(user, conversationId, 'sharedMemories');
  const message = await prisma.tbl_message.findFirst({ where: { message_id: messageId, conversation_id: conversationId, ...shownTo(meId) }, include: { memory: true } });
  if (!message) throw notFound();
  if (message.call_id) throw badRequest('MEMORY_NOT_A_MESSAGE', 'Calls can’t be saved as memories');
  if (isVideo(message)) throw badRequest('MEMORY_NOT_A_MESSAGE', 'Video messages can’t be saved as memories');
  const load = (where) => prisma.tbl_shared_memory.findUnique({ where, include: { message: { include: messageInclude } } });
  const v = await viewing(meId);
  if (message.memory) return { memory: memoryView(await load({ message_id: messageId }), meId, v), duplicate: true };

  await consume(`pair:memories:${meId}`, 100, 86_400, 'PAIR_LIMIT', 'You’ve saved a lot today. Try again tomorrow.');
  const max = settings['pair.items_max'];
  if ((await prisma.tbl_shared_memory.count({ where: { conversation_id: conversationId } })) >= max) throw conflict('PAIR_FULL', `You can keep ${max} memories together. Remove one to save another.`);
  const text = line(caption);
  try {
    const { memory_id: id } = await prisma.tbl_shared_memory.create({ data: { conversation_id: conversationId, message_id: messageId, added_by: meId, caption_enc: text ? seal(conversationId, 'memory', text) : null } });
    if (text) await noteSignals(meId, conversationId, `memory-${id}`, text);
  } catch (err) {
    // Both saved it at the same moment.
    if (err.code !== 'P2002') throw err;
    return { memory: memoryView(await load({ message_id: messageId }), meId, v), duplicate: true };
  }
  changed(conversationId, [meId, other.user_id], 'memories');
  await tell(conv, other.user_id, 'memories', { title: 'A new shared memory', body: 'A match saved something from your chat for you both.' }, 12);
  return { memory: memoryView(await load({ message_id: messageId }), meId, v), duplicate: false };
}

/** Either member can take one out. The message stays in the chat. */
export async function removeMemory(user, conversationId, memoryId) {
  const { other } = await participantView(user.user_id, conversationId);
  const { count } = await prisma.tbl_shared_memory.deleteMany({ where: { memory_id: memoryId, conversation_id: conversationId } });
  if (!count) throw notFound();
  changed(conversationId, [user.user_id, other.user_id], 'memories');
  return { removed: true };
}
