# Decisions

The request: let staff extend a rental past the week a rental normally lasts, and keep a record of who extended it and when.

## What changed

- A new table, `rental_extensions`, with one row per extension: the rental, who extended it, when, the due date before and after, and an optional reason. Added by migration `0001_rental_extensions`.
- A new action, extend, on the Rental screen and as `POST /v1/rentals/:id/extend` in the API. It moves the rental's `due_at` and writes one extension row, in one transaction.
- The Rental screen shows the extensions under the rental's details, and the Shop screen marks extended rentals in the Due column.
- The edit rule now accepts a rental's current due date even when it is more than 7 days after check-out. See "The kiosks" below.
- `docs/api.md` documents the new endpoint, the new `extensions` field on the rental object, and the edit rule.

## Design

![Two paths into one due date: the new extend action from the Rental page and the kiosk's unchanged PUT both end at rentals.due_at](docs/extension-design.svg)

The staff path on the left is new. The kiosk path on the right is the existing one, with the edit rule relaxed. Both end at the same `due_at` column, so nothing downstream had to change.

![The rental_extensions table, with one row per extension, linked to rentals and to the staff member who recorded it](docs/extension-schema.svg)

## The due date stays on the rental

`rentals.due_at` is still the one current due date. Late fees, the overdue status, the Shop list and the kiosks all read it and none of them changed. The extensions table is the history, not a second source of truth. The alternative, deriving the due date from the latest extension, would have touched every reader for no gain.

## An extension is its own action, not part of the edit form

The edit form replaces the due date, PO number and note together, and the kiosk sends the whole form back on every save. If extending were "edit with a later date", every saved form would have to be inspected to decide whether it was an extension, and a kiosk resending an unchanged form would be hard to tell from a deliberate one. A separate action with its own endpoint makes the audit record exact: a row is written only when someone extended.

## Rules for extending

- Only while the rental is out, at the staff member's own shop. Same as check-in and edit.
- The new due date must be later than the current one, on a day the shop is open.
- One extension adds at most 7 days, counted from the current due date or from today, whichever is later. A rental can be extended again, so there is no cap on the total. The cap keeps a typo from parking a tool for a year while matching how the shops already think in weeks. It is the constant `MAX_EXTENSION_DAYS`. Counting from today matters: the first version counted from the due date only, and testing against the seed data showed that a rental two weeks overdue could not be extended at all.
- An overdue rental can be extended. That is the usual case: the customer calls after the tool was due. Extending it moves the due date forward, so the late days before the extension are not charged. That is a business choice the operations manager should confirm; if the shops want to charge for those days, the fee would need to be settled at the time of the extension instead.

## The kiosks

The kiosk app changes a few times a year, so the API it uses had to keep working unchanged.

- `PUT /v1/rentals/:id` still takes the same three fields. The only change is that a due date equal to the rental's current due date is accepted even when it is past the 7-day limit. Without this, a kiosk saving the edit form of an extended rental would be refused, because the form carries the extended date. The kiosk still cannot push a due date past the week on its own; the error message points at extending. And once a rental has been extended, an edit may keep its due date but not move it, in either direction: otherwise an edit could quietly pull the date back inside the week, contradicting the last extension row with no record of who did it. Shortening is not a real need, since an early return is a check-in. The Rental screen makes the field read-only on an extended rental; the kiosk sends the date it already has, so it is unaffected.
- The kiosk resends a request that gets no answer within 5 seconds, and the traffic sample shows those repeats. The extend endpoint is safe to repeat: when the rental is already due on the requested day it returns 200 and writes nothing, so a repeat does not record a second extension. The rental row is locked for the duration of the transaction so two concurrent requests cannot both apply.
- The `extensions` array was added to the rental object everywhere, including the list, so the object has one shape. It is empty for most rentals and costs one extra query per page only when a page has extended rentals.

## The desk assistant

A second, separate piece: an Assistant page where staff ask in plain words about the tools out at their shop, or ask for an extension to be drafted ("extend the ladder for McAllen to next Tuesday, the job ran long"). It is built with LangChain's agent loop over Claude (`claude-opus-5-5` through `@langchain/anthropic`), and every question is recorded as a trace in LangSmith.

![The assistant flow: the customer asks staff, staff ask the assistant, the agent reads through four shop-scoped tools and returns a proposal, staff confirm, the existing extend route writes the rental and the audit row, and LangSmith records the run](docs/assistant-flow.svg)

Decisions behind it:

- **It never writes.** The agent has four tools: list the rentals out, find rentals by tool or customer, get one rental, and draft an extension. The draft runs the same rule functions as the Extend form, but it only returns a proposal. The staff member sees the proposal on screen and confirms it, and that click goes through the existing extend route. So the audit row still names a person, the kiosk rules still apply, and a wrong guess by the model costs nothing.
- **Scoped by the session.** The tools are built per request around the signed-in staff member, so the agent can only see and draft for that shop. The rule lives in `buildProposal`, which has its own tests, not in the prompt.
- **Observability.** The whole request is wrapped in a LangSmith `traceable` run carrying the staff member, shop and model as metadata; LangChain reports each model call and tool call under it. The page shows the trace id of the answer it got. Tracing is on only when `LANGSMITH_TRACING` and `LANGSMITH_API_KEY` are set, and the assistant itself is off without `ANTHROPIC_API_KEY`, so a shop without keys runs exactly as before. The seed data is fictional, so sending customer names to LangSmith is fine here; with real data that would need a review.
- **Every run is recorded twice.** Once in Postgres, in `assistant_runs` (migrations `0002` and `0003`): who asked, the question, the reply, the prompt the model saw, each tool call with its input and output, tokens, time taken, the draft if any, and what the staff member did with it (confirmed or dismissed). The run page in the app shows all of that for one question, so "why did it say that?" is answered from the app's own record. Once in LangSmith, as the trace. The table is what the in-app metrics page reads and what survives without a LangSmith account; the trace is the detail. The decision on a draft is also sent to the trace as feedback (`staff_confirmed`), so LangSmith can chart how often a draft was good enough to confirm.
- **The follow-up agent drafts, people send.** Customers with overdue tools used to be chased by whoever noticed. Now a second agent (`src/server/followups.ts`, table `follow_ups`, migration `0004`) runs each morning, or from the button on the Follow-ups page, and drafts one email per customer with overdue tools at the shop: which tools, how late, what the late days cost, that extending waives them, the shop's hours. It reads the customer's history and earlier follow-ups to set the tone. A customer is written to at most once every `FOLLOW_UP_EVERY_DAYS` (default 3), and never while a draft is waiting. The draft sits on the Follow-ups page until a staff member approves, edits or skips it; approving is the only thing that sends, and the row records who and when. The decision also goes to LangSmith as `staff_approved`, so the approval rate is on the same charts as the assistant's confirmation rate. Sending is one provider behind two settings; without them an approved email is written to the server log, so the flow works on a laptop with no risk of mailing anyone.
- **Email goes through Gmail.** The shops already have a Gmail account, so the follow-up agent sends through it over SMTP with an App Password, and nothing new has to be bought or verified. Resend stays as the second provider for a sending domain later. Because the seed customers have made-up addresses, `MAIL_REDIRECT_TO` sends every approved email to one real address while trying it out, with a first line saying who it was for, so the real path can be shown without writing to a stranger.
- **The eval results live in the app too.** LangSmith's experiment grid is the right picture of how an agent scores, but it needs a key, an account and a tab outside the app. The scores come from our own grader, so both runners also write every case of every run to `eval_runs`, under the same experiment name, and the Golden set page shows the grid and compares two runs. A shop that never signs up for LangSmith still sees how the agents score; LangSmith keeps the traces behind the numbers.
- **The whole system, in one place.** [docs/system.md](docs/system.md) maps the pieces, the three flows (extending by hand, the desk assistant, the follow-up agent, each with a drawing), the data, the test layers and what the agents may never do.
- **How it is judged.** The rules have unit tests. The agent loop has integration tests that run the real tools, database and recording under a scripted model, so they are deterministic and need no key. The model itself is judged by a golden set of ten staff questions (`eval/assistant-golden.json`, `npm run eval:assistant`) with four checks per case; the one that must always pass is that nothing was written. [docs/production.md](docs/production.md) covers the testing layers, the golden set, the dashboards, and how the model would move to Vertex AI or Bedrock.
- **Why not more.** It could have check-in and check-out tools too, but every one of those is a write with money attached (a late fee), and the first version should prove the read-and-draft pattern before any agent action has a cost.

## Considered and not done

- Putting the assistant in the kiosk API. The kiosks cannot be updated quickly, and an agent endpoint without a confirming screen would mean an agent writing on its own. The web screens are the right first home.
- A general change log for rentals (edits, check-ins, extensions in one table). It would be more useful to a shop manager, but the request was specific and the time box was short. The extensions table can be folded into such a log later.
- A configurable rules layer, with the limits in a config file. The shops share one policy, the limits are two constants, and a policy that varied per shop would belong in a column on `shops`, not in a file.
- Showing extensions on the customer's rental history. Left out to keep the change focused; the Rental screen has them.
- Two hardenings of the extension table, noted for next: a unique constraint over (`rental_id`, `previous_due_at`), so the database itself guarantees that extensions form a chain even if a code path ever bypassed the row lock; and a `forgiven_fee_cents` column, since extending an overdue rental waives the late days before it and today that amount is not recorded anywhere accounting could see it.
- An S3 or GCS adapter for the record files. The record nobody can edit (one folder of numbered YAML versions per staff member and per agent, written once after each action, with Postgres handing out the numbers under the same lock as the rules) is built and runs on a local folder; the bucket adapter sits behind the same `BUCKET` setting and is described in [docs/production.md](docs/production.md#the-record-nobody-can-edit).

## How it was verified

- `npm run typecheck`, `npm test` (the fee tests and the new `test/extensions.test.ts`) and `npm run build` pass.
- Docker was not available on the machine where this was written, so the migration and the app were run against a throwaway Homebrew PostgreSQL 16 on the same port and credentials. `npm run setup` applied both migrations and loaded the seed.
- Through the API: extend, the kiosk-style repeat of the same request (200, one row), Sunday, more than a week, moving back, wrong shop, no staff header, bad body, extending a returned rental, extending an overdue rental and checking it in with no fee, and the kiosk `PUT` sending the whole form back with the extended date (accepted) and with a later date (refused, with the message pointing at extend).
- In the browser: the Shop list marks the extended rental, the Rental page shows the history, the Extend form rejects a Sunday with the message inline and records an extension with a reason, and saving the Edit form unchanged afterwards keeps the extended due date.
