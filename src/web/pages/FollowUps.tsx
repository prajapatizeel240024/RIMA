import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import type { DraftReport, FollowUpList, FollowUpView } from "../../server/followups";
import { Problem, Title, useStaff } from "../Layout";
import { day, dayAndTime, plural } from "../format";
import { type RequestError, request } from "../request";

const STATUS_LABEL: Record<FollowUpView["status"], string> = {
  drafted: "Waiting",
  sent: "Sent",
  skipped: "Skipped",
  failed: "Failed",
};

export function FollowUps() {
  const staff = useStaff();
  const queryClient = useQueryClient();
  const list = useQuery<FollowUpList, RequestError>({
    queryKey: ["follow-ups", staff.shopId],
    queryFn: () => request("/follow-ups"),
  });
  const draft = useMutation<DraftReport, RequestError>({
    mutationFn: () => request("/follow-ups/draft", { method: "POST" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["follow-ups"] }),
  });
  if (list.error) return <Problem error={list.error} />;
  if (!list.data) return null;
  const { everyDays, canSend, mailProvider, mailRedirectTo, pending, recent } = list.data;
  return (
    <>
      <Title>Follow-ups</Title>
      <h1>Follow-ups</h1>
      <p className="muted">
        Every morning the follow-up agent drafts an email to each customer with overdue tools at {staff.shopName}, at
        most once every {plural(everyDays, "day")} per customer. Nothing is sent until you approve it here. You can edit
        a draft before sending. <Link to="/assistant/metrics">How it is doing</Link>
      </p>
      {!canSend && (
        <p className="notice">
          No mail provider is set up on this server, so an approved email is written to the server log instead of
          being sent. Add GMAIL_USER and GMAIL_APP_PASSWORD to .env to send through Gmail (see .env.example).
        </p>
      )}
      {canSend && (
        <p className="notice">
          Approved emails are sent through {mailProvider === "gmail" ? "Gmail" : "Resend"}.
          {mailRedirectTo && <> Test mode: every one goes to {mailRedirectTo} instead of the customer, with a first line saying who it was for.</>}
        </p>
      )}
      <p>
        <button onClick={() => draft.mutate()} disabled={draft.isPending}>
          {draft.isPending ? "Drafting…" : "Draft follow-ups now"}
        </button>{" "}
        <span className="muted">Runs the agent for {staff.shopName} right away instead of waiting for the morning.</span>
      </p>
      {draft.error && <p className="notice late">{draft.error.message}</p>}
      {draft.data && (
        <p className="notice">
          {plural(draft.data.drafted.length, "draft")} written
          {draft.data.waiting.length > 0 && <>, {draft.data.waiting.length} customers not due yet</>}
          {draft.data.failed.length > 0 && <span className="late">, {draft.data.failed.length} failed</span>}.
          {draft.data.waiting.length > 0 && (
            <span className="muted"> {draft.data.waiting.map((row) => `${row.customer}: ${row.why}`).join("; ")}.</span>
          )}
        </p>
      )}

      <h2>Waiting for a decision</h2>
      {pending.length === 0 ? (
        <p className="muted">No drafts are waiting.</p>
      ) : (
        pending.map((followUp) => <Draft key={followUp.id} followUp={followUp} canSend={canSend} />)
      )}

      <h2>Decided in the last 30 days</h2>
      {recent.length === 0 ? (
        <p className="muted">Nothing decided yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Drafted</th>
              <th>Customer</th>
              <th>Tools</th>
              <th>Subject</th>
              <th>Outcome</th>
              <th>Why skipped</th>
            </tr>
          </thead>
          <tbody>
            {recent.map((followUp) => (
              <tr key={followUp.id} className={followUp.status === "failed" ? "overdue" : undefined}>
                <td>{dayAndTime(followUp.draftedAt)}</td>
                <td>
                  <Link to={`/customers/${followUp.customerId}`}>{followUp.customerName}</Link>
                </td>
                <td className="muted">{followUp.rentals.map((rental) => rental.toolName).join(", ")}</td>
                <td>{followUp.subject || <span className="muted">none</span>}</td>
                <td>
                  {STATUS_LABEL[followUp.status]}
                  {followUp.decidedByName && (
                    <span className="muted">
                      {" "}
                      by {followUp.decidedByName}
                      {followUp.sentVia === "log" && ", to the log"}
                      {followUp.sentVia === "gmail" && ", through Gmail"}
                    </span>
                  )}
                  {followUp.error && <span className="late"> · {followUp.error}</span>}
                </td>
                <td className="muted">{followUp.skipReason ?? (followUp.status === "skipped" ? "no reason given" : "")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function Draft({ followUp, canSend }: { followUp: FollowUpView; canSend: boolean }) {
  const queryClient = useQueryClient();
  const [subject, setSubject] = useState(followUp.subject);
  const [body, setBody] = useState(followUp.body);
  const [skipping, setSkipping] = useState(false);
  const [reason, setReason] = useState("");
  const decide = useMutation<unknown, RequestError, "approved" | "skipped">({
    mutationFn: (decision) =>
      request(`/follow-ups/${followUp.id}/decision`, { method: "POST", body: { decision, subject, body, reason } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["follow-ups"] }),
  });
  return (
    <div className="notice draft">
      <p>
        <strong>
          <Link to={`/customers/${followUp.customerId}`}>{followUp.customerName}</Link>
        </strong>
        {followUp.toEmail ? (
          <span className="muted"> · {followUp.toEmail}</span>
        ) : (
          <span className="late"> · no email on file{followUp.phone && `, phone ${followUp.phone}`}</span>
        )}
        <span className="muted"> · drafted {dayAndTime(followUp.draftedAt)}</span>
      </p>
      <ul className="muted">
        {followUp.rentals.map((rental) => (
          <li key={rental.id}>
            <Link to={`/rentals/${rental.id}`}>{rental.toolName}</Link>, due {day(rental.dueAt)},{" "}
            {rental.returned ? "since returned" : `${plural(rental.daysLate, "day")} late`}
          </li>
        ))}
      </ul>
      <label>
        Subject
        <input value={subject} onChange={(event) => setSubject(event.target.value)} />
      </label>
      <label>
        Email
        <textarea rows={10} value={body} onChange={(event) => setBody(event.target.value)} />
      </label>
      {skipping ? (
        <div className="skip">
          <label>
            Why skip it? A sentence is enough; the skipped drafts are how the agent gets better.
            <input
              autoFocus
              value={reason}
              placeholder="Too firm for a first reminder / they already called / wrong amount"
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <p>
            <button type="button" className="secondary" onClick={() => decide.mutate("skipped")} disabled={decide.isPending}>
              Skip this draft
            </button>{" "}
            <button type="button" className="secondary" onClick={() => setSkipping(false)} disabled={decide.isPending}>
              Back
            </button>
          </p>
        </div>
      ) : (
        <p>
          <button onClick={() => decide.mutate("approved")} disabled={decide.isPending || !followUp.toEmail}>
            {canSend ? "Approve and send" : "Approve (goes to the log)"}
          </button>{" "}
          <button type="button" className="secondary" onClick={() => setSkipping(true)} disabled={decide.isPending}>
            Skip…
          </button>
        </p>
      )}
      {decide.error && <p className="notice late">{decide.error.message}</p>}
      <details>
        <summary className="muted">
          How it was written: {followUp.steps.length} tool calls, {(followUp.durationMs / 1000).toFixed(1)} s, model{" "}
          {followUp.model}
          {followUp.traceId && <>, trace {followUp.traceId.slice(0, 8)}</>}
        </summary>
        <div className="run">
          <details>
            <summary>System prompt</summary>
            <pre>{followUp.prompt}</pre>
          </details>
          {followUp.steps.map((step, index) => (
            <div className="step" key={index}>
              <h3>
                {index + 1}. <code>{step.tool}</code>
              </h3>
              <pre>{JSON.stringify(step.input)}</pre>
              <details>
                <summary>Output</summary>
                <pre>{step.output}</pre>
              </details>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
