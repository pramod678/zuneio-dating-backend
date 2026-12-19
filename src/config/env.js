import { z } from 'zod';
import { parseServiceAccount } from '../providers/push/serviceAccount.js';

// Empty values in .env files mean "not set".
const optional = (type) => z.preprocess((v) => (v === '' ? undefined : v), type.optional());
const splitList = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);
const iceUrls = (scheme) => (v) => splitList(v).every((u) => scheme.test(u));

// Musix Digital's name for the storage setting (R2 | S3, any case) is the same setting as STORAGE_PROVIDER.
const input = { ...process.env };
const documentProvider = input.DOCUMENT_UPLOAD_PROVIDER?.trim().toLowerCase();
const storageProvider = input.STORAGE_PROVIDER?.trim().toLowerCase();
if (documentProvider && storageProvider && documentProvider !== storageProvider) {
  console.error('Invalid environment configuration:\n  DOCUMENT_UPLOAD_PROVIDER: differs from STORAGE_PROVIDER; set only one of them');
  process.exit(1);
}
if (documentProvider) input.STORAGE_PROVIDER = documentProvider;

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535),
  PUBLIC_BASE_URL: z.string().url(),
  DATABASE_URL: z.string().min(1),
  // Interactive transaction limits (ms): wait for a pooled connection, then run. A far-away database
  // (e.g. Neon in another region, ~0.5 s a query) needs more than Prisma's 2 s / 5 s defaults.
  DB_TRANSACTION_MAX_WAIT_MS: z.coerce.number().int().min(1000).max(60000),
  DB_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000),
  REDIS_URL: z.string().min(1),
  CORS_ORIGINS: z.string(),
  // Express "trust proxy": hops of load balancers in front of the API (needed for real client IPs).
  TRUST_PROXY: z.string().default('1'),
  LOG_LEVEL: z.string().default('info'),
  // Server logs are muted under `npm test`; set e.g. TEST_LOG_LEVEL=error to see them.
  TEST_LOG_LEVEL: z.string().default('silent'),

  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().default(900),
  REFRESH_TTL_DAYS: z.coerce.number().default(30),
  OTP_HASH_SECRET: z.string().min(32),
  RISK_HASH_SECRET: z.string().min(32),
  MEDIA_URL_SECRET: z.string().min(32),

  // Two-step verification (authenticator app) after an admin console password sign-in: true or false.
  // false lets staff in with a password alone; switching back to true asks every open session for a code.
  ADMIN_MFA_ENABLED: z.enum(['true', 'false']).transform((v) => v === 'true'),
  ADMIN_MFA_ENC_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'must be 32 bytes as 64 hex chars'),
  // Chat and evidence encryption at rest (FR-MSG-05): "keyId:64hex" entries, newest first. Older
  // keys stay listed during a rotation so existing messages remain readable.
  MESSAGE_ENC_KEYS: z
    .string()
    .regex(/^[a-z0-9]{1,16}:[0-9a-f]{64}(,[a-z0-9]{1,16}:[0-9a-f]{64})*$/i, 'comma-separated keyId:64-hex-char keys, newest first'),
  // Request/response payload encryption (same format as Musix Digital): clients that send `X-Encrypted: 1`
  // post { payload } and get { payload } back, AES-CBC with ENCRYPTION_KEY (16/24/32 characters → AES-128/192/256)
  // and a random IV_LENGTH-byte IV per message. The same key is in the app's and the admin console's settings,
  // so it hides payloads from casual inspection; HTTPS is what protects them in transit.
  ENCRYPTION_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  ENCRYPTION_KEY: optional(z.string().refine((v) => [16, 24, 32].includes(Buffer.byteLength(v, 'utf8')), 'must be 16, 24 or 32 characters')),
  IV_LENGTH: z.coerce.number().int().refine((v) => v === 16, 'must be 16 for AES-CBC').default(16),
  ADMIN_SESSION_IDLE_MINUTES: z.coerce.number().default(30),
  ADMIN_SESSION_MAX_HOURS: z.coerce.number().default(12),
  ADMIN_IP_ALLOWLIST: z.string().default(''),

  // none = no codes are sent: phone/email sign-in is refused (master OTP accounts and Google/Apple still work).
  OTP_PROVIDER: z.enum(['console', 'msg91', 'twilio', 'none']).default('console'),
  // Master OTP for test / app-store review accounts: this fixed code signs in and nothing is sent.
  // MASTER_OTP_IDENTIFIERS = comma-separated phones/emails it applies to; empty = every identifier (dev only).
  MASTER_OTP_CODE: optional(z.string().regex(/^\d{6}$/, 'must be 6 digits')),
  MASTER_OTP_IDENTIFIERS: z.string().default(''),
  // MSG91 (OTP_PROVIDER=msg91): authkey + DLT-approved SMS OTP template; the email vars are for email sign-in.
  MSG91_AUTH_KEY: optional(z.string().min(10)),
  MSG91_SMS_TEMPLATE_ID: optional(z.string().min(1)),
  MSG91_EMAIL_TEMPLATE_ID: optional(z.string().min(1)),
  MSG91_EMAIL_DOMAIN: optional(z.string().min(1)),
  MSG91_EMAIL_FROM: optional(z.string().email()),
  // Twilio (OTP_PROVIDER=twilio): SMS from a number (TWILIO_FROM, E.164) or a Messaging Service; email OTPs go via SendGrid.
  TWILIO_ACCOUNT_SID: optional(z.string().regex(/^AC[0-9a-f]{32}$/i, 'the Twilio account SID (AC…)')),
  TWILIO_AUTH_TOKEN: optional(z.string().min(16)),
  TWILIO_FROM: optional(z.string().regex(/^\+[1-9]\d{6,14}$/, 'an E.164 number, e.g. +14155550123')),
  TWILIO_MESSAGING_SERVICE_SID: optional(z.string().regex(/^MG[0-9a-f]{32}$/i, 'a Messaging Service SID (MG…)')),
  SENDGRID_API_KEY: optional(z.string().min(16)),
  EMAIL_FROM: optional(z.string().email()),
  // smtp: email sign-in codes go out over SMTP (MAIL_*); phone codes still use OTP_PROVIDER.
  EMAIL_PROVIDER: z.enum(['console', 'ses', 'sendgrid', 'smtp']).default('console'),
  MAIL_HOST: optional(z.string().min(1)),
  MAIL_PORT: optional(z.coerce.number().int().min(1).max(65535)),
  MAIL_USER: optional(z.string().min(1)),
  MAIL_PASSWORD: optional(z.string().min(1)),
  // Sender shown to members, e.g. "Zuneio <you@gmail.com>". Gmail only sends as the signed-in account or its aliases.
  MAIL_FROM: optional(z.string().min(3)),
  // Where photos, voice notes, selfies and exports are kept: r2 = Cloudflare R2, s3 = Amazon S3 (or another
  // S3-compatible service via S3_ENDPOINT). There is no local-disk option. Files are always private: members
  // and staff get short-lived signed links (or R2_PUBLIC_URL links for approved photos), never a bucket listing.
  STORAGE_PROVIDER: z.enum(['s3', 'r2']),
  S3_AWS_REGION: optional(z.string().regex(/^[a-z0-9-]+$/, 'an AWS region, e.g. ap-south-1')),
  S3_AWS_ACCESS_KEY: optional(z.string().min(16)),
  S3_AWS_ACCESS_SECRET_KEY: optional(z.string().min(16)),
  S3_BUCKET_NAME: optional(z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'a valid bucket name')),
  // Optional: an S3-compatible endpoint (MinIO, Wasabi…). Unset = Amazon S3.
  S3_ENDPOINT: optional(z.string().url()),
  // Encryption at rest for every file written (required with s3): AES256 (S3-managed keys) or aws:kms.
  S3_SERVER_SIDE_ENCRYPTION: optional(z.enum(['AES256', 'aws:kms'])),
  // Required with aws:kms: the KMS key ID or ARN.
  S3_KMS_KEY_ID: optional(z.string().min(1)),
  // Cloudflare R2. R2 encrypts every object at rest (AES-256) itself, so there is no encryption setting.
  R2_ACCOUNT_ID: optional(z.string().regex(/^[0-9a-f]{32}$/i, 'the 32-character Cloudflare account ID')),
  R2_ACCESS_KEY_ID: optional(z.string().min(16)),
  R2_SECRET_ACCESS_KEY: optional(z.string().min(16)),
  R2_BUCKET_NAME: optional(z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'a valid bucket name')),
  // Optional: defaults to https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com (set it for an EU jurisdiction bucket).
  R2_ENDPOINT: optional(z.string().url()),
  // Optional: the public custom domain connected to R2_BUCKET_NAME. Approved profile photos and admin images then
  // use <R2_PUBLIC_URL>/<key>; everything else keeps signed links. Unset = signed links for all files.
  R2_PUBLIC_URL: optional(z.url({ protocol: /^https?$/ })),
  // Largest file the server reads back from the bucket (uploads are checked when processed).
  STORAGE_MAX_READ_BYTES: z.coerce.number().int().min(1_000_000).default(25_000_000),
  // Push: fcm when FIREBASE_SERVICE_ACCOUNT is set, otherwise console (logged only). Set to force one.
  PUSH_PROVIDER: z.enum(['console', 'fcm']).optional(),
  // Automated photo check before a photo goes live. local (default) = self-hosted face detection and
  // content classifier in this process (free, no key, no external call); manual = none (every photo waits
  // for staff, unless the runtime setting media.auto_approve_mode is 2). Paid cloud checks were removed:
  // an old MODERATION_PROVIDER=vision setting is read as local, so a server still configured that way
  // keeps working.
  MODERATION_PROVIDER: z.preprocess((v) => (v === 'vision' ? 'local' : v), z.enum(['manual', 'local']).default('local')),
  // Optional: the ffmpeg program (a path, or just `ffmpeg`). With it, a few pictures from each video message go through
  // the same local check as photos. Without it videos still work, and the receiver is told that nobody checked them.
  FFMPEG_PATH: optional(z.string().min(1)),
  // local (default) = self-hosted face match of the selfie against the approved profile photos: a clear
  // match is approved, anything else goes to staff. manual = staff review every selfie.
  VERIFICATION_PROVIDER: z.enum(['manual', 'local']).default('local'),
  // Writing help and ideas. local (default) = the built-in ideas only: free, on this server, nothing sent
  // anywhere. anthropic = Claude writes them for members who agreed to it, within the monthly budget set in the
  // admin console (ai.monthly_budget_usd); this costs money per request and needs ANTHROPIC_API_KEY.
  AI_PROVIDER: z.enum(['local', 'anthropic']).default('local'),
  ANTHROPIC_API_KEY: optional(z.string().min(20)),
  AI_MODEL: z.enum(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']).default('claude-opus-5-5'),
  // Purchase validation (FR-MON-02). dev = signed test tokens, refused in production; stores = Google Play + App Store.
  // none = no store purchases (e.g. Razorpay only).
  BILLING_PROVIDER: z.enum(['dev', 'stores', 'none']).default('dev'),
  // Razorpay checkout (UPI, cards, netbanking) for plans and packs priced in the admin console. Each payment
  // buys one period; nothing renews by itself. Keys: Razorpay Dashboard → Account & Settings → API keys;
  // the webhook secret is the one set on the webhook https://<api>/api/v1/webhooks/razorpay.
  RAZORPAY_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  RAZORPAY_KEY_ID: optional(z.string().regex(/^rzp_(test|live)_[A-Za-z0-9]+$/, 'a Razorpay key ID (rzp_test_… or rzp_live_…)')),
  RAZORPAY_KEY_SECRET: optional(z.string().min(16)),
  RAZORPAY_WEBHOOK_SECRET: optional(z.string().min(12)),
  // Which apps open Razorpay checkout in the app (comma-separated: android, ios). Store rules for digital
  // goods apply: Google Play needs user-choice billing enrolment; the App Store generally refuses it.
  RAZORPAY_IN_APP_PLATFORMS: z.string().default('android').refine((v) => splitList(v).every((x) => ['android', 'ios'].includes(x)), 'comma-separated: android, ios'),
  RAZORPAY_CHECKOUT_NAME: optional(z.string().min(1).max(60)),
  // Firebase service-account key: the JSON (one line), base64 of it, or a path to the .json file. Secret.
  // Empty = push off. FCM_SERVICE_ACCOUNT_FILE (a path) is the older name and still works.
  FIREBASE_SERVICE_ACCOUNT: optional(z.string()),
  FCM_SERVICE_ACCOUNT_FILE: optional(z.string()),
  ERROR_REPORTER: z.enum(['log', 'webhook']).default('log'),
  ERROR_REPORTER_WEBHOOK_URL: optional(z.string().url()),

  // Bearer token for GET /metrics. Without it the endpoint is open in development and off in production.
  METRICS_TOKEN: optional(z.string().min(24)),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().default(15_000),
  // Pause between failing readiness and closing the listener, so load balancers stop routing first.
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).default(0),

  JOBS_INLINE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // true = the API process also runs the BullMQ worker (photo processing, pushes, sweeps), for hosts with a
  // single service and no separate `npm run worker` process (e.g. one Render web service). Without a worker
  // uploaded photos stay "processing" and never get a URL.
  RUN_WORKER_IN_API: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),

  // Named grievance contact shown in the app (FR-ACC-05; India IT Rules 2021 rule 3(2)). Required in production.
  GRIEVANCE_OFFICER_NAME: z.string().min(1),
  GRIEVANCE_OFFICER_EMAIL: optional(z.string().email()),
  // Where members reach the team: shown in the apps (GET /config, help screen) and set as the reply-to
  // address of every email the API sends, so replies land in the support inbox.
  SUPPORT_EMAIL: optional(z.string().email()),

  // Invite links shared by members: `${INVITE_LINK_BASE}/<code>`. Unset = this server's own page, PUBLIC_BASE_URL/i/<code>.
  INVITE_LINK_BASE: optional(z.string().url()),

  // Google / Apple sign-in: the ID-token audiences the API accepts (comma-separated). Google = the Web OAuth
  // client ID of the shared zuneio-musix-studio project (the app's GOOGLE_SERVER_CLIENT_ID); empty turns Google
  // sign-in off. Apple = the iOS bundle ID.
  GOOGLE_CLIENT_IDS: z.string().default(''),
  APPLE_CLIENT_IDS: z.string(),

  // Policy pages the apps link to (sent in GET /config, so they can change without an app release).
  TERMS_URL: z.string().url(),
  PRIVACY_URL: z.string().url(),
  GUIDELINES_URL: z.string().url(),

  // Voice and video calls (FR-MSG-15). Media goes peer-to-peer over WebRTC; ICE servers help the two devices
  // connect. TURN uses coturn's shared-secret REST credentials (use-auth-secret / static-auth-secret), so the
  // API hands each member short-lived credentials and never a fixed password.
  ICE_STUN_URLS: z.string().default('').refine(iceUrls(/^stuns?:/), 'comma-separated stun: URLs'),
  TURN_URLS: z.string().default('').refine(iceUrls(/^turns?:/), 'comma-separated turn: or turns: URLs'),
  TURN_SECRET: optional(z.string().min(32)),
  // Long enough for the longest call: an allocation cannot be refreshed once its credentials expire.
  TURN_CREDENTIAL_TTL_SECONDS: z.coerce.number().int().min(600).default(6 * 3600),
  // true = media only through the TURN relay, so members never see each other's IP address. Defaults to
  // true in production (calls stay off until TURN is configured) and false elsewhere (same-network testing).
  CALLS_RELAY_ONLY: optional(z.enum(['true', 'false'])),

  // GIFs in chat (GIPHY). Unset = a built-in set of animated emoji. The key stays on the server: the app searches through the API.
  GIPHY_API_KEY: optional(z.string().min(16)),

  TERMS_VERSION: z.string().min(1),
  PRIVACY_VERSION: z.string().min(1),
  MIN_APP_VERSION: z.string().min(1),
  // Emergency services number shown in the app's safety screens.
  EMERGENCY_NUMBER: z.string().regex(/^\d{2,6}$/, 'digits only, e.g. the national emergency number'),
});

