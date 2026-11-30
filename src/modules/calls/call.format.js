/** How a finished call reads in the chat. Pure functions, shared by chat and calls. */

const KIND = { audio: 'voice call', video: 'video call' };

export function durationSeconds(call) {
  if (!call.answered_at || !call.ended_at) return null;
  return Math.max(0, Math.round((new Date(call.ended_at) - new Date(call.answered_at)) / 1000));
}

/** 75 → "1:15", 3725 → "1:02:05". */
export function clock(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * The outcome as one member sees it. A declined call reads as "no answer" to the caller, so
 * nobody is told they were turned down.
 */
export function callOutcome(call, viewerId) {
  if (call.answered_at) return 'completed';
  if (call.caller_user_id === viewerId) return call.status === 'cancelled' ? 'cancelled' : 'no_answer';
  return call.status === 'declined' ? 'declined' : 'missed';
}

export function callSummary(call, viewerId) {
  const kind = KIND[call.media] ?? 'call';
  const Kind = kind[0].toUpperCase() + kind.slice(1);
  switch (callOutcome(call, viewerId)) {
    case 'completed':
      return `${Kind} · ${clock(durationSeconds(call) ?? 0)}`;
    case 'cancelled':
      return `Cancelled ${kind}`;
    case 'no_answer':
      return `${Kind} · No answer`;
    case 'declined':
      return `Declined ${kind}`;
    default:
      return `Missed ${kind}`;
  }
}
