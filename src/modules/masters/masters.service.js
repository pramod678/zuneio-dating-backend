import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { CaseType } from '@prisma/client';
import { prisma } from '../../common/prisma.js';
import { pageQuery, paginate, parse } from '../../common/validate.js';
import { AppError, badRequest, conflict, notFound } from '../../common/errors.js';
import { storage } from '../../providers/index.js';
import { LOOKUP_TYPES } from './masters.registry.js';

/** Icons admins can choose (Material icon names); the admin and app icon sets are generated from this file. */
export const ICONS = JSON.parse(readFileSync(new URL('./icons.json', import.meta.url), 'utf8'));
const ICON_KEYS = ICONS.map((i) => i.key);

/** Signed URL for a master photo; null when there is none. */
export const masterImageUrl = (key) => (key ? storage.createPublicUrl(key) : null);

/**
 * Master data (reference lists) behind one admin interface. Each master describes its fields,
 * so the console renders forms and tables from this metadata and a new list needs no UI work.
 *
 * Rules shared by every master:
 * - values are ordered by `display_order`, which admins change by reordering;
 * - hiding a value (`active: false`) keeps it on profiles that already use it but stops new choices;
 * - a value can be deleted only while nothing uses it; otherwise it must be hidden. Deletion is a
 *   soft delete, so re-seeding never brings a value back; adding the same name again restores it.
 */

const text = (key, label, { min = 1, max, placeholder, hint, suggest = false, multiline = false } = {}) => ({
  key, label, type: multiline ? 'textarea' : 'text', required: true, min, max, placeholder, hint, suggest,
});
const code = (key, label, { required, pattern, hint, placeholder }) => ({
  key, label, type: 'code', required, createOnly: true, min: 1, max: 40, pattern, hint, placeholder,
});
const select = (key, label, options, { hint } = {}) => ({ key, label, type: 'select', required: true, options, hint });
const icon = (hint = 'Shown next to the value in the app.') => ({ key: 'icon', label: 'Icon', type: 'icon', required: false, hint });
const image = (hint = 'Optional. JPG, PNG or WebP up to 5 MB, at least 128 × 128 (1024 × 1024 or larger looks best); cropped to a square.') => ({
  key: 'image', label: 'Photo', type: 'image', required: false, hint,
});

async function groupCount(delegate, field, where = {}) {
  const rows = await delegate.groupBy({ by: [field], where, _count: { _all: true } });
  return new Map(rows.filter((r) => r[field] != null).map((r) => [String(r[field]), r._count._all]));
}

function sumMaps(...maps) {
  const out = new Map();
  for (const m of maps) for (const [k, v] of m) out.set(k, (out.get(k) ?? 0) + v);
  return out;
}

const PLACEHOLDERS = ['{interest}', '{prompt}'];

function checkTemplate({ template }) {
  if (template === undefined) return;
  const found = template.match(/\{[^}]*\}/g) ?? [];
  const unknown = found.filter((p) => !PLACEHOLDERS.includes(p));
  if (unknown.length) throw badRequest('MASTER_INVALID_TEMPLATE', `Unknown placeholder ${unknown[0]}. Use {interest} or {prompt}.`);
  if (new Set(found).size !== found.length) throw badRequest('MASTER_INVALID_TEMPLATE', 'Use each placeholder at most once');
}

/** "Bachelor’s degree" → "bachelor_s_degree"; labels with no Latin letters get a generated code. */
export function codeFromLabel(label) {
  const c = label.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return c || `opt_${Date.now().toString(36)}`;
}

const PRIORITY_OPTIONS = [
  { value: 0, label: 'P0 · Immediate escalation' },
  { value: 1, label: 'P1 · Within 4 hours' },
  { value: 2, label: 'P2 · Within 24 hours' },
];

