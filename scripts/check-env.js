#!/usr/bin/env node
/**
 * Checks an env file the way the API checks its environment at startup, without starting anything:
 *
 *   npm run env:check                      # .env (the only settings file)
 *
 * Runs src/config/env.js and the provider checks in a clean child process that sees only that file,
 * then adds production readiness warnings. Prints variable names and problems, never values.
 * Exit code 0 = the API would start with this file.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.resolve(process.cwd(), process.argv[2] ?? '.env');
if (!existsSync(file)) {
  console.error(`No such file: ${file}`);
  process.exit(2);
}

const child = `
const { env, isProd, turnUrls, callsRelayOnly } = await import('./src/config/env.js');
await import('./src/providers/index.js');
const warn = [];
const local = (u) => /localhost|127\\.0\\.0\\.1/.test(u ?? '');
if (isProd) {
  if (local(env.PUBLIC_BASE_URL)) warn.push('PUBLIC_BASE_URL points at localhost');
  if (env.CORS_ORIGINS.split(',').some(local)) warn.push('CORS_ORIGINS includes localhost');
  if (!turnUrls.length && callsRelayOnly) warn.push('TURN_URLS is empty: voice and video calls stay off (production calls are relay-only)');
  if (!env.METRICS_TOKEN) warn.push('METRICS_TOKEN is empty: /metrics is off');
  if (env.ERROR_REPORTER === 'log') warn.push('ERROR_REPORTER=log: errors only reach the server log');
  if (env.BILLING_PROVIDER === 'none' && !env.RAZORPAY_ENABLED) warn.push('no billing: BILLING_PROVIDER=none and RAZORPAY_ENABLED=false, so nothing can be bought');
  if (!env.ADMIN_MFA_ENABLED) warn.push('ADMIN_MFA_ENABLED=false: staff sign in to the admin console with a password alone');
  if (env.PUSH_PROVIDER === 'fcm') warn.push('FCM_SERVICE_ACCOUNT_FILE must exist on the server at the configured path');
}
if (env.MASTER_OTP_CODE) warn.push('MASTER_OTP_CODE is set' + (env.MASTER_OTP_IDENTIFIERS.trim() ? ' (limited to MASTER_OTP_IDENTIFIERS)' : ' for every number'));
if (!env.GIPHY_API_KEY) warn.push('GIPHY_API_KEY is empty: chat offers the built-in animated emoji instead of GIPHY');
console.log('OK: the API would start with this file (NODE_ENV=' + env.NODE_ENV + ')');
for (const w of warn) console.log('  warning: ' + w);
process.exit(0);
`;

// Only PATH and HOME from the shell, so variables exported in this terminal can't hide gaps in the file.
const r = spawnSync(process.execPath, [`--env-file=${file}`, '--input-type=module', '-e', child], {
  cwd: root,
  env: { PATH: process.env.PATH, HOME: process.env.HOME },
  encoding: 'utf8',
});
process.stdout.write(r.stdout ?? '');
process.stderr.write(r.stderr ?? '');
if (r.status !== 0) console.error(`\n${path.basename(file)}: the API would refuse to start. Fix the variables listed above.`);
process.exit(r.status ?? 1);
