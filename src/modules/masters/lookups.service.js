import { prisma } from '../../common/prisma.js';
import { badRequest } from '../../common/errors.js';
import { LOOKUP_TYPE_KEYS, LOOKUP_TYPES, maxSelections } from './masters.registry.js';
import { masterImageUrl } from './masters.service.js';

const byOrder = (a, b) => a.lookup.display_order - b.lookup.display_order || Number(a.lookup_id - b.lookup_id);

/** Option lists members can choose from: active values only, lists without values left out. */
export async function lookupCatalogue() {
  const rows = await prisma.tbl_lookup_master.findMany({
    where: { lookup_type: { in: LOOKUP_TYPE_KEYS }, is_activated: true, is_deleted: false },
    orderBy: [{ display_order: 'asc' }, { lookup_id: 'asc' }],
  });
  return LOOKUP_TYPE_KEYS.map((type) => ({
    type,
    label: LOOKUP_TYPES[type].label,
    selection: LOOKUP_TYPES[type].selection,
    max: maxSelections(type),
    options: rows.filter((r) => r.lookup_type === type).map((r) => ({ code: r.code, label: r.label, icon: r.icon, imageUrl: masterImageUrl(r.image_key) })),
  })).filter((t) => t.options.length > 0);
}

/**
 * Replaces the member's choices for each list named in `selections` ({ type: [code, …] }); lists
 * not named are left alone and an empty array clears one. A value an admin has since hidden stays
 * valid for a member who already holds it, so re-saving a profile never fails because of it.
 */
export async function setMemberLookups(userId, selections) {
  const types = Object.keys(selections);
  for (const type of types) {
    if (!LOOKUP_TYPES[type]) throw badRequest('PROF_UNKNOWN_LIST', `“${type}” is not a profile option list`);
    const codes = selections[type];
    if (new Set(codes).size !== codes.length) throw badRequest('PROF_DUPLICATE_OPTION', `Each ${LOOKUP_TYPES[type].label.toLowerCase()} option can be chosen once`);
    if (codes.length > maxSelections(type)) {
      throw badRequest('PROF_TOO_MANY_OPTIONS', `Choose at most ${maxSelections(type)} for ${LOOKUP_TYPES[type].label.toLowerCase()}`);
    }
  }
  if (!types.length) return;

  const [rows, held] = await Promise.all([
    prisma.tbl_lookup_master.findMany({
      where: { is_deleted: false, OR: types.map((type) => ({ lookup_type: type, code: { in: selections[type] } })) },
    }),
    prisma.tbl_user_lookup.findMany({ where: { user_id: userId, lookup_type: { in: types } }, select: { lookup_id: true } }),
  ]);
  const heldIds = new Set(held.map((h) => h.lookup_id));
  const usable = new Map(rows.filter((r) => r.is_activated || heldIds.has(r.lookup_id)).map((r) => [`${r.lookup_type}:${r.code}`, r]));

  const chosen = [];
  for (const type of types) {
    for (const code of selections[type]) {
      const row = usable.get(`${type}:${code}`);
      if (!row) throw badRequest('PROF_INVALID_OPTION', `One or more ${LOOKUP_TYPES[type].label.toLowerCase()} options are not available`);
      chosen.push(row);
    }
  }

  await prisma.$transaction([
    prisma.tbl_user_lookup.deleteMany({ where: { user_id: userId, lookup_type: { in: types } } }),
    prisma.tbl_user_lookup.createMany({ data: chosen.map((r) => ({ user_id: userId, lookup_id: r.lookup_id, lookup_type: r.lookup_type })) }),
  ]);
}

/** The member's own choices, every list present (empty when unset), for the profile editor. */
export function ownLifestyle(userLookups = []) {
  const live = userLookups.filter((ul) => !ul.lookup.is_deleted).sort(byOrder);
  return Object.fromEntries(
    LOOKUP_TYPE_KEYS.map((type) => [
      type,
      live.filter((ul) => ul.lookup_type === type).map((ul) => ({ code: ul.lookup.code, label: ul.lookup.label, icon: ul.lookup.icon })),
    ]),
  );
}

/**
 * What other members see: filled lists only, in registry order. `icon` is the chosen value's icon
 * for single-choice lists (drinking "Socially" → wine glass); multi-choice lists have none.
 */
export function publicLifestyle(userLookups = []) {
  const own = ownLifestyle(userLookups);
  return LOOKUP_TYPE_KEYS.filter((type) => own[type].length).map((type) => ({
    type,
    label: LOOKUP_TYPES[type].label,
    icon: LOOKUP_TYPES[type].selection === 'single' ? own[type][0].icon : null,
    values: own[type].map((v) => v.label),
  }));
}
