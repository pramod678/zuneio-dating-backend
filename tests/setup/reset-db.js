/**
 * Empties the test database, applies every migration and loads the reference data (npm test runs it first).
 * It only ever touches a database on this machine whose name contains "test": anything else stops it.
 */
import { execFileSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

function refuse(why) {
  console.error(`Refusing to reset the database: ${why}.\nTests need their own local database; see .env.test.example.`);
  process.exit(1);
}

if (process.env.NODE_ENV !== 'test') refuse('NODE_ENV is not "test"');
let db;
let redis;
try {
  db = new URL(process.env.DATABASE_URL);
  redis = new URL(process.env.REDIS_URL);
} catch {
  refuse('DATABASE_URL or REDIS_URL is missing or not a URL');
}
if (!LOCAL.has(db.hostname)) refuse('DATABASE_URL is not on this machine');
if (!/test/i.test(db.pathname)) refuse('the database name does not contain "test"');
if (!LOCAL.has(redis.hostname)) refuse('REDIS_URL is not on this machine');

const prisma = new PrismaClient();
await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS public CASCADE');
await prisma.$executeRawUnsafe('CREATE SCHEMA public');
await prisma.$disconnect();

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'], env: process.env });
run('node_modules/.bin/prisma', ['migrate', 'deploy']);
run(process.execPath, ['prisma/seed.js']);
