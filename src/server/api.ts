import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { searchCustomers } from "./customers";
import { toTimestamp } from "./dates";
import { db } from "./db";
import { type Env, ID, errorBody, onError, validate } from "./http";
import {
  type Rental,
  RentalError,
  type RentalExtension,
  checkIn,
  checkOut,
  editRental,
  extendRental,
  findRental,
  listExtensions,
  listRentals,
  rentalStatus,
} from "./rentals";
import { lateFeeExport } from "./reports";
import { findStaff, listShops } from "./shops";
import { listTools } from "./tools";

const requireStaff = createMiddleware<Env>(async (c, next) => {
  const header = c.req.header("x-staff-id") ?? "";
  const staff = /^\d{1,9}$/.test(header) ? await findStaff(db, Number(header)) : null;
  if (!staff) return c.json(errorBody("unauthorized", "Send a valid X-Staff-Id header."), 401);
  c.set("staff", staff);
  await next();
});

const NOT_AN_OBJECT = "The request body must be a JSON object.";
const ALL_REQUIRED = "due_date, po_number and note are all required.";

function id(key: string) {
  const message = `${key} must be a positive integer.`;
  return z.number(message).int(message).min(1, message).max(999999999, message);
}

function date(key: string) {
  return z.iso.date(`${key} must be a date like 2026-06-01.`);
}

function text(key: string) {
  return z.string(`${key} must be a string or null.`).nullish();
}

function digits(message: string) {
  return z.string(message).regex(/^\d{1,9}$/, message).transform(Number);
}

const checkOutBody = z.object(
  {
    shop_id: id("shop_id"),
    customer_id: id("customer_id"),
    tool_id: id("tool_id"),
    due_date: date("due_date"),
    po_number: text("po_number"),
    note: text("note"),
  },
  NOT_AN_OBJECT,
);

const editBody = z
  .looseObject({}, NOT_AN_OBJECT)
  .refine((body) => "due_date" in body && "po_number" in body && "note" in body, ALL_REQUIRED)
  .pipe(z.object({ due_date: date("due_date"), po_number: text("po_number"), note: text("note") }));

const extendBody = z.object({ due_date: date("due_date"), reason: text("reason") }, NOT_AN_OBJECT);

const PAGE = "page must be a positive integer.";

const rentalsQuery = z.object({
  shop_id: digits("shop_id must be a positive integer.").optional(),
  status: z.enum(["out", "overdue", "returned"], "status must be out, overdue or returned.").optional(),
  page: digits(PAGE)
    .refine((page) => page >= 1 && page <= 100000, PAGE)
    .default(1),
});

const customersQuery = z.object({ q: z.string("q is required.").trim().min(1, "q is required.") });

const exportQuery = z.object({
  month: z.string("month must look like 2026-06.").regex(/^\d{4}-(0[1-9]|1[0-2])$/, "month must look like 2026-06."),
});

function extensionJson(extension: RentalExtension) {
  return {
    id: extension.id,
    extended_at: toTimestamp(extension.extendedAt),
    extended_by: extension.extendedBy,
    previous_due_at: toTimestamp(extension.previousDueAt),
    new_due_at: toTimestamp(extension.newDueAt),
    reason: extension.reason,
  };
}

function rentalJson(rental: Rental, extensions: RentalExtension[], now: Date) {
  return {
    id: rental.id,
    shop_id: rental.shopId,
    customer_id: rental.customerId,
    tool_id: rental.toolId,
    checked_out_at: toTimestamp(rental.checkedOutAt),
    checked_out_by: rental.checkedOutBy,
    due_at: toTimestamp(rental.dueAt),
    checked_in_at: rental.checkedInAt && toTimestamp(rental.checkedInAt),
    checked_in_by: rental.checkedInBy,
    late_fee_cents: rental.lateFeeCents,
    po_number: rental.poNumber,
    note: rental.note,
    status: rentalStatus(rental, now),
    extensions: extensions.map(extensionJson),
  };
}

