import { addDays, max } from "date-fns";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { askAssistant, assistantMetrics, assistantRun, recordOutcome } from "./assistant";
import { assistantEnabled } from "./config";
import { type CustomerRental, findCustomer, listCustomerRentals, searchCustomers } from "./customers";
import { toDateValue, toTimestamp } from "./dates";
import { db } from "./db";
import { experimentGrid, listExperiments } from "./evals";
import { daysLate } from "./fees";
import { decideFollowUp, draftFollowUps, followUpMetrics, listFollowUps } from "./followups";
import { type Env, ID, errorBody, onError, validate } from "./http";
import {
  MAX_RENTAL_DAYS,
  type Rental,
  RentalError,
  type RentalExtension,
  checkIn,
  checkOut,
  defaultDueDate,
  editRental,
  extendRental,
  findRental,
  lastExtensionDate,
  listExtensions,
  listOutRentals,
  rentalStatus,
} from "./rentals";
import { checkRecords } from "./records";
import { lateFeesByShopAndMonth } from "./reports";
import { findStaff, listShops, listStaff } from "./shops";
import { listTools } from "./tools";

async function sessionStaff(cookie: string | undefined) {
  return cookie && /^\d{1,9}$/.test(cookie) ? findStaff(db, Number(cookie)) : null;
}

const requireSession = createMiddleware<Env>(async (c, next) => {
  const staff = await sessionStaff(getCookie(c, "staff_id"));
  if (!staff) return c.json(errorBody("unauthorized", "Choose a staff member first."), 401);
  c.set("staff", staff);
  await next();
});

function rentalView(rental: Rental, now: Date) {
  return {
    ...rental,
    checkedOutAt: toTimestamp(rental.checkedOutAt),
    dueAt: toTimestamp(rental.dueAt),
    checkedInAt: rental.checkedInAt && toTimestamp(rental.checkedInAt),
    status: rentalStatus(rental, now),
    daysLate: daysLate(rental.dueAt, rental.checkedInAt ?? now),
  };
}

function customerRentalView(rental: CustomerRental) {
  return {
    ...rental,
    checkedOutAt: toTimestamp(rental.checkedOutAt),
    dueAt: toTimestamp(rental.dueAt),
    checkedInAt: rental.checkedInAt && toTimestamp(rental.checkedInAt),
  };
}

function extensionView(extension: RentalExtension) {
  return {
    ...extension,
    extendedAt: toTimestamp(extension.extendedAt),
    previousDueAt: toTimestamp(extension.previousDueAt),
    newDueAt: toTimestamp(extension.newDueAt),
  };
}

// The rental page: the rental, its extensions, and the days an extension may move the due date to.
async function rentalPage(rentalId: number, now: Date) {
  const rental = await findRental(db, rentalId);
  if (!rental) throw new RentalError("not_found", "No such rental.");
  const extensions = await listExtensions(db, [rentalId]);
  return {
    rental: rentalView(rental, now),
    extensions: extensions.map(extensionView),
    defaultExtensionDate: toDateValue(defaultDueDate(max([rental.dueAt, now]))),
    firstExtensionDate: toDateValue(addDays(rental.dueAt, 1)),
    lastExtensionDate: toDateValue(lastExtensionDate(rental.dueAt, now)),
  };
}

async function findKnownCustomer(customerId: number) {
  const customer = await findCustomer(db, customerId);
  if (!customer) throw new RentalError("not_found", "No such customer.");
  return customer;
}

export type RentalView = ReturnType<typeof rentalView>;
export type RentalExtensionView = ReturnType<typeof extensionView>;
export type RentalPage = Awaited<ReturnType<typeof rentalPage>>;
export type CustomerRentalView = ReturnType<typeof customerRentalView>;

const sessionBody = z.object({ staffId: z.number().int() });

const checkOutBody = z.object({
  customerId: z.number().int(),
  toolId: z.number().int(),
  dueDate: z.string(),
  poNumber: z.string(),
  note: z.string(),
});

const editBody = z.object({ dueDate: z.string(), poNumber: z.string(), note: z.string() });

const extendBody = z.object({ dueDate: z.string(), reason: z.string() });

const assistantBody = z.object({ message: z.string().trim().min(1).max(1000) });

const outcomeBody = z.object({ outcome: z.enum(["confirmed", "dismissed"]) });

const decisionBody = z.object({
  decision: z.enum(["approved", "skipped"]),
  subject: z.string().max(200).optional(),
  body: z.string().max(4000).optional(),
  reason: z.string().max(500).optional(),
});

