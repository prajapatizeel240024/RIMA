import { addDays, differenceInCalendarDays, isSameDay, isSunday, max } from "date-fns";
import { and, count, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { parseDate } from "./dates";
import type { Db } from "./db";
import { lateFeeCents } from "./fees";
import { kickRecordWriter, oweVersion } from "./records";
import { customers, rentalExtensions, rentals, shops, staff as staffTable, tools } from "./schema";
import type { Staff } from "./shops";

export const MAX_RENTAL_DAYS = 7;
// One extension pushes the due date out by at most this many days. Extend again if the customer needs longer.
export const MAX_EXTENSION_DAYS = 7;
export const PAGE_SIZE = 50;

export type RentalStatus = "out" | "overdue" | "returned";

export type RentalErrorCode =
  | "not_found"
  | "wrong_shop"
  | "already_returned"
  | "invalid_due_date"
  | "unknown_customer"
  | "unknown_tool"
  | "already_decided"
  | "no_email"
  | "send_failed";

export class RentalError extends Error {
  constructor(
    readonly code: RentalErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const staffOut = alias(staffTable, "staff_out");
const staffIn = alias(staffTable, "staff_in");

function selectRentals(db: Db) {
  return db
    .select({
      id: rentals.id,
      shopId: rentals.shopId,
      shopName: shops.name,
      customerId: rentals.customerId,
      customerName: customers.name,
      toolId: rentals.toolId,
      toolName: tools.name,
      dailyRateCents: tools.dailyRateCents,
      checkedOutAt: rentals.checkedOutAt,
      checkedOutBy: rentals.checkedOutBy,
      checkedOutByName: staffOut.name,
      dueAt: rentals.dueAt,
      checkedInAt: rentals.checkedInAt,
      checkedInBy: rentals.checkedInBy,
      checkedInByName: staffIn.name,
      lateFeeCents: rentals.lateFeeCents,
      poNumber: rentals.poNumber,
      note: rentals.note,
      extensionCount: sql<number>`(select count(*)::int from ${rentalExtensions} where ${rentalExtensions.rentalId} = ${rentals.id})`,
    })
    .from(rentals)
    .innerJoin(shops, eq(shops.id, rentals.shopId))
    .innerJoin(customers, eq(customers.id, rentals.customerId))
    .innerJoin(tools, eq(tools.id, rentals.toolId))
    .innerJoin(staffOut, eq(staffOut.id, rentals.checkedOutBy))
    .leftJoin(staffIn, eq(staffIn.id, rentals.checkedInBy));
}

export type Rental = Awaited<ReturnType<typeof selectRentals>>[number];

export function rentalStatus(rental: Pick<Rental, "dueAt" | "checkedInAt">, now: Date): RentalStatus {
  if (rental.checkedInAt) return "returned";
  return rental.dueAt < now ? "overdue" : "out";
}

export function listOutRentals(db: Db, shopId: number): Promise<Rental[]> {
  return selectRentals(db)
    .where(and(eq(rentals.shopId, shopId), isNull(rentals.checkedInAt)))
    .orderBy(rentals.dueAt, rentals.id);
}

export interface RentalFilter {
  shopId?: number;
  status?: RentalStatus;
  page: number;
}

export async function listRentals(
  db: Db,
  filter: RentalFilter,
  now: Date,
): Promise<{ rentals: Rental[]; total: number }> {
  const conditions = [];
  if (filter.shopId !== undefined) conditions.push(eq(rentals.shopId, filter.shopId));
  if (filter.status === "returned") {
    conditions.push(isNotNull(rentals.checkedInAt));
  } else if (filter.status) {
    conditions.push(isNull(rentals.checkedInAt));
    conditions.push(filter.status === "overdue" ? lt(rentals.dueAt, now) : gte(rentals.dueAt, now));
  }
  const where = and(...conditions);

  const [{ total }] = await db.select({ total: count() }).from(rentals).where(where);
  const page = await selectRentals(db)
    .where(where)
    .orderBy(rentals.dueAt, rentals.id)
    .limit(PAGE_SIZE)
    .offset((filter.page - 1) * PAGE_SIZE);
  return { rentals: page, total };
}

export async function findRental(db: Db, id: number): Promise<Rental | null> {
  const [found] = await selectRentals(db).where(eq(rentals.id, id));
  return found ?? null;
}

export function defaultDueDate(today: Date): Date {
  const next = addDays(today, 1);
  return isSunday(next) ? addDays(next, 1) : next;
}

// The due date rule for checking out and for editing. An edit passes the rental's current due date too: a rental
// that has been extended is due later than the week a rental normally lasts, and saving the edit form must not
// reject the due date it already has. Once a rental has been extended, its due date changes only by extending
// again: an edit that moved it would contradict the last extension row and leave no record of who moved it.
export function dueDateProblem(dueDate: string, checkedOutAt: Date, currentDueAt?: Date, extended = false): string | null {
  const date = parseDate(dueDate);
  if (!date) return "Choose a due date.";
  if (currentDueAt && isSameDay(date, currentDueAt)) return null;
  if (extended) return "This rental has been extended, so its due date now changes only by extending it again.";
  const days = differenceInCalendarDays(date, checkedOutAt);
  if (days < 1 || days > MAX_RENTAL_DAYS) {
    const rule = `A rental lasts 1 to ${MAX_RENTAL_DAYS} days from the day it is checked out.`;
    return currentDueAt ? `${rule} To keep a tool out longer, extend the rental.` : rule;
  }
  if (isSunday(date)) return "The shops are closed on Sunday. Choose another due date.";
  return null;
}

// The last day an extension made today may move the due date to. Extending is allowed past the due date, since
// that is when customers call, so the week is counted from today when the rental is already overdue.
export function lastExtensionDate(currentDueAt: Date, today: Date): Date {
  return addDays(max([currentDueAt, today]), MAX_EXTENSION_DAYS);
}

// The due date rule for extending: later than the current due date, at most lastExtensionDate, on a day the shop
// is open.
export function extensionProblem(newDueDate: string, currentDueAt: Date, today: Date): string | null {
  const date = parseDate(newDueDate);
  if (!date) return "Choose a new due date.";
  if (differenceInCalendarDays(date, currentDueAt) < 1) return "The new due date must be after the current due date.";
  if (differenceInCalendarDays(date, lastExtensionDate(currentDueAt, today)) > 0) {
    return `An extension adds at most ${MAX_EXTENSION_DAYS} days. Extend the rental again if the customer needs longer.`;
  }
  if (isSunday(date)) return "The shops are closed on Sunday. Choose another due date.";
  return null;
}

function closingTimeOn(dueDate: string, shopId: number) {
  return sql<Date>`${dueDate}::date + (select ${shops.closesAt} from ${shops} where ${shops.id} = ${shopId})`;
}

function cleanText(value: string | null | undefined): string | null {
  const text = (value ?? "").trim();
  return text === "" ? null : text;
}

export interface CheckOut {
  shopId: number;
  customerId: number;
  toolId: number;
  dueDate: string;
  poNumber?: string | null;
  note?: string | null;
}

export async function checkOut(db: Db, staff: Staff, rental: CheckOut, at: Date): Promise<number> {
  if (rental.shopId !== staff.shopId) {
    throw new RentalError("wrong_shop", "Staff can only check out tools at their own shop.");
  }
  if ((await db.$count(customers, eq(customers.id, rental.customerId))) === 0) {
    throw new RentalError("unknown_customer", "No such customer.");
  }
  if ((await db.$count(tools, eq(tools.id, rental.toolId))) === 0) {
    throw new RentalError("unknown_tool", "No such tool.");
  }
  const problem = dueDateProblem(rental.dueDate, at);
  if (problem) throw new RentalError("invalid_due_date", problem);

  const [created] = await db
    .insert(rentals)
    .values({
      shopId: rental.shopId,
      customerId: rental.customerId,
      toolId: rental.toolId,
      checkedOutAt: at,
      checkedOutBy: staff.id,
      dueAt: closingTimeOn(rental.dueDate, rental.shopId),
      poNumber: cleanText(rental.poNumber),
      note: cleanText(rental.note),
    })
    .returning({ id: rentals.id });
  return created.id;
}

async function findOutRental(db: Db, staff: Staff, rentalId: number): Promise<Rental> {
  const rental = await findRental(db, rentalId);
  if (!rental) throw new RentalError("not_found", "No such rental.");
  if (rental.shopId !== staff.shopId) {
    throw new RentalError("wrong_shop", "Staff can only check in or edit rentals at their own shop.");
  }
  if (rental.checkedInAt) throw alreadyReturned();
  return rental;
}

function alreadyReturned(): RentalError {
  return new RentalError("already_returned", "This rental has already been checked in.");
}

export interface RentalEdit {
  dueDate: string;
  poNumber: string | null;
  note: string | null;
}

export async function editRental(db: Db, staff: Staff, rentalId: number, edit: RentalEdit): Promise<void> {
  const rental = await findOutRental(db, staff, rentalId);
  const extended = (await db.$count(rentalExtensions, eq(rentalExtensions.rentalId, rentalId))) > 0;
  const problem = dueDateProblem(edit.dueDate, rental.checkedOutAt, rental.dueAt, extended);
  if (problem) throw new RentalError("invalid_due_date", problem);

  const updated = await db
    .update(rentals)
    .set({
      dueAt: closingTimeOn(edit.dueDate, rental.shopId),
      poNumber: cleanText(edit.poNumber),
      note: cleanText(edit.note),
    })
    .where(and(eq(rentals.id, rentalId), isNull(rentals.checkedInAt)))
    .returning({ id: rentals.id });
  if (updated.length !== 1) throw alreadyReturned();
}

export async function checkIn(db: Db, staff: Staff, rentalId: number, at: Date): Promise<number> {
  const rental = await findOutRental(db, staff, rentalId);
  const fee = lateFeeCents(rental.dueAt, at, rental.dailyRateCents);
  const updated = await db
    .update(rentals)
    .set({ checkedInAt: at, checkedInBy: staff.id, lateFeeCents: fee })
    .where(and(eq(rentals.id, rentalId), isNull(rentals.checkedInAt)))
    .returning({ id: rentals.id });
  if (updated.length !== 1) throw alreadyReturned();
  return fee;
}

export interface Extension {
  dueDate: string;
  reason?: string | null;
}

// Pushes the due date of a rental that is still out to a later day and records who did it and when. Returns
// false, and records nothing, when the rental is already due on that day: the kiosks send a request again when
// they get no answer within 5 seconds, and a repeat must not record a second extension.
export async function extendRental(
  db: Db,
  staff: Staff,
  rentalId: number,
  extension: Extension,
  at: Date,
): Promise<boolean> {
  const date = parseDate(extension.dueDate);
  const extended = await db.transaction(async (tx) => {
    const [rental] = await tx
      .select({ shopId: rentals.shopId, dueAt: rentals.dueAt, checkedInAt: rentals.checkedInAt })
      .from(rentals)
      .where(eq(rentals.id, rentalId))
      .for("update");
    if (!rental) throw new RentalError("not_found", "No such rental.");
    if (rental.shopId !== staff.shopId) {
      throw new RentalError("wrong_shop", "Staff can only extend rentals at their own shop.");
    }
    if (rental.checkedInAt) throw alreadyReturned();
    if (date && isSameDay(date, rental.dueAt)) return false;
    const problem = extensionProblem(extension.dueDate, rental.dueAt, at);
    if (problem) throw new RentalError("invalid_due_date", problem);

    const [updated] = await tx
      .update(rentals)
      .set({ dueAt: closingTimeOn(extension.dueDate, rental.shopId) })
      .where(eq(rentals.id, rentalId))
      .returning({ dueAt: rentals.dueAt });
    const [recorded] = await tx
      .insert(rentalExtensions)
      .values({
        rentalId,
        extendedAt: at,
        extendedBy: staff.id,
        previousDueAt: rental.dueAt,
        newDueAt: updated.dueAt,
        reason: cleanText(extension.reason),
      })
      .returning({ id: rentalExtensions.id });
    // The person's record gets its next version in the same transaction, under the same lock.
    await oweVersion(tx, { type: "staff", id: staff.id }, "extension", "rental_extensions", recorded.id, at);
    return true;
  });
  if (extended) kickRecordWriter(db);
  return extended;
}

export function listExtensions(db: Db, rentalIds: number[]) {
  return db
    .select({
      id: rentalExtensions.id,
      rentalId: rentalExtensions.rentalId,
      extendedAt: rentalExtensions.extendedAt,
      extendedBy: rentalExtensions.extendedBy,
      extendedByName: staffTable.name,
      previousDueAt: rentalExtensions.previousDueAt,
      newDueAt: rentalExtensions.newDueAt,
      reason: rentalExtensions.reason,
    })
    .from(rentalExtensions)
    .innerJoin(staffTable, eq(staffTable.id, rentalExtensions.extendedBy))
    .where(inArray(rentalExtensions.rentalId, rentalIds))
    .orderBy(rentalExtensions.extendedAt, rentalExtensions.id);
}

export type RentalExtension = Awaited<ReturnType<typeof listExtensions>>[number];

export function findRentals(db: Db, ids: number[]): Promise<Rental[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return selectRentals(db).where(inArray(rentals.id, ids)).orderBy(rentals.dueAt, rentals.id);
}
