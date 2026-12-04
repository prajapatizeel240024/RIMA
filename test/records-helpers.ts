import fs from "node:fs/promises";
import path from "node:path";
import { gte, inArray, sql } from "drizzle-orm";
import { recordStoreRoot } from "../src/server/config";
import { db } from "../src/server/db";
import { agents, recordVersions, staff } from "../src/server/schema";

// Forgets the record versions a test owed or wrote, deletes their files, and puts the actors' counters back
// to the versions that remain, so the development database and the test folder are as they were.
export async function forgetRecordsSince(startedAt: Date): Promise<void> {
  const rows = await db
    .delete(recordVersions)
    .where(gte(recordVersions.owedAt, startedAt))
    .returning({ actorType: recordVersions.actorType, actorId: recordVersions.actorId, path: recordVersions.path });
  for (const row of rows) {
    if (row.path) await fs.rm(path.join(recordStoreRoot, row.path), { force: true });
  }
  const people = rows.filter((row) => row.actorType === "staff").map((row) => Number(row.actorId));
  const bots = rows.filter((row) => row.actorType === "agent").map((row) => row.actorId as "desk-assistant" | "follow-up-agent");
  if (people.length > 0) {
    await db
      .update(staff)
      .set({ recordVersion: sql`(select count(*) from ${recordVersions} where actor_type = 'staff' and actor_id = ${staff.id}::text)` })
      .where(inArray(staff.id, people));
  }
  if (bots.length > 0) {
    await db
      .update(agents)
      .set({ recordVersion: sql`(select count(*) from ${recordVersions} where actor_type = 'agent' and actor_id = ${agents.id})` })
      .where(inArray(agents.id, bots));
  }
}
