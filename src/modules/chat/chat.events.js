import { prisma } from '../../common/prisma.js';
import { emitToUser } from '../../realtime/socket.js';
import { endCallsInConversation } from '../calls/calls.service.js';
import { forgetWatching } from '../pair/watch.service.js';

/** Tells both members a conversation closed (unmatch or block) so open chat screens update; a call between them hangs up. */
export async function announceClosed(matchId) {
  const conv = await prisma.tbl_conversation.findUnique({ where: { match_id: matchId }, include: { match: true } });
  if (!conv) return;
  await endCallsInConversation(conv.conversation_id);
  await forgetWatching(conv.conversation_id);
  const payload = { conversationId: conv.conversation_id.toString() };
  emitToUser(conv.match.user_low_id, 'conversation:closed', payload);
  emitToUser(conv.match.user_high_id, 'conversation:closed', payload);
}
