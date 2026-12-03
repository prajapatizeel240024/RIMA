// The golden-set eval for the follow-up agent. Each case puts the agent in front of a kind of customer,
// chosen from the live seed data at run time, and checks the email it drafts against the facts it was given:
// every tool named, the amounts and day counts right, dates written out, plain text, short, civil, and the
// tools called in the right order. The drafts are deleted afterwards so the eval leaves no queue behind.
//
//   npm run eval:followups                 run every case with the real model and print the scores
//   npm run eval:followups -- repeat       run only the cases whose id contains "repeat"
//   npm run eval:followups -- --resolve    only pick the customers and print the facts, no model calls
//   npm run eval:followups -- --from-skips print the drafts staff skipped, with their reasons, as new cases
//
// With LangSmith keys in .env the cases become a dataset there and the run becomes an experiment.
import fs from "node:fs";
import path from "node:path";
import { subDays } from "date-fns";
import { and, desc, eq, inArray } from "drizzle-orm";
import { Client } from "langsmith";
import { evaluate } from "langsmith/evaluation";
import { type FollowUpExpectation, type FollowUpScores, checkFollowUp } from "../eval/followup-checks";
import { now } from "../src/server/clock";
import { assistantEnabled, assistantModel, langsmithEnabled } from "../src/server/config";
import { toDateValue } from "../src/server/dates";
import { db, pool } from "../src/server/db";
import { experimentName, recordExperiment } from "../src/server/evals";
import { draftFollowUpFor, followUpFacts } from "../src/server/followups";
import { daysLate } from "../src/server/fees";
import { listOutRentals } from "../src/server/rentals";
import { customers, followUps } from "../src/server/schema";

interface GoldenCase {
  id: string;
  kind: "one_tool" | "several_tools" | "longest_overdue" | "repeat" | "from_skip";
  shop_id: number;
  customer_id?: number;
  note?: string;
}

interface Resolved {
  customerId: number;
  customerName: string;
  expectation: FollowUpExpectation;
  // A follow-up sent before the case runs, so the agent sees a customer who did not respond.
  fixture?: { draftedAt: Date };
}

const DATASET = "rental-desk-followup-golden";
// The ways a repeat reminder says it is one. Widened from real drafts: the first run said "we haven't heard
// back since our email on Sunday", which is right and matched none of the first list.
const REPEAT_WORDS = [
  "earlier",
  "previous",
  "already",
  "last time",
  "again",
  "reminder",
  "wrote to you",
  "reached out",
  "heard back",
  "our email",
  "our last email",
  "following up",
  "follow up",
  "follow-up",
  "sent you",
  "emailed",
  "we wrote",
];

const file = path.join(import.meta.dirname, "..", "eval", "followup-golden.json");
const resolveOnly = process.argv.includes("--resolve");
const fromSkips = process.argv.includes("--from-skips");
const filter = process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "";
const cases = (JSON.parse(fs.readFileSync(file, "utf8")) as GoldenCase[]).filter((c) => c.id.includes(filter));

async function resolve(c: GoldenCase, today: Date): Promise<Resolved | { skip: string }> {
  const overdue = (await listOutRentals(db, c.shop_id)).filter((rental) => rental.dueAt < today);
  const byCustomer = new Map<number, typeof overdue>();
  for (const rental of overdue) byCustomer.set(rental.customerId, [...(byCustomer.get(rental.customerId) ?? []), rental]);
  if (byCustomer.size === 0) return { skip: `nothing is overdue at shop ${c.shop_id}` };
  const sorted = [...byCustomer.entries()].sort((a, b) => a[1][0].customerName.localeCompare(b[1][0].customerName));

  let customerId: number | undefined;
  switch (c.kind) {
    case "one_tool":
      customerId = sorted.find(([, rentals]) => rentals.length === 1)?.[0];
      break;
    case "several_tools":
      customerId = sorted.find(([, rentals]) => rentals.length >= 2)?.[0];
      break;
    case "longest_overdue":
      customerId = overdue.reduce((worst, rental) => (daysLate(rental.dueAt, today) > daysLate(worst.dueAt, today) ? rental : worst)).customerId;
      break;
    case "repeat":
      customerId = sorted.at(-1)?.[0];
      break;
    case "from_skip":
      customerId = c.customer_id;
      if (customerId !== undefined && !byCustomer.has(customerId)) return { skip: `customer ${customerId} has nothing overdue at shop ${c.shop_id} today` };
      break;
  }
  if (customerId === undefined) return { skip: `no customer fits "${c.kind}" at shop ${c.shop_id} today` };
  const facts = await followUpFacts(db, c.shop_id, customerId, today);
  return {
    customerId,
    customerName: byCustomer.get(customerId)![0].customerName,
    expectation: { facts, mentionsAny: c.kind === "repeat" ? REPEAT_WORDS : undefined },
    fixture: c.kind === "repeat" ? { draftedAt: subDays(today, 4) } : undefined,
  };
}

