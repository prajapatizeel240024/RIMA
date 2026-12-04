# Rental Desk

Rental Desk is the system the counter staff at Tallgrass Tool Rental use to check tools out to customers and check them back in. It is live in Tallgrass's three shops.

The operations manager at Tallgrass Tool Rental asks:

> Customers call asking to keep a tool a few more days, past the week we allow. Let staff extend a rental, and keep a record of who extended it and when.

Make that change. Keep TypeScript and Postgres. `CANDIDATE.md` covers setup and what to hand in.

[docs/system.md](docs/system.md) is the map of the whole system after this work: the screens, the two agents, the data, the flows, how it is tested and watched, and how it runs. [DECISIONS.md](DECISIONS.md) says why.

## How it works

Tallgrass has three shops: Downtown, Northside and Riverbend. All three are open Monday to Saturday from 7 AM to 6 PM and closed on Sunday.

- A rental is due at closing time (6 PM) on its due date. The due date must be a day the shop is open, and a rental lasts 1 to 7 days.
- A rental that is still out can be extended past that, by up to a week at a time. Each extension is recorded with the staff member who made it and when.
- A tool checked in after that is charged a late fee: the tool's daily rate for each calendar day after the due date. Sundays count, so a tool due on Saturday and checked in on Monday is charged two days.
- Staff can only check in or edit rentals at their own shop.
- There is no sign-in. On the first page you pick a shop and the staff member you are acting as, and Rental Desk remembers the choice in a cookie. API clients name the staff member in a header.

Screens:

- **Shop**: the tools that are out from your shop, with overdue ones marked, and a check-in button for each.
- **Check out**: find a customer, then choose a tool and a due date, with an optional PO number and note.
- **Rental**: one rental, with a form to extend it and a form to edit its due date, PO number and note while it is out, and the record of its extensions.
- **Customers**: search by name; each customer page shows their rental history and late fees.
- **Late fees**: late fees per shop per month, as a count and a total.
- **Assistant**: ask in plain words about the tools out at your shop, or have an extension drafted for you to confirm or dismiss. Needs an Anthropic API key in `.env` (see `.env.example`); traces go to LangSmith when its key is set too.
- **Follow-ups**: the emails the follow-up agent drafted for customers with overdue tools, waiting for a staff member to approve, edit or skip. Approving sends; nothing else does. Also a button to run the agent now.
- **Assistant metrics**: how the assistant is doing at your shop over the last 30 days: questions, drafts, how many were confirmed, failures, response times, tokens, and the recent questions. Each question opens a page with the prompt the model saw, every tool call with its input and output, the reply, and the question drafted as a golden case for the eval.
- **Golden set**: every run of the two golden sets as a grid, cases down and checks across with the average per check, and any two runs side by side. It reads the app's own `eval_runs` table, so it needs no LangSmith account.
- **The record**: on the metrics page, a check of the record files: every staff member and agent has a folder of numbered YAML files, one per action, written once and never edited. The check reads every file back and shows anything owed, changed or missing.

## Who uses Rental Desk

- Counter staff use Rental Desk on the shop computers.
- The tablets at the counters ("kiosks") run an app that calls [the API](docs/api.md). The app was last updated in the spring and is updated a few times a year. When a request gets no answer within 5 seconds, the app sends it again. When staff open a rental and save the edit form, the app sends the whole form back with `PUT`.
- Accounting's nightly job downloads the late fee export for the current month and the previous month.

## Running it locally

You need Node.js 24 or later and Docker.

```
docker compose up -d
npm install
npm run setup
npm run dev
```

Then open http://localhost:4300.

Or let `deploy.sh` do all of that in one go. `./deploy.sh` starts Postgres (Docker when it is installed, otherwise a local Postgres 16 cluster it creates in `~/rental-desk-pgdata`), installs dependencies, seeds or migrates the database, runs the typecheck, the tests and the production build, and serves the built app at http://localhost:4301. `./deploy.sh dev` does the same but with live reload on port 4300 and without the checks; `./deploy.sh check` runs only the checks; `./deploy.sh setup` reseeds; `./deploy.sh eval` runs the golden set; `./deploy.sh stop` stops the Postgres it started. `./deploy.sh help` lists them.

`npm run followups:draft` runs the follow-up agent for every shop once; in production it runs from cron each morning. The drafts wait on each shop's Follow-ups page. Approved emails are sent through Gmail when `GMAIL_USER` and `GMAIL_APP_PASSWORD` (a Google App Password) are in `.env`, or through Resend; without either an approved email goes to the server log instead of a mailbox. The seed customers all have example.com addresses, so set `MAIL_REDIRECT_TO` to your own address while trying it out and every email lands there, with a first line saying who it was for. `.env.example` has the steps.

