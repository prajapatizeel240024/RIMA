#!/usr/bin/env node
// Second pass over the exported sessions in .specstory/history, after SpecStory's own redaction.
// Removes credentials by format, by the name of the setting they are assigned to, by exact value
// (anything set in this shell's environment or in an .env file here under a name that reads like a
// secret), and any other long string of mixed letters and digits that reads as random.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const history = path.join(root, ".specstory", "history");
const mark = (rule) => "[REDACTED:" + rule + "]";

const formats = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ["anthropic-api-key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["api-key", /\bsk-[A-Za-z0-9_-]{32,}/g],
  ["aws-access-key-id", /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ["slack-token", /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g],
  ["stripe-key", /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ["google-api-key", /\bAIza[A-Za-z0-9_-]{35}\b/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["huggingface-token", /\bhf_[A-Za-z0-9]{30,}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];
const urlPassword = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:\/@]+:)([^\s@\/\[]{3,})@/g;
const bearer = /\b(Bearer\s+)([A-Za-z0-9._~+\/=-]{20,})/g;
const secretName = /secret|token|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential/i;
// Lockfile integrity hashes and file paths are left alone.
const bare = /(?<![A-Za-z0-9+\/_.~-]|sha\d{1,3}-)[A-Za-z0-9+\/_-]{32,}(?![A-Za-z0-9+\/_-]|\.[A-Za-z0-9])/g;
const assignment = /\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*["']?)([A-Za-z0-9+\/=_-]{16,})(?![A-Za-z0-9+\/=_.(-])/gi;

function entropy(s) {
  const counts = {};
  for (const ch of s) counts[ch] = (counts[ch] || 0) + 1;
  return Object.values(counts).reduce((h, c) => h - (c / s.length) * Math.log2(c / s.length), 0);
}
// A value assigned to a secret-like name is removed only when it reads as random: code such as
// token = createSessionToken and paths such as key=config/keys/dev stay.
const looksRandom = (v) => /[0-9]/.test(v) && /[A-Za-z]/.test(v) && entropy(v) >= (v.includes("/") ? 4.2 : 3.2);

function localValues() {
  const values = new Set();
  const consider = (name, value) => {
    const v = value.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (secretName.test(name) && v.length >= 8 && !/^[.~\/]/.test(v) && !/^\d+$/.test(v) && !/^(true|false)$/i.test(v)) values.add(v);
  };
  for (const [name, value] of Object.entries(process.env)) consider(name, value ?? "");
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--", ".env", ".env.*", "**/.env", "**/.env.*"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n").filter((f) => f && !f.includes("node_modules/"));
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(path.join(root, file), "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
      if (m) consider(m[1], m[2]);
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

const exact = localValues();
const found = {};
const hit = (rule) => { found[rule] = (found[rule] || 0) + 1; return mark(rule); };
let files = [];
try { files = fs.readdirSync(history).filter((f) => f.endsWith(".md")); } catch {}
let changed = 0;
for (const f of files) {
  const before = fs.readFileSync(path.join(history, f), "utf8");
  let text = before;
  for (const v of exact) text = text.split(v).join("\u0000");
  text = text.replace(/\u0000/g, () => hit("local-value"));
  for (const [rule, re] of formats) text = text.replace(re, () => hit(rule));
  text = text.replace(urlPassword, (_, head) => head + hit("url-password") + "@");
  text = text.replace(bearer, (_, head) => head + hit("bearer-token"));
  text = text.replace(assignment, (all, name, sep, value) => (looksRandom(value) ? name + sep + hit("assigned-secret") : all));
  text = text.replace(bare, (v) => (/[0-9]/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v) && entropy(v) >= 4.5 ? hit("high-entropy") : v));
  if (text === before) continue;
  fs.writeFileSync(path.join(history, f), text);
  changed++;
}
const summary = Object.entries(found).map(([rule, count]) => count + " " + rule).join(", ");
console.log(changed ? "Second scrub removed " + summary + " from " + changed + " of " + files.length + " session files." : "Second scrub found nothing to remove in " + files.length + " session files.");
