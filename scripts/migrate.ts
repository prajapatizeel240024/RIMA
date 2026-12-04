import { applySchema, db, pool } from "../src/server/db";

// Brings a database that already has tables up to date: db/schema.sql creates what is missing and leaves
// what is there, so this is safe to run on the shops' live database before every new version.
await applySchema(db);
console.log("The database is up to date.");
await pool.end();
