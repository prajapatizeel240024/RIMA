import { format, parseISO } from "date-fns";
import { sql } from "drizzle-orm";
import { boolean, check, customType, index, integer, jsonb, pgTable, text, time, unique } from "drizzle-orm/pg-core";

// Drizzle's own timestamp type reads a value without a time zone as UTC. These columns hold local shop
// time, so they are read and written in the time zone of the machine.
export const localTimestamp = customType<{ data: Date; driverData: string }>({
  dataType: () => "timestamp",
  fromDriver: (value) => parseISO(value.replace(" ", "T")),
  toDriver: (value) => format(value, "yyyy-MM-dd HH:mm:ss.SSS"),
});

export const shops = pgTable("shops", {
  id: integer().primaryKey().generatedByDefaultAsIdentity(),
  name: text().notNull().unique(),
  opensAt: time("opens_at").notNull(),
  closesAt: time("closes_at").notNull(),
});

export const staff = pgTable(
  "staff",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    name: text().notNull(),
    shopId: integer("shop_id")
      .notNull()
      .references(() => shops.id),
    role: text({ enum: ["counter", "shop_lead"] }).notNull(),
    // How many versions of this person's record exist (see record_versions). Bumped inside the same
    // transaction as the action it records, so a version number is never handed out twice.
    recordVersion: integer("record_version").notNull().default(0),
  },
  (table) => [check("staff_role_check", sql`${table.role} in ('counter', 'shop_lead')`)],
);

export const customers = pgTable(
  "customers",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    name: text().notNull(),
    kind: text({ enum: ["contractor", "homeowner"] }).notNull(),
    phone: text(),
    email: text(),
  },
  (table) => [check("customers_kind_check", sql`${table.kind} in ('contractor', 'homeowner')`)],
);

export const tools = pgTable(
  "tools",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    name: text().notNull().unique(),
    category: text().notNull(),
    dailyRateCents: integer("daily_rate_cents").notNull(),
  },
  (table) => [check("tools_daily_rate_cents_check", sql`${table.dailyRateCents} > 0`)],
);

export const rentals = pgTable(
  "rentals",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    shopId: integer("shop_id")
      .notNull()
      .references(() => shops.id),
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    toolId: integer("tool_id")
      .notNull()
      .references(() => tools.id),
    checkedOutAt: localTimestamp("checked_out_at").notNull(),
    checkedOutBy: integer("checked_out_by")
      .notNull()
      .references(() => staff.id),
    dueAt: localTimestamp("due_at").notNull(),
    checkedInAt: localTimestamp("checked_in_at"),
    checkedInBy: integer("checked_in_by").references(() => staff.id),
    lateFeeCents: integer("late_fee_cents"),
    poNumber: text("po_number"),
    note: text(),
  },
  (table) => [
    check("rentals_late_fee_cents_check", sql`${table.lateFeeCents} >= 0`),
    check("rentals_due_after_check_out", sql`${table.dueAt} > ${table.checkedOutAt}`),
    check("rentals_checked_in_by_someone", sql`(${table.checkedInAt} is null) = (${table.checkedInBy} is null)`),
    check("rentals_checked_in_with_fee", sql`(${table.checkedInAt} is null) = (${table.lateFeeCents} is null)`),
    index("rentals_out_idx")
      .on(table.shopId, table.dueAt)
      .where(sql`${table.checkedInAt} is null`),
    index("rentals_due_idx").on(table.dueAt, table.id),
    index("rentals_customer_idx").on(table.customerId, table.checkedOutAt),
    index("rentals_checked_in_idx").on(table.checkedInAt),
  ],
);

// One row per time a rental's due date was pushed out past the week a rental normally lasts. The
// rental's own due_at stays the current due date; this table is the record of who moved it and when.
export const rentalExtensions = pgTable(
  "rental_extensions",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    rentalId: integer("rental_id")
      .notNull()
      .references(() => rentals.id),
    extendedAt: localTimestamp("extended_at").notNull(),
    extendedBy: integer("extended_by")
      .notNull()
      .references(() => staff.id),
    previousDueAt: localTimestamp("previous_due_at").notNull(),
    newDueAt: localTimestamp("new_due_at").notNull(),
    reason: text(),
  },
  (table) => [
    check("rental_extensions_moves_later", sql`${table.newDueAt} > ${table.previousDueAt}`),
    index("rental_extensions_rental_idx").on(table.rentalId, table.extendedAt),
  ],
);

export interface AssistantStep {
  tool: string;
  input: Record<string, unknown>;
  output: string;
}

