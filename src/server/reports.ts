import { and, count, eq, gt, sql } from "drizzle-orm";
import { toTimestamp } from "./dates";
import type { Db } from "./db";
import { customers, rentals, shops } from "./schema";

export function lateFeesByShopAndMonth(db: Db) {
  const month = sql<string>`to_char(${rentals.checkedInAt}, 'YYYY-MM')`;
  return db
    .select({
      month,
      shopName: shops.name,
      count: count(),
      totalCents: sql<number>`sum(${rentals.lateFeeCents})::int`,
    })
    .from(rentals)
    .innerJoin(shops, eq(shops.id, rentals.shopId))
    .where(gt(rentals.lateFeeCents, 0))
    .groupBy(month, shops.id, shops.name)
    .orderBy(month, shops.id);
}

export type LateFeeRow = Awaited<ReturnType<typeof lateFeesByShopAndMonth>>[number];

export async function lateFeeExport(db: Db, month: string): Promise<string> {
  const firstDay = `${month}-01`;
  const rows = await db
    .select({
      rentalId: rentals.id,
      shopName: shops.name,
      customerName: customers.name,
      checkedInAt: rentals.checkedInAt,
      lateFeeCents: rentals.lateFeeCents,
    })
    .from(rentals)
    .innerJoin(shops, eq(shops.id, rentals.shopId))
    .innerJoin(customers, eq(customers.id, rentals.customerId))
    .where(
      and(
        gt(rentals.lateFeeCents, 0),
        sql`${rentals.checkedInAt} >= ${firstDay}::date`,
        sql`${rentals.checkedInAt} < ${firstDay}::date + interval '1 month'`,
      ),
    )
    .orderBy(rentals.checkedInAt, rentals.id);

  const dollars = (cents: number) => (cents / 100).toFixed(2);
  const quote = (value: string) => (/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  const lines = [
    "rental_id,shop,customer,checked_in_at,late_fee",
    ...rows.map((row) =>
      [
        row.rentalId,
        quote(row.shopName),
        quote(row.customerName),
        toTimestamp(row.checkedInAt!),
        dollars(row.lateFeeCents!),
      ].join(","),
    ),
    `TOTAL,,,,${dollars(rows.reduce((total, row) => total + row.lateFeeCents!, 0))}`,
  ];
  return lines.join("\n") + "\n";
}
