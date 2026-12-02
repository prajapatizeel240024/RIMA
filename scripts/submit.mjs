#!/usr/bin/env node
// Exports every agent session for this repository to .specstory/history, removes credentials from the
// exports, writes each session's token usage to .specstory/usage.md, then commits and pushes.
// Run it on every machine you worked on, from any folder inside the repository.
// Add --online to let the token counter fetch usage for agents that keep it on their own servers.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { exportSessions, installSpecstory, repositoryRoot, scripts } from "./capture.mjs";

const fail = (text) => { console.error(text); process.exit(1); };
const root = repositoryRoot();
if (!root) fail("Run this from inside your project repository.");
if (Number(process.versions.node.split(".")[0]) < 24) fail("Node.js 24 or later is needed to run this script.");
process.chdir(root);
const step = (command, args) => spawnSync(command, args, { cwd: root, stdio: "inherit" }).status === 0;

let binary;
try { binary = await installSpecstory(); } catch (error) { fail(error.message); }
const history = path.join(root, ".specstory", "history");
exportSessions(root, binary, history);

let count = 0;
try { count = fs.readdirSync(history, { recursive: true }).filter((file) => String(file).endsWith(".md")).length; } catch {}
if (!count) fail("No sessions were exported. Run this on the machine you worked on.");
// SpecStory's redaction does not catch every credential, so a second pass runs.
if (!step(process.execPath, [path.join(scripts, "scrub-sessions.mjs")])) fail("The exported sessions could not be checked for credentials, so nothing was committed.");
step(process.execPath, [path.join(scripts, "session-usage.mjs"), ...process.argv.slice(2)]);
if (!step("git", ["add", "-A", ".specstory", "SESSIONS.md"])) fail("git could not add the exported sessions.");
if (spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: root }).status === 0) console.log("Nothing new to commit.");
else if (!step("git", ["commit", "-m", "chore: export agent sessions"])) fail("git could not commit the exported sessions. Fix the problem above and run this again.");
if (!step("git", ["push", "origin", "HEAD"])) fail("git could not push. Fix the problem above and run this again; your sessions are already committed.");
console.log("Exported " + count + " session files to .specstory/history and pushed them.");
