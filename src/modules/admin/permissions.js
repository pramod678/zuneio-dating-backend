/**
 * Permission catalogue (SRS §2): permissions are per action, roles are bundles of them,
 * so roles can change without code changes. Seeded into tbl_admin_role_permission.
 */
export const PERMISSIONS = {
  'dashboard.view': 'View the overview dashboard',
  'users.view': 'Search and view member accounts',
  'users.view_pii': 'See unmasked phone numbers and email addresses',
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
  'config.manage': 'Change runtime limits',
  'masters.manage': 'Manage master data: interests, prompts, icebreakers, report reasons and profile option lists',
  'verification.review': 'Review photo verification selfies',
  'growth.manage': 'Manage launch cities, waitlists and invite codes',
  'admin.manage': 'Manage staff accounts and roles',
  'support.view': 'Handle support tickets',
  'data_rights.manage': 'Work the data-rights queue: deletions, exports, correction and grievance requests; place legal holds',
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
      'dashboard.view', 'users.view', 'moderation.view', 'moderation.assign', 'moderation.action',
      'moderation.media_review', 'verification.review', 'enforcement.ban.request', 'enforcement.ban.approve', 'enforcement.revoke', 'audit.view',
      'appeals.review', 'messages.break_glass',
    ],
  },
  moderator: {
    name: 'Moderator',
    permissions: ['dashboard.view', 'users.view', 'moderation.view', 'moderation.assign', 'moderation.action', 'moderation.media_review', 'verification.review', 'enforcement.ban.request'],
  },
  support_agent: { name: 'Support agent', permissions: ['dashboard.view', 'users.view', 'support.view', 'data_rights.manage'] },
  finance_operator: { name: 'Finance operator', permissions: ['dashboard.view', 'finance.view', 'refund.approve'] },
};
