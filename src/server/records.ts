import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, asc, count, eq, isNull, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { parse, stringify } from "yaml";
import { recordStoreRoot, recordWriterAuto } from "./config";
import { toTimestamp } from "./dates";
import type { Db } from "./db";
import { agents, assistantRuns, customers, followUps, recordVersions, rentalExtensions, rentals, shops, staff, tools } from "./schema";

// The record nobody can edit. Every staff member (a user) and every agent is an actor with a folder in the
// bucket of numbered YAML files, one per action: bucket/users/7-maria-lopez/v0017.yaml,
// bucket/agents/desk-assistant/v0412.yaml. The bucket is a local folder (BUCKET=file:./bucket); S3 and GCS
// are not connected. bucket/about.yaml describes the layout and every file in it.
// A version is the actor's current state, running totals, and the one change that produced it. A file is
// written once and never changed; the chain of versions is the history.
//
// Postgres stays the system of record. The transaction that records an action also takes the next version
// number (under the actor's row lock, so no number is handed out twice) and inserts a record_versions row
// saying the file is owed. After commit a writer builds the file from the rows and fills in path, sha256 and
// written_at. The request never waits on the folder, and a failed write is retried from the rows.

export type AgentId = (typeof agents.$inferSelect)["id"];

export const AGENTS: Record<AgentId, { name: string; tools: string[] }> = {
  "desk-assistant": { name: "Desk assistant", tools: ["list_rentals_out", "find_rentals", "get_rental", "propose_extension"] },
  "follow-up-agent": { name: "Follow-up agent", tools: ["customer_history", "previous_follow_ups", "draft_email"] },
};

export type Actor = { type: "staff"; id: number } | { type: "agent"; id: AgentId; model: string; prompt: string };

export type RecordAction =
  // staff
  | "extension"
  | "asked_assistant"
  | "confirmed_proposal"
  | "dismissed_proposal"
  | "sent_follow_up"
  | "skipped_follow_up"
  // agents
  | "answered"
  | "failed_to_answer"
  | "proposal_confirmed"
  | "proposal_dismissed"
  | "drafted_follow_up"
  | "failed_to_draft";

export type SourceTable = "rental_extensions" | "assistant_runs" | "follow_ups";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function pad(version: number): string {
  return `v${String(version).padStart(4, "0")}`;
}

function slug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

// Takes the next version number for the actor and records that its file is owed. Call inside the transaction
// that writes the action's row, after that row exists.
export async function oweVersion(
  tx: Db,
  actor: Actor,
  action: RecordAction,
  sourceTable: SourceTable,
  sourceId: number,
  at: Date,
): Promise<number> {
  let version: number;
  if (actor.type === "staff") {
    const [row] = await tx
      .update(staff)
      .set({ recordVersion: sql`${staff.recordVersion} + 1` })
      .where(eq(staff.id, actor.id))
      .returning({ version: staff.recordVersion });
    if (!row) throw new Error(`No staff member ${actor.id}.`);
    version = row.version;
  } else {
    const promptSha256 = sha256(actor.prompt);
    const [row] = await tx
      .insert(agents)
      .values({ id: actor.id, name: AGENTS[actor.id].name, model: actor.model, promptSha256, recordVersion: 1 })
      .onConflictDoUpdate({
        target: agents.id,
        set: { model: actor.model, promptSha256, recordVersion: sql`${agents.recordVersion} + 1` },
      })
      .returning({ version: agents.recordVersion });
    version = row.version;
  }
  await tx.insert(recordVersions).values({ actorType: actor.type, actorId: String(actor.id), version, action, sourceTable, sourceId, owedAt: at });
  return version;
}

type OwedRow = typeof recordVersions.$inferSelect;

export function recordFolder(actorType: "staff" | "agent", actorId: string, name: string): string {
  return actorType === "staff" ? path.posix.join("users", `${actorId}-${slug(name)}`) : path.posix.join("agents", actorId);
}

function stamp(date: Date | null | undefined): string | null {
  return date ? toTimestamp(date) : null;
}

