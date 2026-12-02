import type { Db } from "./db";
import { tools } from "./schema";

export function listTools(db: Db) {
  return db
    .select({ id: tools.id, name: tools.name, category: tools.category, dailyRateCents: tools.dailyRateCents })
    .from(tools)
    .orderBy(tools.category, tools.name);
}

export type Tool = Awaited<ReturnType<typeof listTools>>[number];
