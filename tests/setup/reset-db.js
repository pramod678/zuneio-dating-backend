/**
 * Prepares the TEST database before the suite: applies pending migrations, empties every
 * table and re-seeds reference data. Refuses to run against anything but zuneio_test.
 */
import { execSync } from 'node:child_process';
import { Redis } from 'ioredis';
import { PrismaClient } from '@prisma/client';

const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid');
if (process.env.NODE_ENV !== 'test' || url.pathname !== '/zuneio_test') {
  console.error('Refusing to reset: tests must run with NODE_ENV=test against the zuneio_test database (.env.test)');
  process.exit(1);
}

// The local Redis may be shared with other projects, so only ever clear a database index that is
// empty or was claimed earlier by this suite (marker key). Checked before touching Postgres.
const REDIS_MARKER = 'zuneio:test-suite-db';
const redis = new Redis(process.env.REDIS_URL);
const [redisKeys, claimed] = await Promise.all([redis.dbsize(), redis.exists(REDIS_MARKER)]);
if (redisKeys > 0 && !claimed) {
  const { host, pathname } = new URL(process.env.REDIS_URL);
  console.error(`Refusing to reset: Redis ${host}${pathname} holds ${redisKeys} keys from something else. Point REDIS_URL in .env.test at an unused database index.`);
  redis.disconnect();
  process.exit(1);
}

execSync('npx prisma migrate deploy', { stdio: 'inherit', env: process.env });

const prisma = new PrismaClient();
const tables = await prisma.$queryRaw`
  SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'tbl\\_%'`;
if (tables.length) {
  const list = tables.map((t) => `"public"."${t.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}
// The whole suite signs in from one IP; lift only the per-IP caps (DB settings).
await prisma.tbl_app_setting.createMany({
  data: [
    { setting_key: 'otp.per_ip_per_hour', value: 100000 },
    { setting_key: 'admin.login_per_ip_per_15min', value: 100000 },
  ],
});
await prisma.$disconnect();

execSync('node prisma/seed.js', { stdio: 'inherit', env: { ...process.env, SEED_SUPERADMIN_EMAIL: '', SEED_SUPERADMIN_PASSWORD: '' } });

await redis.flushdb();
await redis.set(REDIS_MARKER, '1');
redis.disconnect();