// One row per question put to the desk assistant: what was asked, what came back, what it cost, and what the
// staff member did with a drafted extension. The metrics page reads this; LangSmith holds the full trace.
export const assistantRuns = pgTable(
  "assistant_runs",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    askedAt: localTimestamp("asked_at").notNull(),
    staffId: integer("staff_id")
      .notNull()
      .references(() => staff.id),
    shopId: integer("shop_id")
      .notNull()
      .references(() => shops.id),
    model: text().notNull(),
    question: text().notNull(),
    reply: text().notNull(),
    toolCalls: jsonb("tool_calls").$type<string[]>().notNull(),
    // The system prompt the model saw and each tool call with its input and output: the source of the reply.
    prompt: text(),
    steps: jsonb().$type<AssistantStep[]>(),
    proposalRentalId: integer("proposal_rental_id").references(() => rentals.id),
    proposalDueAt: localTimestamp("proposal_due_at"),
    outcome: text({ enum: ["answered", "proposed", "confirmed", "dismissed", "failed"] }).notNull(),
    outcomeAt: localTimestamp("outcome_at"),
    durationMs: integer("duration_ms").notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    traceId: text("trace_id"),
    error: text(),
  },
  (table) => [index("assistant_runs_shop_idx").on(table.shopId, table.askedAt)],
);

// One row per follow-up email drafted for a customer with overdue tools at a shop: the draft, where it came
// from (the prompt and the tool calls), and what a staff member did with it. Nothing is sent until a staff
// member approves it, so the record of a sent email names a person.
export const followUps = pgTable(
  "follow_ups",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    shopId: integer("shop_id")
      .notNull()
      .references(() => shops.id),
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    rentalIds: jsonb("rental_ids").$type<number[]>().notNull(),
    draftedAt: localTimestamp("drafted_at").notNull(),
    model: text().notNull(),
    toEmail: text("to_email"),
    subject: text().notNull(),
    body: text().notNull(),
    prompt: text().notNull(),
    steps: jsonb().$type<AssistantStep[]>().notNull(),
    traceId: text("trace_id"),
    durationMs: integer("duration_ms").notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    // drafted: waiting for a staff member. sent: approved and sent. skipped: a staff member said no.
    // failed: the model did not produce a draft.
    status: text({ enum: ["drafted", "sent", "skipped", "failed"] }).notNull(),
    decidedBy: integer("decided_by").references(() => staff.id),
    decidedAt: localTimestamp("decided_at"),
    sentVia: text("sent_via"),
    // Why a staff member skipped it, in their words. Skips are where the golden cases come from.
    skipReason: text("skip_reason"),
    error: text(),
  },
  (table) => [
    index("follow_ups_shop_idx").on(table.shopId, table.draftedAt),
    index("follow_ups_customer_idx").on(table.customerId, table.draftedAt),
  ],
);

// One row per golden case per eval run. Both eval runners write here whether or not LangSmith is on, so the
// Golden set page can show every experiment, as LangSmith shows it, from the app's own record. `scores` holds
// each deterministic check by name (1 or 0); `pass` is their conjunction; both are null for a skipped case.
export const evalRuns = pgTable(
  "eval_runs",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    agent: text({ enum: ["assistant", "followup"] }).notNull(),
    // The experiment name, the same one LangSmith shows when it recorded the run.
    experiment: text().notNull(),
    model: text().notNull(),
    ranAt: localTimestamp("ran_at").notNull(),
    caseId: text("case_id").notNull(),
    kind: text().notNull(),
    // The question put to the assistant, or the customer the follow-up was drafted for.
    input: text().notNull(),
    // The reply, or the drafted email.
    output: text(),
    skipped: text(),
    scores: jsonb().$type<Record<string, number>>(),
    pass: boolean(),
    traceId: text("trace_id"),
    // The assistant_runs row the case produced, and the shop it belongs to, so the page can open it.
    runId: integer("run_id"),
    shopId: integer("shop_id"),
  },
  (table) => [index("eval_runs_experiment_idx").on(table.agent, table.ranAt, table.experiment)],
);

// The two agents, as actors with a record of their own: each answer or draft is a version of the agent's
// record, the same way each extension is a version of a staff member's. The model and prompt hash are the
// ones the agent last ran with.
export const agents = pgTable("agents", {
  id: text({ enum: ["desk-assistant", "follow-up-agent"] }).primaryKey(),
  name: text().notNull(),
  model: text().notNull(),
  promptSha256: text("prompt_sha256").notNull(),
  recordVersion: integer("record_version").notNull().default(0),
});

// One row per version of an actor's record: owed inside the transaction that recorded the action, written
// afterwards as a YAML file nobody edits (records/staff/7-maria-lopez/v0017.yaml). Postgres holds the facts
// and hands out the version numbers; the files are the copy outside the database that stays as written.
export const recordVersions = pgTable(
  "record_versions",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    actorType: text("actor_type", { enum: ["staff", "agent"] }).notNull(),
    // staff.id as text, or agents.id
    actorId: text("actor_id").notNull(),
    version: integer().notNull(),
    action: text().notNull(),
    sourceTable: text("source_table").notNull(),
    sourceId: integer("source_id").notNull(),
    owedAt: localTimestamp("owed_at").notNull(),
    // Filled in once the file is written. Null means the writer still owes it.
    path: text(),
    sha256: text(),
    writtenAt: localTimestamp("written_at"),
    error: text(),
  },
  (table) => [
    unique("record_versions_one_number").on(table.actorType, table.actorId, table.version),
    unique("record_versions_one_per_event").on(table.actorType, table.actorId, table.action, table.sourceTable, table.sourceId),
    index("record_versions_owed_idx").on(table.writtenAt),
  ],
);
