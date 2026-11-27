import { prisma } from './prisma.js';
import { sha256 } from './crypto.js';

// Fixed advisory-lock key that serializes appends to the hash chain.
const AUDIT_LOCK_KEY = 7_206_001;

/** Key-sorted JSON: Postgres jsonb does not preserve key order, so hashes must not depend on it. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function entryPayload(e) {
  return canonicalJson([
    e.actor_type,
    e.actor_id?.toString() ?? null,
    e.action,
    e.object_type ?? null,
    e.object_id ?? null,
    e.reason ?? null,
    e.metadata ?? null,
    e.created_date.toISOString(),
  ]);
}

/**
 * Append a tamper-evident audit entry (FR-SAFE-09). Each entry hashes the previous one,
 * so editing or deleting a row breaks the chain detectably. Never put message bodies,
 * tokens or identity evidence in metadata.
 * Pass `tx` to make the audit entry part of the caller's transaction.
 */
export async function audit({ actorType, actorId, action, objectType, objectId, reason, metadata, req }, tx) {
  const run = async (db) => {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(${AUDIT_LOCK_KEY}::bigint)`;
    const prev = await db.tbl_audit_log.findFirst({ orderBy: { audit_id: 'desc' }, select: { entry_hash: true } });
    const entry = {
      actor_type: actorType,
      actor_id: actorId != null ? BigInt(actorId) : null,
      action,
      object_type: objectType ?? null,
      object_id: objectId != null ? String(objectId) : null,
      reason: reason ?? null,
      metadata: metadata ?? undefined,
      ip_address: req?.ip ?? null,
      request_id: req?.res?.locals?.requestId ?? null,
      created_date: new Date(),
    };
    const prevHash = prev?.entry_hash ?? null;
    entry.prev_hash = prevHash;
    entry.entry_hash = sha256(`${prevHash ?? ''}|${entryPayload(entry)}`);
    return db.tbl_audit_log.create({ data: entry });
  };
  return tx ? run(tx) : prisma.$transaction(run);
}

/** Re-walk the chain and report the first broken link, if any. */
export async function verifyAuditChain() {
  let prevHash = null;
  let checked = 0;
  let cursor;
  for (;;) {
    const rows = await prisma.tbl_audit_log.findMany({
      orderBy: { audit_id: 'asc' },
      take: 1000,
      ...(cursor ? { skip: 1, cursor: { audit_id: cursor } } : {}),
    });
    if (!rows.length) break;
    for (const row of rows) {
      const expected = sha256(`${prevHash ?? ''}|${entryPayload(row)}`);
      if (row.prev_hash !== prevHash || row.entry_hash !== expected) {
        return { valid: false, checked, brokenAt: row.audit_id.toString() };
      }
      prevHash = row.entry_hash;
      checked += 1;
    }
    cursor = rows[rows.length - 1].audit_id;
  }
  return { valid: true, checked };
}
