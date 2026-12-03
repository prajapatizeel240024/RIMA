import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, describe, expect, test } from "vitest";
import { app } from "../src/server/app";
import { db, pool } from "../src/server/db";
import { experimentGrid, listExperiments, recordExperiment } from "../src/server/evals";
import type { Env } from "../src/server/http";
import { evalRuns } from "../src/server/schema";
import { listStaff } from "../src/server/shops";

// Needs the development database; skipped without it. Records one made-up experiment and removes it after.
const databaseReachable = await pool.query("select 1").then(
  () => true,
  () => false,
);

describe.skipIf(!databaseReachable)("the golden-set results in the app", () => {
  const experiment = `test-${Date.now()}`;
  const now = new Date();
  const server = new Hono<Env>()
    .use(async (c, next) => {
      c.set("now", now);
      await next();
    })
    .route("/app", app);

  afterAll(async () => {
    await db.delete(evalRuns).where(eq(evalRuns.experiment, experiment));
    await pool.end();
  });

  test("a recorded run is listed, gridded with averages, and served to a signed-in staff member", async () => {
    await recordExperiment(db, { agent: "assistant", experiment, model: "scripted", ranAt: now }, [
      { caseId: "one", kind: "extend", input: "Extend it", output: "Drafted.", scores: { proposal_correct: 1, no_write: 1, pass: 1 }, runId: null },
      { caseId: "two", kind: "history", input: "Was it extended?", output: "No.", scores: { proposal_correct: 0, no_write: 1, pass: 0 } },
      { caseId: "three", kind: "extend", input: "Extend the other", skipped: "nothing out" },
    ]);

    const listed = (await listExperiments(db)).find((row) => row.experiment === experiment);
    expect(listed).toMatchObject({ agent: "assistant", model: "scripted", cases: 3, passed: 1, skipped: 1 });

    const grid = (await experimentGrid(db, "assistant", experiment))!;
    expect(grid.checks).toEqual(["proposal_correct", "no_write", "pass"]);
    expect(grid.averages).toEqual({ proposal_correct: 0.5, no_write: 1, pass: 0.5 });
    expect(grid).toMatchObject({ passed: 1, scored: 2, skipped: 1 });
    expect(grid.cases.map((row) => row.pass)).toEqual([true, false, null]);
    expect(await experimentGrid(db, "followup", experiment)).toBeNull();

    const [staff] = await listStaff(db);
    const cookie = `staff_id=${staff.id}`;
    const list = await server.request("/app/assistant/evals", { headers: { cookie } });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { experiments: { experiment: string }[] }).experiments.some((row) => row.experiment === experiment)).toBe(true);
    const detail = await server.request(`/app/assistant/evals/assistant/${experiment}`, { headers: { cookie } });
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as { passed: number }).passed).toBe(1);
    expect((await server.request(`/app/assistant/evals/followup/${experiment}`, { headers: { cookie } })).status).toBe(404);
    expect((await server.request(`/app/assistant/evals/nobody/${experiment}`, { headers: { cookie } })).status).toBe(404);
    expect((await server.request("/app/assistant/evals")).status).toBe(401);
  });
});
