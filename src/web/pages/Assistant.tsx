import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import type { AssistantAnswer, ExtensionProposal } from "../../server/assistant";
import { Problem, Title, useStaff } from "../Layout";
import { day, dayAndTime } from "../format";
import { type RequestError, request } from "../request";

export function Assistant() {
  const staff = useStaff();
  const status = useQuery<{ enabled: boolean }, RequestError>({
    queryKey: ["assistant"],
    queryFn: () => request("/assistant"),
  });
  const [message, setMessage] = useState("");
  const ask = useMutation<AssistantAnswer, RequestError, string>({
    mutationFn: (question) => request("/assistant", { method: "POST", body: { message: question } }),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (message.trim() !== "") ask.mutate(message.trim());
  };
  if (status.error) return <Problem error={status.error} />;
  if (!status.data) return null;
  return (
    <>
      <Title>Assistant</Title>
      <h1>Assistant</h1>
      <p className="muted">
        Ask about the tools out from {staff.shopName}, or ask it to draft an extension. It only suggests: nothing changes
        until you confirm. <Link to="/assistant/metrics">How it is doing</Link>
      </p>
      {!status.data.enabled && (
        <p className="notice late">The assistant is not set up on this server. Add ANTHROPIC_API_KEY to .env and restart.</p>
      )}
      <form className="stacked" onSubmit={submit}>
        <label>
          Your question
          <textarea
            rows={3}
            value={message}
            placeholder="Which rentals are more than a week overdue? Extend the ladder for McAllen to next Tuesday, the job ran long."
            onChange={(event) => setMessage(event.target.value)}
          />
        </label>
        <button disabled={!status.data.enabled || ask.isPending}>{ask.isPending ? "Thinking…" : "Ask"}</button>
      </form>
      {ask.error && <p className="notice late">{ask.error.message}</p>}
      {ask.data && (
        <>
          <h2>Answer</h2>
          <p style={{ whiteSpace: "pre-wrap" }}>{ask.data.reply}</p>
          {ask.data.proposal && <Proposal key={ask.data.runId} runId={ask.data.runId} proposal={ask.data.proposal} />}
          {ask.data.traceId && (
            <p className="muted">
              Trace {ask.data.traceId} recorded in LangSmith.
            </p>
          )}
        </>
      )}
    </>
  );
}

function Proposal({ runId, proposal }: { runId: number; proposal: ExtensionProposal }) {
  const [dismissed, setDismissed] = useState(false);
  const outcome = useMutation<unknown, RequestError, "confirmed" | "dismissed">({
    mutationFn: (decision) => request(`/assistant/runs/${runId}/outcome`, { method: "POST", body: { outcome: decision } }),
  });
  const extend = useMutation<unknown, RequestError>({
    mutationFn: () =>
      request(`/rentals/${proposal.rentalId}/extend`, {
        method: "POST",
        body: { dueDate: proposal.newDueDate, reason: proposal.reason ?? "" },
      }),
    onSuccess: () => outcome.mutate("confirmed"),
  });
  const dismiss = () => {
    setDismissed(true);
    outcome.mutate("dismissed");
  };
  if (dismissed) return <p className="muted">Draft dismissed.</p>;
  return (
    <div className="notice">
      <p>
        <strong>Drafted extension.</strong> {proposal.toolName} for {proposal.customerName}, due{" "}
        {dayAndTime(proposal.currentDueAt)}, to be due <strong>{day(`${proposal.newDueDate}T18:00:00`)}</strong> at 6 PM.
        {proposal.reason && <span className="muted"> Reason: {proposal.reason}</span>}
      </p>
      {extend.isSuccess ? (
        <p>
          Extended. <Link to={`/rentals/${proposal.rentalId}`}>Open the rental</Link>
        </p>
      ) : (
        <p>
          <button onClick={() => extend.mutate()} disabled={extend.isPending}>
            Confirm and extend
          </button>{" "}
          <button type="button" className="secondary" onClick={dismiss} disabled={extend.isPending}>
            Dismiss
          </button>{" "}
          <Link to={`/rentals/${proposal.rentalId}`}>Open the rental first</Link>
        </p>
      )}
      {extend.error && <p className="notice late">{extend.error.message}</p>}
    </div>
  );
}
