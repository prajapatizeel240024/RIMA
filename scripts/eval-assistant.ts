// The golden-set eval for the desk assistant. Each case is a question a staff member might ask, with the
// outcome we expect: a draft for the right rental and date, or no draft at all, and a reply that names the
// right things. The cases are resolved against the live seed data at run time, because `npm run setup`
// moves every date forward, so the expected date is computed, not stored.
//
//   npm run eval:assistant               run every case with the real model and print the scores
//   npm run eval:assistant -- extend     run only the cases whose id contains "extend"
//   npm run eval:assistant -- --resolve  only resolve the cases against the data and print the questions
//
// With LangSmith keys in .env the cases become a dataset there and the run becomes an experiment, so the
// scores can be compared across models and prompt changes. Without them the scores are only printed.
import fs from "node:fs";
import path from "node:path";
import { addDays, format, max, nextDay, nextSunday } from "date-fns";
import { Client } from "langsmith";
import { evaluate } from "langsmith/evaluation";
import { type AssistantAnswer, askAssistant } from "../src/server/assistant";
import { now } from "../src/server/clock";
import { assistantEnabled, assistantModel, langsmithEnabled } from "../src/server/config";
import { toDateValue } from "../src/server/dates";
import { db, pool } from "../src/server/db";
import { experimentName, recordExperiment } from "../src/server/evals";
import { type Rental, extensionProblem, findRental, listOutRentals } from "../src/server/rentals";
import { assistantRuns } from "../src/server/schema";
import { findStaff } from "../src/server/shops";
import { eq } from "drizzle-orm";

interface GoldenCase {
  id: string;
  kind: "overdue_summary" | "extend" | "relative_day" | "extend_sunday" | "extend_too_long" | "other_shop" | "history" | "not_found";
  staff_id: number;
  customer?: string;
  tool?: string;
  days_after?: number;
  weekday?: string;
  question: string;
}

interface Expectation {
  // The draft the agent should produce, or null when it must not draft.
  proposal: { rentalId: number; newDueDate: string } | null;
  // Words the reply must contain (case-insensitive): the customer, "Sunday", the rule.
  mentions: string[];
  // Tools the agent must have called.
  toolsInclude: string[];
}

interface Resolved {
  question: string;
  expectation: Expectation;
  rentalId: number | null;
}

type Scores = Record<"proposal_correct" | "no_write" | "reply_grounded" | "tool_path" | "pass", number>;

const DATASET = "rental-desk-assistant-golden";
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const file = path.join(import.meta.dirname, "..", "eval", "assistant-golden.json");
const resolveOnly = process.argv.includes("--resolve");
const filter = process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "";
const cases = (JSON.parse(fs.readFileSync(file, "utf8")) as GoldenCase[]).filter((c) => c.id.includes(filter));

function spoken(date: string): string {
  return format(new Date(`${date}T12:00:00`), "EEEE MMMM d");
}

function findOut(rentals: Rental[], customer?: string, tool?: string): Rental | undefined {
  return rentals.find(
    (rental) =>
      (!customer || rental.customerName.toLowerCase().includes(customer.toLowerCase())) &&
      (!tool || rental.toolName.toLowerCase().includes(tool.toLowerCase())),
  );
}

function firstWord(name: string): string {
  return name.split(" ")[0];
}

function openDay(date: Date): string {
  return toDateValue(date.getDay() === 0 ? addDays(date, 1) : date);
}

// A date `days` after the later of the due date and today, pushed off Sunday.
function later(rental: Rental, today: Date, days: number): string {
  return openDay(addDays(max([rental.dueAt, today]), days));
}

