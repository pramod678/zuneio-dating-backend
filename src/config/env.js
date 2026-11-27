import { z } from 'zod';

// Empty values in .env files mean "not set".
const optional = (type) => z.preprocess((v) => (v === '' ? undefined : v), type.optional());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:4000'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  CORS_ORIGINS: z.string().default('http://localhost:3100'),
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

  ADMIN_MFA_ENC_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'must be 32 bytes as 64 hex chars'),
  // Chat and evidence encryption at rest (FR-MSG-05): "keyId:64hex" entries, newest first. Older
  // keys stay listed during a rotation so existing messages remain readable.
  MESSAGE_ENC_KEYS: z
    .string()
    .regex(/^[a-z0-9]{1,16}:[0-9a-f]{64}(,[a-z0-9]{1,16}:[0-9a-f]{64})*$/i, 'comma-separated keyId:64-hex-char keys, newest first'),
  ADMIN_SESSION_IDLE_MINUTES: z.coerce.number().default(30),
  ADMIN_SESSION_MAX_HOURS: z.coerce.number().default(12),
  ADMIN_IP_ALLOWLIST: z.string().default(''),

  OTP_PROVIDER: z.enum(['console', 'msg91', 'twilio']).default('console'),
  // Master OTP for test / app-store review accounts: this fixed code signs in and nothing is sent.
  // MASTER_OTP_IDENTIFIERS = comma-separated phones/emails it applies to; empty = every identifier (dev only).
  MASTER_OTP_CODE: optional(z.string().regex(/^\d{6}$/, 'must be 6 digits')),
  MASTER_OTP_IDENTIFIERS: z.string().default(''),
  EMAIL_PROVIDER: z.enum(['console', 'ses', 'sendgrid']).default('console'),
  STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
  LOCAL_STORAGE_DIR: z.string().default('./.storage'),
  PUSH_PROVIDER: z.enum(['console', 'fcm']).default('console'),
  MODERATION_PROVIDER: z.enum(['manual', 'rekognition']).default('manual'),
  // manual = staff review queue. A vendor (liveness / face match) needs an adapter (D-03).
  VERIFICATION_PROVIDER: z.enum(['manual', 'vendor']).default('manual'),
  // Purchase validation (FR-MON-02). dev = signed test tokens, refused in production; stores = Google Play + App Store.
  BILLING_PROVIDER: z.enum(['dev', 'stores']).default('dev'),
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

  // Named grievance contact shown in the app (FR-ACC-05; India IT Rules 2021 rule 3(2)). Required in production.
  GRIEVANCE_OFFICER_NAME: z.string().default('Grievance Officer'),
  GRIEVANCE_OFFICER_EMAIL: optional(z.string().email()),

  // Invite links shared by members: `${INVITE_LINK_BASE}/<code>`. Unset = members share the code only.
  INVITE_LINK_BASE: optional(z.string().url()),

  TERMS_VERSION: z.string().default('2026-11-v1'),
  PRIVACY_VERSION: z.string().default('2026-11-v1'),
  MIN_APP_VERSION: z.string().default('0.1.0'),
});

const parsed = schema
  .superRefine((e, ctx) => {
    if (e.SHUTDOWN_DRAIN_MS >= e.SHUTDOWN_TIMEOUT_MS) {
      ctx.addIssue({ code: 'custom', path: ['SHUTDOWN_DRAIN_MS'], message: 'must be shorter than SHUTDOWN_TIMEOUT_MS' });
    }
    if (e.PUSH_PROVIDER === 'fcm' && !e.FCM_SERVICE_ACCOUNT_FILE) {
      ctx.addIssue({ code: 'custom', path: ['FCM_SERVICE_ACCOUNT_FILE'], message: 'required when PUSH_PROVIDER=fcm' });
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
  .safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';

const proxy = env.TRUST_PROXY;
export const trustProxy = proxy === 'true' ? true : proxy === 'false' ? false : /^\d+$/.test(proxy) ? Number(proxy) : proxy;

// Dev-only adapters must never run in production (SRS §16: no simulated controls in production).
if (isProd) {
  const devOnly = [
    ['OTP_PROVIDER', 'console'],
    ['EMAIL_PROVIDER', 'console'],
    ['STORAGE_PROVIDER', 'local'],
    ['PUSH_PROVIDER', 'console'],
    ['BILLING_PROVIDER', 'dev'],
  ].filter(([k, v]) => env[k] === v);
  if (devOnly.length) {
    console.error(`Refusing to start: dev-only providers configured in production: ${devOnly.map(([k]) => k).join(', ')}`);
    process.exit(1);
  }
}