// The extensions of each rental, in one query for the whole page.
async function rentalsJson(rentals: Rental[], now: Date) {
  const extended = rentals.filter((rental) => rental.extensionCount > 0).map((rental) => rental.id);
  const extensions = extended.length === 0 ? [] : await listExtensions(db, extended);
  return rentals.map((rental) =>
    rentalJson(
      rental,
      extensions.filter((extension) => extension.rentalId === rental.id),
      now,
    ),
  );
}

async function findRentalJson(rentalId: number, now: Date) {
  const rental = await findRental(db, rentalId);
  if (!rental) throw new RentalError("not_found", "No such rental.");
  const [json] = await rentalsJson([rental], now);
  return json;
}

export const api = new Hono<Env>()
  .onError(onError)
  .get("/shops", async (c) => {
    const shops = await listShops(db);
    return c.json({
      shops: shops.map((shop) => ({ id: shop.id, name: shop.name, opens_at: shop.opensAt, closes_at: shop.closesAt })),
    });
  })
  .get("/tools", async (c) => {
    const tools = await listTools(db);
    return c.json({
      tools: tools.map((tool) => ({
        id: tool.id,
        name: tool.name,
        category: tool.category,
        daily_rate_cents: tool.dailyRateCents,
      })),
    });
  })
  .get("/customers", validate("query", customersQuery), async (c) => {
    return c.json({ customers: await searchCustomers(db, c.req.valid("query").q) });
  })
  .get("/rentals", validate("query", rentalsQuery), async (c) => {
    const { shop_id: shopId, status, page } = c.req.valid("query");
    const now = c.get("now");
    const { rentals, total } = await listRentals(db, { shopId, status, page }, now);
    return c.json({ rentals: await rentalsJson(rentals, now), page, total });
  })
  .post("/rentals", requireStaff, validate("json", checkOutBody), async (c) => {
    const body = c.req.valid("json");
    const rentalId = await checkOut(
      db,
      c.get("staff"),
      {
        shopId: body.shop_id,
        customerId: body.customer_id,
        toolId: body.tool_id,
        dueDate: body.due_date,
        poNumber: body.po_number,
        note: body.note,
      },
      c.get("now"),
    );
    return c.json(await findRentalJson(rentalId, c.get("now")), 201);
  })
  .get(`/rentals/:id${ID}`, async (c) => {
    return c.json(await findRentalJson(Number(c.req.param("id")), c.get("now")));
  })
  .put(`/rentals/:id${ID}`, requireStaff, validate("json", editBody), async (c) => {
    const rentalId = Number(c.req.param("id"));
    const body = c.req.valid("json");
    await editRental(db, c.get("staff"), rentalId, {
      dueDate: body.due_date,
      poNumber: body.po_number ?? null,
      note: body.note ?? null,
    });
    return c.json(await findRentalJson(rentalId, c.get("now")));
  })
  .post(`/rentals/:id${ID}/extend`, requireStaff, validate("json", extendBody), async (c) => {
    const rentalId = Number(c.req.param("id"));
    const body = c.req.valid("json");
    await extendRental(db, c.get("staff"), rentalId, { dueDate: body.due_date, reason: body.reason }, c.get("now"));
    return c.json(await findRentalJson(rentalId, c.get("now")));
  })
  .post(`/rentals/:id${ID}/check-in`, requireStaff, async (c) => {
    const rentalId = Number(c.req.param("id"));
    await checkIn(db, c.get("staff"), rentalId, c.get("now"));
    return c.json(await findRentalJson(rentalId, c.get("now")));
  })
  .get("/export/late-fees", validate("query", exportQuery), async (c) => {
    return c.body(await lateFeeExport(db, c.req.valid("query").month), 200, {
      "Content-Type": "text/csv; charset=utf-8",
    });
  })
  .all("*", (c) => c.json(errorBody("not_found", "No such endpoint."), 404));
