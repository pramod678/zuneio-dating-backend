/**
 * Starting plans and store product IDs (FR-MON-01). Benefits follow the SRS §3.7 entitlement matrix,
 * which is still to be approved (D-06). Prices live in the stores, not here; any price shown in
 * docs or test data is a placeholder. Administrators change all of this under Plans & products.
 */
/** Calls and chat features: free to start with; administrators can move any of them to paid plans. */
const CHAT_FEATURES = { voiceCalls: true, videoCalls: true, chatPhotos: true, voiceMessages: true, gifs: true, reactions: true, replies: true, readReceipts: true };

export const PLANS = [
  {
    // What every member gets without a subscription (likes and Super Likes for free members are Settings).
    key: 'free',
    name: 'Free',
    description: 'What every member gets without a subscription.',
    tier: 0,
    entitlements: { seeWhoLiked: false, rewind: false, advancedFilters: false, incognito: false, travelMode: false, ...CHAT_FEATURES },
  },
  {
    key: 'premium',
    name: 'Premium',
    description: 'More likes, see who liked you and rewind.',
    tier: 1,
    entitlements: { dailyLikes: 200, dailySuperLikes: 3, seeWhoLiked: true, rewind: true, advancedFilters: true, incognito: false, travelMode: false, monthlyBoosts: 0, ...CHAT_FEATURES },
  },
  {
    key: 'gold',
    name: 'Gold',
    description: 'Everything in Premium, plus incognito, travel mode, extra Super Likes and a boost every month.',
    tier: 2,
    entitlements: { dailyLikes: 500, dailySuperLikes: 5, seeWhoLiked: true, rewind: true, advancedFilters: true, incognito: true, travelMode: true, monthlyBoosts: 1, ...CHAT_FEATURES },
  },
];

// Store product IDs must match those created in Google Play Console and App Store Connect.
// The `dev` platform is for the debug app and tests only (refused in production).
export const PRODUCTS = [
  ...['google_play', 'app_store', 'dev'].flatMap((platform) => [
    { platform, store_product_id: 'zuneio.premium.monthly', kind: 'subscription', plan: 'premium', billing_period: 'P1M' },
    { platform, store_product_id: 'zuneio.premium.quarterly', kind: 'subscription', plan: 'premium', billing_period: 'P3M' },
    { platform, store_product_id: 'zuneio.gold.monthly', kind: 'subscription', plan: 'gold', billing_period: 'P1M' },
    { platform, store_product_id: 'zuneio.boost.1', kind: 'consumable', credit_type: 'boost', credit_quantity: 1, credit_valid_months: 12 },
    { platform, store_product_id: 'zuneio.boost.5', kind: 'consumable', credit_type: 'boost', credit_quantity: 5, credit_valid_months: 12 },
    { platform, store_product_id: 'zuneio.superlike.5', kind: 'consumable', credit_type: 'super_like', credit_quantity: 5, credit_valid_months: 12 },
  ]),
];
