import { prisma } from '../../common/prisma.js';
import { emitToUser } from '../../realtime/socket.js';

/** Tells both members a conversation closed (unmatch or block) so open chat screens update. */
export async function announceClosed(matchId) {
  const conv = await prisma.tbl_conversation.findUnique({ where: { match_id: matchId }, include: { match: true } });
  if (!conv) return;
  const payload = { conversationId: conv.conversation_id.toString() };
  emitToUser(conv.match.user_low_id, 'conversation:closed', payload);
  emitToUser(conv.match.user_high_id, 'conversation:closed', payload);
}
