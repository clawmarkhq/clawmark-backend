/**
 * A throwaway Postgres database for one test file.
 *
 * Connects to TEST_DATABASE_ADMIN_URL (default: the local development
 * Postgres from scripts/dev-db.sh), creates a uniquely named database, and
 * hands back its URL. Returns null if no server is reachable, so callers can
 * skip instead of fail.
 *
 * Set process.env.DATABASE_URL to the returned URL BEFORE importing anything
 * from src/, because src/db.ts reads it when it is first imported.
 */
import pg from "pg";

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://clawmark@localhost:54330/postgres";

export interface TestDatabase {
  url: string;
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase | null> {
  const admin = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 2_000 });
  try {
    await admin.connect();
  } catch {
    return null;
  }
  const name = `clawmark_test_${process.pid}_${Date.now()}`;
  await admin.query(`create database ${name}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    async drop() {
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`drop database if exists ${name} with (force)`);
      await c.end();
    },
  };
}

export const SKIP_REASON = "no Postgres reachable; set TEST_DATABASE_ADMIN_URL or run scripts/dev-db.sh";
