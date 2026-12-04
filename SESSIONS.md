# Rental Desk: summary of the agent sessions

> **This is a summary, not the transcript.** I wrote it to make the sessions easier to follow. The full, unedited transcripts are in `.specstory/history/`, and the token counts are in `.specstory/usage.md`. Where this summary and the transcripts differ, the transcripts are right.

| | |
| --- | --- |
| Coding agent | Claude Code |
| Model | `claude-fable-5-1` (every agent turn in both sessions) |
| Sessions | 2 exported files, one conversation continued |
| Dates | Wed Dec 2 to Fri Dec 4, 2026 (times below are US Eastern) |
| Active time | About 7 hours over three days: 1.5 h, 3.3 h, 2.1 h |
| Required change | Built, verified and committed on day one, inside the first 1.5 hours |

Active time counts stretches where messages were less than 20 minutes apart, so breaks are left out.

## How I worked with the agent

- I asked for an explanation and a drawing before any code, then chose the design myself.
- I asked the agent to verify against a real database, not only unit tests. That is how the one real bug was found.
- I asked "why not X" several times. Sometimes the agent talked me out of it, sometimes I went ahead anyway. Both are recorded below.
- Near the end I asked for a critical review of the whole project against the brief, and acted on what it found.

## Day 1, Wed Dec 2 (1.5 h): the required change

**11:59 to 12:45. Setup and understanding.**
I asked the agent to clone the project, then to explain what the brief asks for and where the difficulty is. It read `README.md`, `CANDIDATE.md`, the API doc and the kiosk traffic sample and named three constraints: the kiosks cannot be updated and send the whole edit form back on every save, they resend any request after 5 seconds, and the due date is read by fees, overdue status and the Shop list. I asked for the design as a drawing.

**13:41 to 14:23. Design choice and build.**
I asked how the audit design compared with a private project of mine. That passage is removed from the export by `scripts/redact-private.mjs` and replaced with a visible note; nothing about Rental Desk was removed. Out of the options the agent laid out, I chose the **narrow, append-only `rental_extensions` table**.

What was built:

- Extension as its own action, `POST /rentals/:id/extend`, on the Rental page and in the kiosk API.
- One row per extension: who, when, previous due date, new due date, optional reason.
- Rules in one place: later than the current date, at most 7 days per extension, not a Sunday.
- A repeated request writes nothing twice, so the kiosk's 5-second retry is safe.
- The edit form keeps an extended date instead of rejecting it.

Docker was not installed on my machine, so I told the agent to use the Postgres 16 already on it. Verification against the real seed data (9,827 rentals) found a bug: the first version measured the 7-day cap in a way that made long-overdue rentals impossible to extend. That was fixed before the commit. 15 tests passed. Committed and pushed to my private repository at 14:23.

**14:30 to 14:50. Going beyond the ask.**
I asked why the project had no separate API layer, no YAML configuration and no AI agent. The agent advised against all three: the thin layer already exists, YAML would hold two numbers, and an agent is outside the request. I accepted the first two. I decided to add an AI assistant anyway, with LangChain and LangSmith, because I wanted to show observability and evaluation. This is my choice, not something the brief asks for, and `DECISIONS.md` says so.

## Day 2, Thu Dec 3 (3.3 h): the additions

**11:10 to 12:08. Desk assistant, recording, tests, evals.**
- I asked for commits under my own GitHub identity, one per piece of work.
- I asked whether to route model calls through Vertex AI or AWS. The agent advised against it for a take-home, since a reviewer would have to repeat the cloud setup. It went into `docs/production.md` as the production path instead.
- I asked for unit tests, integration tests, a golden dataset and a way to see how the agent performs. Result: an `assistant_runs` table, a metrics page inside the app, and a golden-set eval runner.
- API keys went into `.env` by hand. The agent told me not to paste them into the chat.

**14:50 to 15:06. Running it.**
LangSmith configuration, and a single `deploy.sh` for setup, checks, evals and stop.

