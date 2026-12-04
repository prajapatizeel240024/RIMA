import { addDays } from "date-fns";
import { and, eq, gte } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { app } from "../src/server/app";
import { db, pool } from "../src/server/db";
import { decideFollowUp, draftFollowUps, followUpMetrics, listFollowUps } from "../src/server/followups";
import type { Env } from "../src/server/http";
import { listOutRentals } from "../src/server/rentals";
import { followUps } from "../src/server/schema";
import { type Staff, listStaff } from "../src/server/shops";
import { forgetRecordsSince } from "./records-helpers";
import { ScriptedChatModel } from "./scripted-model";

// These tests need the development database (docker compose up -d, npm run setup). Without it they are
// skipped, so `npm test` still passes on a machine with no Postgres. They share the table with whatever
// real follow-ups exist, so they only ever read, decide or delete the rows they drafted themselves.
const databaseReachable = await pool.query("select 1").then(
  () => true,
  () => false,
);

describe.skipIf(!databaseReachable)("the follow-up agent against the database", () => {
  const now = new Date();
  const startedAt = new Date(now.getTime() - 1000);
  let me: Staff;
  let elsewhere: Staff;
  let drafted: string[] = [];
  const server = new Hono<Env>()
    .use(async (c, next) => {
      c.set("now", now);
      await next();
    })
    .route("/app", app);
  const json = (body: unknown, cookie: string) =>
    ({ method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }) as const;

  // One scripted turn sequence per customer: look at the history, then draft.
  function scriptFor(customers: number) {
    const turns = [];
    for (let i = 0; i < customers; i++) {
      turns.push(
        { tools: [{ name: "customer_history", args: {} }, { name: "previous_follow_ups", args: {} }] },
        { tools: [{ name: "draft_email", args: { subject: `Overdue tools, draft ${i + 1}`, body: `Hello,\n\nplease bring the tools back.\n\nThe shop` } }] },
        { text: "Drafted." },
      );
    }
    return new ScriptedChatModel(turns);
  }

  const mine = () =>
    db
      .select()
      .from(followUps)
      .where(and(eq(followUps.model, "scripted"), gte(followUps.draftedAt, startedAt)))
      .orderBy(followUps.id);

  beforeAll(async () => {
    const staff = await listStaff(db);
    // Use the shop with the most customers overdue, so there is something to draft for.
    let best = { shopId: 0, due: 0 };
    for (const shopId of new Set(staff.map((member) => member.shopId))) {
      const due = new Set((await listOutRentals(db, shopId)).filter((rental) => rental.dueAt < now).map((rental) => rental.customerId)).size;
      if (due > best.due) best = { shopId, due };
    }
    me = staff.find((member) => member.shopId === best.shopId)!;
    elsewhere = staff.find((member) => member.shopId !== best.shopId)!;
  });

  afterAll(async () => {
    await db.delete(followUps).where(and(eq(followUps.model, "scripted"), gte(followUps.draftedAt, startedAt)));
    await forgetRecordsSince(startedAt);
    await pool.end();
  });

  test("it drafts one email per customer with overdue tools, and nothing is sent", async () => {
    const overdue = (await listOutRentals(db, me.shopId)).filter((rental) => rental.dueAt < now);
    const customersDue = new Set(overdue.map((rental) => rental.customerId));
    expect(customersDue.size).toBeGreaterThan(0);

    const report = await draftFollowUps(db, now, { shopId: me.shopId, model: scriptFor(customersDue.size) });

    // Every overdue customer was either drafted for or left alone for a stated reason.
    expect(report.failed).toEqual([]);
    expect(report.drafted.length + report.waiting.length).toBe(customersDue.size);
    drafted = report.drafted.map((row) => row.customer);
    const rows = await mine();
    expect(rows).toHaveLength(report.drafted.length);
    for (const row of rows) {
      expect(row).toMatchObject({ shopId: me.shopId, status: "drafted", decidedBy: null, sentVia: null });
      expect(row.subject).toMatch(/^Overdue tools/);
      // Every rental in the draft is one of this customer's overdue rentals, and all of them are in it.
      const theirs = overdue.filter((rental) => rental.customerId === row.customerId).map((rental) => rental.id);
      expect([...row.rentalIds].sort()).toEqual([...theirs].sort());
      expect(row.steps.map((step) => step.tool)).toEqual(["customer_history", "previous_follow_ups", "draft_email"]);
      expect(row.prompt).toContain(me.shopName);
    }

    // Running it again drafts nothing: every customer has a draft waiting or was written to recently.
    const again = await draftFollowUps(db, now, { shopId: me.shopId, model: scriptFor(0) });
    expect(again.drafted).toEqual([]);
    expect(again.waiting).toHaveLength(customersDue.size);
    for (const customer of drafted) expect(again.waiting.find((row) => row.customer === customer)?.why).toContain("already waiting");
  });

  test("approving sends and records who; skipping only records; another shop cannot decide", async () => {
    const [first, second] = await mine();
    if (!first) return; // every customer at this shop already had a real draft waiting
    const page = await listFollowUps(db, me.shopId, now);
    expect(page.canSend).toBe(false);
    const shown = page.pending.find((row) => row.id === first.id)!;
    expect(shown.rentals.length).toBeGreaterThan(0);

    // Another shop's staff member gets a 404, as if the draft did not exist.
    const other = await server.request(`/app/follow-ups/${first.id}/decision`, json({ decision: "approved" }, `staff_id=${elsewhere.id}`));
    expect(other.status).toBe(404);

    // Approving with an edit: what is sent is what is recorded. Without a provider it goes to the log.
    const decision = first.toEmail ? "approved" : "skipped";
    const approved = await server.request(
      `/app/follow-ups/${first.id}/decision`,
      json({ decision, subject: "Your overdue tools", body: first.body }, `staff_id=${me.id}`),
    );
    expect(approved.status).toBe(200);
    const [done] = await db.select().from(followUps).where(eq(followUps.id, first.id));
    if (decision === "approved") {
      expect(done).toMatchObject({ status: "sent", sentVia: "log", decidedBy: me.id, subject: "Your overdue tools" });
    } else {
      expect(done).toMatchObject({ status: "skipped", decidedBy: me.id, sentVia: null });
    }
    expect(done.decidedAt).toEqual(now);

    // Deciding twice is refused.
    const twice = await server.request(`/app/follow-ups/${first.id}/decision`, json({ decision: "skipped" }, `staff_id=${me.id}`));
    expect(twice.status).toBe(409);

    if (second) {
      await decideFollowUp(db, me, second.id, { decision: "skipped", reason: "  They called this morning.  " }, now);
      const [skipped] = await db.select().from(followUps).where(eq(followUps.id, second.id));
      expect(skipped).toMatchObject({ status: "skipped", decidedBy: me.id, sentVia: null, skipReason: "They called this morning." });
      const page = await listFollowUps(db, me.shopId, now);
      expect(page.recent.find((row) => row.id === second.id)?.skipReason).toBe("They called this morning.");
    }

    const after = await listFollowUps(db, me.shopId, now);
    expect(after.pending.map((row) => row.id)).not.toContain(first.id);
    expect(after.recent.map((row) => row.id)).toContain(first.id);

    const metrics = await followUpMetrics(db, me.shopId, now);
    expect(metrics.sent + metrics.skipped).toBeGreaterThanOrEqual(1);
  });

  test("a customer written to within the follow-up window is left alone until it passes", async () => {
    // Decide every draft this test made, so only the window rule remains for those customers.
    for (const row of await mine()) {
      if (row.status === "drafted") await decideFollowUp(db, me, row.id, { decision: "skipped" }, now);
    }
    if (drafted.length === 0) return;

    const report = await draftFollowUps(db, now, { shopId: me.shopId, model: scriptFor(0) });
    expect(report.drafted).toEqual([]);
    for (const customer of drafted) expect(report.waiting.find((row) => row.customer === customer)?.why).toContain("within the last");

    // Four days on, the window has passed and the same customers are due again.
    const later = addDays(now, 4);
    const customersLater = new Set((await listOutRentals(db, me.shopId)).filter((rental) => rental.dueAt < later).map((rental) => rental.customerId)).size;
    const reportLater = await draftFollowUps(db, later, { shopId: me.shopId, model: scriptFor(customersLater) });
    for (const customer of drafted) expect(reportLater.drafted.map((row) => row.customer)).toContain(customer);
  });

  test("the follow-up routes refuse a visitor without a session", async () => {
    const response = await server.request("/app/follow-ups");
    expect(response.status).toBe(401);
  });
});

beforeAll(() => {
  if (!databaseReachable) console.warn("Skipping the follow-up integration tests: Postgres is not running on port 54329.");
});
