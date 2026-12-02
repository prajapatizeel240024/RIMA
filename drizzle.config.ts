import { defineConfig } from "drizzle-kit";
import { databaseUrl } from "./src/server/config";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/server/schema.ts",
  out: "./db/migrations",
  dbCredentials: { url: databaseUrl },
});