const MASTERS = [
  {
    key: 'interests',
    label: 'Interests',
    group: 'Profile',
    description: 'Interest tags members pick during onboarding and on their profile (FR-PROF-03). Shared interests drive ranking and icebreakers.',
    usageLabel: 'members',
    model: 'tbl_interest_master',
    idKey: 'interest_id',
    fields: [
      text('name', 'Name', { min: 2, max: 40, placeholder: 'e.g. Bouldering' }),
      text('category', 'Category', { min: 2, max: 40, suggest: true, placeholder: 'e.g. Outdoors' }),
      icon('Shown on the interest chip in the app.'),
      image('Optional. Shown on the chip instead of the icon. JPG, PNG or WebP up to 5 MB, at least 128 × 128 (1024 × 1024 or larger looks best); cropped to a square.'),
    ],
    unique: { name: 'name' },
    search: ['name', 'category'],
    toValues: (r) => ({ name: r.name, category: r.category, icon: r.icon, image: masterImageUrl(r.image_key) }),
    toData: (v) => ({ name: v.name, category: v.category, icon: v.icon ?? null }),
    usage: () => groupCount(prisma.tbl_user_interest, 'interest_id'),
  },
  {
    key: 'prompts',
    label: 'Profile prompts',
    group: 'Profile',
    description: 'Conversation prompts members answer on their profile (FR-PROF-04). Members answer up to three.',
    usageLabel: 'answers',
    model: 'tbl_prompt_master',
    idKey: 'prompt_id',
    fields: [text('text', 'Prompt', { min: 5, max: 120, placeholder: 'e.g. My ideal weekend is…' }), text('category', 'Category', { min: 2, max: 40, suggest: true, placeholder: 'e.g. lifestyle' })],
    unique: { text: 'prompt_text' },
    search: ['prompt_text', 'category'],
    toValues: (r) => ({ text: r.prompt_text, category: r.category }),
    toData: (v) => ({ prompt_text: v.text, category: v.category }),
    usage: () => groupCount(prisma.tbl_user_prompt_answer, 'prompt_id'),
  },
  ...Object.entries(LOOKUP_TYPES).map(([type, t]) => ({
    key: type,
    label: t.label,
    group: 'Profile options',
    description: `${t.description} ${t.selection === 'multi' ? `Members choose up to ${t.max}.` : 'Members choose one.'} Optional for members.`,
    usageLabel: 'members',
    model: 'tbl_lookup_master',
    idKey: 'lookup_id',
    scope: { lookup_type: type },
    fields: [
      text('label', 'Label', { min: 1, max: 60, placeholder: 'Shown to members' }),
      code('code', 'Code', {
        required: false,
        pattern: '^[a-z0-9][a-z0-9_]*$',
        placeholder: 'Made from the label if empty',
        hint: 'Stable identifier stored on profiles: lowercase letters, digits and underscores. It cannot change later.',
      }),
      icon(),
      image('Optional. Shown on the choice instead of the icon. JPG, PNG or WebP up to 5 MB, at least 128 × 128 (1024 × 1024 or larger looks best); cropped to a square.'),
    ],
    unique: { label: 'label', code: 'code' },
    search: ['label', 'code'],
    toValues: (r) => ({ label: r.label, code: r.code, icon: r.icon, image: masterImageUrl(r.image_key) }),
    toData: (v, { create }) =>
      create
        ? { lookup_type: type, label: v.label, code: v.code || codeFromLabel(v.label), icon: v.icon ?? null }
        : { label: v.label, icon: v.icon ?? null },
    usage: () => groupCount(prisma.tbl_user_lookup, 'lookup_id', { lookup_type: type }),
  })),
  {
    key: 'icebreakers',
    label: 'Icebreakers',
    group: 'Conversations',
    description: 'Conversation starters suggested in an empty chat (FR-MSG-08). A template is skipped when its placeholder has nothing to fill it.',
    usageLabel: null,
    model: 'tbl_icebreaker_master',
    idKey: 'icebreaker_id',
    fields: [
      text('template', 'Template', {
        min: 5,
        max: 160,
        multiline: true,
        placeholder: 'e.g. You both like {interest}. What got you into it?',
        hint: '{interest} becomes an interest you share; {prompt} becomes one of their prompts.',
      }),
    ],
    unique: { template: 'template' },
    search: ['template'],
    validate: checkTemplate,
    toValues: (r) => ({ template: r.template }),
    toData: (v) => ({ template: v.template }),
    usage: async () => new Map(),
  },
  {
    key: 'help_articles',
    label: 'Help articles',
    group: 'Help & support',
    description: 'Articles in the app’s help centre (FR-ACC-06), readable without signing in. Plain text; a blank line starts a new paragraph.',
    usageLabel: null,
    model: 'tbl_help_article',
    idKey: 'article_id',
    fields: [
      text('title', 'Title', { min: 5, max: 120, placeholder: 'e.g. How do I delete my account?' }),
      text('category', 'Section', { min: 2, max: 40, suggest: true, placeholder: 'e.g. Account' }),
      text('body', 'Article', { min: 20, max: 5000, multiline: true, placeholder: 'Write the answer in short paragraphs.' }),
    ],
    unique: { title: 'title' },
    search: ['title', 'category', 'body'],
    toValues: (r) => ({ title: r.title, category: r.category, body: r.body }),
    toData: (v) => ({ title: v.title, category: v.category, body: v.body }),
    usage: async () => new Map(),
  },
  {
    key: 'report_reasons',
    label: 'Report reasons',
    group: 'Safety',
    description: 'Reasons members choose when reporting (FR-SAFE-02). Each maps to a case type and a queue priority (SRS §3.5); moderators also cite them in enforcement decisions.',
    usageLabel: 'reports and decisions',
    model: 'tbl_report_reason_master',
    idKey: 'reason_code',
    stringId: true,
    fields: [
      text('label', 'Shown to members as', { min: 3, max: 80, placeholder: 'e.g. Pretending to be someone else' }),
      code('code', 'Code', { required: true, pattern: '^[a-z][a-z0-9_]*$', placeholder: 'e.g. impersonation', hint: 'Stable identifier used in cases and decisions. It cannot change later.' }),
      select('caseType', 'Case type', Object.values(CaseType).map((v) => ({ value: v, label: v.replaceAll('_', ' ').replace(/^\w/, (c) => c.toUpperCase()) }))),
      select('priority', 'Queue priority', PRIORITY_OPTIONS, { hint: 'P0 cases go to the top of the moderation queue.' }),
      icon('Shown next to the reason in the app’s report sheet.'),
    ],
    unique: { code: 'reason_code', label: 'label' },
    search: ['label', 'reason_code'],
    // Only the code has a unique index; a deleted reason with the same label stays deleted.
    indexed: ['reason_code'],
    toValues: (r) => ({ label: r.label, code: r.reason_code, caseType: r.case_type, priority: r.priority, icon: r.icon }),
    toData: (v, { create }) => ({ ...(create ? { reason_code: v.code } : {}), label: v.label, case_type: v.caseType, priority: v.priority, icon: v.icon ?? null }),
    usage: async () =>
      sumMaps(
        await groupCount(prisma.tbl_user_report, 'reason_code'),
        await groupCount(prisma.tbl_enforcement_action, 'reason_code'),
        await groupCount(prisma.tbl_moderation_case, 'reason_code'),
      ),
  },
];

