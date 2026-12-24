import postgres from "postgres";

export const LANES = 6;

/** Fresh copy of the migrated test database for every lane (see harness.ts). */
export default async function setup() {
  const url = process.env.SYNC_TEST_DATABASE_URL;
  if (!url || !process.env.SYNC_TEST_REDIS_URL) return;
  const base = new URL(url).pathname.slice(1);
  if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname) || !base.includes("synctest")) {
    throw new Error('Sync tests only run on localhost, on a database named "…synctest…"');
  }
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const sql = postgres(admin.href, { max: 1, onnotice: () => {} });
  for (let lane = 1; lane <= LANES; lane++) {
    await sql.unsafe(`drop database if exists "${base}_${lane}" with (force)`);
    await sql.unsafe(`create database "${base}_${lane}" template "${base}"`);
  }
  await sql.end();
}
