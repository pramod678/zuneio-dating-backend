/**
 * Permission catalogue (SRS §2): permissions are per action, roles are bundles of them,
 * so roles can change without code changes. Seeded into tbl_admin_role_permission.
 */
export const PERMISSIONS = {
  'dashboard.view': 'View the overview dashboard',
  'users.view': 'Search and view member accounts',
  'users.view_pii': 'See unmasked phone numbers and email addresses',
  'users.manage': 'Sign members out of devices, remove push devices and send account notices',
  'moderation.view': 'View moderation cases and reports',
  'moderation.assign': 'Assign moderation cases',
  'moderation.action': 'Warn, remove content, restrict or suspend members',
  'moderation.media_review': 'Approve or reject member photos',
  'enforcement.ban.request': 'Request a permanent ban',
  'enforcement.ban.approve': 'Approve or reject a permanent ban requested by someone else',
  'enforcement.revoke': 'Revoke an enforcement action',
  'appeals.review': 'Decide appeals against enforcement decisions made by someone else',
  'messages.break_glass': 'Open time-limited access to a member\'s conversations for an open safety case',
  'audit.view': 'View and verify the audit log',
  'config.manage': 'Change runtime limits, feature flags and app versions',
  'masters.manage': 'Manage master data: interests, prompts, icebreakers, report reasons and profile option lists',
  'verification.review': 'Review photo verification selfies',
  'growth.manage': 'Manage launch cities, waitlists and invite codes',
  'admin.manage': 'Manage staff accounts and roles',
  'support.view': 'Handle support tickets',
  'data_rights.manage': 'Work the data-rights queue: deletions, exports, correction and grievance requests; place legal holds',
  'notifications.manage': 'Send announcements and promotions to members, schedule and cancel campaigns, see delivery',
  'billing.manage': 'Configure plans, store products and entitlements',
  'finance.view': 'View subscriptions and transactions',
  'refund.approve': 'Approve refunds',
};

const all = Object.keys(PERMISSIONS);

export const ROLES = {
  super_admin: { name: 'Super administrator', permissions: all },
  // Staff management and break-glass chat access stay with super administrators and T&S leads.
  administrator: { name: 'Administrator', permissions: all.filter((p) => !['admin.manage', 'messages.break_glass'].includes(p)) },
  ts_lead: {
    name: 'Trust & safety lead',
    permissions: [
      'dashboard.view', 'users.view', 'users.manage', 'moderation.view', 'moderation.assign', 'moderation.action',
      'moderation.media_review', 'verification.review', 'enforcement.ban.request', 'enforcement.ban.approve', 'enforcement.revoke', 'audit.view',
      'appeals.review', 'messages.break_glass',
    ],
  },
  moderator: {
    name: 'Moderator',
    permissions: ['dashboard.view', 'users.view', 'moderation.view', 'moderation.assign', 'moderation.action', 'moderation.media_review', 'verification.review', 'enforcement.ban.request'],
  },
  support_agent: { name: 'Support agent', permissions: ['dashboard.view', 'users.view', 'users.manage', 'support.view', 'data_rights.manage'] },
  finance_operator: { name: 'Finance operator', permissions: ['dashboard.view', 'finance.view', 'refund.approve'] },
};

/** The catalogue grouped for the role editor. Every key in PERMISSIONS appears exactly once. */
export const PERMISSION_GROUPS = [
  { key: 'members', label: 'Members', permissions: ['dashboard.view', 'users.view', 'users.view_pii', 'users.manage'] },
  {
    key: 'safety',
    label: 'Trust & safety',
    permissions: [
      'moderation.view', 'moderation.assign', 'moderation.action', 'moderation.media_review', 'verification.review',
      'enforcement.ban.request', 'enforcement.ban.approve', 'enforcement.revoke', 'appeals.review', 'messages.break_glass',
    ],
  },
  { key: 'support', label: 'Support & privacy', permissions: ['support.view', 'data_rights.manage'] },
  { key: 'growth', label: 'Growth & revenue', permissions: ['notifications.manage', 'growth.manage', 'billing.manage', 'finance.view', 'refund.approve'] },
  { key: 'admin', label: 'Administration', permissions: ['audit.view', 'config.manage', 'masters.manage', 'admin.manage'] },
];

/**
 * Permissions that make a role privileged: staff management (which reaches every other
 * permission) and reading members' private conversations. A privileged role is reached only
 * through an approved role change, never given to a new account directly.
 */
export const SENSITIVE_PERMISSIONS = ['admin.manage', 'messages.break_glass'];

/** Roles every administrator can rely on: they always exist and super_admin always holds everything. */
export const BUILT_IN_ROLES = new Set(Object.keys(ROLES));
export const LOCKED_ROLE = 'super_admin';

export const isPrivilegedRole = (roleKey, permissionKeys) =>
  roleKey === LOCKED_ROLE || roleKey === 'administrator' || permissionKeys.some((p) => SENSITIVE_PERMISSIONS.includes(p));
