import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { type NodePgQueryResultHKT, drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "drizzle-orm/pg-core";
import pg from "pg";
import { databaseUrl } from "./config";

export const pool = new pg.Pool({ connectionString: databaseUrl });

export const db = drizzle({ client: pool });

export type Db = PgDatabase<NodePgQueryResultHKT>;

// The whole schema in one file, safe to run again: see db/schema.sql.
export const schemaFile = path.join(import.meta.dirname, "..", "..", "db", "schema.sql");

export async function applySchema(target: Db): Promise<void> {
  await target.execute(sql.raw(fs.readFileSync(schemaFile, "utf8")));
}
