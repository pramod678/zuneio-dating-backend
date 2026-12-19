import { Router } from 'express';
import { env, razorpayInAppPlatforms } from '../config/env.js';
import { prisma } from '../common/prisma.js';
import { ok } from '../common/response.js';
import { getSettings } from '../common/settings.js';
import { authenticate, notSuspended, requireActiveMember } from '../middleware/auth.js';
import { authRouter, sessionsRouter } from '../modules/auth/auth.routes.js';
import { catalogueRouter, meRouter, MIN_AGE } from '../modules/profiles/profiles.routes.js';
import { photosToJoin } from '../modules/profiles/profile.helpers.js';
import { mediaRouter } from '../modules/media/media.routes.js';
import { discoveryRouter } from '../modules/discovery/discovery.routes.js';
import { matchesRouter, usersRouter } from '../modules/matches/matches.routes.js';
import { collectionsRouter } from '../modules/matches/collections.routes.js';
import { safetyRouter } from '../modules/safety/safety.routes.js';
import { deviceTokenRouter, notificationsRouter } from '../modules/notifications/notifications.routes.js';
import { appealsRouter } from '../modules/appeals/appeals.routes.js';
import { conversationsRouter, gifsRouter, icebreakersRouter, presenceRouter } from '../modules/chat/chat.routes.js';
import { gifsAvailable } from '../modules/chat/chat.media.js';
import { accountRouter } from '../modules/account/account.routes.js';
import { helpRouter, supportRouter } from '../modules/support/support.routes.js';
import { supportMeta } from '../modules/support/support.service.js';
import { growthRouter, growthSignupRouter, publicCities } from '../modules/growth/growth.routes.js';
import { verificationRouter } from '../modules/verification/verification.routes.js';
import { billingRouter, storeWebhook } from '../modules/billing/billing.routes.js';
import { offeredFeatures } from '../modules/billing/billing.service.js';
import { extraFeatures } from '../modules/extras/extras.js';
import { tableReady } from '../common/ifMigrated.js';
import { myCalendarRouter, pairRouter } from '../modules/pair/pair.routes.js';
import { privacyRouter } from '../modules/privacy/privacy.routes.js';
import { callsRouter } from '../modules/calls/calls.routes.js';
import { callsAvailable } from '../modules/calls/calls.service.js';
import { checkinsAvailable } from '../modules/safety/dateCheckin.service.js';
import { compatibilityRouter, personalityRouter } from '../modules/compatibility/compatibility.routes.js';
import { aiRouter } from '../modules/ai/ai.routes.js';
import { rewardsRouter } from '../modules/rewards/rewards.routes.js';
import { rewardsAvailable } from '../modules/rewards/rewards.service.js';
import { travelRouter } from '../modules/travel/travel.routes.js';
import { conversationGiftsRouter, giftsRouter } from '../modules/gifts/gifts.routes.js';
import { vouchesRouter } from '../modules/vouches/vouches.routes.js';
import { friendsRouter, groupsRouter } from '../modules/groups/groups.routes.js';
import { storiesRouter } from '../modules/stories/stories.routes.js';
import { photosAllowed } from '../modules/community/community.common.js';
import { clubPostsRouter, clubsRouter, eventsRouter } from '../modules/community/community.routes.js';
import { offersRouter } from '../modules/offers/offers.routes.js';
import { videoMaxBytes } from '../modules/chat/chat.video.js';
import { appUpdateRouter } from '../modules/appReleases/appReleases.routes.js';

export const apiRouter = Router();

