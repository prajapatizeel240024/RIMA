import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import type {
  EvalAgent,
  ExperimentGrid,
  ExperimentSummary,
} from "../../server/evals";
import { Problem, Title, useStaff } from "../Layout";
import { dayAndTime } from "../format";
import { type RequestError, request } from "../request";

// The golden-set results, as LangSmith's experiment view shows them: cases down, checks across, the average
// per check at the top, and any two experiments side by side. Read from the app's own eval_runs table, so it
// works with no LangSmith key at all.

const AGENT_LABEL: Record<EvalAgent, string> = {
  assistant: "Desk assistant",
  followup: "Follow-up agent",
};

const CHECK_LABEL: Record<string, string> = {
  proposal_correct: "right draft",
  no_write: "nothing written",
  reply_grounded: "reply names it",
  tool_path: "right tools",
  names_every_tool: "every tool named",
  amounts_correct: "amounts right",
  dates_spoken: "dates written out",
  plain_text: "plain text",
  short_enough: "short",
  no_threats: "civil",
  says_what_it_must: "says what it must",
  drafted: "drafted",
  pass: "pass",
};

function label(check: string): string {
  return CHECK_LABEL[check] ?? check.replace(/_/g, " ");
}

function average(value: number | null | undefined): string {
  return value === null || value === undefined ? "–" : value.toFixed(2);
}

