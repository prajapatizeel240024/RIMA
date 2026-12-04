import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db, migrationsFolder, pool } from "../src/server/db";

await migrate(db, { migrationsFolder });
console.log("The database is up to date.");
await pool.end();
