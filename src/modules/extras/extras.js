import { prisma } from '../../common/prisma.js';
import { env } from '../../config/env.js';
import { canReadVideo } from '../../providers/local/videoFrames.js';
import { ifMigrated, tableReady } from '../../common/ifMigrated.js';
import { liveOffers } from '../offers/offers.live.js';
import { callsAvailable } from '../calls/calls.service.js';
import { countedSince } from '../../common/dayCount.js';
import { getSettings } from '../../common/settings.js';

/**
 * The extra features (EXTRA_FEATURES_ROADMAP.md): one row each, read by /config (what the app shows) and the
 * admin's Extra features page (on/off, which plans include it, and how much it is used). Totals only: what
 * members wrote, named or chose to hide is never read here. `table` is null for one that needs no new table,
 * `needs` is another switch that must be on as well, and `stocked` says whether staff have set it up (a gift shop without gifts isn't
 * shown; `notStocked` tells staff why). `note` is anything else staff should know about how it runs on this server.
 */
const count = (label, value) => ({ label, value });
/** Counted in a table from an earlier release, which this one may be running without. */
const ideasUsed = (feature, since) => ifMigrated(() => prisma.tbl_ai_usage.count({ where: { feature, created_date: { gte: since } } }), 0);

const groupsUsed = async (kind, since) => {
  const [open, started, plans] = await Promise.all([
    prisma.tbl_group.count({ where: { kind, status: 'open' } }),
    prisma.tbl_group.count({ where: { kind, created_date: { gte: since } } }),
    prisma.tbl_group_plan.count({ where: { group: { kind }, created_date: { gte: since } } }),
  ]);
  return [count('Going on now', open), count('Started', started), count('Plans made', plans)];
};

