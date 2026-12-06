import { prisma } from './src/common/prisma.js';
import { storage } from './src/providers/index.js';
import fs from 'node:fs';
const rows = await prisma.tbl_profile_media.findMany({ where: { moderation_status: 'approved', is_deleted: false, public_key: { not: null } }, take: 4, orderBy: { media_id: 'desc' } });
const out = '/private/tmp/claude-501/s/089255543451/scratchpad/faces'; fs.mkdirSync(out, { recursive: true });
for (const r of rows) { try { const b = await storage.getObject?.(r.public_key) ?? await storage.read?.(r.public_key); fs.writeFileSync(`${out}/${r.media_id}.jpg`, b); console.log('ok', r.media_id, b.length); } catch (e) { console.log('fail', r.media_id, e.message); } }
process.exit(0);
