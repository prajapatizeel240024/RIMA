import { addDays, max } from "date-fns";
import { and, eq, gte, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { app } from "../src/server/app";
import { askAssistant, assistantMetrics, recordOutcome } from "../src/server/assistant";
import { toDateValue } from "../src/server/dates";
import { db, pool } from "../src/server/db";
import type { Env } from "../src/server/http";
import { extensionProblem, findRental, listExtensions, listOutRentals } from "../src/server/rentals";
import { assistantRuns, rentalExtensions, rentals } from "../src/server/schema";
import { findStaff } from "../src/server/shops";
import { forgetRecordsSince } from "./records-helpers";
import { ScriptedChatModel } from "./scripted-model";

// These tests need the development database (docker compose up -d, npm run setup). Without it they are
// skipped, so `npm test` still passes on a machine with no Postgres.
const databaseReachable = await pool.query("select 1").then(
  () => true,
  () => false,
);

// The first allowed day for an extension of a rental, counted from its due date or today.
function firstAllowedDay(dueAt: Date, now: Date): string {
  for (let ahead = 1; ahead <= 3; ahead++) {
    const candidate = toDateValue(addDays(max([dueAt, now]), ahead));
    if (extensionProblem(candidate, dueAt, now) === null) return candidate;
  }
  throw new Error("No allowed day within three days.");
}

describe.skipIf(!databaseReachable)("the assistant against the database", () => {
  const now = new Date();
  const startedAt = new Date(now.getTime() - 1000);
  const server = new Hono<Env>()
    .use(async (c, next) => {
      c.set("now", now);
      await next();
    })
    .route("/app", app);
  const json = (body: unknown, cookie: string) =>
    ({ method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }) as const;

  afterAll(async () => {
    await db.delete(assistantRuns).where(gte(assistantRuns.askedAt, startedAt));
    await forgetRecordsSince(startedAt);
    await pool.end();
  });

  test("the agent reads the shop's rentals through its tools and the run is recorded", async () => {
    const priya = (await findStaff(db, 3))!;
    const overdue = (await listOutRentals(db, priya.shopId)).filter((rental) => rental.dueAt < now);
    const model = new ScriptedChatModel([
      { tools: [{ name: "list_rentals_out", args: { only: "overdue" } }] },
      { text: `${overdue.length} rentals are overdue.` },
    ]);

    const answer = await askAssistant(db, priya, "Which rentals are overdue?", now, { model });

    expect(answer.reply).toBe(`${overdue.length} rentals are overdue.`);
    expect(answer.proposal).toBeNull();
    // The tool's answer went back to the model, and it holds only this shop's overdue rentals.
    const toolResult = model.seen[1].at(-1)!.text;
    const listed = JSON.parse(toolResult) as Array<{ rental_id: number; status: string }>;
    expect(listed.map((row) => row.rental_id).sort()).toEqual(overdue.map((rental) => rental.id).sort());
    expect(listed.every((row) => row.status === "overdue")).toBe(true);

    const [run] = await db.select().from(assistantRuns).where(eq(assistantRuns.id, answer.runId));
    expect(run).toMatchObject({
      staffId: 3,
      shopId: priya.shopId,
      model: "scripted",
      outcome: "answered",
      toolCalls: ["list_rentals_out"],
      proposalRentalId: null,
      inputTokens: 200,
      outputTokens: 40,
    });
    expect(run.durationMs).toBeGreaterThanOrEqual(0);
    // The source of the reply is kept: the prompt the model saw and each tool call with what it returned.
    expect(run.prompt).toContain(priya.name);
    expect(run.steps).toEqual([{ tool: "list_rentals_out", input: { only: "overdue" }, output: toolResult }]);

    // The run page shows it to anyone at the same shop, and to nobody at another shop.
    const page = await server.request(`/app/assistant/runs/${answer.runId}`, { headers: { cookie: "staff_id=1" } });
    expect(page.status).toBe(200);
    const shown = (await page.json()) as { staffName: string; steps: unknown[]; golden: { kind: string; staff_id: number } };
    expect(shown.staffName).toBe(priya.name);
    expect(shown.steps).toHaveLength(1);
    expect(shown.golden).toMatchObject({ kind: "overdue_summary", staff_id: 3 });
    const elsewhere = await server.request(`/app/assistant/runs/${answer.runId}`, { headers: { cookie: "staff_id=6" } });
    expect(elsewhere.status).toBe(404);
  });

  test("a drafted extension writes nothing; confirming it goes through the extend route and is recorded", async () => {
    const priya = (await findStaff(db, 3))!;
    const [rental] = (await listOutRentals(db, priya.shopId)).filter((candidate) => candidate.extensionCount === 0);
    const newDueDate = firstAllowedDay(rental.dueAt, now);
    const model = new ScriptedChatModel([
      { tools: [{ name: "find_rentals", args: { query: rental.customerName.split(" ")[0] } }] },
      { tools: [{ name: "propose_extension", args: { rental_id: rental.id, new_due_date: newDueDate, reason: "Job ran long" } }] },
      { text: `Drafted: ${rental.toolName} for ${rental.customerName} to ${newDueDate}. Confirm to apply.` },
    ]);

    const answer = await askAssistant(db, priya, `Extend the ${rental.toolName} for ${rental.customerName}`, now, { model });

    expect(answer.proposal).toEqual({
      rentalId: rental.id,
      toolName: rental.toolName,
      customerName: rental.customerName,
      currentDueAt: expect.any(String),
      newDueDate,
      reason: "Job ran long",
    });
    // Nothing changed yet.
    expect((await findRental(db, rental.id))!.dueAt).toEqual(rental.dueAt);
    expect(await listExtensions(db, [rental.id])).toEqual([]);
    const [drafted] = await db.select().from(assistantRuns).where(eq(assistantRuns.id, answer.runId));
    expect(drafted).toMatchObject({ outcome: "proposed", proposalRentalId: rental.id, toolCalls: ["find_rentals", "propose_extension"] });
    // A draft becomes an "extend" golden case naming the customer, the tool and the day count.
    const page = await server.request(`/app/assistant/runs/${answer.runId}`, { headers: { cookie: `staff_id=${priya.id}` } });
    const { golden } = (await page.json()) as { golden: Record<string, unknown> };
    expect(golden).toMatchObject({ kind: "extend", staff_id: priya.id, customer: rental.customerName.split(" ")[0], tool: rental.toolName });
    expect(golden.days_after).toBeGreaterThanOrEqual(1);

    try {
      // The staff member confirms: the same route and rules as the Extend form.
      const cookie = `staff_id=${priya.id}`;
      const extended = await server.request(`/app/rentals/${rental.id}/extend`, json({ dueDate: newDueDate, reason: "Job ran long" }, cookie));
      expect(extended.status).toBe(200);
      const extensions = await listExtensions(db, [rental.id]);
      expect(extensions).toHaveLength(1);
      expect(extensions[0]).toMatchObject({ extendedBy: priya.id, extendedByName: priya.name, reason: "Job ran long" });

      const outcome = await server.request(`/app/assistant/runs/${answer.runId}/outcome`, json({ outcome: "confirmed" }, cookie));
      expect(outcome.status).toBe(200);
      const [confirmed] = await db.select().from(assistantRuns).where(eq(assistantRuns.id, answer.runId));
      expect(confirmed.outcome).toBe("confirmed");
      expect(confirmed.outcomeAt).toEqual(now);

      // Another staff member cannot decide this run.
      const other = await server.request(`/app/assistant/runs/${answer.runId}/outcome`, json({ outcome: "dismissed" }, "staff_id=6"));
      expect(other.status).toBe(404);

      const metrics = await assistantMetrics(db, priya.shopId, now);
      expect(metrics.totals.questions).toBeGreaterThanOrEqual(2);
      expect(metrics.totals.confirmed).toBeGreaterThanOrEqual(1);
      expect(metrics.toolUse.propose_extension).toBeGreaterThanOrEqual(1);
      expect(metrics.recent[0]).toMatchObject({ outcome: "confirmed", staffName: priya.name });
    } finally {
      // Put the seed rental back the way it was.
      await db.delete(rentalExtensions).where(and(eq(rentalExtensions.rentalId, rental.id), gte(rentalExtensions.extendedAt, startedAt)));
      await db.update(rentals).set({ dueAt: rental.dueAt }).where(eq(rentals.id, rental.id));
    }
  });

  test("the agent cannot draft for another shop, and a dismissed draft is recorded", async () => {
    const priya = (await findStaff(db, 3))!;
    const elsewhere = await db
      .select({ id: rentals.id })
      .from(rentals)
      .where(and(eq(rentals.shopId, 2), inArray(rentals.id, (await listOutRentals(db, 2)).map((rental) => rental.id))))
      .limit(1);
    const model = new ScriptedChatModel([
      { tools: [{ name: "propose_extension", args: { rental_id: elsewhere[0].id, new_due_date: toDateValue(addDays(now, 10)) } }] },
      { text: "That rental is at another shop, so I cannot draft it." },
    ]);

    const answer = await askAssistant(db, priya, "Extend rental at Northside", now, { model });

    expect(answer.proposal).toBeNull();
    expect(model.seen[1].at(-1)!.text).toContain("another shop");
    // A run with no draft cannot be confirmed or dismissed; the call is accepted and nothing changes.
    await recordOutcome(db, priya, answer.runId, "dismissed", now);
    const [run] = await db.select().from(assistantRuns).where(eq(assistantRuns.id, answer.runId));
    expect(run.outcome).toBe("answered");
  });

  test("the assistant routes refuse a visitor without a session", async () => {
    const response = await server.request("/app/assistant/metrics");
    expect(response.status).toBe(401);
  });
});

beforeAll(() => {
  if (!databaseReachable) console.warn("Skipping the assistant integration tests: Postgres is not running on port 54329.");
});
