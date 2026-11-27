/**
 * Re-encrypts chat messages and report evidence under the newest MESSAGE_ENC_KEYS entry.
 * Rotation: put a new key first in MESSAGE_ENC_KEYS (keep the old ones after it), deploy, run
 * this script, then remove the old key once it reports nothing left. Safe to re-run.
 * Usage: npm run messages:rotate-key
 */
import { PrismaClient } from '@prisma/client';
import { activeMessageKeyId, openText, sealText } from '../src/common/crypto.js';
import { messageContext } from '../src/modules/chat/message.codec.js';
import { evidenceContext } from '../src/modules/safety/safety.service.js';
import { audit } from '../src/common/audit.js';

const prisma = new PrismaClient();
const BATCH = 500;
const current = `${activeMessageKeyId}.`;

async function rotate(label, findBatch, contextOf, field, update) {
  let done = 0;
  for (;;) {
    const rows = await findBatch();
    if (!rows.length) break;
    for (const row of rows) {
      const context = contextOf(row);
      await update(row, sealText(openText(row[field], context), context));
      done += 1;
    }
  }
  console.log(`${label}: ${done} re-encrypted under key "${activeMessageKeyId}"`);
  return done;
}

async function main() {
  const messages = await rotate(
    'messages',
    () => prisma.tbl_message.findMany({ where: { NOT: { body_enc: { startsWith: current } } }, take: BATCH }),
    (m) => messageContext(m.conversation_id),
    'body_enc',
    (m, body_enc) => prisma.tbl_message.update({ where: { message_id: m.message_id }, data: { body_enc } }),
  );
  const evidence = await rotate(
    'report evidence',
    () => prisma.tbl_user_report.findMany({ where: { evidence_enc: { not: null }, NOT: { evidence_enc: { startsWith: current } } }, take: BATCH }),
    (r) => evidenceContext(r.reference_code),
    'evidence_enc',
    (r, evidence_enc) => prisma.tbl_user_report.update({ where: { report_id: r.report_id }, data: { evidence_enc } }),
  );
  await audit({ actorType: 'system', action: 'messages.key_rotated', metadata: { keyId: activeMessageKeyId, messages, evidence } });
}

main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
