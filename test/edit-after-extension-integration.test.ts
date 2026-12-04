import { addDays, max } from "date-fns";
import { and, eq, gte } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { toDateValue } from "../src/server/dates";
import { db, pool } from "../src/server/db";
import { type Rental, RentalError, editRental, extendRental, extensionProblem, findRental, listOutRentals } from "../src/server/rentals";
import { rentalExtensions, rentals } from "../src/server/schema";
import { type Staff, findStaff } from "../src/server/shops";
import { forgetRecordsSince } from "./records-helpers";

// Needs the development database (docker compose up -d, npm run setup); skipped without it.
const databaseReachable = await pool.query("select 1").then(
  () => true,
  () => false,
);

function firstAllowedDay(dueAt: Date, now: Date): string {
  for (let ahead = 1; ahead <= 3; ahead++) {
    const candidate = toDateValue(addDays(max([dueAt, now]), ahead));
    if (extensionProblem(candidate, dueAt, now) === null) return candidate;
  }
  throw new Error("No allowed day within three days.");
}

describe.skipIf(!databaseReachable)("editing after an extension", () => {
  const now = new Date();
  const startedAt = new Date(now.getTime() - 1000);
  let me: Staff;
  let rental: Rental;

  beforeAll(async () => {
    me = (await findStaff(db, 3))!;
    // A rental still out and not yet overdue, so the ordinary edit rule would have allowed an earlier date.
    const out = await listOutRentals(db, me.shopId);
    rental = out.find((candidate) => candidate.dueAt > now) ?? out[0];
  });

  afterAll(async () => {
    await db.delete(rentalExtensions).where(and(eq(rentalExtensions.rentalId, rental.id), gte(rentalExtensions.extendedAt, startedAt)));
    await db.update(rentals).set({ dueAt: rental.dueAt, poNumber: rental.poNumber, note: rental.note }).where(eq(rentals.id, rental.id));
    await forgetRecordsSince(startedAt);
    await pool.end();
  });

  test("the due date can be kept, the other fields edited, but the date cannot be moved either way", async () => {
    const extendedTo = firstAllowedDay(rental.dueAt, now);
    await extendRental(db, me, rental.id, { dueDate: extendedTo, reason: "test" }, now);
    const extended = (await findRental(db, rental.id))!;
    expect(toDateValue(extended.dueAt)).toBe(extendedTo);

    // Keeping the date: the kiosk's whole-form save, and a staff member editing the note.
    await editRental(db, me, rental.id, { dueDate: extendedTo, poNumber: rental.poNumber, note: "edited after extension" });
    expect((await findRental(db, rental.id))!.note).toBe("edited after extension");

    // Moving it back inside the original week, which the plain edit rule would accept, is refused.
    const back = toDateValue(addDays(rental.checkedOutAt, 1));
    await expect(editRental(db, me, rental.id, { dueDate: back, poNumber: null, note: null })).rejects.toMatchObject({
      code: "invalid_due_date",
      message: expect.stringMatching(/extending it again/),
    } satisfies Partial<RentalError>);
    // And so is moving it a day later than the extension did.
    const later = toDateValue(addDays(extended.dueAt, 1));
    await expect(editRental(db, me, rental.id, { dueDate: later, poNumber: null, note: null })).rejects.toMatchObject({ code: "invalid_due_date" });

    // The due date is still the one the extension set, and the history still has one row that agrees with it.
    const after = (await findRental(db, rental.id))!;
    expect(toDateValue(after.dueAt)).toBe(extendedTo);
    const history = await db.select().from(rentalExtensions).where(and(eq(rentalExtensions.rentalId, rental.id), gte(rentalExtensions.extendedAt, startedAt)));
    expect(history).toHaveLength(1);
    expect(toDateValue(history[0].newDueAt)).toBe(extendedTo);
  });
});