export const EXTRAS = [
  {
    key: 'scheduledMessages',
    name: 'Send later',
    about: 'Members write a message now and choose when it is sent.',
    table: 'tbl_scheduled_message',
    setting: 'messages.scheduled_enabled',
    planFeature: 'scheduledMessages',
    usage: async (since) => {
      const by = await prisma.tbl_scheduled_message.groupBy({ by: ['status'], where: { OR: [{ status: 'waiting' }, { updated_date: { gte: since } }] }, _count: { _all: true } });
      const of = (s) => by.find((b) => b.status === s)?._count._all ?? 0;
      return [count('Waiting', of('waiting') + of('sending')), count('Sent', of('sent')), count('Not sent', of('failed'))];
    },
  },
  {
    key: 'messageFilter',
    name: 'Message filter',
    about: 'Members hide rude words, money requests or contact details until they choose to look.',
    table: 'tbl_message_filter',
    setting: 'messages.filter_enabled',
    planFeature: null,
    usage: async () => [count('Members using it', await prisma.tbl_message_filter.count())],
  },
  {
    key: 'matchCollections',
    name: 'Match collections',
    about: 'Members sort their matches into private lists.',
    table: 'tbl_match_collection',
    setting: 'matches.collections_enabled',
    planFeature: 'matchCollections',
    usage: async () => {
      const [collections, members] = await Promise.all([prisma.tbl_match_collection.count(), prisma.tbl_match_collection.groupBy({ by: ['user_id'] })]);
      return [count('Members using it', members.length), count('Collections', collections)];
    },
  },
  {
    key: 'boostSchedule',
    name: 'Scheduled Boosts',
    about: 'Members choose when a Boost starts. It is used only when it starts.',
    table: 'tbl_boost_schedule',
    setting: 'billing.boost_schedule_enabled',
    planFeature: 'boostSchedule',
    usage: async (since) => {
      const by = await prisma.tbl_boost_schedule.groupBy({ by: ['status'], where: { OR: [{ status: 'waiting' }, { start_at: { gte: since } }] }, _count: { _all: true } });
      const of = (s) => by.find((b) => b.status === s)?._count._all ?? 0;
      return [count('Waiting', of('waiting') + of('starting')), count('Started', of('started')), count('Skipped', of('skipped'))];
    },
  },
  {
    key: 'photoBlur',
    name: 'Photo blur',
    about: 'Members show their photos clearly only to people they matched with. Switching it off keeps photos that are already blurred.',
    table: 'tbl_privacy_setting',
    setting: 'privacy.photo_blur_enabled',
    planFeature: null,
    usage: async () => [count('Members using it', await prisma.tbl_privacy_setting.count({ where: { blur_photos: true } }))],
  },
  {
    key: 'profileVisitors',
    name: 'Profile visitors',
    about: 'Members see how many people opened their profile and, when both share it, who.',
    table: 'tbl_profile_visit',
    setting: 'visits.enabled',
    planFeature: 'profileVisitors',
    usage: async (since) => {
      const [visits, sharing] = await Promise.all([prisma.tbl_profile_visit.count({ where: { last_at: { gte: since } } }), prisma.tbl_privacy_setting.count({ where: { share_visits: true } })]);
      return [count('Visits', visits), count('Members sharing', sharing)];
    },
  },
  {
    key: 'coupleCalendar',
    name: 'Shared calendar',
    about: 'Two matches see their dates in one calendar, add other plans and get a reminder before each.',
    table: 'tbl_shared_event',
    setting: 'pair.calendar_enabled',
    planFeature: 'coupleCalendar',
    usage: async (since) => {
      const recent = { created_date: { gte: since } };
      const [events, matches] = await Promise.all([prisma.tbl_shared_event.count({ where: recent }), prisma.tbl_shared_event.groupBy({ by: ['conversation_id'], where: recent })]);
      return [count('Events added', events), count('Matches using it', matches.length)];
    },
  },
  {
    key: 'sharedMemories',
    name: 'Shared memories',
    about: 'Two matches keep messages and photos from their chat. Unsending one takes it out.',
    table: 'tbl_shared_memory',
    setting: 'pair.memories_enabled',
    planFeature: 'sharedMemories',
    usage: async (since) => {
      const recent = { created_date: { gte: since } };
      const [memories, matches] = await Promise.all([prisma.tbl_shared_memory.count({ where: recent }), prisma.tbl_shared_memory.groupBy({ by: ['conversation_id'], where: recent })]);
      return [count('Saved', memories), count('Matches using it', matches.length)];
    },
  },
  {
    key: 'pairGames',
    name: 'Games for two',
    about: 'Question games two matches play in their own time. Answers show once both have answered.',
    table: 'tbl_pair_game',
    setting: 'pair.games_enabled',
    planFeature: 'pairGames',
    usage: async (since) => {
      const recent = { created_date: { gte: since } };
      const [started, finished] = await Promise.all([prisma.tbl_pair_game.count({ where: recent }), prisma.tbl_pair_game.count({ where: { ...recent, finished_at: { not: null } } })]);
      return [count('Started', started), count('Finished', finished)];
    },
  },
  {
    key: 'pairChallenges',
    name: 'Challenges for two',
    about: 'Three small things a match can do together each week. They earn no points.',
    table: 'tbl_pair_challenge',
    setting: 'pair.challenges_enabled',
    planFeature: 'pairChallenges',
    usage: async (since) => {
      const recent = { created_date: { gte: since } };
      const [matches, done] = await Promise.all([prisma.tbl_pair_challenge.groupBy({ by: ['conversation_id'], where: recent }), prisma.tbl_pair_challenge.count({ where: { ...recent, completed_at: { not: null } } })]);
      return [count('Matches taking part', matches.length), count('Completed', done)];
    },
  },
  {
    key: 'sharedPlaylist',
    name: 'Shared playlist',
    about: 'Two matches build a playlist. Songs open in the music app they come from.',
    table: 'tbl_shared_song',
    setting: 'pair.playlist_enabled',
    planFeature: 'sharedPlaylist',
    usage: async (since) => {
      const recent = { created_date: { gte: since } };
      const [songs, matches] = await Promise.all([prisma.tbl_shared_song.count({ where: recent }), prisma.tbl_shared_song.groupBy({ by: ['conversation_id'], where: recent })]);
      return [count('Songs added', songs), count('Matches using it', matches.length)];
    },
  },
  {
    key: 'watchTogether',
    name: 'Watch together',
    about: 'Two matches watch a YouTube video at the same moment, in YouTube’s own player. What they watch isn’t stored. Always free: YouTube doesn’t allow charging for it.',
    table: null,
    setting: 'pair.watch_enabled',
    planFeature: null,
    usage: async (since) => [count('Videos put on', await countedSince('watch', since))],
  },
  {
    key: 'profileThemes',
    name: 'Profile themes',
    about: 'Members choose the colours of their profile and card. Others see them while the plan lasts.',
    table: 'tbl_profile_theme',
    setting: 'profiles.themes_enabled',
    planFeature: 'profileThemes',
    usage: async () => [count('Members with one', await prisma.tbl_profile_theme.count())],
  },
  {
    key: 'gifts',
    name: 'Gift shop',
    about: 'Matches send each other picture gifts in the chat, paid for with gift credits. Add the gifts under Gifts; until there is one, members see nothing.',
    table: 'tbl_gift_item',
    setting: 'gifts.enabled',
    planFeature: null,
    stocked: async () => (await prisma.tbl_gift_item.count({ where: { is_activated: true } })) > 0,
    notStocked: 'Members see the gift shop once at least one gift is on offer (Gifts page).',
    usage: async (since) => {
      const [gifts, sent] = await Promise.all([prisma.tbl_gift_item.count({ where: { is_activated: true } }), prisma.tbl_gift_sent.aggregate({ where: { created_date: { gte: since } }, _count: { _all: true }, _sum: { cost: true } })]);
      return [count('Gifts on offer', gifts), count('Sent', sent._count._all), count('Credits spent', sent._sum.cost ?? 0)];
    },
  },
  {
    key: 'spotlight',
    name: 'Spotlight',
    about: 'A labelled row at the top of Discover. Each start uses one Spotlight credit, sold as a pack or given by you.',
    table: 'tbl_profile_spotlight',
    setting: 'spotlight.enabled',
    planFeature: null,
    usage: async (since) => {
      const [live, started] = await Promise.all([prisma.tbl_profile_spotlight.count({ where: { ends_at: { gt: new Date() } } }), prisma.tbl_profile_spotlight.count({ where: { started_at: { gte: since } } })]);
      return [count('Running now', live), count('Started', started)];
    },
  },
  {
    key: 'superMatch',
    name: 'Super Match',
    about: 'Two members who both used a Super Like get their own celebration and a badge on the match.',
    table: null,
    setting: 'matches.super_enabled',
    planFeature: null,
    usage: async (since) => {
      const [row] = await prisma.$queryRaw`
        SELECT count(*)::int AS n FROM tbl_match_master m
        JOIN tbl_user_like a ON a.actor_user_id = m.user_low_id AND a.target_user_id = m.user_high_id AND a.action_type = 'super_like'
        JOIN tbl_user_like b ON b.actor_user_id = m.user_high_id AND b.target_user_id = m.user_low_id AND b.action_type = 'super_like'
        WHERE m.matched_at >= ${since.toISOString().slice(0, -1)}::timestamp`;
      return [count('Super Matches', row.n)];
    },
  },
  {
    key: 'priorityDiscovery',
    name: 'Priority in Discover',
    about: 'Members whose plan includes it come a little earlier in Discover. A Boost counts for more, and nobody is shown to people who filtered them out.',
    table: null,
    setting: 'discovery.priority_enabled',
    planFeature: 'priorityDiscovery',
    usage: async () => [],
  },
  {
    key: 'compatibilityReport',
    name: 'Full compatibility report',
    about: 'The score line by line, with questions to ask and date ideas. The score itself stays free. Also needs “Compatibility score” under Ideas & matching.',
    table: null,
    setting: 'compatibility.report_enabled',
    needs: 'compatibility.enabled',
    planFeature: 'compatibilityReport',
    usage: async () => [],
  },
  {
    key: 'draftFeedback',
    name: 'Check my message',
    about: 'Members can get notes on a message before they send it. Also needs “Ideas” under Ideas & matching.',
    table: null,
    setting: 'ai.draft_enabled',
    needs: 'ai.enabled',
    planFeature: 'draftFeedback',
    usage: async (since) => [count('Messages checked', await ideasUsed('draft', since))],
  },
  {
    key: 'companion',
    name: 'Dating companion',
    about: 'One page with what to do next, the next date and answers to questions about dating and safety. What members ask is not stored. Also needs “Ideas” under Ideas & matching.',
    table: null,
    setting: 'ai.companion_enabled',
    needs: 'ai.enabled',
    planFeature: 'companion',
    usage: async (since) => [count('Questions typed', await ideasUsed('companion', since))],
  },
  {
    key: 'translation',
    name: 'Translation',
    about: 'Messages and profiles are translated on the member’s own phone, so there is nothing to count here and nothing to pay.',
    table: null,
    setting: 'translation.enabled',
    planFeature: 'translation',
    usage: async () => [],
  },
  {
    key: 'friendVouch',
    name: 'Words from friends',
    about: 'A friend writes about a member through a link, without an account. It shows on the profile only after the member agrees. Zuneio doesn’t check who wrote it, and the profile says so.',
    table: 'tbl_friend_vouch',
    setting: 'vouches.enabled',
    planFeature: null,
    usage: async (since) => {
      const [written, shown] = await Promise.all([prisma.tbl_friend_vouch.count({ where: { answered_at: { gte: since } } }), prisma.tbl_friend_vouch.groupBy({ by: ['user_id'], where: { status: 'shown' } })]);
      return [count('Written', written), count('Profiles showing one', shown.length)];
    },
  },
  {
    key: 'mysteryMatch',
    name: 'Mystery Match',
    about: 'Once a day, one person a member has much in common with, without name or photo. They see each other only if both say yes.',
    table: 'tbl_mystery_pick',
    setting: 'mystery.enabled',
    planFeature: 'mysteryMatch',
    usage: async (since) => {
      const where = { created_date: { gte: since } };
      const [seen, yes] = await Promise.all([prisma.tbl_mystery_pick.count({ where }), prisma.tbl_mystery_pick.count({ where: { ...where, choice: 'yes' } })]);
      return [count('Introductions', seen), count('Said yes', yes)];
    },
  },
  {
    key: 'matchCircles',
    name: 'Match Circles',
    about: 'A member brings some of their own matches together in a group chat. Nobody is in it before saying yes.',
    table: 'tbl_group',
    setting: 'groups.circles_enabled',
    planFeature: 'matchCircles',
    usage: (since) => groupsUsed('circle', since),
  },
  {
    key: 'doubleDate',
    name: 'Double Date',
    about: 'Two friends each bring a match. It opens once all four have said yes. Friends add each other with a code.',
    table: 'tbl_group',
    setting: 'groups.double_dates_enabled',
    planFeature: 'doubleDate',
    usage: (since) => groupsUsed('double_date', since),
  },
  {
    key: 'voiceRooms',
    name: 'Voice rooms',
    about: 'People in a circle or on a double date talk to each other live, a few at a time. The sound goes from phone to phone like a call and isn’t recorded.',
    table: 'tbl_group',
    setting: 'groups.voice_enabled',
    planFeature: 'voiceRooms',
    stocked: async () => callsAvailable(await getSettings()),
    notStocked: 'Not shown: voice rooms use the same servers as calls, and calls are off or have no relay (TURN_URLS) on this server.',
    usage: async (since) => [count('Rooms opened', await countedSince('voice', since))],
  },
  {
    key: 'stories',
    name: 'Stories',
    about: 'A member shares a photo that only their matches see, for a day. Each photo is checked on this server first. Looking and replying never need a plan.',
    table: 'tbl_story',
    setting: 'stories.enabled',
    planFeature: 'stories',
    // Without an automatic check nobody could share one.
    stocked: () => env.MODERATION_PROVIDER !== 'manual',
    notStocked: 'Not shown: stories need the automatic photo check, and this server has it off (MODERATION_PROVIDER=manual).',
    usage: async () => {
      const live = { status: 'live', expires_at: { gt: new Date() } };
      const [up, members, opened] = await Promise.all([prisma.tbl_story.count({ where: live }), prisma.tbl_story.groupBy({ by: ['user_id'], where: live }), prisma.tbl_story_view.count({ where: { story: live } })]);
      return [count('Up now', up), count('Members with one', members.length), count('Times opened', opened)];
    },
  },
  {
    key: 'clubs',
    name: 'Clubs',
    about: 'Members join clubs you open around an interest. They see how many are in one, never who. Add the clubs under Community.',
    table: 'tbl_club',
    setting: 'community.clubs_enabled',
    planFeature: 'clubs',
    stocked: async () => (await prisma.tbl_club.count({ where: { is_activated: true } })) > 0,
    notStocked: 'Members see clubs once at least one is open (Community page).',
    usage: async () => {
      const [open, members] = await Promise.all([prisma.tbl_club.count({ where: { is_activated: true } }), prisma.tbl_club_member.groupBy({ by: ['user_id'], where: { club: { is_activated: true } } })]);
      return [count('Clubs open', open), count('Members in one', members.length)];
    },
  },
  {
    key: 'clubFeed',
    name: 'Posts in clubs',
    about: 'Members write, add photos and comment in the clubs they joined. Somebody has to look at new posts and reports every day. Also needs “Clubs”.',
    table: 'tbl_club_post',
    setting: 'community.feed_enabled',
    needs: 'community.clubs_enabled',
    planFeature: null,
    note: () => (env.MODERATION_PROVIDER === 'manual' ? 'Photos can’t be added: they need the automatic photo check, and this server has it off (MODERATION_PROVIDER=manual).' : 'Each photo is checked on this server before anybody sees it.'),
    usage: async (since) => {
      const recent = { status: 'live', created_date: { gte: since } };
      const [posts, comments, removed] = await Promise.all([prisma.tbl_club_post.count({ where: recent }), prisma.tbl_club_comment.count({ where: recent }), prisma.tbl_club_post.count({ where: { status: 'removed', removed_at: { gte: since } } })]);
      return [count('Posts', posts), count('Comments', comments), count('Posts taken down', removed)];
    },
  },
  {
    key: 'meetups',
    name: 'Events',
    about: 'Meetups in public places that you publish under Community. Members say they are coming and see how many are, never who.',
    table: 'tbl_event',
    setting: 'community.meetups_enabled',
    planFeature: 'meetups',
    stocked: async () => (await prisma.tbl_city_master.count({ where: { is_deleted: false } })) > 0,
    notStocked: 'Every event is in a city. Add your cities under Cities & invites first.',
    usage: async (since) => {
      const [coming, going] = await Promise.all([prisma.tbl_event.count({ where: { status: 'live', starts_at: { gt: new Date() } } }), prisma.tbl_event_guest.count({ where: { created_date: { gte: since } } })]);
      return [count('Coming up', coming), count('Said yes', going)];
    },
  },
  {
    key: 'eventSuggestions',
    name: 'Suggesting an event',
    about: 'Members send you an idea for an event. Nobody else sees it until you approve it. Also needs “Events”.',
    table: 'tbl_event',
    setting: 'community.suggestions_enabled',
    needs: 'community.meetups_enabled',
    planFeature: null,
    usage: async (since) => {
      const [waiting, sent] = await Promise.all([prisma.tbl_event.count({ where: { status: 'suggested' } }), prisma.tbl_event.count({ where: { suggested_by: { not: null }, created_date: { gte: since } } })]);
      return [count('Waiting for you', waiting), count('Suggested', sent)];
    },
  },
  {
    key: 'eventTickets',
    name: 'Events with tickets',
    about: 'Events run by somebody else, with a link to their own ticket page. Nothing is sold or paid through Zuneio, and members are told so. Also needs “Events”.',
    table: 'tbl_event',
    setting: 'community.tickets_enabled',
    needs: 'community.meetups_enabled',
    planFeature: null,
    usage: async () => [count('Coming up', await prisma.tbl_event.count({ where: { status: 'live', ticket_url: { not: null }, starts_at: { gt: new Date() } } }))],
  },
  {
    key: 'featuredEvents',
    name: 'Featured events',
    about: 'Events you choose stand at the top for a while, labelled “Featured”, or “Sponsored” when somebody paid for it. Also needs “Events”.',
    table: 'tbl_event',
    setting: 'community.featured_enabled',
    needs: 'community.meetups_enabled',
    planFeature: null,
    usage: async () => {
      const now = new Date();
      return [count('At the top now', await prisma.tbl_event.count({ where: { status: 'live', featured_from: { lte: now }, featured_until: { gt: now }, starts_at: { gt: now } } }))];
    },
  },
  {
    key: 'partnerOffers',
    name: 'Partner offers',
    about: 'What partners offer your members, which you enter under Partner offers. Each is labelled as a partner’s. Members order and pay on the partner’s own page, never through Zuneio.',
    table: 'tbl_partner_offer',
    setting: 'offers.enabled',
    planFeature: null,
    stocked: async () => (await prisma.tbl_partner_offer.count({ where: liveOffers() })) > 0,
    notStocked: 'Members see this once an offer is live (Partner offers page).',
    usage: async () => {
      const { _sum, _count } = await prisma.tbl_partner_offer.aggregate({ where: liveOffers(), _count: { _all: true }, _sum: { opened_count: true, used_count: true } });
      return [count('Live now', _count._all), count('Opened', _sum.opened_count ?? 0), count('Used', _sum.used_count ?? 0)];
    },
  },
  {
    key: 'videoMessages',
    name: 'Video messages',
    about: 'Matches send each other short videos recorded in the app. They start covered until the receiver plays them.',
    table: 'tbl_chat_video',
    setting: 'messages.video_enabled',
    planFeature: 'videoMessages',
    note: () => (canReadVideo() ? 'A few pictures from each video are checked on this server before it is sent.' : 'Videos are sent without a content check, and the receiver is told so. To check them, install ffmpeg on the server and set FFMPEG_PATH.'),
    usage: async (since) => [count('Sent', await prisma.tbl_chat_video.count({ where: { message_id: { not: null }, created_date: { gte: since } } }))],
  },
];

/** Whether its table is there, for one that has a table. */
export const extraReady = (f) => (f.table ? tableReady(f.table) : true);

/** For /config: { key: true } when it is switched on, its table exists, it is set up and, if it needs a plan, some plan has it. */
export async function extraFeatures(s, offered) {
  const rows = await Promise.all(EXTRAS.map(async (f) => [f.key, s[f.setting] === 1 && (!f.needs || s[f.needs] === 1) && (!f.planFeature || offered.has(f.planFeature)) && (await extraReady(f)) && (!f.stocked || (await f.stocked()))]));
  return Object.fromEntries(rows);
}