const BY_KEY = new Map(MASTERS.map((m) => [m.key, m]));
if (BY_KEY.size !== MASTERS.length) throw new Error('Master keys must be unique');

export function masterOf(key) {
  const m = BY_KEY.get(key);
  if (!m) throw notFound('MASTER_NOT_FOUND', 'No such master list');
  return m;
}

const delegate = (m) => prisma[m.model];
const baseWhere = (m) => ({ ...m.scope, is_deleted: false });
const isActive = (r) => r.is_activated !== false;

function parseId(m, raw) {
  if (m.stringId ? !/^[a-z0-9_]{1,40}$/.test(raw) : !/^\d{1,19}$/.test(raw)) throw notFound('MASTER_ITEM_NOT_FOUND', 'Not found');
  return m.stringId ? raw : BigInt(raw);
}

function fieldSchema(f) {
  if (f.type === 'select') return z.union(f.options.map((o) => z.literal(o.value)));
  if (f.type === 'icon') {
    return z.union([z.enum(ICON_KEYS, { error: 'Choose an icon from the list' }), z.literal(''), z.null()]).transform((v) => v || null);
  }
  let s = z.string().trim().min(f.min, `${f.label} needs at least ${f.min} character${f.min === 1 ? '' : 's'}`).max(f.max, `${f.label} can be at most ${f.max} characters`);
  if (f.pattern) s = s.regex(new RegExp(f.pattern), `${f.label}: use lowercase letters, digits and underscores`);
  return s;
}