interface Row {
  id: string;
  kind: GoldenCase["kind"];
  skipped?: string;
  customer?: string;
  subject?: string;
  body?: string;
  scores?: FollowUpScores;
  traceId?: string | null;
}

const rows: Row[] = [];
const created: number[] = [];
const startedAt = now();

async function runCase(c: GoldenCase) {
  const today = now();
  const resolved = await resolve(c, today);
  if ("skip" in resolved) {
    rows.push({ id: c.id, kind: c.kind, skipped: resolved.skip });
    return { skipped: resolved.skip };
  }
  if (resolved.fixture) {
    const [fixture] = await db
      .insert(followUps)
      .values({
        shopId: c.shop_id,
        customerId: resolved.customerId,
        rentalIds: [],
        draftedAt: resolved.fixture.draftedAt,
        model: "eval-fixture",
        subject: "Your overdue tools",
        body: "(an earlier reminder, placed by the eval)",
        prompt: "",
        steps: [],
        durationMs: 0,
        status: "sent",
        sentVia: "log",
      })
      .returning({ id: followUps.id });
    created.push(fixture.id);
  }
  const followUpId = await draftFollowUpFor(db, c.shop_id, resolved.customerId, today);
  if (followUpId === null) {
    rows.push({ id: c.id, kind: c.kind, customer: resolved.customerName, skipped: "nothing to draft" });
    return { skipped: "nothing to draft" };
  }
  created.push(followUpId);
  const [run] = await db.select().from(followUps).where(eq(followUps.id, followUpId));
  const draft = { subject: run.subject, body: run.body, toolsCalled: run.steps.map((step) => step.tool), drafted: run.status === "drafted" };
  const scores = checkFollowUp(draft, resolved.expectation);
  rows.push({ id: c.id, kind: c.kind, customer: resolved.customerName, subject: run.subject, body: run.body, scores, traceId: run.traceId });
  return { customer: resolved.customerName, subject: run.subject, body: run.body, facts: resolved.expectation.facts, scores };
}

function printReport() {
  console.log("");
  const scored = rows.filter((row) => row.scores);
  for (const row of rows) {
    if (row.skipped) {
      console.log(`  skip  ${row.id}: ${row.skipped}`);
      continue;
    }
    const s = row.scores!;
    const failing = Object.entries(s)
      .filter(([key, value]) => key !== "pass" && value === 0)
      .map(([key]) => key);
    console.log(`  ${s.pass ? "pass" : "FAIL"}  ${row.id}  (${row.customer})${failing.length ? `  failing: ${failing.join(", ")}` : ""}`);
    console.log(`        Subject: ${row.subject}`);
    console.log(`        ${row.body!.replace(/\s+/g, " ").slice(0, 200)}`);
    if (row.traceId) console.log(`        trace ${row.traceId}`);
  }
  const passed = scored.filter((row) => row.scores!.pass).length;
  console.log("");
  console.log(`${passed} of ${scored.length} cases passed, ${rows.length - scored.length} skipped. Model: ${assistantModel}.`);
}

async function cleanUp() {
  if (created.length > 0) await db.delete(followUps).where(inArray(followUps.id, created));
}

// Keep the run in the app's own eval_runs table, so the Golden set page shows it with or without LangSmith.
// The drafts themselves are deleted by cleanUp, so the email is kept here in full.
async function keep(experiment: string) {
  await recordExperiment(
    db,
    { agent: "followup", experiment, model: assistantModel, ranAt: startedAt },
    rows.map((row) => ({
      caseId: row.id,
      kind: row.kind,
      input: row.customer ?? "",
      output: row.subject === undefined ? null : `Subject: ${row.subject}\n\n${row.body}`,
      skipped: row.skipped,
      scores: row.scores,
      traceId: row.traceId,
    })),
  );
  console.log(`Experiment "${experiment}" is on the Golden set page in the app.`);
}