async function actorState(db: Db, row: OwedRow) {
  if (row.actorType === "staff") {
    const [person] = await db
      .select({ id: staff.id, name: staff.name, shop: shops.name, role: staff.role })
      .from(staff)
      .innerJoin(shops, eq(shops.id, staff.shopId))
      .where(eq(staff.id, Number(row.actorId)));
    if (!person) throw new Error(`No staff member ${row.actorId}.`);
    return { folder: recordFolder("staff", row.actorId, person.name), section: { staff: person } };
  }
  const [agent] = await db.select().from(agents).where(eq(agents.id, row.actorId as AgentId));
  if (!agent) throw new Error(`No agent ${row.actorId}.`);
  const state = {
    id: agent.id,
    name: agent.name,
    model: agent.model,
    prompt_sha256: agent.promptSha256,
    tools: AGENTS[agent.id].tools,
    can_write: false,
  };
  return { folder: recordFolder("agent", row.actorId, agent.name), section: { agent: state } };
}

// Running totals up to and including this version, counted from the versions themselves, so they are exact
// for the moment of the event however late the file is written.
async function totalsUpTo(db: Db, row: OwedRow): Promise<Record<string, number>> {
  const rows = await db
    .select({ action: recordVersions.action, n: count() })
    .from(recordVersions)
    .where(and(eq(recordVersions.actorType, row.actorType), eq(recordVersions.actorId, row.actorId), lte(recordVersions.version, row.version)))
    .groupBy(recordVersions.action)
    .orderBy(recordVersions.action);
  const totals: Record<string, number> = { versions: row.version };
  for (const item of rows) totals[item.action] = item.n;
  return totals;
}

const staffDecided = alias(staff, "staff_decided");

async function changeFor(db: Db, row: OwedRow): Promise<Record<string, unknown>> {
  const dbRow = `${row.sourceTable}/${row.sourceId}`;
  if (row.sourceTable === "rental_extensions") {
    const [item] = await db
      .select({
        extendedAt: rentalExtensions.extendedAt,
        extendedBy: rentalExtensions.extendedBy,
        extendedByName: staff.name,
        rentalId: rentalExtensions.rentalId,
        customer: customers.name,
        tool: tools.name,
        shop: shops.name,
        previousDueAt: rentalExtensions.previousDueAt,
        newDueAt: rentalExtensions.newDueAt,
        reason: rentalExtensions.reason,
      })
      .from(rentalExtensions)
      .innerJoin(staff, eq(staff.id, rentalExtensions.extendedBy))
      .innerJoin(rentals, eq(rentals.id, rentalExtensions.rentalId))
      .innerJoin(customers, eq(customers.id, rentals.customerId))
      .innerJoin(tools, eq(tools.id, rentals.toolId))
      .innerJoin(shops, eq(shops.id, rentals.shopId))
      .where(eq(rentalExtensions.id, row.sourceId));
    if (!item) throw new Error(`No row ${dbRow}.`);
    return {
      action: row.action,
      at: stamp(item.extendedAt),
      by: { staff: item.extendedBy, name: item.extendedByName },
      rental: { id: item.rentalId, customer: item.customer, tool: item.tool, shop: item.shop },
      previous_due_at: stamp(item.previousDueAt),
      new_due_at: stamp(item.newDueAt),
      reason: item.reason,
      db_row: dbRow,
    };
  }
  if (row.sourceTable === "assistant_runs") {
    const [item] = await db
      .select({
        askedAt: assistantRuns.askedAt,
        staffId: assistantRuns.staffId,
        staffName: staff.name,
        shop: shops.name,
        model: assistantRuns.model,
        question: assistantRuns.question,
        reply: assistantRuns.reply,
        toolCalls: assistantRuns.toolCalls,
        proposalRentalId: assistantRuns.proposalRentalId,
        proposalDueAt: assistantRuns.proposalDueAt,
        outcome: assistantRuns.outcome,
        outcomeAt: assistantRuns.outcomeAt,
        durationMs: assistantRuns.durationMs,
        inputTokens: assistantRuns.inputTokens,
        outputTokens: assistantRuns.outputTokens,
        traceId: assistantRuns.traceId,
        error: assistantRuns.error,
      })
      .from(assistantRuns)
      .innerJoin(staff, eq(staff.id, assistantRuns.staffId))
      .innerJoin(shops, eq(shops.id, assistantRuns.shopId))
      .where(eq(assistantRuns.id, row.sourceId));
    if (!item) throw new Error(`No row ${dbRow}.`);
    const decided = row.action.includes("proposal");
    return {
      action: row.action,
      at: stamp(decided ? item.outcomeAt : item.askedAt),
      asked_by: { staff: item.staffId, name: item.staffName, shop: item.shop },
      asked_at: stamp(item.askedAt),
      model: item.model,
      question: item.question,
      tool_calls: item.toolCalls,
      reply: item.reply,
      proposal: item.proposalRentalId ? { rental: item.proposalRentalId, new_due_at: stamp(item.proposalDueAt) } : null,
      outcome: item.outcome,
      decided_at: stamp(item.outcomeAt),
      duration_ms: item.durationMs,
      tokens: { input: item.inputTokens, output: item.outputTokens },
      trace_id: item.traceId,
      error: item.error,
      db_row: dbRow,
    };
  }
  const [item] = await db
    .select({
      draftedAt: followUps.draftedAt,
      shop: shops.name,
      customerId: followUps.customerId,
      customer: customers.name,
      rentalIds: followUps.rentalIds,
      model: followUps.model,
      toEmail: followUps.toEmail,
      subject: followUps.subject,
      body: followUps.body,
      steps: followUps.steps,
      status: followUps.status,
      decidedBy: followUps.decidedBy,
      decidedByName: staffDecided.name,
      decidedAt: followUps.decidedAt,
      sentVia: followUps.sentVia,
      skipReason: followUps.skipReason,
      durationMs: followUps.durationMs,
      inputTokens: followUps.inputTokens,
      outputTokens: followUps.outputTokens,
      traceId: followUps.traceId,
      error: followUps.error,
    })
    .from(followUps)
    .innerJoin(shops, eq(shops.id, followUps.shopId))
    .innerJoin(customers, eq(customers.id, followUps.customerId))
    .leftJoin(staffDecided, eq(staffDecided.id, followUps.decidedBy))
    .where(eq(followUps.id, row.sourceId));
  if (!item) throw new Error(`No row ${dbRow}.`);
  const decided = row.action === "sent_follow_up" || row.action === "skipped_follow_up";
  return {
    action: row.action,
    at: stamp(decided ? item.decidedAt : item.draftedAt),
    customer: { id: item.customerId, name: item.customer, shop: item.shop, email: item.toEmail },
    rentals: item.rentalIds,
    drafted_at: stamp(item.draftedAt),
    model: item.model,
    tool_calls: item.steps.map((step) => step.tool),
    subject: item.subject,
    body: item.body,
    status: item.status,
    decided_by: item.decidedBy ? { staff: item.decidedBy, name: item.decidedByName } : null,
    decided_at: stamp(item.decidedAt),
    sent_via: item.sentVia,
    skip_reason: item.skipReason,
    duration_ms: item.durationMs,
    tokens: { input: item.inputTokens, output: item.outputTokens },
    trace_id: item.traceId,
    error: item.error,
    db_row: dbRow,
  };
}

