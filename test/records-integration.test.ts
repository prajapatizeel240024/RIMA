import fs from "node:fs/promises";
import path from "node:path";
import { addDays, max } from "date-fns";
import { and, eq, gte, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parse } from "yaml";
import { askAssistant, recordOutcome } from "../src/server/assistant";
import { recordStoreRoot } from "../src/server/config";
import { toDateValue } from "../src/server/dates";
import { db, pool } from "../src/server/db";
import { decideFollowUp, draftFollowUpFor } from "../src/server/followups";
import { checkRecords, recordFolder, sha256, writeOwedRecords } from "../src/server/records";
import { type Rental, extendRental, extensionProblem, listOutRentals } from "../src/server/rentals";
import { assistantRuns, followUps, recordVersions, rentalExtensions, rentals, staff as staffTable } from "../src/server/schema";
import { type Staff, findStaff } from "../src/server/shops";
import { forgetRecordsSince } from "./records-helpers";
import { ScriptedChatModel } from "./scripted-model";

// These tests need the development database (docker compose up -d, npm run setup). Without it they are
// skipped. The record files go to .bucket-test (see vite.config.ts), never to bucket/.
const databaseReachable = await pool.query("select 1").then(
  () => true,
  () => false,
);

function firstAllowedDay(dueAt: Date, now: Date): string {
  for (let ahead = 1; ahead <= 3; ahead++) {
    const candidate = toDateValue(addDays(max([dueAt, now]), ahead));
    if (extensionProblem(candidate, dueAt, now) === null) return candidate;
  }
  throw new Error("No allowed day within three days.");
}

function fileName(version: number): string {
  return `v${String(version).padStart(4, "0")}.yaml`;
}

type Doc = { version: number; previous: string | null; written_at: string; totals: Record<string, number>; change: Record<string, unknown> } & Record<string, unknown>;