if (fromSkips) {
  const skipped = await db
    .select({ id: followUps.id, shopId: followUps.shopId, customerId: followUps.customerId, customerName: customers.name, reason: followUps.skipReason, decidedAt: followUps.decidedAt, subject: followUps.subject })
    .from(followUps)
    .innerJoin(customers, eq(customers.id, followUps.customerId))
    .where(and(eq(followUps.status, "skipped")))
    .orderBy(desc(followUps.decidedAt))
    .limit(20);
  if (skipped.length === 0) console.log("No skipped follow-ups yet.");
  for (const row of skipped) {
    console.log(`\n  follow-up ${row.id}, ${row.customerName}, skipped ${row.decidedAt ? toDateValue(row.decidedAt) : ""}: ${row.reason ?? "(no reason given)"}`);
    console.log(`  "${row.subject}"`);
    console.log(
      `  ${JSON.stringify({ id: `skip-${row.id}`, kind: "from_skip", shop_id: row.shopId, customer_id: row.customerId, note: row.reason ?? "" })}`,
    );
  }
  console.log("\nAdd a case to eval/followup-golden.json, and add the check the skip reason calls for to eval/followup-checks.ts if none covers it.");
  await pool.end();
  process.exit(0);
}

if (resolveOnly) {
  const today = now();
  for (const c of cases) {
    const resolved = await resolve(c, today);
    if ("skip" in resolved) console.log(`  skip  ${c.id}: ${resolved.skip}`);
    else {
      console.log(`  ${c.id}: ${resolved.customerName}${resolved.fixture ? " (with an earlier reminder placed 4 days ago)" : ""}`);
      for (const fact of resolved.expectation.facts) console.log(`        ${fact.toolName}, due ${fact.dueDay}, ${fact.daysLate} days late, ${fact.lateSoFar}`);
    }
  }
  await pool.end();
  process.exit(0);
}
if (!assistantEnabled) {
  console.error("ANTHROPIC_API_KEY is not set; the eval needs the real model. See .env.example.");
  process.exit(1);
}
if (cases.length === 0) {
  console.error(`No golden cases match "${filter}".`);
  process.exit(1);
}
console.log(`Running ${cases.length} follow-up cases against ${assistantModel}${langsmithEnabled ? ` and recording the experiment in LangSmith dataset "${DATASET}"` : ""}.`);

try {
  if (langsmithEnabled) {
    const client = new Client();
    if (!(await client.hasDataset({ datasetName: DATASET }))) {
      await client.createDataset(DATASET, { description: "Golden cases for the Rental Desk follow-up agent, resolved against the seed data at run time." });
      await client.createExamples(
        cases.map((c) => ({ dataset_name: DATASET, inputs: { case_id: c.id, shop_id: c.shop_id }, metadata: { kind: c.kind, note: c.note ?? "" } })),
      );
    }
    const byId = new Map(cases.map((c) => [c.id, c]));
    const results = await evaluate(
      async (inputs: { case_id: string }) => {
        const c = byId.get(inputs.case_id);
        if (!c) return { skipped: "not in this run" };
        return runCase(c);
      },
      {
        data: DATASET,
        evaluators: [
          ({ outputs }: { outputs?: Record<string, unknown> }) => ({
            results: Object.entries((outputs?.scores as FollowUpScores | undefined) ?? {}).map(([key, value]) => ({ key, score: value })),
          }),
        ],
        experimentPrefix: `followup-${assistantModel}`,
        metadata: { model: assistantModel },
        maxConcurrency: 2,
      },
    );
    printReport();
    console.log(`Experiment "${results.experimentName}" is in LangSmith under dataset "${DATASET}".`);
    await keep(results.experimentName);
  } else {
    for (const c of cases) await runCase(c);
    printReport();
    await keep(experimentName(`followup-${assistantModel}`));
  }
} finally {
  await cleanUp();
  await pool.end();
}
