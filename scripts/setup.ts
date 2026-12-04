import fs from "node:fs";
import path from "node:path";
import { count, max, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { now } from "../src/server/clock";
import { recordStoreRoot } from "../src/server/config";
import { toTimestamp } from "../src/server/dates";
import { db, migrationsFolder, pool } from "../src/server/db";
import { rentals } from "../src/server/schema";

const TABLES = ["rentals", "staff", "customers", "tools", "shops"];
const seed = fs.readFileSync(path.join(import.meta.dirname, "..", "db", "seed.sql"), "utf8");

// The record files belong to the database they were written for: every version number comes from a counter
// in it. Rebuilding the database from nothing starts the numbering again, so the old files go with the old
// database, or the writer would refuse the first new version of each actor as a file that already exists and
// holds something else. Only users/ and agents/ are removed; about.yaml stays. Production never runs setup.
for (const folder of ["users", "agents"]) fs.rmSync(path.join(recordStoreRoot, folder), { recursive: true, force: true });

await db.execute(sql`drop schema if exists drizzle cascade`);
await db.execute(sql`drop schema public cascade`);
await db.execute(sql`create schema public`);
await migrate(db, { migrationsFolder });

const weeks = await db.transaction(async (tx) => {
  await tx.execute(sql.raw(seed));
  for (const table of TABLES) {
    await tx.execute(sql.raw(`select setval(pg_get_serial_sequence('${table}', 'id'), (select max(id) from ${table}))`));
  }
  const { rows } = await tx.execute<{ weeks: number }>(
    sql`select floor(extract(epoch from (${toTimestamp(now())}::timestamp - max(checked_out_at))) / 604800)::int as weeks
        from rentals`,
  );
  const shift = sql`make_interval(weeks => ${rows[0].weeks})`;
  await tx.update(rentals).set({
    checkedOutAt: sql`${rentals.checkedOutAt} + ${shift}`,
    dueAt: sql`${rentals.dueAt} + ${shift}`,
    checkedInAt: sql`${rentals.checkedInAt} + ${shift}`,
  });
  return rows[0].weeks;
});

const [loaded] = await db.select({ rentals: count(), newest: max(rentals.checkedOutAt) }).from(rentals);
console.log(
  `Loaded ${loaded.rentals} rentals and moved the dates ${weeks} ${weeks === 1 ? "week" : "weeks"} forward. Newest check-out: ${toTimestamp(loaded.newest!)}.`,
);
await pool.end();