let firebaseServiceAccount = null;
const parsed = schema
  .superRefine((e, ctx) => {
    if (e.SHUTDOWN_DRAIN_MS >= e.SHUTDOWN_TIMEOUT_MS) {
      ctx.addIssue({ code: 'custom', path: ['SHUTDOWN_DRAIN_MS'], message: 'must be shorter than SHUTDOWN_TIMEOUT_MS' });
    }
    const firebaseKey = e.FIREBASE_SERVICE_ACCOUNT || e.FCM_SERVICE_ACCOUNT_FILE;
    if (e.PUSH_PROVIDER === 'fcm' && !firebaseKey) {
      ctx.addIssue({ code: 'custom', path: ['FIREBASE_SERVICE_ACCOUNT'], message: 'required when PUSH_PROVIDER=fcm' });
    }
    if (firebaseKey && e.PUSH_PROVIDER !== 'console') {
      try {
        firebaseServiceAccount = parseServiceAccount(firebaseKey);
      } catch (err) {
        const key = e.FIREBASE_SERVICE_ACCOUNT ? 'FIREBASE_SERVICE_ACCOUNT' : 'FCM_SERVICE_ACCOUNT_FILE';
        // Locally a missing or broken key only switches push off; production must not start without it.
        if (e.NODE_ENV === 'production' || e.PUSH_PROVIDER === 'fcm') ctx.addIssue({ code: 'custom', path: [key], message: err.message });
        else console.warn(`${key} ${err.message}: push notifications are only logged until it is fixed.`);
      }
    }
    const need = (keys, why) => {
      for (const k of keys) if (!e[k]) ctx.addIssue({ code: 'custom', path: [k], message: `required ${why}` });
    };
    if (e.STORAGE_PROVIDER === 's3') {
      need(['S3_AWS_REGION', 'S3_AWS_ACCESS_KEY', 'S3_AWS_ACCESS_SECRET_KEY', 'S3_BUCKET_NAME', 'S3_SERVER_SIDE_ENCRYPTION'], 'when STORAGE_PROVIDER=s3');
      if (e.S3_SERVER_SIDE_ENCRYPTION === 'aws:kms') need(['S3_KMS_KEY_ID'], 'when S3_SERVER_SIDE_ENCRYPTION=aws:kms');
    }
    if (e.STORAGE_PROVIDER === 'r2') need(['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'], 'when STORAGE_PROVIDER=r2');
    if (e.OTP_PROVIDER === 'msg91') {
      need(['MSG91_AUTH_KEY', 'MSG91_SMS_TEMPLATE_ID', 'MSG91_EMAIL_TEMPLATE_ID', 'MSG91_EMAIL_DOMAIN', 'MSG91_EMAIL_FROM'], 'when OTP_PROVIDER=msg91');
    }
    if (e.EMAIL_PROVIDER === 'smtp') {
      need(['MAIL_HOST', 'MAIL_PORT', 'MAIL_USER', 'MAIL_PASSWORD', 'MAIL_FROM'], 'when EMAIL_PROVIDER=smtp');
    }
    if (e.OTP_PROVIDER === 'twilio') {
      need(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'SENDGRID_API_KEY', 'EMAIL_FROM'], 'when OTP_PROVIDER=twilio');
      if (!e.TWILIO_FROM && !e.TWILIO_MESSAGING_SERVICE_SID) {
        ctx.addIssue({ code: 'custom', path: ['TWILIO_FROM'], message: 'TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID required when OTP_PROVIDER=twilio' });
      }
    }
    if (e.AI_PROVIDER === 'anthropic') need(['ANTHROPIC_API_KEY'], 'when AI_PROVIDER=anthropic');
    if (e.ENCRYPTION_ENABLED) need(['ENCRYPTION_KEY'], 'when ENCRYPTION_ENABLED=true');
    // The key from the documentation examples is public.
    if (e.NODE_ENV === 'production' && e.ENCRYPTION_ENABLED && /^(0123456789abcdef)+$/.test(e.ENCRYPTION_KEY ?? '')) {
      ctx.addIssue({ code: 'custom', path: ['ENCRYPTION_KEY'], message: 'replace the example key with your own random key in production' });
    }
    if (e.RAZORPAY_ENABLED) need(['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'RAZORPAY_CHECKOUT_NAME'], 'when RAZORPAY_ENABLED=true');
    // Test keys take no real money: in production they would hand out plans for free.
    if (e.NODE_ENV === 'production' && e.RAZORPAY_ENABLED && e.RAZORPAY_KEY_ID?.startsWith('rzp_test_')) {
      ctx.addIssue({ code: 'custom', path: ['RAZORPAY_KEY_ID'], message: 'must be a live key (rzp_live_…) in production' });
    }
    if (e.TURN_URLS.trim() && !e.TURN_SECRET) {
      ctx.addIssue({ code: 'custom', path: ['TURN_SECRET'], message: 'required when TURN_URLS is set' });
    }
    if (e.ERROR_REPORTER === 'webhook' && !e.ERROR_REPORTER_WEBHOOK_URL) {
      ctx.addIssue({ code: 'custom', path: ['ERROR_REPORTER_WEBHOOK_URL'], message: 'required when ERROR_REPORTER=webhook' });
    }
    if (e.MASTER_OTP_IDENTIFIERS.trim() && !e.MASTER_OTP_CODE) {
      ctx.addIssue({ code: 'custom', path: ['MASTER_OTP_CODE'], message: 'required when MASTER_OTP_IDENTIFIERS is set' });
    }
    if (e.NODE_ENV === 'production' && !e.GRIEVANCE_OFFICER_EMAIL) {
      ctx.addIssue({ code: 'custom', path: ['GRIEVANCE_OFFICER_EMAIL'], message: 'required in production (members must be able to reach the grievance officer)' });
    }
    // A master code for every account would let anyone sign in as any member.
    if (e.NODE_ENV === 'production' && e.MASTER_OTP_CODE && !e.MASTER_OTP_IDENTIFIERS.trim()) {
      ctx.addIssue({ code: 'custom', path: ['MASTER_OTP_IDENTIFIERS'], message: 'required in production when MASTER_OTP_CODE is set' });
    }
  })
  .safeParse(input);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}

