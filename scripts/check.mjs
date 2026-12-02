#!/usr/bin/env node
// Checks that scripts/submit.mjs will be able to collect your work: that this machine has what the
// script needs, and that each coding agent you have used in this repository left sessions and token
// counts it can read. It changes nothing in the repository. Add --online to let the token counter
// fetch usage for agents that keep it on their own servers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exportSessions, installSpecstory, machine, repositoryRoot, run, scripts, specstoryVersion, supported } from "./capture.mjs";

const root = repositoryRoot();
if (!root) {
  console.error("Run this from inside your project repository.");
  process.exit(1);
}
process.chdir(root);
let problems = 0;
const ok = (text) => console.log("  ok       " + text);
const bad = (text) => { console.log("  PROBLEM  " + text); problems = 1; };
const stop = () => { console.log("\nFix the problems above, then run this again."); process.exit(1); };

console.log("Machine");
if (supported) ok(machine); else bad(machine + " is not supported. Use Linux, macOS or Windows on a 64-bit Intel, AMD or ARM processor.");
if (Number(process.versions.node.split(".")[0]) >= 24) ok("Node.js " + process.versions.node); else bad("Node.js 24 or later is needed. This is " + process.versions.node + ".");
if (problems) stop();

const push = run("git", ["push", "--dry-run", "origin", "HEAD"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
if (push.ok) ok("git can push to origin");
else bad("git cannot push to origin: " + (push.err.split(/\r?\n/).find((line) => /rejected|fatal|error/.test(line)) || push.err.split(/\r?\n/).pop()));

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "rima-check-"));
process.on("exit", () => fs.rmSync(temporary, { recursive: true, force: true }));
let agents = "";
try {
  const binary = await installSpecstory();
  ok("SpecStory " + specstoryVersion);
  const history = path.join(temporary, "history");
  exportSessions(root, binary, history, { quiet: true });
  const counter = run(process.execPath, [path.join(scripts, "session-usage.mjs"), "--check", history, ...process.argv.slice(2)]);
  if (counter.ok) { ok("Token counter"); agents = counter.out; } else bad("Token counter: " + (counter.out || counter.err));
} catch (error) {
  bad(error.message);
}

if (agents) {
  console.log("\nCoding agents with sessions in this repository");
  console.log(agents);
}
console.log();
if (problems) { console.log("Fix the problems above, then run this again."); process.exit(1); }
console.log("No problems found. Every coding agent you plan to use should be listed above.");
console.log("If one is missing, start it from the repository folder, send it one prompt, and run this again. If it is still missing, tell your recruiter.");
