import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { openText, sealText } from '../../common/crypto.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { getSettings } from '../../common/settings.js';
import { requireFeature } from '../billing/billing.service.js';

/**
 * Match collections: a member's own named lists of matches. Only they ever see them, so the names are encrypted
 * like other private text. When a plan that includes them ends, the lists stay: the member can still open them,
 * take matches out and delete them, but not make or fill them.
 */
export const NAME_MAX = 30;

const context = (userId) => `match-collection:${userId}`;

function nameOf(row) {
  try {
    return openText(row.name_enc, context(row.user_id));
  } catch (err) {
    logger.error({ err, collectionId: row.collection_id.toString() }, 'collection name could not be decrypted');
    return 'Collection';
  }
}

/** Matches that ended stay out of the lists and the counts. */
const LIVE_ITEM = { match: { status: 'active', user_low: { is_deleted: false, banned_at: null }, user_high: { is_deleted: false, banned_at: null } } };

const view = (row) => ({ collectionId: row.collection_id.toString(), name: nameOf(row), count: row._count?.items ?? 0 });

const withCount = { _count: { select: { items: { where: LIVE_ITEM } } } };

async function own(userId, collectionId) {
  const row = await prisma.tbl_match_collection.findFirst({ where: { collection_id: collectionId, user_id: userId }, include: withCount });
  if (!row) throw notFound();
  return row;
}

function cleanName(raw) {
  const name = raw.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  if (!name) throw badRequest('VALIDATION_FAILED', 'Give the collection a name');
  if ([...name].length > NAME_MAX) throw badRequest('VALIDATION_FAILED', `Names can be up to ${NAME_MAX} characters`);
  return name;
}

async function canEdit(userId) {
  if ((await getSettings())['matches.collections_enabled'] !== 1) throw forbidden('COLLECTIONS_OFF', 'Collections aren’t available at the moment');
  await requireFeature(userId, 'matchCollections', 'Collections are included with our paid plans. Upgrade to use them.');
}

export async function listCollections(userId) {
  const s = await getSettings();
  const rows = await ifMigrated(() => prisma.tbl_match_collection.findMany({ where: { user_id: userId }, include: withCount, orderBy: { collection_id: 'asc' } }), []);
  return { items: rows.map(view), max: s['matches.collections_max'], nameMax: NAME_MAX };
}

export async function createCollection(userId, rawName) {
  await canEdit(userId);
  const name = cleanName(rawName);
  const max = (await getSettings())['matches.collections_max'];
  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_024}::int, ${Number(userId % 2147483647n)}::int)`;
    const mine = await tx.tbl_match_collection.findMany({ where: { user_id: userId } });
    if (mine.length >= max) throw conflict('COLLECTIONS_FULL', `You can have up to ${max} collections`);
    if (mine.some((c) => nameOf(c).toLowerCase() === name.toLowerCase())) throw conflict('COLLECTION_EXISTS', 'You already have a collection with this name');
    return tx.tbl_match_collection.create({ data: { user_id: userId, name_enc: sealText(name, context(userId)) } });
  });
  return view(row);
}

export async function renameCollection(userId, collectionId, rawName) {
  await canEdit(userId);
  const row = await own(userId, collectionId);
  const name = cleanName(rawName);
  const others = await prisma.tbl_match_collection.findMany({ where: { user_id: userId, collection_id: { not: collectionId } } });
  if (others.some((c) => nameOf(c).toLowerCase() === name.toLowerCase())) throw conflict('COLLECTION_EXISTS', 'You already have a collection with this name');
  await prisma.tbl_match_collection.update({ where: { collection_id: collectionId }, data: { name_enc: sealText(name, context(userId)) } });
  return { ...view(row), name };
}

/** Only the list goes; the matches and chats in it are untouched. */
export async function deleteCollection(userId, collectionId) {
  const { count } = await prisma.tbl_match_collection.deleteMany({ where: { collection_id: collectionId, user_id: userId } });
  if (!count) throw notFound();
  return { deleted: true };
}

export async function setInCollection(userId, collectionId, matchId, included) {
  if (included) await canEdit(userId);
  await own(userId, collectionId);
  if (included) {
    const match = await prisma.tbl_match_master.count({ where: { match_id: matchId, status: 'active', OR: [{ user_low_id: userId }, { user_high_id: userId }] } });
    if (!match) throw notFound();
    const key = { collection_id: collectionId, match_id: matchId };
    await prisma.tbl_match_collection_item.upsert({ where: { collection_id_match_id: key }, create: key, update: {} });
  } else {
    await prisma.tbl_match_collection_item.deleteMany({ where: { collection_id: collectionId, match_id: matchId } });
  }
  return view(await own(userId, collectionId));
}

/** Filter for GET /matches?collectionId=, after checking the collection is theirs. */
export async function inCollectionWhere(userId, collectionId) {
  await own(userId, collectionId);
  return { collection_items: { some: { collection_id: collectionId } } };
}

/** match ID → the member's collections it is in. */
export async function collectionsOf(userId, matchIds) {
  if (!matchIds.length) return new Map();
  const rows = await ifMigrated(() => prisma.tbl_match_collection_item.findMany({ where: { match_id: { in: matchIds }, collection: { user_id: userId } }, orderBy: { collection_id: 'asc' } }), []);
  const out = new Map();
  for (const r of rows) out.set(r.match_id, [...(out.get(r.match_id) ?? []), r.collection_id.toString()]);
  return out;
}

/** For the member's copy of their data. */
export const collectionsForExport = (rows) => rows.map((c) => ({ name: nameOf(c), matchIds: c.items.map((i) => i.match_id.toString()), createdAt: c.created_date }));
