import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { AssistantMetrics as AssistantNumbers } from "../../server/assistant";
import type { FollowUpMetrics } from "../../server/followups";
import type { RecordCheck } from "../../server/records";

type Metrics = AssistantNumbers & { followUps: FollowUpMetrics };
import { Problem, Title, useStaff } from "../Layout";
import { day, dayAndTime, plural } from "../format";
import { type RequestError, request } from "../request";

function percent(part: number, whole: number): string {
  return whole === 0 ? "–" : `${Math.round((part / whole) * 100)}%`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

const OUTCOME_LABEL: Record<Metrics["recent"][number]["outcome"], string> = {
  answered: "Answered",
  proposed: "Draft, undecided",
  confirmed: "Draft confirmed",
  dismissed: "Draft dismissed",
  failed: "Failed",
};

export function AssistantMetrics() {
  const staff = useStaff();
  const metrics = useQuery<Metrics, RequestError>({
    queryKey: ["assistant-metrics", staff.shopId],
    queryFn: () => request("/assistant/metrics"),
  });
  const records = useQuery<RecordCheck, RequestError>({ queryKey: ["records"], queryFn: () => request("/records") });
  if (metrics.error) return <Problem error={metrics.error} />;
  if (!metrics.data) return null;
  const { totals, toolUse, byDay, recent, followUps } = metrics.data;
  const busiest = Math.max(1, ...byDay.map((row) => row.questions));
  const tools = Object.entries(toolUse).sort((a, b) => b[1] - a[1]);
  return (
    <>
      <Title>Assistant metrics</Title>
      <h1>How the assistant is doing</h1>
      <p className="muted">
        {staff.shopName}, the last 30 days. Open a question to see the prompt, every tool call and the reply; each is
        also a trace in LangSmith. <Link to="/assistant/evals">Golden set results</Link> ·{" "}
        <Link to="/assistant">Back to the assistant</Link>
      </p>

      <div className="stats">
        <Stat label="Questions" value={String(totals.questions)} />
        <Stat label="Drafts proposed" value={String(totals.proposed)} note={percent(totals.proposed, totals.questions) + " of questions"} />
        <Stat label="Drafts confirmed" value={percent(totals.confirmed, totals.proposed)} note={`${totals.confirmed} confirmed, ${totals.dismissed} dismissed, ${totals.undecided} undecided`} />
        <Stat label="Failed" value={String(totals.failed)} note={percent(totals.failed, totals.questions) + " of questions"} />
        <Stat label="Median time" value={seconds(totals.medianMs)} note={`95th percentile ${seconds(totals.p95Ms)}`} />
        <Stat label="Tokens" value={`${totals.inputTokens.toLocaleString()} in`} note={`${totals.outputTokens.toLocaleString()} out`} />
      </div>

      <h2>Follow-up emails</h2>
      <p className="muted">
        Drafted by the follow-up agent for customers with overdue tools, and what staff did with them.{" "}
        <Link to="/follow-ups">Open the queue</Link>
      </p>
      <div className="stats">
        <Stat label="Drafted" value={String(followUps.drafted)} note="last 30 days" />
        <Stat label="Approved and sent" value={percent(followUps.sent, followUps.sent + followUps.skipped)} note={`${followUps.sent} sent, ${followUps.skipped} skipped`} />
        <Stat label="Waiting" value={String(followUps.pending)} note="for a decision" />
        <Stat label="Failed" value={String(followUps.failed)} note="no draft produced" />
      </div>

      <h2>The record</h2>
      <p className="muted">
        Every action by a staff member or an agent is a numbered YAML file in that actor's folder in the bucket, written
        once and never edited. Postgres hands out the numbers inside the same transaction as the action; this check reads
        every file back. The bucket is a local folder today, not S3 or GCS.{" "}
        {records.data && <>Bucket: <code>{records.data.store}</code></>}
      </p>
      {records.error ? (
        <Problem error={records.error} />
      ) : records.data && (
        <RecordTable check={records.data} />
      )}

      <h2>Questions per day</h2>
      <table className="days">
        <tbody>
          {byDay.map((row) => (
            <tr key={row.day}>
              <td className="muted">{day(`${row.day}T00:00:00`)}</td>
              <td className="bar-cell">
                {row.questions > 0 && <div className="bar" style={{ width: `${(row.questions / busiest) * 100}%` }} />}
              </td>
              <td>
                {plural(row.questions, "question")}
                {row.proposals > 0 && <span className="muted">, {row.proposals} drafted, {row.confirmed} confirmed</span>}
                {row.failed > 0 && <span className="late">, {row.failed} failed</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Tools the agent reached for</h2>
      {tools.length === 0 ? (
        <p className="muted">No tool calls yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Tool</th>
              <th>Calls</th>
            </tr>
          </thead>
          <tbody>
            {tools.map(([name, calls]) => (
              <tr key={name}>
                <td>
                  <code>{name}</code>
                </td>
                <td>{calls}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Recent questions</h2>
      {recent.length === 0 ? (
        <p className="muted">Nobody has asked the assistant anything yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>Question</th>
              <th>Tools</th>
              <th>Outcome</th>
              <th>Time</th>
              <th>Trace</th>
            </tr>
          </thead>
          <tbody>
            {recent.map((run) => (
              <tr key={run.id} className={run.outcome === "failed" ? "overdue" : undefined}>
                <td>{dayAndTime(run.askedAt)}</td>
                <td>{run.staffName}</td>
                <td>
                  <Link to={`/assistant/runs/${run.id}`}>{run.question}</Link>
                </td>
                <td className="muted">{run.toolCalls.join(", ") || "none"}</td>
                <td>
                  {OUTCOME_LABEL[run.outcome]}
                  {run.proposalRentalId && (
                    <>
                      {" "}
                      <Link to={`/rentals/${run.proposalRentalId}`}>rental</Link>
                    </>
                  )}
                  {run.error && <span className="muted"> · {run.error}</span>}
                </td>
                <td>{seconds(run.durationMs)}</td>
                <td className="muted">
                  <code>{run.traceId ? run.traceId.slice(0, 8) : "–"}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="stat">
      <div className="muted">{label}</div>
      <div className="stat-value">{value}</div>
      {note && <div className="muted small">{note}</div>}
    </div>
  );
}

function RecordTable({ check }: { check: RecordCheck }) {
  const active = check.actors.filter((actor) => actor.expected > 0 || actor.written > 0 || actor.owed > 0);
  if (active.length === 0) return <p className="muted">No actions recorded yet. The first extension, question or follow-up writes the first file.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Actor</th>
          <th>Folder</th>
          <th>Versions</th>
          <th>State</th>
        </tr>
      </thead>
      <tbody>
        {active.map((actor) => {
          const problems = [
            actor.owed > 0 ? `${plural(actor.owed, "file")} still owed` : null,
            actor.written !== actor.expected && actor.owed === 0 ? `${actor.written} written of ${actor.expected}` : null,
            ...actor.mismatched.map((file) => `${file} changed or missing`),
            ...actor.errors.map((item) => `v${item.version}: ${item.error}`),
          ].filter(Boolean);
          return (
            <tr key={`${actor.actorType}-${actor.actorId}`} className={actor.ok ? undefined : "overdue"}>
              <td>{actor.name}</td>
              <td>
                <code>{actor.folder}/</code>
              </td>
              <td>
                {actor.written} of {actor.expected}
              </td>
              <td className={actor.ok ? "muted" : "late"}>{actor.ok ? "complete, every file as written" : problems.join("; ")}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