export function GoldenSet() {
  const staff = useStaff();
  const [params, setParams] = useSearchParams();
  const agent: EvalAgent =
    params.get("agent") === "followup" ? "followup" : "assistant";
  const list = useQuery<{ experiments: ExperimentSummary[] }, RequestError>({
    queryKey: ["evals"],
    queryFn: () => request("/assistant/evals"),
  });
  const experiments = (list.data?.experiments ?? []).filter(
    (row) => row.agent === agent,
  );
  const selected =
    params.get("experiment") &&
    experiments.some((row) => row.experiment === params.get("experiment"))
      ? params.get("experiment")!
      : experiments[0]?.experiment;
  const compareWith =
    params.get("compare") &&
    experiments.some((row) => row.experiment === params.get("compare"))
      ? params.get("compare")!
      : null;
  const grid = useQuery<ExperimentGrid, RequestError>({
    queryKey: ["evals", agent, selected],
    queryFn: () =>
      request(`/assistant/evals/${agent}/${encodeURIComponent(selected!)}`),
    enabled: selected !== undefined,
  });
  const other = useQuery<ExperimentGrid, RequestError>({
    queryKey: ["evals", agent, compareWith],
    queryFn: () =>
      request(`/assistant/evals/${agent}/${encodeURIComponent(compareWith!)}`),
    enabled: compareWith !== null,
  });
  if (list.error) return <Problem error={list.error} />;
  if (!list.data) return null;

  const set = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes))
      value === null ? next.delete(key) : next.set(key, value);
    setParams(next);
  };

  return (
    <>
      <Title>Golden set</Title>
      <h1>How the agents score on the golden set</h1>
      <p className="muted">
        Every run of the golden set, scored by the same checks the eval prints,
        kept in the app. Pick a run, or two to compare after a prompt or model
        change. The eval runs from the command line:{" "}
        <code>npm run eval:assistant</code> and{" "}
        <code>npm run eval:followups</code>.{" "}
        <Link to="/assistant/metrics">Back to the metrics</Link>
      </p>

      <div className="tabs">
        {(Object.keys(AGENT_LABEL) as EvalAgent[]).map((key) => (
          <button
            key={key}
            className={key === agent ? "active" : undefined}
            onClick={() => set({ agent: key, experiment: null, compare: null })}
          >
            {AGENT_LABEL[key]}
          </button>
        ))}
      </div>

      {experiments.length === 0 ? (
        <p className="muted">
          No runs recorded yet for the {AGENT_LABEL[agent].toLowerCase()}.
        </p>
      ) : (
        <div className="pickers">
          <label>
            Run{" "}
            <select
              value={selected}
              onChange={(event) => set({ experiment: event.target.value })}
            >
              {experiments.map((row) => (
                <option key={row.experiment} value={row.experiment}>
                  {row.experiment}: {row.passed} of {row.cases - row.skipped}{" "}
                  passed, {dayAndTime(row.ranAt)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Compare with{" "}
            <select
              value={compareWith ?? ""}
              onChange={(event) => set({ compare: event.target.value || null })}
            >
              <option value="">nothing</option>
              {experiments
                .filter((row) => row.experiment !== selected)
                .map((row) => (
                  <option key={row.experiment} value={row.experiment}>
                    {row.experiment}: {row.passed} of {row.cases - row.skipped}{" "}
                    passed
                  </option>
                ))}
            </select>
          </label>
        </div>
      )}

      {grid.error && <Problem error={grid.error} />}
      {grid.data && (
        <>
          <div className="stats">
            <Stat
              label="Passed"
              value={`${grid.data.passed} of ${grid.data.scored}`}
              note={
                grid.data.skipped > 0
                  ? `${grid.data.skipped} skipped`
                  : "none skipped"
              }
            />
            <Stat
              label="Model"
              value={grid.data.model}
              note={dayAndTime(grid.data.ranAt)}
            />
            {compareWith && other.data && (
              <Stat
                label="Compared with"
                value={`${other.data.passed} of ${other.data.scored}`}
                note={`${other.data.model}, ${dayAndTime(other.data.ranAt)}`}
              />
            )}
          </div>
          {compareWith && other.data ? (
            <Comparison a={grid.data} b={other.data} />
          ) : (
            <Grid grid={grid.data} shopId={staff.shopId} />
          )}
        </>
      )}
    </>
  );
}

function Grid({ grid, shopId }: { grid: ExperimentGrid; shopId: number }) {
  const checks = grid.checks.filter((check) => check !== "pass");
  return (
    <div className="scroll">
      <table className="grid">
        <thead>
          <tr>
            <th>Case</th>
            <th>Input</th>
            <th>Output</th>
            {checks.map((check) => (
              <th key={check} className="score">
                {label(check)}
              </th>
            ))}
            <th className="score">pass</th>
            <th>Trace</th>
          </tr>
          <tr className="muted">
            <th colSpan={3}>average, {grid.scored} scored</th>
            {checks.map((check) => (
              <th key={check} className="score">
                {average(grid.averages[check])}
              </th>
            ))}
            <th className="score">
              {average(grid.scored === 0 ? null : grid.passed / grid.scored)}
            </th>
            <th />
          </tr>
        </thead>
        <tbody>
          {grid.cases.map((row) => (
            <tr key={row.id}>
              <td>
                <code>{row.caseId}</code>
                <div className="muted small">{row.kind.replace(/_/g, " ")}</div>
              </td>
              <td className="text">
                {row.runId && row.shopId === shopId ? (
                  <Link to={`/assistant/runs/${row.runId}`}>{row.input}</Link>
                ) : (
                  row.input
                )}
              </td>
              {row.skipped ? (
                <td className="skip" colSpan={checks.length + 3}>
                  skipped: {row.skipped}
                </td>
              ) : (
                <>
                  <td className="text">
                    <Text value={row.output ?? ""} />
                  </td>
                  {checks.map((check) => (
                    <Cell key={check} value={row.scores?.[check]} />
                  ))}
                  <Cell value={row.pass === null ? undefined : +row.pass} />
                  <td className="muted">
                    <code>{row.traceId ? row.traceId.slice(0, 8) : "–"}</code>
                  </td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Two runs side by side: for every case, each check as "this run / the other run", coloured by the change.
function Comparison({ a, b }: { a: ExperimentGrid; b: ExperimentGrid }) {
  const checks = [...new Set([...a.checks, ...b.checks])].filter(
    (check) => check !== "pass",
  );
  const ids = [
    ...new Set([
      ...a.cases.map((row) => row.caseId),
      ...b.cases.map((row) => row.caseId),
    ]),
  ];
  const find = (grid: ExperimentGrid, id: string) =>
    grid.cases.find((row) => row.caseId === id);
  const score = (
    grid: ExperimentGrid,
    id: string,
    check: string,
  ): number | undefined => {
    const row = find(grid, id);
    if (!row || row.skipped) return undefined;
    return check === "pass"
      ? row.pass === null
        ? undefined
        : +row.pass
      : row.scores?.[check];
  };
  return (
    <div className="scroll">
      <table className="grid">
        <thead>
          <tr>
            <th>Case</th>
            {checks.map((check) => (
              <th key={check} className="score">
                {label(check)}
              </th>
            ))}
            <th className="score">pass</th>
          </tr>
          <tr className="muted">
            <th>average</th>
            {checks.map((check) => (
              <th key={check} className="score">
                {average(a.averages[check])} / {average(b.averages[check])}
              </th>
            ))}
            <th className="score">
              {average(a.scored === 0 ? null : a.passed / a.scored)} /{" "}
              {average(b.scored === 0 ? null : b.passed / b.scored)}
            </th>
          </tr>
        </thead>
        <tbody>
          {ids.map((id) => (
            <tr key={id}>
              <td>
                <code>{id}</code>
              </td>
              {[...checks, "pass"].map((check) => (
                <Pair
                  key={check}
                  a={score(a, id, check)}
                  b={score(b, id, check)}
                />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Cell({ value }: { value: number | undefined }) {
  if (value === undefined) return <td className="score muted">–</td>;
  return (
    <td className={`score ${value === 1 ? "good" : "bad"}`}>
      {value.toFixed(2)}
    </td>
  );
}

function Pair({ a, b }: { a: number | undefined; b: number | undefined }) {
  const show = (value: number | undefined) =>
    value === undefined ? "–" : value.toFixed(2);
  const tone =
    a === undefined || b === undefined
      ? ""
      : a > b
        ? "good"
        : a < b
          ? "bad"
          : "";
  return (
    <td className={`score ${tone}`} title="this run / the other run">
      {show(a)} / {show(b)}
    </td>
  );
}

function Text({ value }: { value: string }) {
  if (value.length <= 160) return <div className="clip">{value}</div>;
  return (
    <details>
      <summary>{value.slice(0, 160).replace(/\s+\S*$/, "")}…</summary>
      <pre>{value}</pre>
    </details>
  );
}

function Stat({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note?: string;
}) {
  return (
    <div className="stat">
      <div className="muted">{label}</div>
      <div className="stat-value">{value}</div>
      {note && <div className="muted small">{note}</div>}
    </div>
  );
}
