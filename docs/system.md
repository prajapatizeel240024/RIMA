# The system, end to end

What Rental Desk is after this work, in one place: the screens, the two agents, the data, how a change moves through the system, how it is tested and watched, and how it runs. [DECISIONS.md](../DECISIONS.md) says why things are the way they are; [production.md](production.md) says how the agents would run for real; the [README](../README.md) says how to start it. This document is the map.

## In one paragraph

Rental Desk is the counter system for Tallgrass Tool Rental's three shops: staff check tools out and in, look up customers, and read a late-fee report; the counter tablets and accounting's nightly job use its API. This work added one feature the shops asked for, extending a rental with a record of who extended it and when, and two agents on top of it. The **desk assistant** answers a staff member's question in plain words and drafts an extension for them to confirm. The **follow-up agent** drafts an email each morning to every customer with overdue tools, for a staff member to approve or skip. Neither agent changes anything on its own: every write still goes through the same routes and rules as the forms, and every record names a person. Every agent run is recorded in Postgres with its prompt, tool calls and outcome, and traced in LangSmith; the staff member's decision goes back to the trace as a score; a golden set per agent runs against the real model and the results are kept as experiments, in the app and in LangSmith.

## The pieces

```
                      staff at the counter               counter tablets, accounting
                              │                                     │
                              ▼                                     ▼
   React + Vite screens (src/web)  ──/app──▶  Hono server (src/server)  ◀──/v1── API (docs/api.md)
                                                    │
          ┌─────────────────────────────────────────┼──────────────────────────────┐
          ▼                                         ▼                              ▼
   rentals.ts (rules, extend)            assistant.ts (desk assistant)    followups.ts (follow-up agent)
          │                                         │                              │
          └──────────────── Drizzle ────────────────┴──────────── Postgres 16 ─────┘
                                                    │
                                   LangChain agent loop ──▶ Claude (Anthropic API)
                                                    │
                                              LangSmith (traces, feedback, datasets, experiments)
                                                                                   │
                                                                 Gmail or Resend (email, only on approval)
```

| Piece | Where | What it does |
| --- | --- | --- |
| Screens | `src/web` | Shop list, check-out, rental page with Extend, customers, late fees, Assistant, Assistant metrics, run page, Follow-ups. React, React Router, TanStack Query. |
| Server | `src/server/app.ts`, `api.ts` | The screens' routes under `/app` (cookie session, one staff member, one shop) and the kiosks' API under `/v1`. Hono. |
| Rules | `src/server/rentals.ts` | Check-out, check-in, edit, extend: the due-date rules, the 7-day limits, no Sundays, late days waived on extension. Pure functions where possible. |
| Desk assistant | `src/server/assistant.ts` | A LangChain agent with four read-only tools over the staff member's shop. Drafts extensions; records every run; sends feedback. |
| Follow-up agent | `src/server/followups.ts` | A LangChain agent with three tools per customer. Drafts emails; the window rule; decisions; sending. |
| Mail | `src/server/mail.ts` | Gmail (SMTP, App Password) or Resend behind a few settings; the log when unset; a redirect address for trying it out. |
| Database | `src/server/schema.ts`, `db/migrations`, `db/seed.sql` | Eleven tables, Drizzle, numbered SQL migrations; `db/schema.sql` is a reference copy of the whole schema for reading. |
| The record | `src/server/records.ts`, `bucket/` | One folder per staff member and per agent, one numbered YAML file per action, written once. Postgres hands out the numbers; a writer fills the files after commit; a check reads them back. |
| Evals | `eval/`, `scripts/eval-*.ts`, `src/server/evals.ts` | Two golden sets, two runners, one pure grader with a unit test; every run recorded for the Golden set page. |
| Tests | `test/` | Unit tests for the rules and the grader; integration tests for both agents under a scripted model. |
| Docs | `docs/`, `DECISIONS.md` | This map, the production plan, the API, the diagrams. |

## The data

The four tables that changed or arrived with this work. The other five (shops, staff, customers, tools, rentals) are the ones Rental Desk started with.