`npm run dev` runs the screens on port 4300 and the server on port 4301, and restarts them when a file changes. The server is in `src/server` and uses Hono. The screens are in `src/web` and use React and Vite; they load and save through the server's routes under `/app`.

`docker compose up -d` starts Postgres 16 on port 54329.

`npm run setup` is for local development. It rebuilds the database from nothing: it drops everything, applies the migrations, loads the data in `db/seed.sql`, and then moves every date forward by a whole number of weeks so that the newest check-out falls within the last 7 days. It also empties the `users/` and `agents/` folders of the bucket (see `BUCKET` in `.env.example`), since the record files are numbered by counters in the database being dropped.

## Database

The database has nine tables.

| Table | What it holds |
| --- | --- |
| `shops` | The three shops and their opening hours. |
| `staff` | Counter staff and shop leads, each at one shop. |
| `customers` | Contractors and homeowners. |
| `tools` | The rental catalogue with each tool's daily rate in cents. Shops stock several of most tools. |
| `rentals` | One row per tool checked out: who took it, when it is due, an optional PO number (contractors' purchase order reference) and note, and, once it is back, when it was checked in, by whom, and the late fee charged. |
| `rental_extensions` | One row per extension of a rental: who extended it, when, the due date before and after, and an optional reason. |
| `follow_ups` | One row per follow-up email the agent drafted for a customer with overdue tools: the draft, the prompt and tool calls behind it, and whether a staff member sent, edited or skipped it. |
| `assistant_runs` | One row per question put to the assistant: who asked, the question and reply, the prompt the model saw and each tool call with its input and output, tokens and time, the drafted extension if any, and whether the staff member confirmed or dismissed it. |
| `eval_runs` | One row per golden case per eval run, for both agents: the experiment name, model, the input and output, each check's score and pass or fail. The Golden set page reads this. |
| `agents` | The two agents as actors with a record of their own: the model and prompt hash they last ran with, and their record version counter. |
| `record_versions` | One row per version of an actor's record (`staff` has a `record_version` counter too): which actor, the version number, the action and the row it came from, and once written, the file's path, sha256 and time. The files themselves live outside the database, in `bucket/`, one folder per user (staff member) and per agent; see [docs/production.md](docs/production.md#the-record-nobody-can-edit). |

All times are local shop time, stored as `timestamp` without time zone. Rental Desk uses the clock and time zone of the machine it runs on.

### Changing the schema

The tables are defined with Drizzle in `src/server/schema.ts`. The schema is built by the numbered SQL files in `db/migrations/`, applied in order, and Drizzle records which have been applied. `npm run migrate` applies the ones that are pending and does nothing when there are none. To change the schema, change `schema.ts` and run `npm run generate`, which writes the next numbered file. `db/schema.sql` is a reference copy of the whole schema in one file, Rima's five tables first, for reading; the migrations are what runs, so when a migration is added, the copy is updated too.

The shops' database holds their live data and is never rebuilt from the seed. A new version of Rental Desk is put in place there by running `npm install`, `npm run build`, `npm run migrate`, then `npm start`, which serves the built screens and the API on port 4301.

## Tests

```
npm test
```

`test/fees.test.ts` covers the late fee rule, `test/extensions.test.ts` the due date and extension rules, and `test/assistant.test.ts` the assistant's proposal rules. `test/assistant-integration.test.ts` runs the assistant's agent loop against the database under a scripted model, with no API key; it is skipped when Postgres is not running.

```
npm run eval:assistant
```

Runs the golden set in `eval/assistant-golden.json` against the real model and scores each case. `npm run eval:followups` does the same for the follow-up agent with `eval/followup-golden.json`: it picks customers from the seed data, has the agent draft, and checks every tool, amount and date in the email against the facts; `-- --from-skips` prints the drafts staff skipped, with their reasons, ready to become new cases. It needs the Anthropic key. Every run is kept in the app's `eval_runs` table and shown on the Golden set page (`/assistant/evals`); with the LangSmith key too, the run is also kept there as an experiment under the same name. `npm run eval:assistant -- --resolve` only prints the questions resolved against the current data. [docs/production.md](docs/production.md) explains the testing layers and how the assistant would run in production.

`npm run typecheck` checks the types.

```bash
npm run records:check
```

The record check: for every staff member and agent, the versions written equal the counter, nothing is owed, and every file in `bucket/` still hashes to what was recorded. `npm run records:write` writes any file still owed (the server does this by itself every 30 seconds). `BUCKET=file:<folder>` moves the folder.

To run Rental Desk at a known time, set the environment variable `TEST_CLOCK`, for example to `2026-06-01T09:30:00`. Rental Desk and `npm run setup` then treat that as the current time, and a request can carry an `X-Test-Clock` header in the same format to set the time for that request. Without `TEST_CLOCK` the header is ignored.
