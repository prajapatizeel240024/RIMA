import { ChatAnthropic } from "@langchain/anthropic";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { isAIMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { setHours, subDays } from "date-fns";
import { and, desc, eq, gte } from "drizzle-orm";
import { createAgent } from "langchain";
import { Client } from "langsmith";
import { getCurrentRunTree, traceable } from "langsmith/traceable";
import { z } from "zod";
import { assistantModel, langsmithEnabled } from "./config";
import { parseDate, toDateValue, toTimestamp } from "./dates";
import type { Db } from "./db";
import { daysLate } from "./fees";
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
import { assistantRuns, staff as staffTable } from "./schema";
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
    `When asked to extend, find the rental, resolve the date the customer wants (for a relative date like "next Tuesday", count from today), then call propose_extension. If the date breaks a rule, say what the rule is and offer the nearest allowed day.`,
    `Answer briefly and plainly, as a colleague at the counter would. Use the customer's and tool's names, not ids. Do not invent rentals or dates.`,
  ].join("\n");
}

function defaultModel(): BaseChatModel {
  return new ChatAnthropic({ model: assistantModel, maxTokens: 4096, thinking: { type: "adaptive" } });
}

type RunRecord = Omit<typeof assistantRuns.$inferInsert, "id">;

async function recordRun(db: Db, record: RunRecord): Promise<number> {
  const [row] = await db.insert(assistantRuns).values(record).returning({ id: assistantRuns.id });
  return row.id;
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
      const agent = createAgent({
        model: options.model ?? defaultModel(),
        tools: buildTools(db, staff, now, proposals),
        systemPrompt: systemPrompt(staff, now),
      });
      try {
        const result = await agent.invoke({ messages: [{ role: "user", content: question }] });
        const toolCalls: string[] = [];
        let inputTokens = 0;
        let outputTokens = 0;
        for (const item of result.messages) {
          if (!isAIMessage(item)) continue;
          for (const call of item.tool_calls ?? []) toolCalls.push(call.name);
          inputTokens += item.usage_metadata?.input_tokens ?? 0;
          outputTokens += item.usage_metadata?.output_tokens ?? 0;
        }
        const last = result.messages.at(-1);
        const reply = last ? last.text : "";
        const proposal = proposals.at(-1) ?? null;
        const runId = await recordRun(db, {
          ...base,
          reply,
          toolCalls,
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
    .select({ id: assistantRuns.id, traceId: assistantRuns.traceId, proposalRentalId: assistantRuns.proposalRentalId })
    .from(assistantRuns)
    .where(and(eq(assistantRuns.id, runId), eq(assistantRuns.staffId, staff.id)));
  if (!run) throw new RentalError("not_found", "No such assistant run.");
  if (!run.proposalRentalId) return;
  await db.update(assistantRuns).set({ outcome, outcomeAt: now }).where(eq(assistantRuns.id, run.id));
  if (run.traceId && langsmithEnabled) await sendFeedback(run.traceId, outcome, staff);
}

async function sendFeedback(traceId: string, outcome: "confirmed" | "dismissed", staff: Staff): Promise<void> {
  try {
    const client = new Client();
    const trace = await client.readRun(traceId);
    if (!trace.session_id) return;
    await client.createFeedback({
      runId: traceId,
      sessionId: trace.session_id,
      key: "staff_confirmed",
      score: outcome === "confirmed" ? 1 : 0,
      comment: `${staff.name} ${outcome} the drafted extension`,
      feedbackSourceType: "app",
    });
  } catch (error) {
    // Feedback is a nice-to-have on top of the record in Postgres; the staff member's click must not fail on it.
    console.error("Could not send feedback to LangSmith:", error);
  }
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