| Table | One row per | The columns that matter |
| --- | --- | --- |
| `rental_extensions` | extension of a rental | `rental_id`, `extended_by` (staff), `extended_at`, `previous_due_at`, `new_due_at`, `reason`. The due date itself stays on `rentals`; this table is the history, append-only, with a check that each extension moves the date later. |
| `assistant_runs` | question put to the desk assistant | who, when, shop, model, `question`, `reply`, `prompt` (the system prompt the model saw), `steps` (each tool call with input and output), `tool_calls`, the drafted rental and date if any, `outcome` (answered, proposed, confirmed, dismissed, failed), `outcome_at`, time, tokens, `trace_id`, `error`. |
| `eval_runs` | golden case per eval run, both agents | `agent`, `experiment` (the same name LangSmith shows), `model`, `ran_at`, `case_id`, `kind`, `input`, `output`, `skipped`, `scores` (each check, 1 or 0), `pass`, `trace_id`, the assistant run it produced. |
| `agents` | agent (`desk-assistant`, `follow-up-agent`) | `name`, `model`, `prompt_sha256` it last ran with, `record_version`. `staff` has a `record_version` too. |
| `record_versions` | version of an actor's record | `actor_type`, `actor_id`, `version`, `action` (extension, asked_assistant, answered, proposal_confirmed, drafted_follow_up, sent_follow_up, …), `source_table` and `source_id` (the event row), `owed_at`; once written, `path`, `sha256`, `written_at`; else `error`. Unique on (actor, version) and on (actor, action, source), so a number is never used twice and an event gives an actor one version. |
| `follow_ups` | email drafted for a customer with overdue tools at a shop | customer, shop, `rental_ids`, when, model, `to_email`, `subject`, `body`, `prompt`, `steps`, `status` (drafted, sent, skipped, failed), `decided_by`, `decided_at`, `sent_via` (gmail, resend or log), `skip_reason`, time, tokens, `trace_id`, `error`. |

Both agent tables keep the prompt and every tool step, so "why did it say that?" is answered from the app's own record, without LangSmith.

## Flow 1: extending a rental by hand

The feature the shops asked for, with no agent involved.

1. Staff opens a rental. The page shows the extension history and the days an extension may reach: from the day after the current due date to 7 days past the due date or past today, whichever is later, never a Sunday.
2. Staff picks a date and a reason and clicks Extend.
3. `POST /app/rentals/:id/extend` runs `extendRental` in one transaction: checks the staff member's shop, that the rental is out, and the date rules; writes a `rental_extensions` row naming the staff member; moves `rentals.due_at`.
4. If the rental was overdue, the late days before the extension are not charged: the fee is computed from the new due date.

## Flow 2: the desk assistant

![Desk assistant flow](assistant-flow.svg)

1. Staff types a question on the Assistant page: "Which rentals are overdue?" or "Extend the ladder for McAllen to Monday, the job ran long."
2. `askAssistant` builds a fresh agent for this request: the system prompt carries the staff member, shop, date and rules; the four tools are closed over the staff member's shop, so another shop's data is unreachable. The tools are `list_rentals_out`, `find_rentals`, `get_rental`, and `propose_extension`, which checks the rules and returns a draft without writing.
3. The model reads, calls tools, and replies in plain text with the answer first. If it drafted, the page shows the draft with Confirm and Dismiss.
4. Confirm calls the same extend route as the form (flow 1, step 3), then records `confirmed` on the run. Dismiss records `dismissed`. Either decision is sent to LangSmith as `staff_confirmed` 1 or 0, after the request is answered.
5. The run row holds the prompt, the steps and the reply. The metrics page counts questions, drafts, the confirmation rate, failures, times, tokens and tool use for the shop; each question opens its run page; each run page drafts the question as a golden case.

## Flow 3: the follow-up agent

![Follow-up agent flow: each morning the agent finds customers with overdue tools not written to in three days, drafts an email per customer through three tools, the draft waits on the Follow-ups page, a staff member approves (sent and recorded) or skips with a reason (which feeds the golden set), and LangSmith records every draft and decision](follow-up-flow.svg)

1. Each morning `npm run followups:draft` runs (cron in production), or a staff member presses "Draft follow-ups now" for their shop.
2. For each shop, the agent finds customers with overdue tools and leaves out any written to within the last `FOLLOW_UP_EVERY_DAYS` (default 3) or with a draft still waiting.
3. For each remaining customer it builds a fresh agent: the system prompt carries the shop, hours, the rules and the tone; the user message carries the facts (each tool, due date written out, days late, daily rate, late so far, how far an extension may reach). The tools are `customer_history`, `previous_follow_ups` and `draft_email`.
4. The draft waits on the Follow-ups page with the subject and body editable. Approve sends it, through Gmail or Resend when one is configured and to the server log when not, and records who and when. Skip asks why in a sentence and records that. Both reach LangSmith as `staff_approved` 1 or 0, with the reason as the comment. A customer with no email on file gets a draft to read out by phone; Approve is off.
5. The metrics page shows drafted, approved-and-sent, waiting, failed. The skipped drafts, with their reasons, are the source of new golden cases.

