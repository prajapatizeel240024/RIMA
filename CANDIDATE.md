# Start here

`README.md` describes the project. Expect to spend 2 to 3 hours on it. You have 3 business days to finish it. Send questions to your recruiter.

This project is not about finishing fast or getting to a solution in one prompt. It is about showing how you work, think, code and use agents. We read your change, your decisions and your agent sessions, and we watch your video.

Treat this repository as your own. The request in `README.md` is all that is required. If you think something else should change, change it, and say why in `DECISIONS.md`.

## Setup

You need Linux, macOS or Windows, with git, Node.js 24 or later, and Docker.

1. Create a private repository from this template under your own GitHub account.
2. Add the Rima reviewer account named in your invitation as a collaborator.
3. Clone your repository.
4. Read `README.md`.
5. Run `node scripts/check.mjs` and fix anything marked `PROBLEM`.
6. Start each coding agent you plan to use from the repository folder.
7. Send each agent one short prompt.
8. Run `node scripts/check.mjs` again. It should list each agent with transcripts and token counts. If it does not, tell your recruiter before you start.
9. Run `node scripts/submit.mjs` to confirm that your sessions reach your repository.

## While you work

- Run your coding agents on your own machine, started from the repository folder. Sessions started anywhere else are not collected.
- Run the scripts in the same place your agents run. On Windows, if your agents run in WSL, run the scripts in WSL too.
- Keep your work with agents inside the sessions the scripts collect. Work done anywhere else, such as planning in ChatGPT on the web, is discouraged: we cannot see it, so we learn less about how you work. If you do use something the check script does not list, note it in `SESSIONS.md`.

## What to hand in

In your repository, on its default branch:

- Your change. The submit script does not add your code, so commit and push it yourself.
- `DECISIONS.md`: the decisions you made and why.
- Your agent sessions. `node scripts/submit.mjs` commits and pushes them for you.

Sent to your recruiter:

- A link to a 5 to 10 minute unscripted video in which you walk through what you built and the decisions and trade-offs you made. Loom is preferred. Any other video service, or a shared drive link to the video file, also works.

## When you are done

1. Run `node scripts/submit.mjs`. If you worked on more than one machine, run it on each one, and run `git pull` on a machine before you run the script there.
2. Email your recruiter that you are done, and include the link to your video.

## Supported coding agents

Sessions are exported with SpecStory, which supports Antigravity CLI, Claude Code, Codex CLI, Copilot CLI, Copilot in VS Code, Cursor CLI, Cursor IDE, DeepSeek TUI, Factory Droid, Gemini CLI, Grok Build, Muse Code, OpenCode, Pi, and Qwen Code. If there is a problem with yours, the check script shows it.

## What we collect

`node scripts/submit.mjs` reads the history your coding agents keep on your machine and commits two things to your repository:

- **Sessions**: a transcript of each agent session, in `.specstory/history/`.
- **Tokens**: the tokens each session used, in `.specstory/usage.md` and `.specstory/usage.json`.

Nothing runs while you work, and your sessions go nowhere except your repository.

- To count tokens, the script reads the usage logs your agents keep for every project on your machine. It records the tokens used in this repository. For an agent that does not record which folder it ran in, it records all of that agent's use on your machine since the day before you created the repository.
- Credentials the export recognizes are removed from the transcripts. No filter catches everything, so keep real credentials out of your sessions.
- The scripts download SpecStory and tokscale into a `rima-candidate-project` folder in your user cache: `~/.cache` on Linux and macOS, `%LOCALAPPDATA%` on Windows. You can delete that folder when you are done.
