// One-command release:   node scripts/release.mjs notes/v<version>.md [--no-publish] [--windows-only] [--mac-run=<id>] [--win-run=<id>]
//
// On Windows, Windows is built here; macOS is built on GitHub (the "macOS
// build" workflow), started at the beginning so both build at the same time.
// On a Mac, both are built on GitHub (the "Windows build" workflow too). The
// update files are always signed here with the updater key, which never goes
// to GitHub.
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
const localWindows = process.platform === "win32";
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

// Start the GitHub builds now, from the pushed commit.
// --mac-run=<id> / --win-run=<id> reuse a finished build of this same commit.
let macRun = args.find((a) => a.startsWith("--mac-run="))?.split("=")[1] ?? null;
let winRun = args.find((a) => a.startsWith("--win-run="))?.split("=")[1] ?? null;
const needMac = withMac && !macRun;
const needWin = !localWindows && !winRun;
if (needMac || needWin) {
  const head = execSync("git rev-parse HEAD", { cwd: root, encoding: "utf8" }).trim();
  execSync("git fetch -q origin main", { cwd: root });
  const remote = execSync("git rev-parse origin/main", { cwd: root, encoding: "utf8" }).trim();
  if (head !== remote) fail("push your commits first: the GitHub builds run from origin/main");
  const startRun = async (workflow, label) => {
    const started = Date.now();
    const run = gh(["workflow", "run", workflow, "--repo", REPO, "--ref", "main"]);
    if (run.status !== 0) fail(`could not start the ${label} build: ${run.stderr}`);
    for (let i = 0; i < 30; i++) {
      await sleep(3000);
      const list = gh(["run", "list", "--repo", REPO, "--workflow", workflow, "--limit", "5", "--json", "databaseId,headSha,createdAt"]);
      const runs = JSON.parse(list.stdout || "[]");
      const id = runs.find((r) => r.headSha === head && new Date(r.createdAt).getTime() > started - 60_000)?.databaseId;
      if (id) {
        console.log(`\n  ${label} build started on GitHub (run ${id}).`);
        return id;
      }
    }
    fail(`the ${label} build did not start on GitHub`);
  };
  if (needMac) macRun = await startRun("macos.yml", "macOS");
  if (needWin) winRun = await startRun("windows.yml", "Windows");
}

/** Wait for a GitHub build and download its files into `dir`. */
function fetchRun(id, artifact, label, dir) {
  console.log(`\n  Waiting for the ${label} build on GitHub...`);
  const watch = gh(["run", "watch", String(id), "--repo", REPO, "--exit-status", "--interval", "20"], { stdio: "ignore" });
  if (watch.status !== 0) fail(`the ${label} build failed: https://github.com/${REPO}/actions/runs/${id}`);
  fs.rmSync(dir, { recursive: true, force: true });
  const dl = gh(["run", "download", String(id), "--repo", REPO, "-n", artifact, "-D", dir]);
  if (dl.status !== 0) fail(`could not download the ${label} build: ${dl.stderr}`);
}

/** Sign an update file with the updater key; returns the signature. */
function signFile(file) {
  const sign = spawnSync("npx", ["tauri", "signer", "sign", "--private-key-path", `"${keyPath}"`, `"${file}"`], {
    cwd: root,
    shell: true,
    encoding: "utf8",
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.UPDATER_KEY_PASSWORD ?? "" },
  });
  const sigFile = `${file}.sig`;
  if (sign.status !== 0 || !fs.existsSync(sigFile)) fail(`could not sign ${path.basename(file)}: ${sign.stderr || sign.stdout}`);
  return fs.readFileSync(sigFile, "utf8").trim();
}

// GitHub turns spaces in asset names into dots, so publish without spaces.
const setupName = `ClaudeTerminal_${version}_x64-setup.exe`;
const out = path.join(root, "releases", `v${version}`);
fs.mkdirSync(out, { recursive: true });
let winSignature;

if (localWindows) {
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
  fs.copyFileSync(setup, path.join(out, setupName));
  fs.copyFileSync(exe, path.join(out, "ClaudeTerminal.exe"));
  winSignature = fs.readFileSync(sig, "utf8").trim();
} else {
  const winDir = path.join(out, "win");
  fetchRun(winRun, "windows", "Windows", winDir);
  for (const f of [setupName, "ClaudeTerminal.exe"]) {
    if (!fs.existsSync(path.join(winDir, f))) fail(`Windows build is missing ${f}`);
    fs.copyFileSync(path.join(winDir, f), path.join(out, f));
  }
  winSignature = signFile(path.join(out, setupName));
}

const notes = fs.readFileSync(notesFile, "utf8").replace(/^﻿/, "");
const latest = {
  version,
  notes: notes.trim(),
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature: winSignature,
      url: `https://github.com/${REPO}/releases/download/v${version}/${setupName}`,
    },
  },
};
// macOS: wait for GitHub, fetch the app, sign its update archive here.
const macFiles = [];
if (withMac) {
  const macDir = path.join(out, "mac");
  fetchRun(macRun, "macos", "macOS", macDir);
  const dmg = `ClaudeTerminal_${version}_universal.dmg`;
  const archive = `ClaudeTerminal_${version}_universal.app.tar.gz`;
  for (const f of [dmg, archive]) if (!fs.existsSync(path.join(macDir, f))) fail(`macOS build is missing ${f}`);
  const macSignature = signFile(path.join(macDir, archive));
  const mac = {
    signature: macSignature,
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

// Create a draft, upload each file (retrying, since big uploads can time out),
// then publish. latest.json goes last, so the updater never sees a half release.
const create = gh(
  ["release", "create", `v${version}`, "--repo", REPO, "--title", `Claude Terminal ${version}`, "--notes-file", notesFile, "--target", "main", "--draft"],
  { stdio: "inherit" },
);
if (create.status !== 0) fail("gh release create failed");
const files = [path.join(out, setupName), path.join(out, "ClaudeTerminal.exe"), ...macFiles, path.join(out, "latest.json")];
for (const file of files) {
  let ok = false;
  for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
    ok = gh(["release", "upload", `v${version}`, file, "--repo", REPO, "--clobber"], { stdio: "ignore" }).status === 0;
    if (!ok) console.log(`  upload of ${path.basename(file)} failed (attempt ${attempt}), retrying...`);
  }
  if (!ok) fail(`could not upload ${path.basename(file)}; the draft release v${version} is still on GitHub, rerun the upload or delete it`);
  console.log(`  uploaded ${path.basename(file)}`);
}
const live = gh(["release", "edit", `v${version}`, "--repo", REPO, "--draft=false", "--latest"], { stdio: "inherit" });
if (live.status !== 0) fail("could not publish the draft release");
console.log(`\n  Released: https://github.com/${REPO}/releases/tag/v${version}\n`);