function bodySchema(m, { create }) {
  const shape = {};
  for (const f of m.fields) {
    if (f.type === 'image' || (!create && f.createOnly)) continue;
    const s = fieldSchema(f);
    shape[f.key] = create && f.required ? s : s.optional();
  }
  if (create && m.fields.some((f) => f.type === 'code' && !f.required)) {
    const key = m.fields.find((f) => f.type === 'code').key;
    shape[key] = z.union([fieldSchema(m.fields.find((f) => f.key === key)), z.literal('')]).optional();
  }
  if (!create) shape.active = z.boolean().optional();
  return z.object(shape).strict();
}

/** Public description of a master for the console (no Prisma details). `full` adds the icon choices. */
function describe(m, { full = true } = {}) {
  return {
    key: m.key,
    label: m.label,
    group: m.group,
    description: m.description,
    usageLabel: m.usageLabel,
    titleField: m.fields[0].key,
    fields: m.fields.map(({ key, label, type, required, createOnly, min, max, pattern, placeholder, hint, options, suggest }) => ({
      key, label, type, required: Boolean(required), createOnly: Boolean(createOnly), min, max, pattern, placeholder, hint, suggest: Boolean(suggest),
      options: type === 'icon' ? (full ? ICONS : undefined) : options,
    })),
  };
}

export async function listMasters() {
  return Promise.all(
    MASTERS.map(async (m) => {
      const [total, active] = await Promise.all([
        delegate(m).count({ where: baseWhere(m) }),
        delegate(m).count({ where: { ...baseWhere(m), NOT: { is_activated: false } } }),
      ]);
      return { ...describe(m, { full: false }), total, active };
    }),
  );
}

const ORDER = (m) => [{ display_order: 'asc' }, { [m.idKey]: 'asc' }];

async function rowsOf(m) {
  return delegate(m).findMany({ where: baseWhere(m), orderBy: ORDER(m) });
}

const listQuery = pageQuery.extend({ q: z.string().trim().max(100).optional(), status: z.enum(['all', 'active', 'hidden']).default('all') });

/**
 * One skip/limit window of a master's values, searched and filtered in the database. `order` is the
 * value's position in the full list (display order), so the console can number and move it.
 */
export async function listItems(key, query = {}) {
  const m = masterOf(key);
  const { skip, limit, q, status } = parse(listQuery, query);
  const where = {
    ...baseWhere(m),
    ...(status === 'active' && { NOT: { is_activated: false } }),
    ...(status === 'hidden' && { is_activated: false }),
    ...(q && { OR: m.search.map((col) => ({ [col]: { contains: q, mode: 'insensitive' } })) }),
  };
  const suggest = m.fields.filter((f) => f.suggest);
  const [{ rows, meta }, usage, all, hidden, orderIds, ...suggested] = await Promise.all([
    paginate(delegate(m), { where, orderBy: ORDER(m), skip, limit }),
    m.usage(),
    delegate(m).count({ where: baseWhere(m) }),
    delegate(m).count({ where: { ...baseWhere(m), is_activated: false } }),
    // Ids only, to give each value its place in the whole list.
    delegate(m).findMany({ where: baseWhere(m), orderBy: ORDER(m), select: { [m.idKey]: true } }),
    // Suggest fields are stored in a column of the same name (category).
    ...suggest.map((f) => delegate(m).findMany({ where: baseWhere(m), distinct: [f.key], select: { [f.key]: true }, orderBy: { [f.key]: 'asc' } })),
  ]);
  const position = new Map(orderIds.map((r, i) => [String(r[m.idKey]), i]));
  return {
    ...meta,
    master: describe(m),
    counts: { all, active: all - hidden, hidden },
    suggestions: Object.fromEntries(suggest.map((f, i) => [f.key, suggested[i].map((r) => r[f.key]).filter(Boolean)])),
    items: rows.map((r) => ({
      id: String(r[m.idKey]),
      values: m.toValues(r),
      active: isActive(r),
      order: position.get(String(r[m.idKey])) ?? 0,
      usage: m.usageLabel ? (usage.get(String(r[m.idKey])) ?? 0) : null,
      updatedAt: r.updated_date ?? r.created_date ?? null,
    })),
  };
}

