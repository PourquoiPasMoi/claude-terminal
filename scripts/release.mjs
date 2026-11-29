// One-command release:   node scripts/release.mjs notes/v<version>.md [--no-publish] [--windows-only] [--mac-run=<id>]
//
// Windows is built here; macOS is built on GitHub (the "macOS build" workflow),
// started at the beginning so both build at the same time. The macOS update
// archive is signed here with the same updater key, which never leaves this PC.
//
// 1. Checks the version matches in package.json, Cargo.toml and tauri.conf.json,
//    the git tree is committed, and the release does not exist yet.
// 2. Builds in its own folder (target-build), so a copy of the app running from
//    src-tauri/target can't lock the build, and signs the installer with the
//    updater key.
// 3. Copies the files to releases/v<version>/ and writes latest.json, the file
//    the built-in updater reads.
// 4. Publishes the GitHub release.

import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = "PourquoiPasMoi/claude-terminal";
const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const notesFile = args.find((a) => !a.startsWith("--"));
const publish = !args.includes("--no-publish");
const withMac = !args.includes("--windows-only");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gh = (list, opts = {}) => spawnSync("gh", list, { encoding: "utf8", ...opts });

const fail = (msg) => {
  console.error(`\n  release: ${msg}\n`);
  process.exit(1);
};
const read = (p) => fs.readFileSync(path.join(root, p), "utf8").replace(/^﻿/, "");

if (!notesFile || !fs.existsSync(notesFile)) fail("pass a release notes file: node scripts/release.mjs notes/v1.2.3.md");

const version = JSON.parse(read("src-tauri/tauri.conf.json")).version;
const pkg = JSON.parse(read("package.json")).version;
const cargo = /^version\s*=\s*"([^"]+)"/m.exec(read("src-tauri/Cargo.toml"))?.[1];
if (pkg !== version || cargo !== version) {
  fail(`versions differ: tauri.conf ${version}, package.json ${pkg}, Cargo.toml ${cargo}`);
}

if (publish) {
  const dirty = execSync("git status --porcelain", { cwd: root, encoding: "utf8" }).trim();
  if (dirty) fail(`commit your changes first:\n${dirty}`);
  const exists = spawnSync("gh", ["release", "view", `v${version}`, "--repo", REPO], { stdio: "ignore" }).status === 0;
  if (exists) fail(`v${version} is already released. Bump the version first.`);
}

const keyPath = process.env.UPDATER_KEY ?? path.join(os.homedir(), ".tauri", "claude-terminal.key");
if (!fs.existsSync(keyPath)) fail(`updater key missing at ${keyPath} (without it, installed copies can't update)`);

// Start the macOS build on GitHub now, from the pushed commit.
// --mac-run=<id> reuses a finished macOS build of this same commit.
let macRun = args.find((a) => a.startsWith("--mac-run="))?.split("=")[1] ?? null;
if (withMac && !macRun) {
  const head = execSync("git rev-parse HEAD", { cwd: root, encoding: "utf8" }).trim();
  execSync("git fetch -q origin main", { cwd: root });
  const remote = execSync("git rev-parse origin/main", { cwd: root, encoding: "utf8" }).trim();
  if (head !== remote) fail("push your commits first: the macOS build runs from GitHub (or pass --windows-only)");
  const started = Date.now();
  const run = gh(["workflow", "run", "macos.yml", "--repo", REPO, "--ref", "main"]);
  if (run.status !== 0) fail(`could not start the macOS build: ${run.stderr}`);
  for (let i = 0; i < 30 && !macRun; i++) {
    await sleep(3000);
    const list = gh(["run", "list", "--repo", REPO, "--workflow", "macos.yml", "--limit", "5", "--json", "databaseId,headSha,createdAt"]);
    const runs = JSON.parse(list.stdout || "[]");
    macRun = runs.find((r) => r.headSha === head && new Date(r.createdAt).getTime() > started - 60_000)?.databaseId ?? null;
  }
  if (!macRun) fail("the macOS build did not start on GitHub");
  console.log(`\n  macOS build started on GitHub (run ${macRun}).`);
}