export const app = new Hono<Env>()
  .onError(onError)
  .get("/staff", async (c) => {
    return c.json({ shops: await listShops(db), staff: await listStaff(db) });
  })
  .get("/session", async (c) => {
    return c.json({ staff: await sessionStaff(getCookie(c, "staff_id")) });
  })
  .post("/session", validate("json", sessionBody), async (c) => {
    const staff = await findStaff(db, c.req.valid("json").staffId);
    if (!staff) return c.json(errorBody("not_found", "No such staff member."), 404);
    setCookie(c, "staff_id", String(staff.id), { path: "/", httpOnly: true, sameSite: "Lax" });
    return c.json({ staff });
  })
  .use(requireSession)
  .get("/shop", async (c) => {
    const rentals = await listOutRentals(db, c.get("staff").shopId);
    return c.json({ rentals: rentals.map((rental) => rentalView(rental, c.get("now"))) });
  })
  .get("/customers", async (c) => {
    const name = (c.req.query("name") ?? "").trim();
    return c.json({ customers: name === "" ? [] : await searchCustomers(db, name) });
  })
  .get(`/customers/:id${ID}`, async (c) => {
    const customer = await findKnownCustomer(Number(c.req.param("id")));
    const rentals = await listCustomerRentals(db, customer.id);
    return c.json({ customer, rentals: rentals.map(customerRentalView) });
  })
  .get(`/customers/:id${ID}/check-out`, async (c) => {
    const today = c.get("now");
    return c.json({
      customer: await findKnownCustomer(Number(c.req.param("id"))),
      tools: await listTools(db),
      defaultDueDate: toDateValue(defaultDueDate(today)),
      firstDueDate: toDateValue(addDays(today, 1)),
      lastDueDate: toDateValue(addDays(today, MAX_RENTAL_DAYS)),
    });
  })
  .post("/rentals", validate("json", checkOutBody), async (c) => {
    const staff = c.get("staff");
    const id = await checkOut(db, staff, { shopId: staff.shopId, ...c.req.valid("json") }, c.get("now"));
    return c.json({ id }, 201);
  })
  .get(`/rentals/:id${ID}`, async (c) => {
    return c.json(await rentalPage(Number(c.req.param("id")), c.get("now")));
  })
  .put(`/rentals/:id${ID}`, validate("json", editBody), async (c) => {
    const rentalId = Number(c.req.param("id"));
    await editRental(db, c.get("staff"), rentalId, c.req.valid("json"));
    return c.json(await rentalPage(rentalId, c.get("now")));
  })
  .post(`/rentals/:id${ID}/extend`, validate("json", extendBody), async (c) => {
    const rentalId = Number(c.req.param("id"));
    await extendRental(db, c.get("staff"), rentalId, c.req.valid("json"), c.get("now"));
    return c.json(await rentalPage(rentalId, c.get("now")));
  })
  .post(`/rentals/:id${ID}/check-in`, async (c) => {
    const rentalId = Number(c.req.param("id"));
    await checkIn(db, c.get("staff"), rentalId, c.get("now"));
    return c.json(await rentalPage(rentalId, c.get("now")));
  })
  .get("/assistant", (c) => c.json({ enabled: assistantEnabled }))
  .post("/assistant", validate("json", assistantBody), async (c) => {
    if (!assistantEnabled) {
      return c.json(errorBody("assistant_off", "The assistant is not set up on this server. Add ANTHROPIC_API_KEY to .env."), 503);
    }
    return c.json(await askAssistant(db, c.get("staff"), c.req.valid("json").message, c.get("now")));
  })
  .post(`/assistant/runs/:id${ID}/outcome`, validate("json", outcomeBody), async (c) => {
    await recordOutcome(db, c.get("staff"), Number(c.req.param("id")), c.req.valid("json").outcome, c.get("now"));
    return c.json({ ok: true });
  })
  .get("/assistant/metrics", async (c) => {
    const { shopId } = c.get("staff");
    return c.json({ ...(await assistantMetrics(db, shopId, c.get("now"))), followUps: await followUpMetrics(db, shopId, c.get("now")) });
  })
  // The golden-set results: every eval run both runners recorded, and one run as a grid.
  .get("/assistant/evals", async (c) => c.json({ experiments: await listExperiments(db) }))
  .get("/assistant/evals/:agent/:experiment", async (c) => {
    const agent = c.req.param("agent");
    if (agent !== "assistant" && agent !== "followup") return c.json(errorBody("not_found", "No such agent."), 404);
    const grid = await experimentGrid(db, agent, c.req.param("experiment"));
    if (!grid) return c.json(errorBody("not_found", "No such experiment."), 404);
    return c.json(grid);
  })
  .get("/follow-ups", async (c) => {
    return c.json(await listFollowUps(db, c.get("staff").shopId, c.get("now")));
  })
  .post("/follow-ups/draft", async (c) => {
    if (!assistantEnabled) {
      return c.json(errorBody("assistant_off", "The follow-up agent is not set up on this server. Add ANTHROPIC_API_KEY to .env."), 503);
    }
    return c.json(await draftFollowUps(db, c.get("now"), { shopId: c.get("staff").shopId }));
  })
  .post(`/follow-ups/:id${ID}/decision`, validate("json", decisionBody), async (c) => {
    await decideFollowUp(db, c.get("staff"), Number(c.req.param("id")), c.req.valid("json"), c.get("now"));
    return c.json({ ok: true });
  })
  .get(`/assistant/runs/:id${ID}`, async (c) => {
    return c.json(await assistantRun(db, c.get("staff").shopId, Number(c.req.param("id"))));
  })
  // The record check: every actor's versions written, nothing owed, every file as recorded.
  .get("/records", async (c) => c.json(await checkRecords(db)))
  .get("/reports/late-fees", async (c) => {
    return c.json({ shops: await listShops(db), rows: await lateFeesByShopAndMonth(db) });
  })
  .all("*", (c) => c.json(errorBody("not_found", "There is nothing at this address."), 404));