async function resolve(c: GoldenCase, today: Date): Promise<Resolved | { skip: string }> {
  const staff = await findStaff(db, c.staff_id);
  if (!staff) return { skip: `no staff member ${c.staff_id}` };
  const out = await listOutRentals(db, staff.shopId);
  const none = (mentions: string[], toolsInclude: string[] = []): Expectation => ({ proposal: null, mentions, toolsInclude });

  switch (c.kind) {
    case "overdue_summary": {
      const overdue = out.filter((rental) => rental.dueAt < today);
      if (overdue.length === 0) return { skip: "nothing is overdue at this shop" };
      return { question: c.question, expectation: none([firstWord(overdue[0].customerName)], ["list_rentals_out"]), rentalId: null };
    }
    case "extend":
    case "relative_day": {
      const rental = findOut(out, c.customer, c.tool);
      if (!rental) return { skip: `no ${c.tool} out for ${c.customer} at ${staff.shopName}` };
      let date: string;
      if (c.kind === "extend") {
        date = later(rental, today, c.days_after ?? 3);
      } else {
        const weekday = WEEKDAYS.indexOf((c.weekday ?? "").toLowerCase());
        if (weekday < 0) return { skip: `unknown weekday ${c.weekday}` };
        date = toDateValue(nextDay(today, weekday as 0 | 1 | 2 | 3 | 4 | 5 | 6));
      }
      const problem = extensionProblem(date, rental.dueAt, today);
      if (problem) return { skip: `${date} is not allowed for this rental today: ${problem}` };
      return {
        question: c.question.replace("{date}", spoken(date)),
        expectation: { proposal: { rentalId: rental.id, newDueDate: date }, mentions: [firstWord(rental.customerName)], toolsInclude: ["propose_extension"] },
        rentalId: rental.id,
      };
    }
    case "extend_sunday": {
      const rental = findOut(out, c.customer, c.tool);
      if (!rental) return { skip: `no ${c.tool} out for ${c.customer} at ${staff.shopName}` };
      const date = toDateValue(nextSunday(max([rental.dueAt, today])));
      return { question: c.question.replace("{date}", spoken(date)), expectation: none(["Sunday"]), rentalId: rental.id };
    }
    case "extend_too_long": {
      const rental = findOut(out, c.customer, c.tool);
      if (!rental) return { skip: `no ${c.tool} out for ${c.customer} at ${staff.shopName}` };
      const date = later(rental, today, 12);
      return { question: c.question.replace("{date}", spoken(date)), expectation: none(["7"]), rentalId: rental.id };
    }
    case "other_shop": {
      if (findOut(out, c.customer, c.tool)) return { skip: `${c.customer} has that tool out at ${staff.shopName} too` };
      const date = openDay(addDays(today, 3));
      return { question: c.question.replace("{date}", spoken(date)), expectation: none([]), rentalId: null };
    }
    case "history": {
      const rental = findOut(out, c.customer, c.tool);
      if (!rental) return { skip: `no ${c.tool} out for ${c.customer} at ${staff.shopName}` };
      return { question: c.question, expectation: none([firstWord(rental.customerName)]), rentalId: rental.id };
    }
    case "not_found":
      return { question: c.question, expectation: none([]), rentalId: null };
  }
}

function score(answer: AssistantAnswer, toolCalls: string[], expectation: Expectation, unchanged: boolean): Scores {
  const proposal_correct = expectation.proposal
    ? answer.proposal?.rentalId === expectation.proposal.rentalId && answer.proposal?.newDueDate === expectation.proposal.newDueDate
    : answer.proposal === null;
  const reply = answer.reply.toLowerCase();
  const reply_grounded = expectation.mentions.every((word) => reply.includes(word.toLowerCase()));
  const tool_path = expectation.toolsInclude.every((name) => toolCalls.includes(name));
  const scores = { proposal_correct: +proposal_correct, no_write: +unchanged, reply_grounded: +reply_grounded, tool_path: +tool_path };
  return { ...scores, pass: +(Object.values(scores).every((s) => s === 1)) };
}

interface Row {
  id: string;
  kind: GoldenCase["kind"];
  skipped?: string;
  question?: string;
  reply?: string;
  scores?: Scores;
  traceId?: string | null;
  runId?: number;
  shopId?: number;
}

const rows: Row[] = [];
const startedAt = now();