**16:19 to 17:12. Trying it as a user, then the follow-up agent.**
- I used the assistant as a staff member and pasted an answer that showed raw markdown on a plain-text screen. The prompt was changed to answer in plain text with the direct answer first.
- I approved building a second agent that drafts emails to customers with overdue tools. It never sends: a staff member approves, edits or skips each draft, and a skip asks for a reason.
- A follow-up golden set, and `docs/system.md` as a map of the whole system.

**17:47 to 18:19. Full run and fixes.**
- Approved emails can go out through Gmail, with a test switch that redirects every email to one inbox because the seed customers have made-up addresses.
- I asked whether the eval results could live on our own dashboard instead of only in LangSmith. Result: an `eval_runs` table and a Golden set page.
- The assistant eval scored 9 of 10. The failing case drafted a different date when asked for a Sunday. One sentence in the prompt was changed, and the rerun scored 10 of 10.

**23:13 to 23:55. Polish.**
A UI pass, the first sessions export, and a slide deck for the video.

## Day 3, Fri Dec 4 (2.1 h): audit record, review, corrections

**08:34 to 09:37. A record nobody can edit.**
I asked how staff activity is tracked and proposed moving the data out of Postgres into versioned YAML files in a bucket. The agent disagreed with replacing Postgres: the date rules and the row lock need a transaction. We settled on keeping Postgres as the source of truth and adding, next to it, one numbered YAML file per action per actor (staff and agents) in a local `bucket/` folder. It is not connected to S3 or GCS, and the code, docs and drawing all say so.

**09:22 to 09:43. A change I reversed.**
I asked to replace the numbered migrations with one `schema.sql` and one `seed.sql`. It was done. In the review that followed, the agent flagged it as the one change a reviewer could read as undoing Rima's design. I had the numbered migrations restored (8, the first one Rima's) and kept `schema.sql` as a readable reference copy.

**09:37 to 10:12. Review and housekeeping.**
- I asked for a rating table of what Rima asked for against what we delivered, and for the time spent.
- I had the private-project passage removed from the exported transcript with a visible note, an entry in `SESSIONS.md`, and a small script so a later export does not bring it back.

**10:21 to 10:42. Last check.**
- I asked whether the brief had actually wanted an AI agent for follow-ups. The agent re-read it: "agents" in the brief means coding agents. The two product agents are my additions, and the docs frame them that way.
- I asked what we had missed. The agent found a real gap: after an extension, the edit form could still pull the due date back, which would contradict the extension history with no record of who did it. Fixed: an extended rental's date now changes only by extending again. 39 tests in 9 files pass.

## Things that went wrong or changed direction

| What | What happened |
| --- | --- |
| 7-day cap | First version blocked long-overdue rentals. Found by testing on real seed data, fixed before the first commit. |
| Markdown in answers | The assistant's reply showed raw asterisks. Prompt changed to plain text. |
| Sunday case | Eval caught the assistant drafting a date nobody asked for. Prompt fixed, 9/10 to 10/10. |
| Migrations | Collapsed at my request, then restored after review. |
| Postgres | I proposed replacing it. Kept, with the YAML record added alongside. |
| Edit after extend | An edit could undo an extension silently. Found in the final review and closed. |
| Scope | The required change took the first 1.5 hours. Everything after that is extra, by my choice. |

## What the brief asked for, and what is extra

| | |
| --- | --- |
| **Asked for** | Let staff extend a rental and record who extended it and when. TypeScript and Postgres. |
| **Delivered for that** | `rental_extensions` table, extend route for screens and kiosk, rules, history on the Rental page, tests, `DECISIONS.md`. |
| **Extra, explained in `DECISIONS.md`** | Desk assistant, follow-up agent, run recording and metrics, golden sets and eval pages, Gmail sending, YAML audit record, `deploy.sh`, UI polish, deck. |