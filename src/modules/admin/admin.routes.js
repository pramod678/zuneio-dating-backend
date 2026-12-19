import { Router } from 'express';
import { adminCsrfGuard, adminIpGuard, adminSession, requireCurrentPassword, requireMfa } from '../../middleware/adminAuth.js';
import { adminAuthRouter } from './adminAuth.routes.js';
import { dashboardRouter } from './routes/dashboard.routes.js';
import { membersRouter } from './routes/members.routes.js';
import { moderationRouter } from './routes/moderation.routes.js';
import { appealsRouter } from './routes/appeals.routes.js';
import { staffRouter } from './routes/staff.routes.js';
import { auditRouter } from './routes/audit.routes.js';
import { configRouter } from './routes/config.routes.js';
import { mastersRouter } from './routes/masters.routes.js';
import { supportAdminRouter } from './routes/support.routes.js';
import { dataRightsRouter } from './routes/dataRights.routes.js';
import { growthAdminRouter } from './routes/growth.routes.js';
import { verificationAdminRouter } from './routes/verification.routes.js';
import { billingAdminRouter } from './routes/billing.routes.js';
import { dataRouter } from './routes/data.routes.js';
import { memberActionsRouter } from './routes/memberActions.routes.js';
import { contentRouter } from './routes/content.routes.js';
import { notificationsAdminRouter } from './routes/notifications.routes.js';
import { rolesRouter } from './routes/roles.routes.js';
import { ideasAdminRouter } from './routes/ideas.routes.js';
import { rewardsAdminRouter } from './routes/rewards.routes.js';
import { extrasAdminRouter } from './routes/extras.routes.js';
import { giftsAdminRouter } from './routes/gifts.routes.js';
import { communityAdminRouter } from './routes/community.routes.js';
import { offersAdminRouter } from './routes/offers.routes.js';
import { safetyAdminRouter } from './routes/safety.routes.js';
import { appReleasesAdminRouter } from './routes/appReleases.routes.js';

/**
 * Admin console API. Every feature router below sits behind the IP allow-list, the CSRF
 * header check, a live session, completed MFA (when ADMIN_MFA_ENABLED=true) and a current (non-temporary) password;
 * each route then checks its own permission key.
 */
export const adminRouter = Router();
adminRouter.use(adminIpGuard, adminCsrfGuard);
adminRouter.use('/auth', adminAuthRouter);
adminRouter.use(adminSession, requireMfa, requireCurrentPassword);

for (const router of [dashboardRouter, membersRouter, moderationRouter, appealsRouter, staffRouter, auditRouter, configRouter, mastersRouter, supportAdminRouter, dataRightsRouter, growthAdminRouter, verificationAdminRouter, billingAdminRouter, dataRouter, memberActionsRouter, contentRouter, notificationsAdminRouter, rolesRouter, appReleasesAdminRouter, ideasAdminRouter, safetyAdminRouter, rewardsAdminRouter, extrasAdminRouter, giftsAdminRouter, communityAdminRouter, offersAdminRouter]) {
  adminRouter.use(router);
}
