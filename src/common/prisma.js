import { PrismaClient } from '@prisma/client';
import { env } from '../config/env.js';

export const prisma = new PrismaClient({
  transactionOptions: { maxWait: env.DB_TRANSACTION_MAX_WAIT_MS, timeout: env.DB_TRANSACTION_TIMEOUT_MS },
});

/** Serialize a pair-level critical section inside a transaction (e.g. mutual-match creation). */
export async function lockPair(tx, a, b) {
  const [low, high] = canonicalPair(a, b);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${Number(low % 2147483647n)}::int, ${Number(high % 2147483647n)}::int)`;
}

/** Canonical ordering for match participants: lower ID first (SRS §6.2). */
export function canonicalPair(a, b) {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? [x, y] : [y, x];
}