/** Moves one value up (-1) or down (+1) in the display order, renumbering the list in the database. */
export async function moveItem(key, rawId, body) {
  const m = masterOf(key);
  const { delta } = parse(z.object({ delta: z.union([z.literal(-1), z.literal(1)]) }).strict(), body);
  const id = String(parseId(m, rawId));
  const ids = (await rowsOf(m)).map((r) => String(r[m.idKey]));
  const from = ids.indexOf(id);
  if (from === -1) throw notFound('MASTER_ITEM_NOT_FOUND', 'Not found');
  const to = from + delta;
  if (to < 0 || to >= ids.length) return { id, order: from };
  [ids[from], ids[to]] = [ids[to], ids[from]];
  await prisma.$transaction(ids.map((x, i) => delegate(m).update({ where: { [m.idKey]: parseId(m, x) }, data: { display_order: i } })));
  return { id, order: to };
}

async function findItem(m, rawId) {
  const id = parseId(m, rawId);
  const row = await delegate(m).findFirst({ where: { ...baseWhere(m), [m.idKey]: id } });
  if (!row) throw notFound('MASTER_ITEM_NOT_FOUND', 'Not found');
  return row;
}

const sameValue = (m, data, columns = Object.values(m.unique)) =>
  columns
    .filter((column) => data[column] !== undefined)
    .map((column) => ({ [column]: { equals: data[column], mode: 'insensitive' } }));

/** Case-insensitive duplicate check on each unique field, so "hiking" cannot sit next to "Hiking". */
async function assertUnique(m, data, exceptId) {
  for (const where of sameValue(m, data)) {
    const clash = await delegate(m).findFirst({
      where: { ...baseWhere(m), ...where, ...(exceptId !== undefined ? { NOT: { [m.idKey]: exceptId } } : {}) },
    });
    if (clash) throw conflict('MASTER_DUPLICATE', `“${Object.values(where)[0].equals}” already exists in ${m.label.toLowerCase()}`);
  }
}

export async function createItem(key, body, adminId) {
  const m = masterOf(key);
  const values = parse(bodySchema(m, { create: true }), body);
  m.validate?.(values);
  const data = m.toData(values, { create: true });
  await assertUnique(m, data);
  const last = await delegate(m).findFirst({ where: baseWhere(m), orderBy: { display_order: 'desc' }, select: { display_order: true } });
  const display_order = (last?.display_order ?? -1) + 1;
  // A deleted value with the same name comes back instead of clashing with the unique index.
  const deleted = await delegate(m).findFirst({ where: { ...m.scope, is_deleted: true, OR: sameValue(m, data, m.indexed ?? Object.values(m.unique)) } });
  const row = deleted
    ? await delegate(m).update({
        where: { [m.idKey]: deleted[m.idKey] },
        data: { ...data, [m.idKey]: undefined, ...(values.code ? {} : { code: undefined }), display_order, is_deleted: false, is_activated: true, updated_by: adminId },
      })
    : await delegate(m).create({ data: { ...data, display_order, created_by: adminId } });
  return { id: String(row[m.idKey]), values: m.toValues(row), restored: Boolean(deleted) };
}

export async function updateItem(key, rawId, body, adminId) {
  const m = masterOf(key);
  const before = await findItem(m, rawId);
  const { active, ...values } = parse(bodySchema(m, { create: false }), body);
  m.validate?.(values);
  const merged = { ...m.toValues(before), ...values };
  const data = Object.keys(values).length ? m.toData(merged, { create: false }) : {};
  const changed = Object.fromEntries(Object.entries(data).filter(([k, v]) => before[k] !== v));
  await assertUnique(m, changed, before[m.idKey]);
  const row = await delegate(m).update({
    where: { [m.idKey]: before[m.idKey] },
    data: { ...changed, ...(active !== undefined ? { is_activated: active } : {}), updated_by: adminId },
  });
  return { id: String(row[m.idKey]), before: { ...m.toValues(before), active: isActive(before) }, after: { ...m.toValues(row), active: isActive(row) } };
}

