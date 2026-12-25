import { readFileSync } from 'node:fs';
import pg from 'pg';
import Redis from 'ioredis';
import { config } from './config.js';

pg.types.setTypeParser(1700, parseFloat); // numeric -> number (money fits in a double here)

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 20,
  ssl: config.pgSsl ? { rejectUnauthorized: false } : undefined,
});

const redisOpts = { maxRetriesPerRequest: null }; // required by BullMQ
export const redis = new Redis(config.redisUrl, redisOpts);
export const newRedis = () => new Redis(config.redisUrl, redisOpts);

export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate() {
  await pool.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
}
