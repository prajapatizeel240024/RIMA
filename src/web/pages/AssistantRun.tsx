import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import type { AssistantRun as Run } from "../../server/assistant";
import { Problem, Title } from "../Layout";
import { dayAndTime } from "../format";
import { type RequestError, request } from "../request";

const OUTCOME_LABEL: Record<Run["outcome"], string> = {
  answered: "Answered, no draft",
  proposed: "Draft, not yet decided",
  confirmed: "Draft confirmed by the staff member",
  dismissed: "Draft dismissed by the staff member",
  failed: "Failed",
};

// A tool's answer is JSON; show it indented when it parses, as it came otherwise.
function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export function AssistantRun() {
  const { id } = useParams();
  const run = useQuery<Run, RequestError>({
    queryKey: ["assistant-run", id],
    queryFn: () => request(`/assistant/runs/${id}`),
  });
  if (run.error) return <Problem error={run.error} />;
  if (!run.data) return null;
  const data = run.data;
  return (
    <div className="run">
      <Title>Assistant run</Title>
      <h1>What the assistant did</h1>
      <p className="muted">
        Run {data.id}. <Link to="/assistant/metrics">Back to how it is doing</Link>
      </p>

      <dl>
        <dt>Asked by</dt>
        <dd>
          {data.staffName}, {dayAndTime(data.askedAt)}
        </dd>
        <dt>Question</dt>
        <dd>{data.question}</dd>
        <dt>Model</dt>
        <dd>
          <code>{data.model}</code>
        </dd>
        <dt>Outcome</dt>
        <dd>
          {OUTCOME_LABEL[data.outcome]}
          {data.proposalRentalId && (
            <>
              {" "}
              · <Link to={`/rentals/${data.proposalRentalId}`}>open the rental</Link>
            </>
          )}
          {data.outcomeAt && <span className="muted"> · decided {dayAndTime(data.outcomeAt)}</span>}
          {data.error && <span className="late"> · {data.error}</span>}
        </dd>
        <dt>Time and tokens</dt>
        <dd>
          {(data.durationMs / 1000).toFixed(1)} s, {(data.inputTokens ?? 0).toLocaleString()} tokens in,{" "}
          {(data.outputTokens ?? 0).toLocaleString()} out
        </dd>
        <dt>Trace</dt>
        <dd>
          {data.traceUrl ? (
            <a href={data.traceUrl} target="_blank" rel="noreferrer">
              open in LangSmith
            </a>
          ) : (
            <code>{data.traceId ?? "not traced"}</code>
          )}
        </dd>
      </dl>

      <h2>1. The prompt the model saw</h2>
      {data.prompt ? (
        <details>
          <summary>System prompt, {data.prompt.split("\n").length} lines</summary>
          <pre>{data.prompt}</pre>
        </details>
      ) : (
        <p className="muted">Not recorded for this run (it was asked before prompts were kept).</p>
      )}

      <h2>2. The tools it called, in order</h2>
      {data.steps.length === 0 ? (
        <p className="muted">It answered without looking anything up.</p>
      ) : (
        data.steps.map((step, index) => (
          <div className="step" key={index}>
            <h3>
              {index + 1}. <code>{step.tool}</code>
            </h3>
            <div className="muted small">Input</div>
            <pre>{JSON.stringify(step.input)}</pre>
            <details>
              <summary>Output, {step.output.length.toLocaleString()} characters</summary>
              <pre>{pretty(step.output)}</pre>
            </details>
          </div>
        ))
      )}

      <h2>3. The reply</h2>
      <pre>{data.reply || "(none)"}</pre>

      <h2>As a golden case</h2>
      <p className="muted">
        To make this question part of the eval, add the case below to <code>eval/assistant-golden.json</code>. Check the
        kind, customer and tool; for a draft, replace the spoken date in the question with <code>{"{date}"}</code> so the
        runner can resolve it on any day. Then run <code>npm run eval:assistant -- run-{data.id}</code>.
      </p>
      <pre>{JSON.stringify(data.golden, null, 2)}</pre>
    </div>
  );
}
