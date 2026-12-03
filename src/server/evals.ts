import { randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "./db";
import { toTimestamp } from "./dates";
import { evalRuns } from "./schema";

// The golden-set results, kept in the app. The two eval runners record every case of every run here, with
// or without LangSmith, and the Golden set page shows them the way LangSmith's experiment view does: cases
// down, checks across, the average per check at the top, and any two experiments side by side.

export type EvalAgent = "assistant" | "followup";

export interface EvalCase {
  caseId: string;
  kind: string;
  input: string;
  output?: string | null;
  skipped?: string | null;
  scores?: Record<string, number> | null;
  traceId?: string | null;
  runId?: number | null;
  shopId?: number | null;
}

export interface Experiment {
  agent: EvalAgent;
  experiment: string;
  model: string;
  ranAt: Date;
}

// LangSmith names an experiment "<prefix>-<8 hex>"; without it we do the same, so the names look alike.
export function experimentName(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export async function recordExperiment(db: Db, experiment: Experiment, cases: EvalCase[]): Promise<void> {
  if (cases.length === 0) return;
  await db.insert(evalRuns).values(
    cases.map((c) => ({
      ...experiment,
      caseId: c.caseId,
      kind: c.kind,
      input: c.input,
      output: c.output ?? null,
      skipped: c.skipped ?? null,
      scores: c.skipped ? null : (c.scores ?? {}),
      pass: c.skipped ? null : Object.values(c.scores ?? {}).every((score) => score === 1),
      traceId: c.traceId ?? null,
      runId: c.runId ?? null,
      shopId: c.shopId ?? null,
    })),
  );
}

// Every experiment, newest first, with its pass count.
export async function listExperiments(db: Db) {
  const rows = await db
    .select({ agent: evalRuns.agent, experiment: evalRuns.experiment, model: evalRuns.model, ranAt: evalRuns.ranAt, pass: evalRuns.pass, skipped: evalRuns.skipped })
    .from(evalRuns)
    .orderBy(desc(evalRuns.ranAt), evalRuns.id);
  const byName = new Map<string, { agent: EvalAgent; experiment: string; model: string; ranAt: string; cases: number; passed: number; skipped: number }>();
  for (const row of rows) {
    const entry = byName.get(row.experiment) ?? { agent: row.agent, experiment: row.experiment, model: row.model, ranAt: toTimestamp(row.ranAt), cases: 0, passed: 0, skipped: 0 };
    entry.cases += 1;
    if (row.skipped) entry.skipped += 1;
    else if (row.pass) entry.passed += 1;
    byName.set(row.experiment, entry);
  }
  return [...byName.values()];
}

// The checks in the order the page shows them: the assistant's, then the follow-up agent's, then "pass".
// Postgres stores jsonb keys in its own order, so the order is fixed here; a check this list does not know
// goes after the known ones, alphabetically.
const CHECK_ORDER = [
  "proposal_correct", "no_write", "reply_grounded",
  "drafted", "names_every_tool", "amounts_correct", "dates_spoken", "plain_text", "short_enough", "no_threats", "says_what_it_must",
  "tool_path",
];
function checkOrder(a: string, b: string): number {
  const rank = (check: string) => (check === "pass" ? Number.MAX_SAFE_INTEGER : CHECK_ORDER.indexOf(check) === -1 ? CHECK_ORDER.length : CHECK_ORDER.indexOf(check));
  return rank(a) - rank(b) || a.localeCompare(b);
}

// One experiment as a grid: its cases, the checks in a fixed order, and the average per check.
export async function experimentGrid(db: Db, agent: EvalAgent, experiment: string) {
  const rows = await db
    .select()
    .from(evalRuns)
    .where(and(eq(evalRuns.agent, agent), eq(evalRuns.experiment, experiment)))
    .orderBy(evalRuns.id);
  if (rows.length === 0) return null;
  const checks: string[] = [];
  for (const row of rows) for (const key of Object.keys(row.scores ?? {})) if (!checks.includes(key)) checks.push(key);
  checks.sort(checkOrder);
  const scored = rows.filter((row) => !row.skipped);
  const averages: Record<string, number | null> = {};
  for (const check of checks) {
    const values = scored.map((row) => row.scores?.[check]).filter((value): value is number => typeof value === "number");
    averages[check] = values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
  }
  return {
    agent,
    experiment,
    model: rows[0].model,
    ranAt: toTimestamp(rows[0].ranAt),
    checks,
    averages,
    passed: scored.filter((row) => row.pass).length,
    scored: scored.length,
    skipped: rows.length - scored.length,
    cases: rows.map((row) => ({
      id: row.id,
      caseId: row.caseId,
      kind: row.kind,
      input: row.input,
      output: row.output,
      skipped: row.skipped,
      scores: row.scores,
      pass: row.pass,
      traceId: row.traceId,
      runId: row.runId,
      shopId: row.shopId,
    })),
  };
}

export type ExperimentSummary = Awaited<ReturnType<typeof listExperiments>>[number];
export type ExperimentGrid = NonNullable<Awaited<ReturnType<typeof experimentGrid>>>;
