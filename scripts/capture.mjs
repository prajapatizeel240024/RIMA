// Shared by check.mjs and submit.mjs. Works the same on Linux, macOS and Windows.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

export const scripts = path.dirname(fileURLToPath(import.meta.url));
export const windows = process.platform === "win32";

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, ...options });
  return { ok: result.status === 0, out: (result.stdout || "").replace(/\s+$/, ""), err: (result.stderr || "").trim() || (result.error ? result.error.message : "") };
}

export function repositoryRoot() {
  const top = run("git", ["rev-parse", "--show-toplevel"]);
  return top.ok ? path.resolve(top.out) : null;
}

// Everything the scripts download is kept in one folder: SpecStory under sessions, and tokscale with
// its npm download under tokens.
const cacheHome = process.env.XDG_CACHE_HOME
  || (windows ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local") : path.join(os.homedir(), ".cache"));
export const cache = path.join(cacheHome, "rima-candidate-project");
process.env.TOKSCALE_CONFIG_DIR = path.join(cache, "tokens");
process.env.npm_config_cache = path.join(cache, "tokens", "npm");

// SpecStory is downloaded once from its GitHub release and checked against the checksum published with it.
export const specstoryVersion = "2.17.0";
const builds = {
  "darwin-arm64": ["Darwin_arm64", "5c710a3d1f968bf6f1cc3916972f49f5e1f6acd020246f7cddace60a6aff2429"],
  "darwin-x64": ["Darwin_x86_64", "60eadc34324b56116ba8978aaa96ebe8c59b54f4718dee24c8648ad2b5abc1a3"],
  "linux-arm64": ["Linux_arm64", "ce1241fc2f3e5ae80a6fc0bf2ec5a91f85641aafc7cbb1d73cbed0a9f8898763"],
  "linux-x64": ["Linux_x86_64", "a21b5d52637468b96b1a99faff4e6ea0102803c76cdaf34af5c747ecda7e68ef"],
  "win32-arm64": ["Windows_arm64", "6744f3bd0f53fe8276d4bc381d1ebe97a6dab1aee94839d76a6624a214b137ec"],
  "win32-x64": ["Windows_x86_64", "5029141c5f91ad16f2fd5c12ed225444a1cc1d010c9dd0aad751b8079687c128"],
};
export const machine = os.type() + " " + process.arch;
export const supported = Boolean(builds[process.platform + "-" + process.arch]);

function download(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "user-agent": "rima-candidate-project" } }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && redirects > 0) {
        response.resume();
        resolve(download(new URL(response.headers.location, url).href, redirects - 1));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error("HTTP " + response.statusCode));
        return;
      }
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve(Buffer.concat(chunks)));
      response.on("error", reject);
    });
    request.setTimeout(120000, () => request.destroy(new Error("timed out")));
    request.on("error", reject);
  });
}

// Reads one file out of a zip archive.
export function unzip(archive, name) {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) return null;
  let at = archive.readUInt32LE(end + 16);
  for (let i = archive.readUInt16LE(end + 10); i > 0 && archive.readUInt32LE(at) === 0x02014b50; i--) {
    const method = archive.readUInt16LE(at + 10);
    const size = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    if (archive.toString("utf8", at + 46, at + 46 + nameLength) === name) {
      const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
      const data = archive.subarray(start, start + size);
      return method === 0 ? data : method === 8 ? zlib.inflateRawSync(data) : null;
    }
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  return null;
}

export async function installSpecstory() {
  const name = windows ? "specstory.exe" : "specstory";
  const folder = path.join(cache, "sessions", "specstory-" + specstoryVersion);
  const binary = path.join(folder, name);
  if (fs.existsSync(binary)) return binary;
  const build = builds[process.platform + "-" + process.arch];
  if (!build) throw new Error("There is no SpecStory build for " + machine + ".");
  const url = "https://github.com/specstoryai/getspecstory/releases/download/v" + specstoryVersion + "/SpecStoryCLI_" + build[0] + ".zip";
  let archive;
  try {
    archive = await download(url);
  } catch {
    // curl follows the proxy settings of the machine, which Node does not.
    const viaCurl = spawnSync("curl", ["-fsSL", url], { maxBuffer: 1 << 28 });
    if (viaCurl.status !== 0) throw new Error("Could not download SpecStory from GitHub.");
    archive = viaCurl.stdout;
  }
  if (crypto.createHash("sha256").update(archive).digest("hex") !== build[1]) throw new Error("The SpecStory download does not match its published checksum.");
  const program = unzip(archive, name);
  if (!program) throw new Error("The SpecStory download could not be unpacked.");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(binary + ".part", program, { mode: 0o755 });
  fs.renameSync(binary + ".part", binary);
  return binary;
}

// Agents file their history under the folder they were started in, and SpecStory exports only the
// sessions of the folder it runs in. So export from the repository root, from every worktree, and from
// every folder the token counter saw a session in. The flags repeat this repository's
// .specstory/cli/config.toml, which SpecStory otherwise reads only from the folder it runs in.
export function exportSessions(root, binary, out, { quiet = false } = {}) {
  const worktrees = run("git", ["worktree", "list", "--porcelain"], { cwd: root }).out.split(/\r?\n/)
    .filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
  const seen = run(process.execPath, [path.join(scripts, "session-usage.mjs"), "--folders"], { cwd: root }).out.split(/\r?\n/);
  const folders = new Map();
  for (const folder of [root, ...worktrees, ...seen]) {
    if (!folder.trim()) continue;
    const full = path.resolve(folder.trim());
    folders.set(windows ? full.toLowerCase() : full, full);
  }
  for (const folder of folders.values()) {
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) continue;
    spawnSync(binary, ["sync", "--config-dir", path.join(root, ".specstory", "cli"), "--no-cloud-sync", "--no-usage-analytics", "--no-version-check", "--output-dir", out], { cwd: folder, stdio: quiet ? "ignore" : "inherit" });
  }
}