export interface RecordDocument {
  version: number;
  previous: string | null;
  written_at: string;
  [section: string]: unknown;
}

async function buildDocument(db: Db, row: OwedRow, writtenAt: Date): Promise<{ folder: string; document: RecordDocument }> {
  const { folder, section } = await actorState(db, row);
  const document: RecordDocument = {
    version: row.version,
    previous: row.version > 1 ? `${pad(row.version - 1)}.yaml` : null,
    written_at: toTimestamp(writtenAt),
    ...section,
    totals: await totalsUpTo(db, row),
    change: await changeFor(db, row),
  };
  return { folder, document };
}

// Writes the file for one owed version: create-only, so a name is written once. If the file is already there
// (the writer was interrupted after writing it), it is accepted when it holds this very version and event,
// and refused otherwise: the row keeps the error and the file stays as it was.
async function writeVersion(db: Db, row: OwedRow): Promise<void> {
  const writtenAt = new Date();
  const { folder, document } = await buildDocument(db, row, writtenAt);
  const relative = path.posix.join(folder, `${pad(row.version)}.yaml`);
  const full = path.join(recordStoreRoot, relative);
  let text = stringify(document, { lineWidth: 0 });
  await fs.mkdir(path.dirname(full), { recursive: true });
  try {
    await fs.writeFile(full, text, { flag: "wx" });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    const existing = await fs.readFile(full, "utf8");
    const parsed = parse(existing) as Partial<RecordDocument> | null;
    const change = parsed?.change as { db_row?: string } | undefined;
    if (parsed?.version !== row.version || change?.db_row !== `${row.sourceTable}/${row.sourceId}`) {
      throw new Error(`${relative} already exists and holds something else. A record file is written once; this version stays owed.`);
    }
    text = existing;
  }
  const latest = path.join(recordStoreRoot, folder, "latest.yaml");
  const temp = `${latest}.${process.pid}.tmp`;
  await fs.writeFile(temp, text);
  await fs.rename(temp, latest);
  await db
    .update(recordVersions)
    .set({ path: relative, sha256: sha256(text), writtenAt, error: null })
    .where(eq(recordVersions.id, row.id));
}