export const env = parsed.data;
env.PUSH_PROVIDER ??= firebaseServiceAccount ? 'fcm' : 'console';
/** The parsed Firebase key when push goes through FCM (see FIREBASE_SERVICE_ACCOUNT). */
export { firebaseServiceAccount };
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
export const iceStunUrls = splitList(env.ICE_STUN_URLS);
export const turnUrls = splitList(env.TURN_URLS);
export const razorpayInAppPlatforms = env.RAZORPAY_ENABLED ? splitList(env.RAZORPAY_IN_APP_PLATFORMS) : [];
export const callsRelayOnly = env.CALLS_RELAY_ONLY ? env.CALLS_RELAY_ONLY === 'true' : isProd;

const proxy = env.TRUST_PROXY;
export const trustProxy = proxy === 'true' ? true : proxy === 'false' ? false : /^\d+$/.test(proxy) ? Number(proxy) : proxy;

// Dev-only adapters must never run in production (SRS §16: no simulated controls in production).
if (isProd) {
  const devOnly = [
    ['OTP_PROVIDER', 'console'],
    ['EMAIL_PROVIDER', 'console'],
    ['PUSH_PROVIDER', 'console'],
    ['BILLING_PROVIDER', 'dev'],
  ].filter(([k, v]) => env[k] === v);
  if (devOnly.length) {
    console.error(`Refusing to start: dev-only providers configured in production: ${devOnly.map(([k]) => k).join(', ')}`);
    process.exit(1);
  }
}