/** Public client config: limits, flags and minimum supported app version (SRS §7.1). */
apiRouter.get('/config', async (req, res) => {
  const s = await getSettings();
  const flags = await prisma.tbl_feature_flag.findMany();
  const offered = await offeredFeatures();
  ok(res, {
    minAppVersion: env.MIN_APP_VERSION,
    termsVersion: env.TERMS_VERSION,
    privacyVersion: env.PRIVACY_VERSION,
    legal: { termsUrl: env.TERMS_URL, privacyUrl: env.PRIVACY_URL, guidelinesUrl: env.GUIDELINES_URL },
    emergencyNumber: env.EMERGENCY_NUMBER,
    limits: {
      minApprovedPhotos: s['discovery.min_approved_photos'],
      maxPhotos: s['discovery.max_photos'],
      photosToJoin: photosToJoin(s),
      maxMediaBytes: s['media.max_bytes'],
      otpResendSeconds: s['otp.resend_cooldown_seconds'],
      maxMessageLength: s['messages.max_length'],
      voiceMaxSeconds: s['messages.voice_max_seconds'],
      mediaAfterReply: Boolean(s['messages.media_after_reply']),
      unsendWindowMinutes: s['messages.unsend_window_minutes'],
      forwardMaxChats: s['messages.forward_max_chats'],
      forwardReceivedMedia: Boolean(s['messages.forward_received_media']),
      passCooldownDays: s['discovery.pass_cooldown_days'],
      nameMax: s['profile.name_max'],
      pronounsMax: s['profile.pronouns_max'],
      bioMax: s['profile.bio_max'],
      educationMax: s['profile.education_max'],
      professionMax: s['profile.profession_max'],
      interestsMax: s['profile.interests_max'],
      promptsMax: s['profile.prompts_max'],
      promptAnswerMax: s['profile.prompt_answer_max'],
      ageMin: MIN_AGE,
      ageMax: s['preferences.age_max'],
      distanceMinKm: s['preferences.distance_min_km'],
      distanceMaxKm: s['preferences.distance_max_km'],
      likeNoteMax: s['likes.note_max'],
      datePlaceMax: s['messages.date_place_max'],
      dateNoteMax: s['messages.date_note_max'],
      circleMax: s['groups.circle_max'],
      storyHours: s['stories.hours'],
      storyCaptionMax: s['stories.caption_max'],
      clubPostMax: s['community.post_max'],
      clubCommentMax: s['community.comment_max'],
      clubPhotos: photosAllowed(),
      videoMaxSeconds: s['messages.video_max_seconds'],
      videoMaxBytes: videoMaxBytes(s),
      gifQueryMax: s['messages.gif_query_max'],
      reportDetailsMax: s['reports.details_max'],
      appealMin: s['appeals.statement_min'],
      appealMax: s['appeals.statement_max'],
      supportSubjectMax: s['support.subject_max'],
      supportMessageMax: s['support.message_max'],
      deletionReasonMax: s['account.deletion_reason_max'],
      inviteCodeMax: s['growth.invite_code_max'],
      selfieMaxBytes: s['verification.max_bytes'],
      faceCheckEnabled: s['verification.face_check_enabled'] === 1,
      onboardingVerification: ['off', 'optional', 'required'][s['verification.onboarding_mode']] ?? 'optional',
      minFacePercent: s['verification.min_face_percent'],
      maxFaceTurnDegrees: s['verification.max_face_turn_degrees'],
    },
    realtimePath: '/realtime',
    grievanceOfficer: supportMeta().grievanceOfficer,
    supportEmail: supportMeta().supportEmail,
    features: { ...Object.fromEntries(flags.map((f) => [f.flag_key, f.enabled])), compatibility: s['compatibility.enabled'] === 1, ideas: s['ai.enabled'] === 1, dateCheckins: checkinsAvailable(s), travel: offered.has('travelMode'), ...(await extraFeatures(s, offered)), privacyCentre: await tableReady('tbl_privacy_setting'), securityCentre: true, rewards: rewardsAvailable(s), inviteRewards: rewardsAvailable(s) && s['rewards.invite_points'] > 0, calls: callsAvailable(s), gifs: await gifsAvailable(), razorpay: razorpayInAppPlatforms },
  });
});

apiRouter.use('/app', appUpdateRouter);
apiRouter.use('/auth', authRouter);
apiRouter.use('/help', helpRouter);
apiRouter.get('/growth/cities', publicCities);
// Store server notifications: no member session; the provider verifies the store's signature.
apiRouter.post('/webhooks/:platform', storeWebhook);

// Everything below requires a signed-in member.
apiRouter.use(authenticate);

// Always reachable, even for suspended members: safety, appeals, sessions, notifications, data rights, support.
apiRouter.use('/', safetyRouter);
apiRouter.use('/', privacyRouter);
apiRouter.use('/moderation/appeals', appealsRouter);
apiRouter.use('/me/sessions', sessionsRouter);
apiRouter.use('/notifications', notificationsRouter);
apiRouter.use('/me/device-tokens', deviceTokenRouter);
apiRouter.use('/me/account', accountRouter);
apiRouter.use('/support', supportRouter);

apiRouter.use('/me/media', mediaRouter);
apiRouter.use('/me/verification', notSuspended, verificationRouter);
apiRouter.use('/me/personality', requireActiveMember, personalityRouter);
apiRouter.use('/me/rewards', requireActiveMember, rewardsRouter);
apiRouter.use('/me/travel', requireActiveMember, travelRouter);
apiRouter.use('/me/collections', requireActiveMember, collectionsRouter);
apiRouter.use('/me/calendar', requireActiveMember, myCalendarRouter);
apiRouter.use('/me/vouches', requireActiveMember, vouchesRouter);
apiRouter.use('/me/friends', requireActiveMember, friendsRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/', notSuspended, catalogueRouter);
apiRouter.use('/', notSuspended, billingRouter);

apiRouter.use('/discovery', requireActiveMember, discoveryRouter);
apiRouter.use('/matches', requireActiveMember, matchesRouter);
apiRouter.use('/users', requireActiveMember, usersRouter, compatibilityRouter);
apiRouter.use('/ai', requireActiveMember, aiRouter);
apiRouter.use('/conversations', requireActiveMember, conversationsRouter);
apiRouter.use('/conversations', requireActiveMember, pairRouter);
apiRouter.use('/calls', notSuspended, callsRouter);
apiRouter.use('/icebreakers', requireActiveMember, icebreakersRouter);
apiRouter.use('/presence', requireActiveMember, presenceRouter);
apiRouter.use('/gifs', requireActiveMember, gifsRouter);
apiRouter.use('/gifts', requireActiveMember, giftsRouter);
apiRouter.use('/conversations', requireActiveMember, conversationGiftsRouter);
apiRouter.use('/groups', requireActiveMember, groupsRouter);
apiRouter.use('/stories', requireActiveMember, storiesRouter);
apiRouter.use('/clubs', requireActiveMember, clubsRouter);
apiRouter.use('/club-posts', requireActiveMember, clubPostsRouter);
apiRouter.use('/events', requireActiveMember, eventsRouter);
apiRouter.use('/offers', requireActiveMember, offersRouter);
apiRouter.use('/growth', notSuspended, growthSignupRouter);
apiRouter.use('/growth', requireActiveMember, growthRouter);