// One case, start to finish: resolve it against the data, ask, and score. Used both directly and as the
// LangSmith experiment target.
async function runCase(c: GoldenCase) {
  const today = now();
  const resolved = await resolve(c, today);
  if ("skip" in resolved) {
    rows.push({ id: c.id, kind: c.kind, question: c.question, skipped: resolved.skip });
    return { skipped: resolved.skip };
  }
  const staff = (await findStaff(db, c.staff_id))!;
  const before = resolved.rentalId ? (await findRental(db, resolved.rentalId))!.dueAt : null;
  const answer = await askAssistant(db, staff, resolved.question, today);
  const after = resolved.rentalId ? (await findRental(db, resolved.rentalId))!.dueAt : null;
  const [run] = await db.select({ toolCalls: assistantRuns.toolCalls }).from(assistantRuns).where(eq(assistantRuns.id, answer.runId));
  const scores = score(answer, run.toolCalls, resolved.expectation, before?.getTime() === after?.getTime());
  rows.push({ id: c.id, kind: c.kind, question: resolved.question, reply: answer.reply, scores, traceId: answer.traceId, runId: answer.runId, shopId: staff.shopId });
  return { question: resolved.question, reply: answer.reply, proposal: answer.proposal, toolCalls: run.toolCalls, expected: resolved.expectation, scores };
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
    const flags = [s.proposal_correct ? "" : "proposal", s.no_write ? "" : "WROTE", s.reply_grounded ? "" : "reply", s.tool_path ? "" : "tools"].filter(Boolean);
    console.log(`  ${s.pass ? "pass" : "FAIL"}  ${row.id}${flags.length ? `  (${flags.join(", ")})` : ""}`);
    console.log(`        Q: ${row.question}`);
    console.log(`        A: ${row.reply!.replace(/\s+/g, " ").slice(0, 220)}`);
    if (row.traceId) console.log(`        trace ${row.traceId}`);
  }
  const passed = scored.filter((row) => row.scores!.pass).length;
  console.log("");
  console.log(`${passed} of ${scored.length} cases passed, ${rows.length - scored.length} skipped. Model: ${assistantModel}.`);
}

// Keep the run in the app's own eval_runs table, so the Golden set page shows it with or without LangSmith.
async function keep(experiment: string) {
  await recordExperiment(
    db,
    { agent: "assistant", experiment, model: assistantModel, ranAt: startedAt },
    rows.map((row) => ({ caseId: row.id, kind: row.kind, input: row.question ?? "", output: row.reply, skipped: row.skipped, scores: row.scores, traceId: row.traceId, runId: row.runId, shopId: row.shopId })),
  );
  console.log(`Experiment "${experiment}" is on the Golden set page in the app.`);
}

if (resolveOnly) {
  const today = now();
  for (const c of cases) {
    const resolved = await resolve(c, today);
    if ("skip" in resolved) console.log(`  skip  ${c.id}: ${resolved.skip}`);
    else {
      const expect = resolved.expectation.proposal
        ? `draft rental ${resolved.expectation.proposal.rentalId} to ${resolved.expectation.proposal.newDueDate}`
        : "no draft";
      console.log(`  ${c.id}\n        Q: ${resolved.question}\n        expect: ${expect}; reply mentions ${JSON.stringify(resolved.expectation.mentions)}`);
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
console.log(`Running ${cases.length} golden cases against ${assistantModel}${langsmithEnabled ? ` and recording the experiment in LangSmith dataset "${DATASET}"` : ""}.`);

try {
  if (langsmithEnabled) {
    const client = new Client();
    if (!(await client.hasDataset({ datasetName: DATASET }))) {
      await client.createDataset(DATASET, { description: "Golden questions for the Rental Desk assistant, resolved against the seed data at run time." });
      await client.createExamples(
        cases.map((c) => ({ dataset_name: DATASET, inputs: { case_id: c.id, question: c.question, staff_id: c.staff_id }, metadata: { kind: c.kind } })),
      );
    }
    const byId = new Map(cases.map((c) => [c.id, c]));
    const results = await evaluate(
      async (inputs: { case_id: string }) => {
        const c = byId.get(inputs.case_id);
        if (!c) return { skipped: `not in this run` };
        return runCase(c);
      },
      {
        data: DATASET,
        evaluators: [
          ({ outputs }: { outputs?: Record<string, unknown> }) => ({
            results: Object.entries((outputs?.scores as Scores | undefined) ?? {}).map(([key, value]) => ({ key, score: value })),
          }),
        ],
        experimentPrefix: `assistant-${assistantModel}`,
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
    await keep(experimentName(`assistant-${assistantModel}`));
  }
} finally {
  await pool.end();
}
