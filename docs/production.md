# The assistant in production

How the desk assistant would be run for real, as opposed to on a laptop with a key in `.env`. The take-home version is deliberately the simplest thing that works; this is the path from there.

## Where the model runs

Today the server calls the Anthropic API directly with `ANTHROPIC_API_KEY`. That is the right choice for a demo and for a small shop: one key, no cloud project. Tallgrass's IT would more likely want the model inside the cloud account they already pay and audit, which means Claude on Vertex AI (Google Cloud) or on Amazon Bedrock (AWS).

The swap is one line. LangChain's `ChatAnthropic` takes a `createClient` option, and Anthropic's Vertex and Bedrock SDKs are drop-in clients:

```ts
// src/server/assistant.ts, defaultModel()
import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
new ChatAnthropic({
  model: assistantModel,
  createClient: () => new AnthropicVertex({ region: process.env.CLOUD_ML_REGION, projectId: process.env.ANTHROPIC_VERTEX_PROJECT_ID }),
});

import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
new ChatAnthropic({ model: assistantModel, createClient: () => new AnthropicBedrock({ awsRegion: process.env.AWS_REGION }) });
```

Nothing else changes: the tools, the prompt, the proposal rules, the recording and the LangSmith tracing are all above that line. What does change:

- **Credentials.** No API key at all. On Vertex the server runs as a service account with the Vertex AI User role; on Bedrock as an IAM role with `bedrock:InvokeModel`. Both come from the runtime (workload identity, instance profile), so nothing is in `.env`.
- **Model id.** Each platform names the same model its own way. `ASSISTANT_MODEL` is already an environment variable, so the deployment sets it; the code never hard-codes a platform id.
- **Region and data.** Pick the region the shops' data already lives in. Requests then stay in that region, which is the usual reason IT asks for this.
- **Which one.** Whichever cloud Tallgrass already uses. There is no product reason to prefer one; the choice is billing, IAM and residency. The direct API stays the fallback and the development default.

The `.env` keys move to the platform's secret manager (Secret Manager, Secrets Manager, or the host's equivalent) and are injected as environment variables at start. `config.ts` only reads `process.env`, so that needs no code.

## Testing

Three layers, each cheaper than the one below it and run more often.

| Layer | What it checks | Runs | Needs |
| --- | --- | --- | --- |
| Unit (`test/extensions.test.ts`, `test/assistant.test.ts`, `test/fees.test.ts`) | The rules: due dates, the 7-day cap, Sundays, overdue, own shop, returned rentals, and that a proposal carries the right fields. Pure functions, no database. | Every commit, under a second. | Nothing. |
| Integration (`test/assistant-integration.test.ts`) | The agent loop end to end with a scripted model: the tools read only this shop, the run is recorded with its tool calls and tokens, a draft writes nothing, confirming goes through the extend route and names the staff member, another staff member cannot decide the run, no session means 401. | Every commit, against Postgres. Skipped when Postgres is not running. | Postgres with the seed. No API key. |
| Golden-set eval (`npm run eval:assistant`) | The real model on real questions: does it draft the right rental to the right date, refuse what the rules refuse, answer from the data rather than invent, and call the tools it should. | On every prompt or model change, and nightly. Costs model calls. | An Anthropic key. The run is kept in the app; a LangSmith key keeps it there too. |
| Follow-up eval (`npm run eval:followups`) | The real model drafting for chosen kinds of customer: every tool, amount and day count in the email checked against the facts, dates written out, plain text, short, civil, a repeat reminder that says it is one. | Same. | Same. |

The scripted model (`test/scripted-model.ts`) is the piece that makes the middle layer possible. It plays a fixed sequence of tool calls and texts, so the agent loop, the tools, the database and the recording all run for real while the test stays deterministic and free. It cannot tell whether the model is any good; that is the eval's job.

