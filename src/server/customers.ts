import { desc, eq, ilike } from "drizzle-orm";
import type { Db } from "./db";
import { customers, rentals, shops, tools } from "./schema";

export type Customer = typeof customers.$inferSelect;

export function searchCustomers(db: Db, name: string): Promise<Customer[]> {
  return db
    .select()
    .from(customers)
    .where(ilike(customers.name, `%${name.replace(/[%_\\]/g, "\\$&")}%`))
    .orderBy(customers.name, customers.id)
    .limit(50);
}

export async function findCustomer(db: Db, id: number): Promise<Customer | null> {
  const [found] = await db.select().from(customers).where(eq(customers.id, id));
  return found ?? null;
}

export function listCustomerRentals(db: Db, customerId: number) {
  return db
    .select({
      id: rentals.id,
      shopName: shops.name,
      toolName: tools.name,
      checkedOutAt: rentals.checkedOutAt,
      dueAt: rentals.dueAt,
      checkedInAt: rentals.checkedInAt,
      lateFeeCents: rentals.lateFeeCents,
    })
    .from(rentals)
    .innerJoin(shops, eq(shops.id, rentals.shopId))
    .innerJoin(tools, eq(tools.id, rentals.toolId))
    .where(eq(rentals.customerId, customerId))
    .orderBy(desc(rentals.checkedOutAt), desc(rentals.id));
}

export type CustomerRental = Awaited<ReturnType<typeof listCustomerRentals>>[number];