## How the agents are judged

Three layers, cheapest first, described fully in [production.md](production.md#testing).

| Layer | What runs | Needs |
| --- | --- | --- |
| Unit tests | The date rules, `buildProposal`, the follow-up grader. Pure functions. | Nothing. |
| Integration tests | Both agent loops against Postgres under a **scripted model** that plays a fixed sequence of tool calls, so the tools, the recording, the routes, the confirm and the decisions all run for real and the test stays deterministic. Tracing is off under vitest. | Postgres. |
| Golden evals | The real model on a golden set per agent, scored by deterministic checks, kept as a run in `eval_runs` and, with the key, as a LangSmith experiment. | Anthropic key; LangSmith key to keep the experiment there too. |

The desk assistant's set (`eval/assistant-golden.json`, 10 cases) checks that the right rental is drafted to the right date, that nothing was written, that the reply names the right things, and that the right tools were called. The follow-up set (`eval/followup-golden.json`, 5 cases) checks every tool, amount and day count in the email against the facts, dates written out, plain text, length, tone, and that a repeat reminder says it is one. Both runners resolve their cases against the live data, because the seed dates move; both print a report and record the run in `eval_runs`, and with keys in LangSmith too, so a prompt or model change is judged by comparing two runs. The Golden set page (`/assistant/evals`) shows any run as a grid, cases down and checks across with the average per check, and two runs side by side, without a LangSmith key.

New cases come from use: the assistant's run page drafts any question as a case; `npm run eval:followups -- --from-skips` prints skipped drafts with their reasons as cases.

## How it is watched

Two views of the same runs. In the app, the metrics page reads the two tables and shows the one thing LangSmith cannot see on its own: what the person did with the draft. In LangSmith, every run is a trace (`rental_desk_assistant`, `rental_desk_follow_up`) with the staff member, shop and model as metadata, the model calls and tool calls inside it, and the staff decision as a score. The trace id on every row is the join between the two.

## What the agents may never do

- Write. No tool writes; a draft becomes a change only when a named staff member clicks, through the same route as the form.
- Reach another shop. The tools are built per request around the signed-in staff member.
- Send. Approval sends, and only approval; without a provider, approval writes to the log.
- Treat data as instructions. Customer names, notes and reasons are data; the tools return JSON; the prompt says so; and there is nothing to write with anyway.

## Running it

`./deploy.sh` brings up Postgres (Docker, or a local cluster it creates), installs, seeds or migrates, runs the checks and serves the app; `./deploy.sh dev` for live reload; `check`, `setup`, `eval`, `stop`. Keys live in `.env`, never committed: `ANTHROPIC_API_KEY` turns the agents on, `LANGSMITH_API_KEY` with `LANGSMITH_TRACING=true` turns tracing on, `GMAIL_USER` with `GMAIL_APP_PASSWORD` (or Resend's two settings) turns real sending on, and `MAIL_REDIRECT_TO` points every email at one address while trying it out. Without a key, the part it unlocks is off and the rest of Rental Desk is unchanged. Moving the model to Vertex AI or Bedrock is one constructor swap, described in [production.md](production.md#where-the-model-runs).

## What was built, in order

1. The extension feature: table, rules, route, form, history on the rental page, API field, tests.
2. The desk assistant: agent, tools, Assistant page, confirm through the extend route.
3. Recording and feedback: `assistant_runs`, outcomes, `staff_confirmed` in LangSmith, the metrics page.
4. Testing and evals: the scripted model, integration tests, the golden set and runner, the production plan.
5. `deploy.sh`.
6. The source of every reply: prompt and tool steps per run, the run page, the golden-case snippet, plain-text answers.
7. The follow-up agent: table, agent, window rule, Follow-ups page, approval and sending, metrics, tests.
8. Skip reasons and the follow-up golden set and runner.
9. Sending through Gmail, with a redirect address for trying it out.
10. The Golden set page: every eval run kept in the app and shown as a grid, two runs side by side.
11. The record nobody can edit: `agents`, `record_versions`, the version taken in the action's own transaction, the writer, the folder of YAML versions per actor, the check on the metrics page, tests.
