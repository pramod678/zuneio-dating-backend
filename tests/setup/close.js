import { after } from 'node:test';
import { prisma } from '../../src/common/prisma.js';
import { redis } from '../../src/common/redis.js';

/** Import this in a test whose modules use the database or Redis: an open connection keeps the test process alive. */
after(async () => {
  await prisma.$disconnect();
  redis.disconnect();
});

export { prisma, redis };