describe.skipIf(!databaseReachable)("the record nobody can edit", () => {
  const now = new Date();
  const startedAt = new Date(now.getTime() - 1000);
  let me: Staff;
  let out: Rental[];
  const touched: Rental[] = [];

  async function counter(): Promise<number> {
    const [row] = await db.select({ version: staffTable.recordVersion }).from(staffTable).where(eq(staffTable.id, me.id));
    return row.version;
  }
  function versionsOf(sourceTable: string, sourceId: number) {
    return db
      .select()
      .from(recordVersions)
      .where(and(eq(recordVersions.sourceTable, sourceTable), eq(recordVersions.sourceId, sourceId)))
      .orderBy(recordVersions.id);
  }
  async function readDoc(relative: string): Promise<{ text: string; doc: Doc }> {
    const text = await fs.readFile(path.join(recordStoreRoot, relative), "utf8");
    return { text, doc: parse(text) as Doc };
  }
  function nextRental(): Rental {
    const rental = out.find((candidate) => !touched.includes(candidate))!;
    touched.push(rental);
    return rental;
  }

  beforeAll(async () => {
    me = (await findStaff(db, 3))!;
    // Every rental still out at the shop, the ones not yet overdue first: extending is allowed either way.
    out = (await listOutRentals(db, me.shopId)).sort((a, b) => Number(a.dueAt < now) - Number(b.dueAt < now));
  });

  afterAll(async () => {
    for (const rental of touched) {
      await db.delete(rentalExtensions).where(and(eq(rentalExtensions.rentalId, rental.id), gte(rentalExtensions.extendedAt, startedAt)));
      await db.update(rentals).set({ dueAt: rental.dueAt }).where(eq(rentals.id, rental.id));
    }
    await db.delete(assistantRuns).where(and(eq(assistantRuns.model, "scripted"), gte(assistantRuns.askedAt, startedAt)));
    await db.delete(followUps).where(and(eq(followUps.model, "scripted"), gte(followUps.draftedAt, startedAt)));
    await forgetRecordsSince(startedAt);
    await pool.end();
  });

  test("an extension is the next version of the staff member's record, written once as YAML", async () => {
    const before = await counter();
    const rental = nextRental();
    const dueDate = firstAllowedDay(rental.dueAt, now);

    expect(await extendRental(db, me, rental.id, { dueDate, reason: "The job ran long" }, now)).toBe(true);
    // The number was taken in the same transaction as the extension.
    expect(await counter()).toBe(before + 1);
    const [extension] = await db.select({ id: rentalExtensions.id }).from(rentalExtensions).where(eq(rentalExtensions.rentalId, rental.id)).orderBy(rentalExtensions.id);
    let [owed] = await versionsOf("rental_extensions", extension.id);
    expect(owed).toMatchObject({ actorType: "staff", actorId: String(me.id), version: before + 1, action: "extension", writtenAt: null, path: null });

    // The kiosk's repeat of the same request records nothing, so no version either.
    expect(await extendRental(db, me, rental.id, { dueDate, reason: "The job ran long" }, now)).toBe(false);
    expect(await counter()).toBe(before + 1);

    const report = await writeOwedRecords(db);
    expect(report.failed).toEqual([]);
    [owed] = await versionsOf("rental_extensions", extension.id);
    expect(owed.path).toBe(`${recordFolder("staff", String(me.id), me.name)}/${fileName(before + 1)}`);
    expect(owed.writtenAt).not.toBeNull();

    const { text, doc } = await readDoc(owed.path!);
    expect(sha256(text)).toBe(owed.sha256);
    expect(doc.version).toBe(before + 1);
    expect(doc.previous).toBe(before > 0 ? fileName(before) : null);
    expect(doc.staff).toMatchObject({ id: me.id, name: me.name, shop: me.shopName });
    expect(doc.totals.versions).toBe(before + 1);
    expect(doc.totals.extension).toBeGreaterThanOrEqual(1);
    expect(doc.change).toMatchObject({
      action: "extension",
      by: { staff: me.id, name: me.name },
      rental: { id: rental.id, customer: rental.customerName, tool: rental.toolName },
      reason: "The job ran long",
      db_row: `rental_extensions/${extension.id}`,
    });
    expect(doc.change.new_due_at).toMatch(new RegExp(`^${dueDate}`));
    // latest.yaml is a copy of the newest version.
    expect(await fs.readFile(path.join(recordStoreRoot, path.dirname(owed.path!), "latest.yaml"), "utf8")).toBe(text);

    // Versions written before the test, by the app or an eval run, live in the real bucket, not in .bucket-test,
    // so the check may list them as missing here; the test's own file must not be among them.
    const check = await checkRecords(db);
    const mine = check.actors.find((actor) => actor.actorType === "staff" && actor.actorId === String(me.id))!;
    expect(mine).toMatchObject({ expected: before + 1, written: before + 1, owed: 0, errors: [] });
    expect(mine.mismatched).not.toContain(owed.path);
  });

  test("a question is a version of the person's record and one of the agent's; so is the decision", async () => {
    const asked = await askAssistant(db, me, "Which rentals are overdue?", now, {
      model: new ScriptedChatModel([{ tools: [{ name: "list_rentals_out", args: { only: "overdue" } }] }, { text: "A few." }]),
    });
    const pair = await versionsOf("assistant_runs", asked.runId);
    expect(pair.map((row) => [row.actorType, row.actorId, row.action])).toEqual([
      ["staff", String(me.id), "asked_assistant"],
      ["agent", "desk-assistant", "answered"],
    ]);

    expect((await writeOwedRecords(db)).failed).toEqual([]);
    const [, agentVersion] = await versionsOf("assistant_runs", asked.runId);
    const { doc } = await readDoc(agentVersion.path!);
    expect(doc.agent).toMatchObject({ id: "desk-assistant", model: "scripted", can_write: false });
    expect((doc.agent as { tools: string[] }).tools).toContain("propose_extension");
    expect(doc.change).toMatchObject({ action: "answered", question: "Which rentals are overdue?", tool_calls: ["list_rentals_out"], reply: "A few.", outcome: "answered" });

    // A drafted extension the staff member confirms: two more versions, one each, on the same run.
    const rental = nextRental();
    const proposed = await askAssistant(db, me, `Extend ${rental.customerName}'s ${rental.toolName}`, now, {
      model: new ScriptedChatModel([
        { tools: [{ name: "propose_extension", args: { rental_id: rental.id, new_due_date: firstAllowedDay(rental.dueAt, now) } }] },
        { text: "Drafted." },
      ]),
    });
    expect(proposed.proposal).not.toBeNull();
    await recordOutcome(db, me, proposed.runId, "confirmed", now);
    expect((await versionsOf("assistant_runs", proposed.runId)).map((row) => row.action)).toEqual(["asked_assistant", "answered", "confirmed_proposal", "proposal_confirmed"]);
    expect((await writeOwedRecords(db)).failed).toEqual([]);
    const four = await versionsOf("assistant_runs", proposed.runId);
    const { doc: confirmed } = await readDoc(four[3].path!);
    expect(confirmed.change).toMatchObject({ action: "proposal_confirmed", outcome: "confirmed", proposal: { rental: rental.id } });
  });

  test("a follow-up draft is the agent's version; the decision on it is the staff member's", async () => {
    const overdue = (await listOutRentals(db, me.shopId)).filter((rental) => rental.dueAt < now);
    if (overdue.length === 0) return;
    const customerId = overdue[0].customerId;
    const model = new ScriptedChatModel([
      { tools: [{ name: "customer_history", args: {} }, { name: "previous_follow_ups", args: {} }] },
      { tools: [{ name: "draft_email", args: { subject: "Overdue tools", body: "Hello,\n\nplease bring the tools back.\n\nThe shop" } }] },
      { text: "Drafted." },
    ]);
    const followUpId = (await draftFollowUpFor(db, me.shopId, customerId, now, model))!;
    expect(followUpId).toBeTypeOf("number");
    expect((await versionsOf("follow_ups", followUpId)).map((row) => [row.actorType, row.action])).toEqual([["agent", "drafted_follow_up"]]);

    await decideFollowUp(db, me, followUpId, { decision: "skipped", reason: "They already called" }, now);
    expect((await versionsOf("follow_ups", followUpId)).map((row) => [row.actorType, row.actorId, row.action])).toEqual([
      ["agent", "follow-up-agent", "drafted_follow_up"],
      ["staff", String(me.id), "skipped_follow_up"],
    ]);
    expect((await writeOwedRecords(db)).failed).toEqual([]);
    const rows = await versionsOf("follow_ups", followUpId);
    const { doc } = await readDoc(rows[1].path!);
    expect(doc.change).toMatchObject({ action: "skipped_follow_up", status: "skipped", skip_reason: "They already called", decided_by: { staff: me.id, name: me.name } });
    const { doc: drafted } = await readDoc(rows[0].path!);
    expect(drafted.agent).toMatchObject({ id: "follow-up-agent", can_write: false });
    expect(drafted.change).toMatchObject({ action: "drafted_follow_up", subject: "Overdue tools", tool_calls: ["customer_history", "previous_follow_ups", "draft_email"] });
  });

  test("a name is written once: a file that already holds something else is refused and stays owed", async () => {
    const rental = nextRental();
    expect(await extendRental(db, me, rental.id, { dueDate: firstAllowedDay(rental.dueAt, now), reason: null }, now)).toBe(true);
    const version = await counter();
    const relative = `${recordFolder("staff", String(me.id), me.name)}/${fileName(version)}`;
    const full = path.join(recordStoreRoot, relative);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, "version: 999\nchange:\n  db_row: nothing/0\n");

    const refused = await writeOwedRecords(db);
    expect(refused.failed).toHaveLength(1);
    expect(refused.failed[0].error).toMatch(/written once/);
    const [row] = await db.select().from(recordVersions).where(and(eq(recordVersions.actorId, String(me.id)), eq(recordVersions.version, version)));
    expect(row).toMatchObject({ writtenAt: null, path: null });
    expect(row.error).toMatch(/written once/);
    // The file was left exactly as it was.
    expect(await fs.readFile(full, "utf8")).toBe("version: 999\nchange:\n  db_row: nothing/0\n");
    const failing = (await checkRecords(db)).actors.find((actor) => actor.actorId === String(me.id))!;
    expect(failing).toMatchObject({ ok: false, owed: 1 });
    expect(failing.errors).toEqual([{ version, error: row.error }]);

    // Once the stranger is gone the version is written on the next pass, and the record is whole again.
    await fs.rm(full);
    expect(await writeOwedRecords(db)).toEqual({ written: 1, failed: [] });
    const whole = (await checkRecords(db)).actors.find((actor) => actor.actorId === String(me.id))!;
    expect(whole).toMatchObject({ owed: 0, errors: [] });
    expect(whole.mismatched).not.toContain(relative);
  });

  test("version numbers are handed out one at a time, even for actions at the same moment", async () => {
    const before = await counter();
    const four = [nextRental(), nextRental(), nextRental(), nextRental()];
    const results = await Promise.all(four.map((rental) => extendRental(db, me, rental.id, { dueDate: firstAllowedDay(rental.dueAt, now), reason: null }, now)));
    expect(results).toEqual([true, true, true, true]);
    const ids = (await db.select({ id: rentalExtensions.id }).from(rentalExtensions).where(and(inArray(rentalExtensions.rentalId, four.map((rental) => rental.id)), gte(rentalExtensions.extendedAt, startedAt)))).map((row) => row.id);
    const versions = (await db.select({ version: recordVersions.version }).from(recordVersions).where(and(eq(recordVersions.sourceTable, "rental_extensions"), inArray(recordVersions.sourceId, ids))))
      .map((row) => row.version)
      .sort((a, b) => a - b);
    expect(versions).toEqual([before + 1, before + 2, before + 3, before + 4]);
    expect(await counter()).toBe(before + 4);
    expect((await writeOwedRecords(db)).failed).toEqual([]);
  });
});