console.log(`\n  Building Claude Terminal ${version}...\n`);
const target = path.join(root, "target-build");
const build = spawnSync("npx", ["tauri", "build"], {
  cwd: root,
  stdio: "inherit",
  shell: true,
  env: {
    ...process.env,
    CARGO_TARGET_DIR: target,
    TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(keyPath, "utf8"),
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.UPDATER_KEY_PASSWORD ?? "",
  },
});
if (build.status !== 0) fail("build failed");

const bundle = path.join(target, "release", "bundle", "nsis");
const setup = path.join(bundle, `Claude Terminal_${version}_x64-setup.exe`);
const sig = `${setup}.sig`;
const exe = path.join(target, "release", "ClaudeTerminal.exe");
for (const f of [setup, sig, exe]) if (!fs.existsSync(f)) fail(`missing build output ${f}`);

// GitHub turns spaces in asset names into dots, so publish without spaces.
const setupName = `ClaudeTerminal_${version}_x64-setup.exe`;
const out = path.join(root, "releases", `v${version}`);
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(setup, path.join(out, setupName));
fs.copyFileSync(exe, path.join(out, "ClaudeTerminal.exe"));

const notes = fs.readFileSync(notesFile, "utf8").replace(/^﻿/, "");
const latest = {
  version,
  notes: notes.trim(),
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature: fs.readFileSync(sig, "utf8").trim(),
      url: `https://github.com/${REPO}/releases/download/v${version}/${setupName}`,
    },
  },
};
// macOS: wait for GitHub, fetch the app, sign its update archive here.
const macFiles = [];
if (withMac) {
  console.log("\n  Waiting for the macOS build on GitHub...");
  const watch = gh(["run", "watch", String(macRun), "--repo", REPO, "--exit-status", "--interval", "20"], { stdio: "ignore" });
  if (watch.status !== 0) fail(`the macOS build failed: https://github.com/${REPO}/actions/runs/${macRun} (or pass --windows-only)`);
  const macDir = path.join(out, "mac");
  fs.rmSync(macDir, { recursive: true, force: true });
  const dl = gh(["run", "download", String(macRun), "--repo", REPO, "-n", "macos", "-D", macDir]);
  if (dl.status !== 0) fail(`could not download the macOS build: ${dl.stderr}`);
  const dmg = `ClaudeTerminal_${version}_universal.dmg`;
  const archive = `ClaudeTerminal_${version}_universal.app.tar.gz`;
  for (const f of [dmg, archive]) if (!fs.existsSync(path.join(macDir, f))) fail(`macOS build is missing ${f}`);
  const sign = spawnSync("npx", ["tauri", "signer", "sign", "--private-key-path", `"${keyPath}"`, `"${path.join(macDir, archive)}"`], {
    cwd: root,
    shell: true,
    encoding: "utf8",
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.UPDATER_KEY_PASSWORD ?? "" },
  });
  const sigFile = path.join(macDir, `${archive}.sig`);
  if (sign.status !== 0 || !fs.existsSync(sigFile)) fail(`could not sign the macOS update: ${sign.stderr || sign.stdout}`);
  const mac = {
    signature: fs.readFileSync(sigFile, "utf8").trim(),
    url: `https://github.com/${REPO}/releases/download/v${version}/${archive}`,
  };
  // One universal build serves both kinds of Mac.
  latest.platforms["darwin-aarch64"] = mac;
  latest.platforms["darwin-x86_64"] = mac;
  macFiles.push(path.join(macDir, dmg), path.join(macDir, archive));
}

fs.writeFileSync(path.join(out, "latest.json"), JSON.stringify(latest, null, 2));
console.log(`\n  Files ready in ${out}`);

if (!publish) process.exit(0);

const create = spawnSync(
  "gh",
  [
    "release", "create", `v${version}`,
    path.join(out, setupName), path.join(out, "ClaudeTerminal.exe"), ...macFiles, path.join(out, "latest.json"),
    "--repo", REPO, "--title", `Claude Terminal ${version}`, "--notes-file", notesFile, "--latest",
  ],
  { stdio: "inherit" },
);
if (create.status !== 0) fail("gh release create failed");
console.log(`\n  Released: https://github.com/${REPO}/releases/tag/v${version}\n`);
