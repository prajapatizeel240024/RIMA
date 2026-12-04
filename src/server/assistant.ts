import { ChatAnthropic } from "@langchain/anthropic";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { type BaseMessage, isAIMessage, isToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { differenceInCalendarDays, max, setHours, subDays } from "date-fns";
import { and, desc, eq, gte } from "drizzle-orm";
import { createAgent } from "langchain";
import { Client } from "langsmith";
import { getCurrentRunTree, traceable } from "langsmith/traceable";
import { z } from "zod";
import { assistantModel, langsmithEnabled } from "./config";
import { parseDate, toDateValue, toTimestamp } from "./dates";
import type { Db } from "./db";
import { daysLate } from "./fees";
import { kickRecordWriter, oweVersion } from "./records";
import {
  type Rental,
  RentalError,
  extensionProblem,
  findRental,
  lastExtensionDate,
  listExtensions,
  listOutRentals,
  rentalStatus,
} from "./rentals";
import { type AssistantStep, assistantRuns, staff as staffTable } from "./schema";
import type { Staff } from "./shops";

// The desk assistant answers questions about the rentals out at the staff member's shop and drafts
// extensions. It never writes: an extension it proposes is carried out by the staff member confirming
// it on screen, through the same route and rules as the Extend form, so the record names the person.

export interface ExtensionProposal {
  rentalId: number;
  toolName: string;
  customerName: string;
  currentDueAt: string;
  newDueDate: string;
  reason: string | null;
}

export interface AssistantAnswer {
  runId: number;
  reply: string;
  proposal: ExtensionProposal | null;
  traceId: string | null;
}

export interface AssistantOptions {
  // Tests pass a scripted model so the tools and the recording run without an API key.
  model?: BaseChatModel;
}

export type AssistantOutcome = (typeof assistantRuns.$inferSelect)["outcome"];

// The part of proposing that has no database in it, so the rules can be tested on their own.
export function buildProposal(
  rental: Pick<Rental, "id" | "shopId" | "toolName" | "customerName" | "dueAt" | "checkedInAt">,
  staff: Staff,
  newDueDate: string,
  reason: string | null | undefined,
  now: Date,
): { proposal: ExtensionProposal } | { problem: string } {
  if (rental.shopId !== staff.shopId) return { problem: "That rental is at another shop. Staff can only extend rentals at their own shop." };
  if (rental.checkedInAt) return { problem: "That rental has already been checked in." };
  const problem = extensionProblem(newDueDate, rental.dueAt, now);
  if (problem) return { problem };
  const text = (reason ?? "").trim();
  return {
    proposal: {
      rentalId: rental.id,
      toolName: rental.toolName,
      customerName: rental.customerName,
      currentDueAt: toTimestamp(rental.dueAt),
      newDueDate,
      reason: text === "" ? null : text,
    },
  };
}

function rentalSummary(rental: Rental, now: Date) {
  const status = rentalStatus(rental, now);
  return {
    rental_id: rental.id,
    tool: rental.toolName,
    customer: rental.customerName,
    checked_out_at: toTimestamp(rental.checkedOutAt),
    due_at: toTimestamp(rental.dueAt),
    status,
    days_late: status === "overdue" ? daysLate(rental.dueAt, now) : 0,
    times_extended: rental.extensionCount,
    last_day_an_extension_may_reach: toDateValue(lastExtensionDate(rental.dueAt, now)),
  };
}

function buildTools(db: Db, staff: Staff, now: Date, proposals: ExtensionProposal[]) {
  const listRentalsOut = tool(
    async ({ only }) => {
      const rentals = await listOutRentals(db, staff.shopId);
      const wanted = rentals.filter((rental) => only === "all" || rentalStatus(rental, now) === only);
      return JSON.stringify(wanted.map((rental) => rentalSummary(rental, now)));
    },
    {
      name: "list_rentals_out",
      description: `The tools currently out from ${staff.shopName}, the staff member's own shop. Each has its rental_id, tool, customer, due date and status.`,
      schema: z.object({
        only: z.enum(["all", "out", "overdue"]).describe("all tools out, only those not yet due, or only overdue ones"),
      }),
    },
  );

  const findRentals = tool(
    async ({ query }) => {
      const needle = query.trim().toLowerCase();
      const rentals = await listOutRentals(db, staff.shopId);
      const matches = rentals.filter(
        (rental) => rental.toolName.toLowerCase().includes(needle) || rental.customerName.toLowerCase().includes(needle),
      );
      return JSON.stringify(matches.map((rental) => rentalSummary(rental, now)));
    },
    {
      name: "find_rentals",
      description: "Find tools out from this shop by part of the tool name or the customer name.",
      schema: z.object({ query: z.string().min(1).describe("part of a tool name or customer name") }),
    },
  );

  const getRental = tool(
    async ({ rental_id }) => {
      const rental = await findRental(db, rental_id);
      if (!rental) return JSON.stringify({ error: "No such rental." });
      const extensions = await listExtensions(db, [rental.id]);
      return JSON.stringify({
        ...rentalSummary(rental, now),
        shop: rental.shopName,
        po_number: rental.poNumber,
        note: rental.note,
        extensions: extensions.map((extension) => ({
          from: toDateValue(extension.previousDueAt),
          to: toDateValue(extension.newDueAt),
          by: extension.extendedByName,
          at: toTimestamp(extension.extendedAt),
          reason: extension.reason,
        })),
      });
    },
    {
      name: "get_rental",
      description: "One rental in full, with its extension history.",
      schema: z.object({ rental_id: z.number().int().positive() }),
    },
  );

  const proposeExtension = tool(
    async ({ rental_id, new_due_date, reason }) => {
      const rental = await findRental(db, rental_id);
      if (!rental) return JSON.stringify({ error: "No such rental." });
      const result = buildProposal(rental, staff, new_due_date, reason, now);
      if ("problem" in result) return JSON.stringify({ error: result.problem });
      proposals.push(result.proposal);
      return JSON.stringify({ proposed: result.proposal, note: "Drafted. The staff member must confirm it on screen before anything changes." });
    },
    {
      name: "propose_extension",
      description:
        "Draft an extension of a rental to a later due date, checking the shop's rules. Nothing changes until the staff member confirms on screen. Use the date format YYYY-MM-DD.",
      schema: z.object({
        rental_id: z.number().int().positive(),
        new_due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("the new due date, YYYY-MM-DD"),
        reason: z.string().optional().describe("why, in the customer's words if they gave one"),
      }),
    },
  );

  return [listRentalsOut, findRentals, getRental, proposeExtension];
}

function systemPrompt(staff: Staff, now: Date): string {
  return [
    `You are the desk assistant in Rental Desk, the counter system at Tallgrass Tool Rental.`,
    `You are helping ${staff.name} at the ${staff.shopName} shop. Today is ${toDateValue(now)} (${now.toLocaleDateString("en-US", { weekday: "long" })}), local shop time ${toTimestamp(now)}.`,
    `The shops are open Monday to Saturday, 7 AM to 6 PM, and closed on Sunday. A rental is due at 6 PM on its due date.`,
    `Rules: staff only act on rentals at their own shop. A rental normally lasts 1 to 7 days. A rental that is still out can be extended to a later day, by at most 7 days past its current due date or past today, whichever is later, never onto a Sunday. Overdue rentals can be extended; the late days before the extension are then not charged.`,
    `You can look up what is out and draft an extension. You cannot check tools in or out, and you cannot change anything: an extension you draft is confirmed by the staff member on screen.`,
    `When asked to extend, find the rental, resolve the date the customer wants (for a relative date like "next Tuesday", count from today), then call propose_extension. If the date breaks a rule, do not call propose_extension: say what the rule is, name the nearest allowed days, and let the staff member choose. Only ever draft the date that was asked for.`,
    `How to answer: the screen shows your reply as plain text, so write plain text. No markdown: no asterisks, no # headings, no tables. Put the direct answer in the first sentence. For a list of rentals, give one rental per line as "Customer: tool, due <day>, <n> days late", most urgent first, grouped by customer when a customer has several. Keep it short: for more than ten rentals, give the ten most urgent and say how many more there are. Use the customer's and tool's names, not ids. Do not invent rentals or dates.`,
  ].join("\n");
}

export function defaultModel(): BaseChatModel {
  return new ChatAnthropic({ model: assistantModel, maxTokens: 4096, thinking: { type: "adaptive" } });
}

// Each tool call the model made, paired with what the tool answered, in the order they happened.
export function collectSteps(messages: BaseMessage[]): AssistantStep[] {
  const steps: AssistantStep[] = [];
  const byCallId = new Map<string, AssistantStep>();
  for (const item of messages) {
    if (isAIMessage(item)) {
      for (const call of item.tool_calls ?? []) {
        const step: AssistantStep = { tool: call.name, input: call.args, output: "" };
        steps.push(step);
        if (call.id) byCallId.set(call.id, step);
      }
    } else if (isToolMessage(item)) {
      const step = byCallId.get(item.tool_call_id);
      if (step) step.output = item.text;
    }
  }
  return steps;
}

type RunRecord = Omit<typeof assistantRuns.$inferInsert, "id">;

// The run row, and a version of each actor's record: the staff member asked, the agent answered (or failed).
async function recordRun(db: Db, record: RunRecord): Promise<number> {
  const id = await db.transaction(async (tx) => {
    const [row] = await tx.insert(assistantRuns).values(record).returning({ id: assistantRuns.id });
    await oweVersion(tx, { type: "staff", id: record.staffId }, "asked_assistant", "assistant_runs", row.id, record.askedAt);
    const agent = { type: "agent", id: "desk-assistant", model: record.model, prompt: record.prompt ?? "" } as const;
    await oweVersion(tx, agent, record.outcome === "failed" ? "failed_to_answer" : "answered", "assistant_runs", row.id, record.askedAt);
    return row.id;
  });
  kickRecordWriter(db);
  return id;
}

export async function askAssistant(
  db: Db,
  staff: Staff,
  message: string,
  now: Date,
  options: AssistantOptions = {},
): Promise<AssistantAnswer> {
  const run = traceable(
    async (question: string): Promise<AssistantAnswer> => {
      const started = performance.now();
      const proposals: ExtensionProposal[] = [];
      const base: Omit<RunRecord, "reply" | "toolCalls" | "outcome" | "durationMs"> = {
        askedAt: now,
        staffId: staff.id,
        shopId: staff.shopId,
        model: options.model ? options.model._llmType() : assistantModel,
        question,
        traceId: getCurrentRunTree()?.trace_id ?? null,
      };
      const prompt = systemPrompt(staff, now);
      const agent = createAgent({
        model: options.model ?? defaultModel(),
        tools: buildTools(db, staff, now, proposals),
        systemPrompt: prompt,
      });
      try {
        const result = await agent.invoke({ messages: [{ role: "user", content: question }] });
        const steps = collectSteps(result.messages);
        let inputTokens = 0;
        let outputTokens = 0;
        for (const item of result.messages) {
          if (!isAIMessage(item)) continue;
          inputTokens += item.usage_metadata?.input_tokens ?? 0;
          outputTokens += item.usage_metadata?.output_tokens ?? 0;
        }
        const last = result.messages.at(-1);
        const reply = last ? last.text : "";
        const proposal = proposals.at(-1) ?? null;
        const runId = await recordRun(db, {
          ...base,
          reply,
          toolCalls: steps.map((step) => step.tool),
          prompt,
          steps,
          proposalRentalId: proposal?.rentalId ?? null,
          proposalDueAt: proposal ? setHours(parseDate(proposal.newDueDate)!, 18) : null,
          outcome: proposal ? "proposed" : "answered",
          durationMs: Math.round(performance.now() - started),
          inputTokens,
          outputTokens,
        });
        return { runId, reply, proposal, traceId: base.traceId ?? null };
      } catch (error) {
        await recordRun(db, {
          ...base,
          reply: "",
          toolCalls: [],
          prompt,
          steps: [],
          outcome: "failed",
          durationMs: Math.round(performance.now() - started),
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
    {
      name: "rental_desk_assistant",
      run_type: "chain",
      metadata: { staff_id: staff.id, staff_name: staff.name, shop: staff.shopName, model: assistantModel },
    },
  );
  return run(message);
}

// What the staff member did with a drafted extension. The decision is written next to the run, and when
// LangSmith is on it is also attached to the trace as feedback, so the dashboards there can show how often
// a draft was good enough to confirm.
export async function recordOutcome(
  db: Db,
  staff: Staff,
  runId: number,
  outcome: "confirmed" | "dismissed",
  now: Date,
): Promise<void> {
  const [run] = await db
    .select({
      id: assistantRuns.id,
      traceId: assistantRuns.traceId,
      proposalRentalId: assistantRuns.proposalRentalId,
      model: assistantRuns.model,
      prompt: assistantRuns.prompt,
    })
    .from(assistantRuns)
    .where(and(eq(assistantRuns.id, runId), eq(assistantRuns.staffId, staff.id)));
  if (!run) throw new RentalError("not_found", "No such assistant run.");
  if (!run.proposalRentalId) return;
  await db.transaction(async (tx) => {
    await tx.update(assistantRuns).set({ outcome, outcomeAt: now }).where(eq(assistantRuns.id, run.id));
    await oweVersion(tx, { type: "staff", id: staff.id }, outcome === "confirmed" ? "confirmed_proposal" : "dismissed_proposal", "assistant_runs", run.id, now);
    const agent = { type: "agent", id: "desk-assistant", model: run.model, prompt: run.prompt ?? "" } as const;
    await oweVersion(tx, agent, outcome === "confirmed" ? "proposal_confirmed" : "proposal_dismissed", "assistant_runs", run.id, now);
  });
  kickRecordWriter(db);
  if (run.traceId && langsmithEnabled) {
    void sendFeedback(run.traceId, "staff_confirmed", outcome === "confirmed" ? 1 : 0, `${staff.name} ${outcome} the drafted extension`);
  }
}

// A staff member's decision, attached to the trace in LangSmith as a score. Feedback is a nice-to-have on top
// of the record in Postgres: it is sent after the request is answered, and the staff member's click never
// waits on it or fails because of it.
export async function sendFeedback(traceId: string, key: string, score: 0 | 1, comment: string): Promise<void> {
  try {
    const client = new Client();
    const trace = await client.readRun(traceId);
    if (!trace.session_id) return;
    await client.createFeedback({ runId: traceId, sessionId: trace.session_id, key, score, comment, feedbackSourceType: "app" });
  } catch (error) {
    console.error("Could not send feedback to LangSmith:", error);
  }
}

// One run in full, for the staff member's own shop: the prompt the model saw, each tool call with its
// input and output, the reply, what happened to the draft, and the link to the trace. Also a golden
// case drafted from it, so a real question can be added to eval/assistant-golden.json in a minute.
export async function assistantRun(db: Db, shopId: number, runId: number) {
  const [row] = await db
    .select({
      id: assistantRuns.id,
      askedAt: assistantRuns.askedAt,
      staffId: assistantRuns.staffId,
      staffName: staffTable.name,
      model: assistantRuns.model,
      question: assistantRuns.question,
      reply: assistantRuns.reply,
      prompt: assistantRuns.prompt,
      steps: assistantRuns.steps,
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
    .innerJoin(staffTable, eq(staffTable.id, assistantRuns.staffId))
    .where(and(eq(assistantRuns.id, runId), eq(assistantRuns.shopId, shopId)));
  if (!row) throw new RentalError("not_found", "No such assistant run at this shop.");
  const steps = row.steps ?? row.toolCalls.map((tool) => ({ tool, input: {}, output: "" }));
  const drafted = row.proposalRentalId ? await findRental(db, row.proposalRentalId) : null;
  return {
    ...row,
    steps,
    askedAt: toTimestamp(row.askedAt),
    proposalDueAt: row.proposalDueAt && toTimestamp(row.proposalDueAt),
    outcomeAt: row.outcomeAt && toTimestamp(row.outcomeAt),
    traceUrl: row.traceId && langsmithEnabled ? await traceUrl(row.traceId) : null,
    golden: goldenCase(row, steps, drafted),
  };
}

export type AssistantRun = Awaited<ReturnType<typeof assistantRun>>;

async function traceUrl(traceId: string): Promise<string | null> {
  try {
    return await new Client().getRunUrl({ runId: traceId });
  } catch {
    return null;
  }
}

// A starting point for a golden case in the format of eval/assistant-golden.json. The kind and the
// customer and tool come from what the run did; the person adding it checks them and, for a draft,
// replaces the spoken date in the question with {date} so the runner can resolve it on any day.
// Runs recorded before tool outputs were kept fall back to the drafted rental's own record.
function goldenCase(
  row: { id: number; staffId: number; question: string; askedAt: Date; proposalDueAt: Date | null; outcome: AssistantOutcome },
  steps: AssistantStep[],
  drafted: Rental | null,
) {
  const proposed = steps.find((step) => step.tool === "propose_extension" && step.output.includes('"proposed"'));
  const base = { id: `run-${row.id}`, staff_id: row.staffId };
  const named = proposed
    ? (JSON.parse(proposed.output) as { proposed: ExtensionProposal }).proposed
    : drafted
      ? { customerName: drafted.customerName, toolName: drafted.toolName, currentDueAt: toTimestamp(drafted.dueAt) }
      : null;
  if (named) {
    const from = max([parseDate(named.currentDueAt.slice(0, 10))!, row.askedAt]);
    const daysAfter = row.proposalDueAt ? Math.max(1, differenceInCalendarDays(row.proposalDueAt, from)) : 3;
    return { ...base, kind: "extend", customer: named.customerName.split(" ")[0], tool: named.toolName, days_after: daysAfter, question: row.question };
  }
  const looked = steps.find((step) => step.tool === "find_rentals");
  if (steps.some((step) => step.tool === "propose_extension")) {
    return { ...base, kind: "extend_too_long", customer: String(looked?.input.query ?? ""), tool: "", question: row.question };
  }
  if (looked) return { ...base, kind: "history", customer: String(looked.input.query ?? ""), tool: "", question: row.question };
  return { ...base, kind: "overdue_summary", question: row.question };
}

// The numbers behind the Assistant metrics page, for one shop over the last 30 days.
export async function assistantMetrics(db: Db, shopId: number, now: Date) {
  const since = subDays(now, 30);
  const rows = await db
    .select({
      id: assistantRuns.id,
      askedAt: assistantRuns.askedAt,
      staffName: staffTable.name,
      model: assistantRuns.model,
      question: assistantRuns.question,
      reply: assistantRuns.reply,
      toolCalls: assistantRuns.toolCalls,
      proposalRentalId: assistantRuns.proposalRentalId,
      outcome: assistantRuns.outcome,
      durationMs: assistantRuns.durationMs,
      inputTokens: assistantRuns.inputTokens,
      outputTokens: assistantRuns.outputTokens,
      traceId: assistantRuns.traceId,
      error: assistantRuns.error,
    })
    .from(assistantRuns)
    .innerJoin(staffTable, eq(staffTable.id, assistantRuns.staffId))
    .where(and(eq(assistantRuns.shopId, shopId), gte(assistantRuns.askedAt, since)))
    .orderBy(desc(assistantRuns.askedAt), desc(assistantRuns.id));

  const count = (outcomes: AssistantOutcome[]) => rows.filter((row) => outcomes.includes(row.outcome)).length;
  const durations = rows.map((row) => row.durationMs).sort((a, b) => a - b);
  const percentile = (p: number) => (durations.length === 0 ? 0 : durations[Math.min(durations.length - 1, Math.floor(p * durations.length))]);
  const toolUse: Record<string, number> = {};
  for (const row of rows) for (const name of row.toolCalls) toolUse[name] = (toolUse[name] ?? 0) + 1;

  const byDay = [];
  for (let back = 13; back >= 0; back--) {
    const day = toDateValue(subDays(now, back));
    const onDay = rows.filter((row) => toDateValue(row.askedAt) === day);
    byDay.push({
      day,
      questions: onDay.length,
      proposals: onDay.filter((row) => row.proposalRentalId !== null).length,
      confirmed: onDay.filter((row) => row.outcome === "confirmed").length,
      failed: onDay.filter((row) => row.outcome === "failed").length,
    });
  }

  return {
    since: toTimestamp(since),
    totals: {
      questions: rows.length,
      proposed: count(["proposed", "confirmed", "dismissed"]),
      confirmed: count(["confirmed"]),
      dismissed: count(["dismissed"]),
      undecided: count(["proposed"]),
      failed: count(["failed"]),
      medianMs: percentile(0.5),
      p95Ms: percentile(0.95),
      inputTokens: rows.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0),
      outputTokens: rows.reduce((sum, row) => sum + (row.outputTokens ?? 0), 0),
    },
    toolUse,
    byDay,
    recent: rows.slice(0, 20).map((row) => ({ ...row, askedAt: toTimestamp(row.askedAt) })),
  };
}

export type AssistantMetrics = Awaited<ReturnType<typeof assistantMetrics>>;
