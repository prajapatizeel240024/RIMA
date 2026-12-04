import path from "node:path";
import { type NodePgQueryResultHKT, drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "drizzle-orm/pg-core";
import pg from "pg";
import { databaseUrl } from "./config";

export const pool = new pg.Pool({ connectionString: databaseUrl });

export const db = drizzle({ client: pool });

export type Db = PgDatabase<NodePgQueryResultHKT>;

export const migrationsFolder = path.join(import.meta.dirname, "..", "..", "db", "migrations");