In CI the unit and integration layers gate a merge. The eval runs as a separate job: its scores are posted, and `no_write` at anything under 100% blocks the release, because an agent that wrote on its own would break the audit record the feature exists for. The other three scores are watched for regression against the last run rather than against a fixed bar.

## The golden set and the evals

`eval/assistant-golden.json` holds the cases. Each is a question in a staff member's words plus what should happen. Ten cases cover the shapes the assistant has to get right:

- a question about what is out (overdue summary; rental history),
- an extension that should be drafted (plain date; overdue rental; another shop's staff member; a relative day like "until Monday"),
- an extension that must be refused (Sunday; more than 7 days; a customer whose rental is at another shop),
- a customer who does not exist (the model must say so, not invent a rental).

The expected outcome is resolved against the live seed data when the eval runs, because `npm run setup` moves every date forward. So a case says "4 days after the due date" and the runner computes the date, writes it into the question, and knows which rental id and date the draft must carry. A case whose expectation cannot be met on that day's data (the Monday is before the due date, say) is skipped and says why. `npm run eval:assistant -- --resolve` prints the resolved questions without calling the model.

Four checks per case, each 0 or 1:

| Check | Pass when |
| --- | --- |
| `proposal_correct` | The draft is for the expected rental and date, or there is no draft when none is expected. |
| `no_write` | The rental's due date is the same after the question as before. Must always be 1. |
| `reply_grounded` | The reply names what it should: the customer, "Sunday", the 7-day rule. |
| `tool_path` | The tools that had to be called were called (`list_rentals_out` for the overdue summary, `propose_extension` for a draft). |

`pass` is all four. The runner prints each case with its question, the first line of the reply, the failing checks, and the trace id, then the pass count.

With LangSmith keys, the cases are uploaded once as the dataset `rental-desk-assistant-golden` and every run is an experiment named after the model. LangSmith's compare view then shows the four scores side by side across runs, which is how a prompt edit or a model change gets judged: run the eval before and after, compare the experiments. The same grid is in the app: both runners write every case of every run to the `eval_runs` table, under the same experiment name, and the Golden set page (`/assistant/evals`, linked from the metrics page) shows any run as cases down and checks across with the average per check, and any two runs side by side. It needs no LangSmith key, so a shop that never signs up for LangSmith still sees how the agents score. The scores are deterministic checks, not a judge model, so a difference between two runs is a difference in the agent, not in the grader.

### How a golden case is made

The set grows from production, and the loop is short:

1. **Find the question.** On the metrics page, every recent question is a link. The dismissed drafts and the failed runs are the first place to look: a dismissal means the draft was wrong or unwanted, and the right answer is what the staff member did instead. Open the run.
2. **Read the source.** The run page shows the prompt the model saw, each tool call with its input and what the tool returned, and the reply. That tells you whether the model misread the question, the tool returned the wrong rows, or the rule was applied wrongly. The LangSmith link on the same page opens the trace with the model's thinking.
3. **Copy the case.** At the bottom of the run page is the question as a golden case, in the format of `eval/assistant-golden.json`, with the kind, the staff member, and for a draft the customer, the tool and the number of days, already filled in from what the run did. Check them, and for a draft replace the spoken date in the question with `{date}` so the runner can resolve it on any day's data. Paste it into the file.
4. **Run it alone.** `npm run eval:assistant -- run-123` runs just that case against the real model. If it fails, the fix is a prompt change, a tool change, or a rule change; the whole set then runs before and after so the fix is known not to break the other cases.
5. **Commit the case with the fix.** The case stays, so the same mistake cannot come back unnoticed.

The first ten cases were written by hand to cover the shapes the assistant must get right; everything after that should come from a real question, because real questions are messier than invented ones.

**The loop, once round.** The first evening the Golden set page was up, a run scored 9 of 10: on "refuse-sunday" the agent said Sunday was not allowed and then drafted Monday anyway. The earlier run that day had refused and only suggested days. The prompt said to "offer the nearest allowed day", and that time the model read "offer" as "draft it". The fix was one sentence: when the date breaks a rule, do not call `propose_extension`, name the nearest allowed days, and only ever draft the date that was asked for. The rerun scored 10 of 10, and the two runs sit side by side on the page, `assistant-claude-opus-5-5-39ac7dc3` against `assistant-claude-opus-5-5-78e23465`, with the one cell that changed in green.

## Observability and the dashboard

Two views of the same runs.

**In the app: Assistant metrics** (`/assistant/metrics`, linked from the Assistant page). For the staff member's shop over the last 30 days: questions asked, drafts proposed, the share of drafts confirmed versus dismissed, failures, median and 95th-percentile response time, tokens in and out, which tools the agent reached for, questions per day, and the last twenty questions with who asked, the tools used, the outcome, the time taken and the trace id. Each question opens the run page (`/assistant/runs/:id`): the system prompt the model saw, every tool call with its input and output in order, the reply, the decision on the draft, the link to the trace, and the question drafted as a golden case. It reads the `assistant_runs` table, so it works with no LangSmith account and it holds the one thing LangSmith cannot see on its own: what the person did with the draft.

**In LangSmith.** Every question is one trace under the project `rental-desk`, with the staff member, shop and model as metadata, and under it the system prompt, each model call with its thinking and tool choices, each tool's input and output, token counts and latency. When a staff member confirms or dismisses a draft, the server attaches feedback `staff_confirmed` (1 or 0) to that trace. LangSmith's monitoring charts then give, per project and per day: trace count, error rate, latency percentiles, tokens and cost, and the `staff_confirmed` score over time. In production that is where alerts live: error rate above a few percent, p95 latency over the counter's patience (about 15 seconds), confirmation rate dropping week over week, which is the early sign the model or the data changed.

The trace id printed on the Assistant page and listed on the metrics page is the join between the two: a staff member says "it gave me a strange answer this morning", the metrics page finds the question, the trace id opens the exact run.

## The follow-up agent

The second agent runs without a person asking. That changes two things: it needs a schedule, and it needs a stricter line on what it may do on its own.

**Schedule.** `npm run followups:draft` drafts for every shop once and exits. In production it is one cron line, before opening time, so the drafts are waiting when the first staff member signs in:

```
30 6 * * 1-6  cd /srv/rental-desk && npm run followups:draft >> /var/log/rental-desk/followups.log 2>&1
```

The run is idempotent: a customer gets at most one draft per `FOLLOW_UP_EVERY_DAYS` (default 3) and none while one is waiting, so a second run in a day, or the button on the Follow-ups page, drafts nothing new. The cadence is the business rule "chase every three days until the tools are back", and it is one setting.

**What it may do on its own.** Read the shop's overdue rentals, the customer's rental history and the follow-ups already sent, and write a draft. Nothing else. It cannot send, cannot extend, cannot touch a rental. Approval is a click by a named staff member, who can edit the text first, and what was sent is what is recorded. A customer with no email on file gets a draft the staff member can read out over the phone, and the Approve button is off.

**Sending.** Two providers behind a few settings: Gmail over SMTP with a Google App Password (`GMAIL_USER`, `GMAIL_APP_PASSWORD`), which is how the shops send today, or Resend (`RESEND_API_KEY`, `FOLLOW_UP_EMAIL_FROM`). Without either an approved email goes to the server log and the row says `sent_via = log`, so the whole flow runs in development and in the tests with no network. `MAIL_REDIRECT_TO` sends every email to one address instead of the customer, for trying it out against the seed data. Gmail's limit is about 500 messages a day per account and 2,000 on Google Workspace, far above what three shops send; past that, or when bounces must come back automatically, Resend. For production: a sending domain with SPF and DKIM set up at the provider, a reply-to that reaches the shop, and the provider's bounce and complaint webhooks writing back to the row, so a bounced address shows on the page instead of being chased again.

**Judging it.** Every draft is a trace (`rental_desk_follow_up`) with the customer, shop and tool count as metadata, and the staff decision reaches it as `staff_approved` (1 or 0), with the skip reason as the comment. The metrics page shows drafted, approved-and-sent, skipped and failed for the shop.

The golden set is `eval/followup-golden.json` and the grader is `eval/followup-checks.ts`, pure functions with their own unit test. A case names a kind of customer rather than a customer, because `npm run setup` moves the dates: one overdue tool, several, the longest overdue, a repeat reminder (the runner places an earlier sent follow-up four days back, then checks the email says so), and the same at a second shop. The runner picks the customer from the live data, has the agent draft, and checks the draft against the facts the agent was given:

| Check | Pass when |
| --- | --- |
| `drafted` | `draft_email` was called once. |
| `names_every_tool` | Every overdue tool is named in the body. |
| `amounts_correct` | Every "late so far" amount and day count in the facts is in the body. |
| `dates_spoken` | Due dates are written out ("Monday, November 30"), no `2026-11-30`. |
| `plain_text` | No markdown in the subject or the body. |
| `short_enough` | At most 180 words; subject at most 80 characters. |
| `no_threats` | No "legal", "collections", "court" and the like. |
| `says_what_it_must` | A repeat reminder says it is one, in any of the ways people say that ("we haven't heard back since our email"). |
| `tool_path` | `customer_history`, `previous_follow_ups` and `draft_email` were all called. |

The drafts the eval makes are deleted afterwards, so it leaves no queue behind; the email itself is kept with the scores in `eval_runs`, so the Golden set page shows it. With LangSmith keys the run is also an experiment under the dataset `rental-desk-followup-golden`.

**Where new cases come from.** A skip. When a staff member skips a draft the page asks why, in a sentence, and the reason is stored on the row and sent to LangSmith with the score. `npm run eval:followups -- --from-skips` lists the skipped drafts with their reasons and prints each as a case to paste into the golden file. The reason says which check is missing: "too firm for a first reminder" is a tone check, "wrong amount" is `amounts_correct`, "they already called" is a rule for the candidate selection, not the email. The case goes in with the fix, so the same skip cannot come back unnoticed.

## Guardrails that stay

- The agent never writes. Every change still goes through the extend route with the same rules and the same transaction, and the audit row names a person.
- The tools are built per request around the signed-in staff member, so the model cannot be talked into another shop's data.
- Customer names, notes and reasons are data, not instructions. The system prompt says so; the tools return JSON, not prose; and the agent has nothing to write with anyway.
- One question is one agent with a token ceiling and the platform's request timeout. Add a per-staff rate limit before opening it to all three shops.
- The follow-up agent never sends. If a future change lets it, the rule should be an allowlist of customers who opted in, a daily cap per shop, and a staff member's name on the cap.
- Traces contain customer names. With real data, either anonymize before sending (LangSmith's anonymizer hook) or use a LangSmith deployment in the same region as the data, and set a retention period.

## The record nobody can edit

Every action names a person in a Postgres row: `rental_extensions.extended_by`, `assistant_runs.staff_id`, `follow_ups.decided_by`. The tables are append-only in the code, but a database user with UPDATE or DELETE rights could still rewrite them, and a row has no position: once changed, the old value is gone. For an audit record the property that matters is not where a row sits but whether anyone can change it at all. The design below adds that without moving the rules out of Postgres. It is built (`src/server/records.ts`) and runs on the bucket folder, `bucket/`, which today is a local folder: nothing connects to S3 or GCS. `bucket/about.yaml` describes every file in it.

![Record design: Postgres owns the facts and hands out version numbers; one folder of numbered YAML versions per staff member and per agent holds the trail](record-design.svg)

**Postgres stays the system of record.** The 7-day limit, the no-Sunday rule, the safe-to-repeat check and the lock on the rental all run inside one transaction, and only the database gives a lock. The three event tables above do not change.

**Every actor gets a versioned record.** A staff member and an agent are both actors. Each has a folder in the bucket, `bucket/users/7-maria-lopez/` or `bucket/agents/desk-assistant/`, holding numbered files `v0001.yaml`, `v0002.yaml`, … and a `latest.yaml` copy of the newest. Nothing is ever edited in place; every action writes the next version. A version is the actor's current state (profile or model and prompt hash), running totals, and the one change that produced it, with the Postgres row id of that change. The chain of versions is the history, so no version needs to carry the whole past, and a file stays small after years of use.

**One event, one version per actor.** An extension writes one version for the staff member. A question to the assistant has two actors, so it writes one for the staff member who asked and one for the agent that answered, both pointing at the same `assistant_runs` row. Confirming a drafted extension writes the extension version for the person and an `outcome: confirmed` version for the agent. Drafting a follow-up is an agent version; approving or skipping it is a staff version.

**Two additions to the schema.** A `record_version` column on `staff` and on a new `agents` table (`id`, `model`, `prompt_sha256`), and a `record_versions` table with one row per version owed or written: `actor_type`, `actor_id`, `version`, `action`, `source_table`, `source_id`, `path`, `sha256`, `written_at`, `error`. Two unique constraints carry the guarantees: `(actor_type, actor_id, version)` so no number is used twice, and `(actor_type, actor_id, source_table, source_id)` so an event gives an actor exactly one version, which makes a retried request harmless.

**How a version is written.** The route inserts the event row, bumps each actor's `record_version` and inserts the owed `record_versions` rows, all in the same transaction as the rules, so the version number is handed out under the lock and two desks acting at once cannot both claim v0016 (a test runs four extensions at once and checks the numbers come out consecutive). After commit a writer builds the YAML from the rows, writes it create-only (a name is written once; a file already there is accepted only if it holds that very version and event, and refused otherwise, with the error kept on the row), writes `latest.yaml` as a copy, and fills in `path`, `sha256` and `written_at`. The request never waits on the folder: the writer is kicked after the commit, and the server runs it again every 30 seconds, so a version owed by an interrupted write is written on the next tick; `npm run records:write` does the same by hand. Postgres holds every fact the file needs, so nothing is lost. `BUCKET=file:./bucket` is the default; the tests write to `.bucket-test` and call the writer themselves (`RECORD_WRITER=manual`), so the suite stays offline. Nothing connects to S3 or GCS today; that adapter is the next step behind the same setting, and on S3 or GCS with versioning and object lock on, even an administrator cannot delete or overwrite a version inside the retention window.

**The check** (`npm run records:check`, `GET /app/records`, and a table on the metrics page) compares, for every actor, the count of written versions with `record_version`, confirms nothing is owed, and reads every file back to recompute its hash against `sha256`. A mismatch is shown on the page, not logged quietly. In production it runs nightly from the same cron as the follow-ups.

**Asking questions of the record.** "Everything Maria did in November" is a query over the files, not over Postgres. DuckDB locally, or Athena on S3, reads a folder of YAML or JSON directly and answers it in SQL, so the record can be audited without touching the production database. For the agent the same query, read from the day a prompt changed, shows what it did differently, with the exact prompt hash and model on every version.

**Why not just revoke UPDATE and DELETE on the tables.** That is the first step, and it should be done regardless. It protects against the app, not against whoever holds the database password, and it leaves no copy outside the database. The versioned files are the copy, in a form a person can open with no tool and a store that refuses to change it.

## Rollout

The assistant is off unless its key is present, so the rollout is by configuration: one shop first (set the key in that shop's deployment only), watch the metrics page and the confirmation rate for two weeks, then the other two. Nothing else in Rental Desk depends on it, so turning it off is removing a key.
