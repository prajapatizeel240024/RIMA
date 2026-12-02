import { desc, eq, sql } from "drizzle-orm";
import type { Db } from "./db";
import { shops, staff } from "./schema";

function selectStaff(db: Db) {
  return db
    .select({ id: staff.id, name: staff.name, role: staff.role, shopId: staff.shopId, shopName: shops.name })
    .from(staff)
    .innerJoin(shops, eq(shops.id, staff.shopId));
}

export type Staff = Awaited<ReturnType<typeof selectStaff>>[number];

export function listShops(db: Db) {
  return db
    .select({
      id: shops.id,
      name: shops.name,
      opensAt: sql<string>`to_char(${shops.opensAt}, 'HH24:MI')`,
      closesAt: sql<string>`to_char(${shops.closesAt}, 'HH24:MI')`,
    })
    .from(shops)
    .orderBy(shops.id);
}

export type Shop = Awaited<ReturnType<typeof listShops>>[number];

export function listStaff(db: Db): Promise<Staff[]> {
  return selectStaff(db).orderBy(desc(staff.role), staff.name);
}

export async function findStaff(db: Db, id: number): Promise<Staff | null> {
  const [found] = await selectStaff(db).where(eq(staff.id, id));
  return found ?? null;
}
