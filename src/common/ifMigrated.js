import { logger } from './logger.js';

const warned = new Set();

/**
 * Runs a query on one of the tables added after launch. If the API is deployed before its migration, the
 * table is missing: the features members already use must keep working, so that counts as "no data" and is
 * logged once. Not for use inside a transaction (a failed query ends it).
 */
export async function ifMigrated(query, fallback) {
  try {
    return await query();
  } catch (err) {
    if (err.code !== 'P2021') throw err;
    const table = err.meta?.table ?? 'unknown';
    if (!warned.has(table)) {
      warned.add(table);
      logger.error({ table }, 'table missing: run the database migrations (npm run db:deploy)');
    }
    return fallback;
  }
}