export async function deleteItem(key, rawId) {
  const m = masterOf(key);
  const row = await findItem(m, rawId);
  const used = (await m.usage()).get(String(row[m.idKey])) ?? 0;
  if (used > 0) {
    throw conflict('MASTER_IN_USE', `Used by ${used} ${m.usageLabel}, so it can’t be deleted. Hide it instead: nobody new can choose it.`);
  }
  await delegate(m).update({ where: { [m.idKey]: row[m.idKey] }, data: { is_deleted: true, is_activated: false } });
  return { id: String(row[m.idKey]), values: m.toValues(row) };
}

/** `ids` must list every value of the master exactly once, in the new order. */
export async function reorderItems(key, body) {
  const m = masterOf(key);
  const { ids } = parse(z.object({ ids: z.array(z.string().max(40)).max(1000) }).strict(), body);
  const rows = await rowsOf(m);
  const current = new Set(rows.map((r) => String(r[m.idKey])));
  if (ids.length !== current.size || new Set(ids).size !== ids.length || ids.some((id) => !current.has(id))) {
    throw badRequest('MASTER_INVALID_ORDER', 'The list changed while you were editing. Reload and try again.');
  }
  await prisma.$transaction(ids.map((id, i) => delegate(m).update({ where: { [m.idKey]: parseId(m, id) }, data: { display_order: i } })));
  return { count: ids.length };
}

const IMAGE_SIDE = 1024; // sharp on 3x screens and large cards

/**
 * Stores a master value's photo. Re-encoding through sharp checks the real file type, drops
 * EXIF/GPS metadata and gives every photo the same square JPEG; the previous file is removed.
 */
export async function setItemImage(key, rawId, buffer, adminId) {
  const m = masterOf(key);
  if (!m.fields.some((f) => f.type === 'image')) throw badRequest('MASTER_IMAGE_NOT_SUPPORTED', `${m.label} values have no photo`);
  const row = await findItem(m, rawId);
  let out;
  try {
    const img = sharp(buffer, { limitInputPixels: 40_000_000 });
    const meta = await img.metadata();
    if (!['jpeg', 'png', 'webp'].includes(meta.format)) throw badRequest('MASTER_IMAGE_INVALID', 'Use a JPG, PNG or WebP image');
    if (Math.min(meta.width ?? 0, meta.height ?? 0) < 128) throw badRequest('MASTER_IMAGE_TOO_SMALL', 'Use a photo at least 128 × 128 pixels');
    out = await img.rotate().resize(IMAGE_SIDE, IMAGE_SIDE, { fit: 'cover' }).flatten({ background: '#ffffff' }).jpeg({ quality: 90, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer();
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw badRequest('MASTER_IMAGE_INVALID', 'This file is not a readable JPG, PNG or WebP image');
  }
  const storageKey = `masters/${m.key}/${String(row[m.idKey])}/${randomUUID()}.jpg`;
  await storage.write(storageKey, out);
  await delegate(m).update({ where: { [m.idKey]: row[m.idKey] }, data: { image_key: storageKey, updated_by: adminId } });
  if (row.image_key) await storage.remove(row.image_key).catch(() => {});
  return { id: String(row[m.idKey]), image: masterImageUrl(storageKey), replaced: Boolean(row.image_key) };
}

export async function removeItemImage(key, rawId, adminId) {
  const m = masterOf(key);
  if (!m.fields.some((f) => f.type === 'image')) throw badRequest('MASTER_IMAGE_NOT_SUPPORTED', `${m.label} values have no photo`);
  const row = await findItem(m, rawId);
  if (!row.image_key) return { id: String(row[m.idKey]), removed: false };
  await delegate(m).update({ where: { [m.idKey]: row[m.idKey] }, data: { image_key: null, updated_by: adminId } });
  await storage.remove(row.image_key).catch(() => {});
  return { id: String(row[m.idKey]), removed: true };
}
