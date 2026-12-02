/**
 * Like with a note: a member can like a specific photo or prompt answer and add a short note
 * ("Love this, where was it taken?"). The note is encrypted like a chat message, shown to the
 * person liked (in "Likes you"), and becomes the first message of the chat if they match.
 *
 * Before a match the two people are strangers, so notes are stricter than chat: no links, phone
 * numbers, handles, codes or payment requests (the same checks chat uses to warn, used here to refuse).
 */
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { getSettings } from '../../common/settings.js';
import { logger } from '../../common/logger.js';
import { openText, sealText } from '../../common/crypto.js';
import { badRequest } from '../../common/errors.js';
import { photoUrl } from '../profiles/profile.serializer.js';
import { normalizeBody } from '../chat/chat.service.js';
import { analyzeMessage } from '../chat/chat.safety.js';
import { messageContext } from '../chat/message.codec.js';

/** Request shape on POST /discovery/action. */
export const likeNoteFields = {
  // The exact limit (likes.note_max) is checked in prepareLikeNote, counting characters; this only bounds the size.
  note: z.string().max(80_000).optional(),
  likedItem: z.object({ type: z.enum(['photo', 'prompt']), id: z.string().regex(/^\d{1,19}$/) }).optional(),
};

const likeContext = (actorId, targetId) => `like:${actorId}:${targetId}`;

/**
 * Checks a note and liked item against the target's live profile. Returns what to store on the like
 * ({ note_enc, liked_item }), or {} when there is neither. Throws a 400 the app can show as is.
 */
export async function prepareLikeNote(actorId, targetId, { note, likedItem } = {}) {
  const text = normalizeBody(note ?? '');
  const max = (await getSettings())['likes.note_max'];
  if ([...text].length > max) throw badRequest('LIKE_NOTE_TOO_LONG', `Notes can be up to ${max} characters`);
  if (text && analyzeMessage(text).length) {
    throw badRequest('LIKE_NOTE_NOT_ALLOWED', 'Keep your note on Zuneio: no links, numbers, social handles or payment requests until you match.');
  }
  let item = null;
  if (likedItem) {
    const id = BigInt(likedItem.id);
    const exists =
      likedItem.type === 'photo'
        ? await prisma.tbl_profile_media.count({ where: { media_id: id, user_id: targetId, is_deleted: false, moderation_status: 'approved' } })
        : await prisma.tbl_user_prompt_answer.count({ where: { user_id: targetId, prompt_id: id, moderation_status: 'approved' } });
    if (!exists) throw badRequest('LIKE_ITEM_GONE', 'That photo or prompt is no longer on their profile');
    item = { type: likedItem.type, id: likedItem.id };
  }
  return {
    ...(text ? { note_enc: sealText(text, likeContext(actorId, targetId)) } : {}),
    ...(item ? { liked_item: item } : {}),
  };
}

/** The note's text, or null (none, or it can't be decrypted). */
export function noteText(like) {
  if (!like.note_enc) return null;
  try {
    return openText(like.note_enc, likeContext(like.actor_user_id, like.target_user_id));
  } catch (err) {
    logger.error({ err, likeId: like.like_id?.toString() }, 'like note could not be decrypted');
    return null;
  }
}

/**
 * The liked item as it is on the target's profile now: { type: 'photo', id, url } or
 * { type: 'prompt', id, prompt, answer }; null when there was none or it has since gone.
 */
export async function resolveLikedItem(targetId, item, db = prisma) {
  if (!item?.type || !item?.id) return null;
  const id = BigInt(item.id);
  if (item.type === 'photo') {
    const m = await db.tbl_profile_media.findFirst({ where: { media_id: id, user_id: targetId, is_deleted: false, moderation_status: 'approved' } });
    return m?.public_key ? { type: 'photo', id: item.id, url: photoUrl(m), key: m.public_key } : null;
  }
  const a = await db.tbl_user_prompt_answer.findFirst({ where: { user_id: targetId, prompt_id: id, moderation_status: 'approved' }, include: { prompt: true } });
  return a ? { type: 'prompt', id: item.id, prompt: a.prompt.prompt_text, answer: a.answer_text } : null;
}

/** Public view of a resolved item (no storage keys). */
export const likedItemView = (r) => (r ? (r.type === 'photo' ? { type: 'photo', id: r.id, url: r.url } : { type: 'prompt', id: r.id, prompt: r.prompt, answer: r.answer }) : null);

/**
 * On a new match: each side's note (oldest first) becomes a chat message from its writer, with what
 * it was about. Runs inside the match transaction. Returns how many messages were added.
 */
export async function carryNotesIntoChat(tx, conversationId, likes) {
  let added = 0;
  for (const like of [...likes].sort((a, b) => a.created_date - b.created_date)) {
    const text = noteText(like);
    if (!text) continue;
    const item = await resolveLikedItem(like.target_user_id, like.liked_item, tx);
    await tx.tbl_message.create({
      data: {
        conversation_id: conversationId,
        sender_user_id: like.actor_user_id,
        body_enc: sealText(text, messageContext(conversationId)),
        kind: 'text',
        liked_item: item ? (item.type === 'photo' ? { type: 'photo', key: item.key } : { type: 'prompt', prompt: item.prompt, answer: item.answer }) : undefined,
        created_date: like.created_date,
      },
    });
    added++;
  }
  if (added) await tx.tbl_conversation.update({ where: { conversation_id: conversationId }, data: { last_message_at: new Date() } });
  return added;
}
