#!/usr/bin/env node
// Writes .specstory/usage.md and .specstory/usage.json: the tokens used per agent and per exported
// session. The counting is done by tokscale (github.com/junhoyeo/tokscale), which reads the usage
// logs coding agents keep on this machine. It runs offline unless --online is passed, which lets
// tokscale refresh usage for agents that keep it on their own servers and that you are signed in to.
// Runs on other machines are kept. With --folders it only prints the folders of this repository
// that sessions were started in. With --check <folder> it reads the exports in that folder, prints
// which agents have sessions and token counts, and writes nothing.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TOKSCALE = "@tokscale/cli@4.23.1";
const foldersOnly = process.argv.includes("--folders");
const checkAt = process.argv.indexOf("--check");
const online = process.argv.includes("--online");
const windows = process.platform === "win32";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const root = path.resolve(git("rev-parse", "--show-toplevel"));
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const roots = [...new Set(git("worktree", "list", "--porcelain").split("\n")
  .filter((l) => l.startsWith("worktree ")).map((l) => path.resolve(l.slice(9).trim())).concat(root).flatMap((p) => [p, real(p)]))];

function tokscale(groupBy, { offline, since }) {
  const args = ["-y", TOKSCALE, "models", "--json", "--no-spinner", "--group-by", groupBy];
  if (offline) args.push("--offline");
  if (since) args.push("--since", since);
  // On Windows npx is a command script, which Node only starts through the shell.
  return JSON.parse(execFileSync("npx", windows ? args.map((a) => (/[,\s]/.test(a) ? '"' + a + '"' : a)) : args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"], shell: windows })).entries;
}

// Agents record the folder a session ran in either as a path or, like Claude Code, as the path with
// every non-alphanumeric character replaced by a dash, so each folder here is known in both forms.
// On Windows the same folder can be written with either slash and in either case.
const form = (key) => (windows ? String(key).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : String(key));
const dashed = (key) => form(key).replace(/[^A-Za-z0-9]/g, "-");
const known = new Map();
// A key that still has slashes is a path and is matched as one; only a key without them is read as the dashed form.
const find = (key) => (key ? known.get(form(key)) || (/[\\/]/.test(key) ? undefined : known.get(dashed(key))) : undefined);
const folders = { has: (key) => find(key) !== undefined, get: find };
const walk = (dir, depth) => {
  known.set(form(dir), dir).set(dashed(dir), dir);
  if (!depth) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  for (const e of entries) if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules") walk(path.join(dir, e.name), depth - 1);
};
for (const r of roots) walk(r, 6);

if (foldersOnly) {
  let entries = [];
  try { entries = tokscale("workspace,model", { offline: true }); } catch {}
  console.log([...new Set(entries.map((e) => folders.get(e.workspaceKey)).filter(Boolean))].join("\n"));
  process.exit(0);
}

const count = (e) => ({ input: e.input + e.cacheRead + e.cacheWrite, output: e.output + e.reasoning, uncached_input: e.input, cache_read: e.cacheRead, cache_write: e.cacheWrite, reasoning: e.reasoning, messages: e.messageCount });
const add = (a, b) => { for (const k of Object.keys(b)) a[k] = (a[k] || 0) + b[k]; return a; };
const day = (d) => d.toISOString().slice(0, 10);
const since = day(new Date(new Date(git("log", "--reverse", "--format=%cI").split("\n")[0]).getTime() - 86400000));

const outDir = path.join(root, ".specstory");
const history = checkAt > -1 ? process.argv[checkAt + 1] : path.join(outDir, "history");
const exported = [];
let files = [];
try { files = fs.readdirSync(history).filter((f) => f.endsWith(".md")).sort(); } catch {}
for (const file of files) {
  const m = fs.readFileSync(path.join(history, file), "utf8").slice(0, 600).match(/<!-- (.+?) Session (\S+) \(([^)]+)\)/);
  if (m) exported.push({ id: m[2], tool: m[1], started: m[3], file });
}

let byWorkspace, bySession;
try {
  byWorkspace = tokscale("workspace,model", { offline: !online, since });
  bySession = tokscale("client,session,model", { offline: !online });
} catch (error) {
  const why = "tokscale could not run (" + String(error.message).split("\n")[0] + "). The first run downloads it from npm.";
  console.log(checkAt > -1 ? why : "Token report skipped: " + why);
  process.exit(checkAt > -1 ? 1 : 0);
}

const tools = {};
for (const e of byWorkspace) {
  const here = folders.has(e.workspaceKey);
  if (e.workspaceKey && !here) continue;
  const key = [e.client, e.model, here ? "repo" : "no-folder"].join("|");
  tools[key] = add(tools[key] || {}, count(e));
}
const sessions = {};
const matched = new Set();
for (const s of exported) {
  const rows = bySession.filter((e) => e.sessionId && (e.sessionId === s.id || e.sessionId.endsWith(s.id)));
  for (const e of rows) matched.add(e.client);
  if (rows.length) sessions[s.id] = { models: [...new Set(rows.map((e) => e.model))].sort(), ...rows.map(count).reduce(add, {}) };
}

if (checkAt > -1) {
  const plural = (k) => k + " session" + (k === 1 ? "" : "s");
  const byTool = {};
  for (const s of exported) {
    const t = (byTool[s.tool] ||= { all: 0, counted: 0 });
    t.all++;
    if (sessions[s.id]) t.counted++;
  }
  if (!exported.length) console.log("  none yet. Start a coding agent from the repository folder, send it one prompt, and run this again.");
  for (const [tool, t] of Object.entries(byTool).sort()) {
    if (t.counted === t.all) console.log("  ok       " + tool + ": " + plural(t.all) + ", with transcripts and token counts");
    else console.log("  note     " + tool + ": " + plural(t.all) + " with transcripts, " + t.counted + " with token counts");
  }
  if (Object.values(byTool).some((t) => t.counted < t.all)) console.log("           An agent that keeps its usage on its own servers, as Cursor does, needs --online: add it to check.mjs now and to submit.mjs later.");
  const unexported = [...new Set(byWorkspace.filter((e) => folders.has(e.workspaceKey)).map((e) => e.client))].filter((c) => !matched.has(c)).sort();
  for (const client of unexported) console.log("  note     " + client + ": token usage found in this repository, but no exported session matches it. If the agent is not in the supported list in CANDIDATE.md, note it in SESSIONS.md.");
  process.exit(0);
}

const jsonPath = path.join(outDir, "usage.json");
let machines = {};
try { machines = JSON.parse(fs.readFileSync(jsonPath, "utf8")).machines || {}; } catch {}
const machine = crypto.createHash("sha256").update(os.hostname() + "\0" + os.homedir()).digest("hex").slice(0, 8);
machines[machine] = { counted_at: new Date().toISOString(), counter: TOKSCALE, mode: online ? "online" : "offline", since, tools, sessions };
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(jsonPath, JSON.stringify({ machines }, null, 2) + "\n");

const n = (x) => (x || 0).toLocaleString("en-US");
const cells = (t) => [t.input, t.output, t.input + t.output].map(n).join(" | ");
const inRepo = {}, elsewhere = [];
for (const [id, m] of Object.entries(machines)) {
  for (const [key, t] of Object.entries(m.tools)) {
    const [client, model, scope] = key.split("|");
    if (scope === "repo") inRepo[client + "|" + model] = add(inRepo[client + "|" + model] || {}, t);
    else elsewhere.push("| " + client + " | " + model + " | all use on machine " + id + " since " + m.since + " (records no folder) | " + cells(t) + " |");
  }
}
const repoTotal = Object.values(inRepo).reduce(add, { input: 0, output: 0 });
const counted = Object.assign({}, ...Object.values(machines).map((m) => m.sessions));
const sessionRows = exported.map((s) => {
  const t = counted[s.id];
  const head = "| " + [s.started, s.tool, t ? t.models.join(", ") : "", "[" + s.id.slice(0, 8) + "](history/" + encodeURI(s.file) + ")"].join(" | ") + " | ";
  return head + (t ? cells(t) : "no token data | |") + " |";
});
fs.writeFileSync(path.join(outDir, "usage.md"), [
  "# Token usage",
  "",
  "Counted by tokscale (" + TOKSCALE + ") from the usage logs coding agents keep on each machine scripts/submit.mjs ran on.",
  "Input is everything the model read, cached or not. Output includes reasoning tokens. usage.json has the cache breakdown.",
  "",
  "## By agent",
  "",
  "| Agent | Model | Counted from | Input | Output | Total |",
  "| --- | --- | --- | ---: | ---: | ---: |",
  ...Object.entries(inRepo).sort().map(([key, t]) => "| " + key.split("|").join(" | ") + " | sessions in this repository | " + cells(t) + " |"),
  "| **All agents** | | **sessions in this repository** | " + [repoTotal.input, repoTotal.output, repoTotal.input + repoTotal.output].map((x) => "**" + n(x) + "**").join(" | ") + " |",
  ...elsewhere.sort(),
  "",
  "## By exported session",
  "",
  "| Started (UTC) | Agent | Model | Session | Input | Output | Total |",
  "| --- | --- | --- | --- | ---: | ---: | ---: |",
  ...sessionRows,
  "",
].join("\n"));
console.log("Token report: " + n(repoTotal.input + repoTotal.output) + " tokens in this repository across " + Object.keys(inRepo).length + " agent and model pairs; " + sessionRows.filter((r) => !r.includes("no token data")).length + " of " + exported.length + " exported sessions have token counts. See .specstory/usage.md");
