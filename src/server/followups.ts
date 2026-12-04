import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { isAIMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { format, parse, subDays } from "date-fns";
import { and, desc, eq, gte, inArray, isNotNull, or } from "drizzle-orm";
import { createAgent } from "langchain";
import { getCurrentRunTree, traceable } from "langsmith/traceable";
import { z } from "zod";
import { collectSteps, defaultModel, sendFeedback } from "./assistant";
import { assistantModel, followUpEveryDays, langsmithEnabled, mailRedirectTo } from "./config";
import { toDateValue, toTimestamp } from "./dates";
import type { Db } from "./db";
import { daysLate } from "./fees";
import { mailConfigured, mailProvider, sendMail } from "./mail";
import { kickRecordWriter, oweVersion } from "./records";
import { type Rental, RentalError, findRentals, lastExtensionDate, listOutRentals } from "./rentals";
import { type AssistantStep, customers, followUps, rentals, staff as staffTable } from "./schema";
import { type Shop, type Staff, listShops } from "./shops";

// The follow-up agent. Every morning (or on the Follow-ups page's button) it looks at each customer with
// overdue tools at a shop and, unless the customer was written to in the last few days, drafts them an
// email: which tools, how late, what it costs, how to extend. The draft waits on the Follow-ups page until a
// staff member approves or skips it; only approval sends. The agent never sends and never writes to a rental.

export interface DraftOptions {
  // Tests pass a scripted model so the tools and the recording run without an API key.
  model?: BaseChatModel;
  shopId?: number;
}

export interface DraftReport {
  drafted: Array<{ followUpId: number; customer: string }>;
  waiting: Array<{ customer: string; why: string }>;
  failed: Array<{ customer: string; error: string }>;
}

export type FollowUpStatus = (typeof followUps.$inferSelect)["status"];

interface Candidate {
  customer: { id: number; name: string; kind: "contractor" | "homeowner"; email: string | null; phone: string | null };
  rentals: Rental[];
}

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

// Dates and times as a person would write them in an email: "Monday, November 30", "7 AM".
function spokenDay(date: Date): string {
  return format(date, "EEEE, MMMM d");
}

function spokenTime(time: string): string {
  return format(parse(time, "HH:mm", new Date()), "h a");
}

// The customers at a shop who have overdue tools and have not been written to within the follow-up window.
async function candidates(db: Db, shopId: number, now: Date): Promise<{ due: Candidate[]; waiting: DraftReport["waiting"] }> {
  const overdue = (await listOutRentals(db, shopId)).filter((rental) => rental.dueAt < now);
  const byCustomer = new Map<number, Rental[]>();
  for (const rental of overdue) byCustomer.set(rental.customerId, [...(byCustomer.get(rental.customerId) ?? []), rental]);
  if (byCustomer.size === 0) return { due: [], waiting: [] };

  const recent = await db
    .select({ customerId: followUps.customerId, status: followUps.status, draftedAt: followUps.draftedAt })
    .from(followUps)
    .where(
      and(
        eq(followUps.shopId, shopId),
        inArray(followUps.customerId, [...byCustomer.keys()]),
        or(eq(followUps.status, "drafted"), gte(followUps.draftedAt, subDays(now, followUpEveryDays))),
      ),
    );
  const blocked = new Map<number, string>();
  for (const row of recent) {
    blocked.set(
      row.customerId,
      row.status === "drafted" ? "a draft is already waiting" : `written to on ${toDateValue(row.draftedAt)}, within the last ${followUpEveryDays} days`,
    );
  }

  const people = await db.select().from(customers).where(inArray(customers.id, [...byCustomer.keys()]));
  const due: Candidate[] = [];
  const waiting: DraftReport["waiting"] = [];
  for (const customer of people) {
    const why = blocked.get(customer.id);
    if (why) waiting.push({ customer: customer.name, why });
    else due.push({ customer, rentals: byCustomer.get(customer.id)! });
  }
  due.sort((a, b) => a.customer.name.localeCompare(b.customer.name));
  return { due, waiting };
}

function buildTools(db: Db, candidate: Candidate, now: Date, drafts: Array<{ subject: string; body: string }>) {
  const customerHistory = tool(
    async () => {
      const past = await db
        .select({ dueAt: rentals.dueAt, checkedInAt: rentals.checkedInAt, lateFeeCents: rentals.lateFeeCents })
        .from(rentals)
        .where(and(eq(rentals.customerId, candidate.customer.id), isNotNull(rentals.checkedInAt), gte(rentals.checkedInAt, subDays(now, 365))));
      const late = past.filter((rental) => rental.checkedInAt! > rental.dueAt);
      return JSON.stringify({
        rentals_returned_in_the_last_year: past.length,
        returned_late: late.length,
        late_fees_paid: money(past.reduce((sum, rental) => sum + (rental.lateFeeCents ?? 0), 0)),
      });
    },
    {
      name: "customer_history",
      description: "How this customer has rented over the last year: how many tools they returned, how many came back late, what late fees they paid.",
      schema: z.object({}),
    },
  );

  const previousFollowUps = tool(
    async () => {
      const rows = await db
        .select({ draftedAt: followUps.draftedAt, status: followUps.status, subject: followUps.subject, sentVia: followUps.sentVia })
        .from(followUps)
        .where(and(eq(followUps.customerId, candidate.customer.id), eq(followUps.status, "sent")))
        .orderBy(desc(followUps.draftedAt))
        .limit(5);
      return JSON.stringify(rows.map((row) => ({ sent_on: toDateValue(row.draftedAt), subject: row.subject })));
    },
    {
      name: "previous_follow_ups",
      description: "Follow-up emails already sent to this customer, newest first. Empty when this would be the first.",
      schema: z.object({}),
    },
  );

  const draftEmail = tool(
    async ({ subject, body }) => {
      drafts.push({ subject: subject.trim(), body: body.trim() });
      return JSON.stringify({ drafted: true, note: "A staff member will read it on the Follow-ups page and decide whether to send it." });
    },
    {
      name: "draft_email",
      description: "The email to the customer, ready for a staff member to approve. Call it once, with plain text.",
      schema: z.object({
        subject: z.string().min(1).max(120).describe("the subject line"),
        body: z.string().min(1).max(2000).describe("the email, plain text, with a greeting and a sign-off"),
      }),
    },
  );

  return [customerHistory, previousFollowUps, draftEmail];
}

function systemPrompt(shop: Shop, now: Date): string {
  return [
    `You write follow-up emails for Tallgrass Tool Rental, from its ${shop.name} shop, to customers whose rented tools are overdue.`,
    `A staff member reads every email on screen and decides whether to send it. You draft; you never send, and you cannot change a rental.`,
    `Today is ${spokenDay(now)}. The shop is open Monday to Saturday from ${spokenTime(shop.opensAt)} to ${spokenTime(shop.closesAt)}, closed Sunday.`,
    `The rules a customer should know: late days are charged at the tool's daily rate. If they call or come in to extend, the late days so far are not charged; an extension can reach at most 7 days past today, never a Sunday.`,
    `Write plain text, under 150 words, friendly and matter of fact, never threatening. Write dates the way they are given to you ("Monday, November 30"), never as numbers. Greet the customer by name. List each overdue tool on its own line with its due date and how many days late it is, and what the late days have cost so far. Say how to extend and what that saves them. Give the shop's hours and ask them to call, reply, or bring the tools back. Sign off as the ${shop.name} shop, Tallgrass Tool Rental.`,
    `Call customer_history and previous_follow_ups first. A customer who usually returns on time gets a light touch. If an earlier follow-up went unanswered, say so once and be a little firmer, still polite. Then call draft_email once. The subject line is short and says which tools are overdue. Do not invent tools, dates or amounts: use only what you are given.`,
  ].join("\n");
}

function facts(candidate: Candidate, now: Date): string {
  const lines = candidate.rentals.map((rental) => {
    const late = daysLate(rental.dueAt, now);
    return `- ${rental.toolName}: due ${spokenDay(rental.dueAt)}, ${late} days late, daily rate ${money(rental.dailyRateCents)}, late so far ${money(late * rental.dailyRateCents)}, extended ${rental.extensionCount} times before, an extension may reach ${spokenDay(lastExtensionDate(rental.dueAt, now))} at the latest`;
  });
  return [
    `Customer: ${candidate.customer.name} (${candidate.customer.kind}).`,
    `Overdue tools:`,
    ...lines,
    `Draft the follow-up email.`,
  ].join("\n");
}

type FollowUpRecord = Omit<typeof followUps.$inferInsert, "id">;

async function draftForCustomer(db: Db, shop: Shop, candidate: Candidate, now: Date, model: BaseChatModel | undefined): Promise<number> {
  const run = traceable(
    async (): Promise<number> => {
      const started = performance.now();
      const drafts: Array<{ subject: string; body: string }> = [];
      const prompt = systemPrompt(shop, now);
      const base = {
        shopId: shop.id,
        customerId: candidate.customer.id,
        rentalIds: candidate.rentals.map((rental) => rental.id),
        draftedAt: now,
        model: model ? model._llmType() : assistantModel,
        toEmail: candidate.customer.email,
        prompt,
        traceId: getCurrentRunTree()?.trace_id ?? null,
      };
      const agent = createAgent({ model: model ?? defaultModel(), tools: buildTools(db, candidate, now, drafts), systemPrompt: prompt });
      let record: FollowUpRecord;
      try {
        const result = await agent.invoke({ messages: [{ role: "user", content: facts(candidate, now) }] });
        let inputTokens = 0;
        let outputTokens = 0;
        for (const item of result.messages) {
          if (!isAIMessage(item)) continue;
          inputTokens += item.usage_metadata?.input_tokens ?? 0;
          outputTokens += item.usage_metadata?.output_tokens ?? 0;
        }
        const draft = drafts.at(-1);
        record = {
          ...base,
          subject: draft?.subject ?? "",
          body: draft?.body ?? "",
          steps: collectSteps(result.messages),
          durationMs: Math.round(performance.now() - started),
          inputTokens,
          outputTokens,
          status: draft ? "drafted" : "failed",
          error: draft ? null : "The model finished without drafting an email.",
        };
      } catch (error) {
        record = {
          ...base,
          subject: "",
          body: "",
          steps: [],
          durationMs: Math.round(performance.now() - started),
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      // The follow-up row, and a version of the agent's record: it drafted, or failed to.
      const id = await db.transaction(async (tx) => {
        const [row] = await tx.insert(followUps).values(record).returning({ id: followUps.id });
        const agent = { type: "agent", id: "follow-up-agent", model: record.model, prompt } as const;
        await oweVersion(tx, agent, record.status === "drafted" ? "drafted_follow_up" : "failed_to_draft", "follow_ups", row.id, now);
        return row.id;
      });
      kickRecordWriter(db);
      return id;
    },
    {
      name: "rental_desk_follow_up",
      run_type: "chain",
      metadata: { shop: shop.name, customer_id: candidate.customer.id, overdue_tools: candidate.rentals.length, model: assistantModel },
    },
  );
  return run();
}

// Draft for one customer at a shop regardless of the follow-up window: the eval uses this to put the agent
// in front of a chosen customer. Returns the follow-up's id, or null when the customer has nothing overdue there.
export async function draftFollowUpFor(db: Db, shopId: number, customerId: number, now: Date, model?: BaseChatModel): Promise<number | null> {
  const shop = (await listShops(db)).find((candidate) => candidate.id === shopId);
  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId));
  if (!shop || !customer) return null;
  const overdue = (await listOutRentals(db, shopId)).filter((rental) => rental.customerId === customerId && rental.dueAt < now);
  if (overdue.length === 0) return null;
  return draftForCustomer(db, shop, { customer, rentals: overdue }, now, model);
}

// The facts the agent is given about a customer, so the eval can check the draft against them.
export async function followUpFacts(db: Db, shopId: number, customerId: number, now: Date) {
  const overdue = (await listOutRentals(db, shopId)).filter((rental) => rental.customerId === customerId && rental.dueAt < now);
  return overdue.map((rental) => {
    const late = daysLate(rental.dueAt, now);
    return { toolName: rental.toolName, dueDay: spokenDay(rental.dueAt), daysLate: late, lateSoFar: money(late * rental.dailyRateCents) };
  });
}

// Draft follow-ups for one shop, or for every shop when none is given. Safe to run as often as you like:
// a customer gets at most one draft per follow-up window, and never a second while one is waiting.
export async function draftFollowUps(db: Db, now: Date, options: DraftOptions = {}): Promise<DraftReport> {
  const shops = (await listShops(db)).filter((shop) => options.shopId === undefined || shop.id === options.shopId);
  const report: DraftReport = { drafted: [], waiting: [], failed: [] };
  for (const shop of shops) {
    const { due, waiting } = await candidates(db, shop.id, now);
    report.waiting.push(...waiting);
    for (const candidate of due) {
      const followUpId = await draftForCustomer(db, shop, candidate, now, options.model);
      const [row] = await db.select({ status: followUps.status, error: followUps.error }).from(followUps).where(eq(followUps.id, followUpId));
      if (row.status === "failed") report.failed.push({ customer: candidate.customer.name, error: row.error ?? "unknown" });
      else report.drafted.push({ followUpId, customer: candidate.customer.name });
    }
  }
  return report;
}

const decidedBy = staffTable;

// The Follow-ups page for one shop: the drafts waiting for a decision, and what was decided in the last 30 days.
export async function listFollowUps(db: Db, shopId: number, now: Date) {
  const rows = await db
    .select({
      id: followUps.id,
      customerId: followUps.customerId,
      customerName: customers.name,
      customerKind: customers.kind,
      phone: customers.phone,
      rentalIds: followUps.rentalIds,
      draftedAt: followUps.draftedAt,
      model: followUps.model,
      toEmail: followUps.toEmail,
      subject: followUps.subject,
      body: followUps.body,
      prompt: followUps.prompt,
      steps: followUps.steps,
      traceId: followUps.traceId,
      durationMs: followUps.durationMs,
      inputTokens: followUps.inputTokens,
      outputTokens: followUps.outputTokens,
      status: followUps.status,
      decidedByName: decidedBy.name,
      decidedAt: followUps.decidedAt,
      sentVia: followUps.sentVia,
      skipReason: followUps.skipReason,
      error: followUps.error,
    })
    .from(followUps)
    .innerJoin(customers, eq(customers.id, followUps.customerId))
    .leftJoin(decidedBy, eq(decidedBy.id, followUps.decidedBy))
    .where(and(eq(followUps.shopId, shopId), or(eq(followUps.status, "drafted"), gte(followUps.draftedAt, subDays(now, 30)))))
    .orderBy(desc(followUps.draftedAt), desc(followUps.id));

  const wanted = await findRentals(db, [...new Set(rows.flatMap((row) => row.rentalIds))]);
  const rentalById = new Map(wanted.map((rental) => [rental.id, rental]));
  const view = (row: (typeof rows)[number]) => ({
    ...row,
    draftedAt: toTimestamp(row.draftedAt),
    decidedAt: row.decidedAt && toTimestamp(row.decidedAt),
    rentals: row.rentalIds
      .map((id) => rentalById.get(id))
      .filter((rental): rental is Rental => rental !== undefined)
      .map((rental) => ({
        id: rental.id,
        toolName: rental.toolName,
        dueAt: toTimestamp(rental.dueAt),
        daysLate: daysLate(rental.dueAt, rental.checkedInAt ?? now),
        returned: rental.checkedInAt !== null,
      })),
  });
  return {
    everyDays: followUpEveryDays,
    canSend: mailConfigured,
    mailProvider,
    mailRedirectTo,
    pending: rows.filter((row) => row.status === "drafted").map(view),
    recent: rows.filter((row) => row.status !== "drafted").map(view),
  };
}

export type FollowUpList = Awaited<ReturnType<typeof listFollowUps>>;
export type FollowUpView = FollowUpList["pending"][number];

export interface Decision {
  decision: "approved" | "skipped";
  // The staff member may edit the draft before approving it; what is sent is what is recorded.
  subject?: string;
  body?: string;
  // On a skip: why, in the staff member's words. Optional, but the golden set is built from these.
  reason?: string;
}

// A staff member's decision on a draft. Approving sends the email (through the provider, or to the log
// when none is configured) and records who sent it and when; skipping only records. Either way the decision
// reaches LangSmith as feedback on the agent's trace.
export async function decideFollowUp(db: Db, staff: Staff, followUpId: number, decision: Decision, now: Date): Promise<void> {
  const [row] = await db
    .select()
    .from(followUps)
    .where(and(eq(followUps.id, followUpId), eq(followUps.shopId, staff.shopId)));
  if (!row) throw new RentalError("not_found", "No such follow-up at this shop.");
  if (row.status !== "drafted") throw new RentalError("already_decided", "This follow-up has already been decided.");

  const reason = (decision.reason ?? "").trim() || null;
  if (decision.decision === "skipped") {
    await db.transaction(async (tx) => {
      await tx.update(followUps).set({ status: "skipped", decidedBy: staff.id, decidedAt: now, skipReason: reason }).where(eq(followUps.id, row.id));
      await oweVersion(tx, { type: "staff", id: staff.id }, "skipped_follow_up", "follow_ups", row.id, now);
    });
  } else {
    if (!row.toEmail) throw new RentalError("no_email", "This customer has no email address on file. Call them instead, and skip the draft.");
    const subject = (decision.subject ?? row.subject).trim();
    const body = (decision.body ?? row.body).trim();
    if (subject === "" || body === "") throw new RentalError("invalid_due_date", "The subject and the body cannot be empty.");
    let sentVia: string;
    try {
      sentVia = await sendMail({ to: row.toEmail, subject, text: body });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await db.update(followUps).set({ error: message }).where(eq(followUps.id, row.id));
      throw new RentalError("send_failed", `The email was not sent: ${message}`);
    }
    await db.transaction(async (tx) => {
      await tx
        .update(followUps)
        .set({ status: "sent", subject, body, sentVia, decidedBy: staff.id, decidedAt: now, error: null })
        .where(eq(followUps.id, row.id));
      await oweVersion(tx, { type: "staff", id: staff.id }, "sent_follow_up", "follow_ups", row.id, now);
    });
  }
  // The staff member's record gets its version for the decision.
  kickRecordWriter(db);
  if (row.traceId && langsmithEnabled) {
    const comment = `${staff.name} ${decision.decision} the follow-up email${reason ? `: ${reason}` : ""}`;
    void sendFeedback(row.traceId, "staff_approved", decision.decision === "approved" ? 1 : 0, comment);
  }
}

// The follow-up numbers for the metrics page: one shop, the last 30 days.
export async function followUpMetrics(db: Db, shopId: number, now: Date) {
  const rows = await db
    .select({ status: followUps.status })
    .from(followUps)
    .where(and(eq(followUps.shopId, shopId), gte(followUps.draftedAt, subDays(now, 30))));
  const count = (status: FollowUpStatus) => rows.filter((row) => row.status === status).length;
  return { drafted: rows.length, pending: count("drafted"), sent: count("sent"), skipped: count("skipped"), failed: count("failed") };
}

export type FollowUpMetrics = Awaited<ReturnType<typeof followUpMetrics>>;

// Kept for the page's type imports.
export type { AssistantStep };