export interface WriteReport {
  written: number;
  failed: Array<{ id: number; error: string }>;
}

let queue: Promise<unknown> = Promise.resolve();

// Writes every owed version, oldest first. Passes run one at a time, each starting after the one before it
// finished, so a caller's own rows (committed before the call) are always seen by the pass it gets back.
export function writeOwedRecords(db: Db): Promise<WriteReport> {
  const pass = queue.then(() => writePass(db));
  queue = pass.catch(() => undefined);
  return pass;
}

async function writePass(db: Db): Promise<WriteReport> {
  const report: WriteReport = { written: 0, failed: [] };
  const seen = new Set<number>();
  for (;;) {
    const owed = (await db.select().from(recordVersions).where(isNull(recordVersions.writtenAt)).orderBy(asc(recordVersions.id))).filter(
      (row) => !seen.has(row.id),
    );
    if (owed.length === 0) return report;
    for (const row of owed) {
      seen.add(row.id);
      try {
        await writeVersion(db, row);
        report.written += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await db.update(recordVersions).set({ error: message }).where(eq(recordVersions.id, row.id));
        report.failed.push({ id: row.id, error: message });
      }
    }
  }
}

// After a commit: write what is owed, without making the request wait. Off under the tests.
export function kickRecordWriter(db: Db): void {
  if (!recordWriterAuto) return;
  void writeOwedRecords(db).then(
    (report) => {
      for (const item of report.failed) console.error(`record ${item.id}: ${item.error}`);
    },
    (error) => console.error("record writer:", error),
  );
}

// The retry loop for the server: anything owed (a crash, a folder that was not writable) is written on the
// next tick.
export function startRecordWriter(db: Db, everyMs: number): () => void {
  kickRecordWriter(db);
  const timer = setInterval(() => kickRecordWriter(db), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

export interface ActorCheck {
  actorType: "staff" | "agent";
  actorId: string;
  name: string;
  folder: string;
  expected: number;
  written: number;
  owed: number;
  // Written rows whose file is missing or no longer matches its sha256.
  mismatched: string[];
  errors: Array<{ version: number; error: string }>;
  ok: boolean;
}

export interface RecordCheck {
  store: string;
  checkedAt: string;
  ok: boolean;
  actors: ActorCheck[];
}

// The nightly check, also behind GET /app/records: for every actor, the versions written equal the counter,
// nothing is owed, and every file still hashes to what was recorded.
export async function checkRecords(db: Db): Promise<RecordCheck> {
  const people = await db.select({ id: staff.id, name: staff.name, expected: staff.recordVersion }).from(staff).orderBy(staff.id);
  const bots = await db.select({ id: agents.id, name: agents.name, expected: agents.recordVersion }).from(agents).orderBy(agents.id);
  const actors: Array<{ actorType: "staff" | "agent"; actorId: string; name: string; expected: number }> = [
    ...people.map((person) => ({ actorType: "staff" as const, actorId: String(person.id), name: person.name, expected: person.expected })),
    ...bots.map((bot) => ({ actorType: "agent" as const, actorId: bot.id, name: bot.name, expected: bot.expected })),
  ];
  const checks: ActorCheck[] = [];
  for (const actor of actors) {
    const rows = await db
      .select()
      .from(recordVersions)
      .where(and(eq(recordVersions.actorType, actor.actorType), eq(recordVersions.actorId, actor.actorId)))
      .orderBy(asc(recordVersions.version));
    const mismatched: string[] = [];
    for (const row of rows) {
      if (!row.path || !row.sha256) continue;
      const text = await fs.readFile(path.join(recordStoreRoot, row.path), "utf8").catch(() => null);
      if (text === null || sha256(text) !== row.sha256) mismatched.push(row.path);
    }
    const written = rows.filter((row) => row.writtenAt).length;
    const check: ActorCheck = {
      ...actor,
      folder: recordFolder(actor.actorType, actor.actorId, actor.name),
      written,
      owed: rows.length - written,
      mismatched,
      errors: rows.filter((row) => row.error).map((row) => ({ version: row.version, error: row.error! })),
      ok: written === actor.expected && rows.length === actor.expected && mismatched.length === 0,
    };
    checks.push(check);
  }
  return { store: recordStoreRoot, checkedAt: toTimestamp(new Date()), ok: checks.every((check) => check.ok), actors: checks };
}
