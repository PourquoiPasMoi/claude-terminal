// One-command release:   node scripts/release.mjs notes/v<version>.md [--no-publish] [--draft] [--windows-only] [--mac-run=<id>] [--win-run=<id>]
//
// Works the same from the Windows PC and from the Mac. On Windows, Windows is
// built here; macOS is built on GitHub (the "macOS build" workflow), started
// at the beginning so both build at the same time. On a Mac, both are built
// on GitHub (the "Windows build" workflow too).
//
// The GitHub builds put their files straight on the draft release. This
// computer only fetches the two update files it has to sign (the updater key
// never goes to GitHub) and adds latest.json, instead of downloading every
// file and sending it back.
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
// --draft: everything goes up, but the release stays a draft to look at first
// (publish it with: gh release edit v<version> --draft=false --latest).
const keepDraft = args.includes("--draft");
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
}
// A draft left by a release that did not finish is carried on with.
const tag = `v${version}`;
const existing = publish ? gh(["release", "view", tag, "--repo", REPO, "--json", "isDraft"]) : null;
const hasDraft = existing?.status === 0 && JSON.parse(existing.stdout || "{}").isDraft === true;
if (existing?.status === 0 && !hasDraft) fail(`v${version} is already released. Bump the version first.`);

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
  // The draft has to be there before the builds finish: they add their files to it.
  if (publish && !hasDraft) createDraft();
  const startRun = async (workflow, label) => {
    const started = Date.now();
    const run = gh(["workflow", "run", workflow, "--repo", REPO, "--ref", "main", ...(publish ? ["-f", `release=${tag}`] : [])]);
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

function createDraft() {
  const create = gh(["release", "create", tag, "--repo", REPO, "--title", `Claude Terminal ${version}`, "--notes-file", notesFile, "--target", "main", "--draft"], {
    stdio: "inherit",
  });
  if (create.status !== 0) fail("gh release create failed");
}

/**
 * Wait for a GitHub build. Its state is asked for every few seconds, each
 * question with its own time limit, so a connection that dies quietly
 * cannot leave the release waiting for ever.
 */
async function waitRun(id, label) {
  console.log(`\n  Waiting for the ${label} build on GitHub...`);
  const url = `https://github.com/${REPO}/actions/runs/${id}`;
  const started = Date.now();
  let misses = 0;
  while (Date.now() - started < 90 * 60_000) {
    const view = gh(["run", "view", String(id), "--repo", REPO, "--json", "status,conclusion"], { timeout: 45_000 });
    let run = null;
    try {
      run = view.status === 0 ? JSON.parse(view.stdout) : null;
    } catch {
      run = null;
    }
    if (!run) {
      // No answer (the network, or GitHub): a few misses in a row are fine.
      if (++misses > 20) fail(`GitHub does not answer about the ${label} build: ${url}`);
    } else {
      misses = 0;
      if (run.status === "completed") {
        if (run.conclusion !== "success") fail(`the ${label} build failed: ${url}`);
        console.log(`  ${label} build done after ${Math.round((Date.now() - started) / 60_000)} min of waiting.`);
        return;
      }
    }
    await sleep(15_000);
  }
  fail(`the ${label} build is taking more than 90 minutes: ${url}`);
}

/** Files this computer holds that are not on the draft release yet. */
const toUpload = [];

/**
 * Get one file of a finished GitHub build into `dir`: from the draft
 * release when the build put it there, otherwise from the build's own
 * files (a build reused with --win-run / --mac-run, or --no-publish), in
 * which case it still has to go up.
 */
function getFile(name, runId, artifact, dir, needed) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const onRelease = publish && gh(["release", "view", tag, "--repo", REPO, "--json", "assets", "-q", ".assets[].name"]).stdout?.split("\n").includes(name);
  if (onRelease) {
    if (!needed) return null;
    fs.rmSync(file, { force: true });
    for (let attempt = 1; attempt <= 4; attempt++) {
      gh(["release", "download", tag, "--repo", REPO, "--pattern", name, "-D", dir, "--clobber"], { timeout: 30 * 60_000 });
      if (fs.existsSync(file)) return file;
      console.log(`  download of ${name} failed (attempt ${attempt}), retrying...`);
    }
    fail(`could not download ${name} from the draft release`);
  }
  if (!fs.existsSync(path.join(dir, ".artifact"))) {
    const dl = gh(["run", "download", String(runId), "--repo", REPO, "-n", artifact, "-D", dir], { timeout: 60 * 60_000 });
    if (dl.status !== 0) fail(`could not download the ${artifact} build: ${dl.stderr}`);
    fs.writeFileSync(path.join(dir, ".artifact"), "");
  }
  if (!fs.existsSync(file)) fail(`the ${artifact} build is missing ${name}`);
  toUpload.push(file);
  return file;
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
  toUpload.push(path.join(out, setupName), path.join(out, "ClaudeTerminal.exe"));
} else {
  const winDir = path.join(out, "win");
  fs.rmSync(winDir, { recursive: true, force: true });
  await waitRun(winRun, "Windows");
  // Only the installer is signed; the plain program stays on GitHub.
  getFile("ClaudeTerminal.exe", winRun, "windows", winDir, false);
  winSignature = signFile(getFile(setupName, winRun, "windows", winDir, true));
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
if (withMac) {
  const macDir = path.join(out, "mac");
  fs.rmSync(macDir, { recursive: true, force: true });
  await waitRun(macRun, "macOS");
  const dmg = `ClaudeTerminal_${version}_universal.dmg`;
  const archive = `ClaudeTerminal_${version}_universal.app.tar.gz`;
  getFile(dmg, macRun, "macos", macDir, false);
  const macSignature = signFile(getFile(archive, macRun, "macos", macDir, true));
  const mac = {
    signature: macSignature,
    url: `https://github.com/${REPO}/releases/download/v${version}/${archive}`,
  };
  // One universal build serves both kinds of Mac.
  latest.platforms["darwin-aarch64"] = mac;
  latest.platforms["darwin-x86_64"] = mac;
}

fs.writeFileSync(path.join(out, "latest.json"), JSON.stringify(latest, null, 2));
console.log(`\n  Files ready in ${out}`);

if (!publish) process.exit(0);

// Upload what is not on the draft yet (retrying, since big uploads can time
// out), check nothing is missing, then publish. latest.json goes last, so the
// updater never sees a half release.
if (gh(["release", "view", tag, "--repo", REPO], { stdio: "ignore" }).status !== 0) createDraft();
const files = [...toUpload, path.join(out, "latest.json")];
for (const file of files) {
  let ok = false;
  for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
    ok = gh(["release", "upload", tag, file, "--repo", REPO, "--clobber"], { stdio: "ignore", timeout: 30 * 60_000 }).status === 0;
    if (!ok) console.log(`  upload of ${path.basename(file)} failed (attempt ${attempt}), retrying...`);
  }
  if (!ok) fail(`could not upload ${path.basename(file)}; the draft release v${version} is still on GitHub: run the release again to carry on`);
  console.log(`  uploaded ${path.basename(file)}`);
}
const assets = gh(["release", "view", tag, "--repo", REPO, "--json", "assets", "-q", ".assets[].name"]).stdout?.split("\n") ?? [];
const expected = [setupName, "ClaudeTerminal.exe", "latest.json", ...Object.values(latest.platforms).map((p) => p.url.split("/").pop())];
if (withMac) expected.push(`ClaudeTerminal_${version}_universal.dmg`);
const missing = [...new Set(expected)].filter((name) => !assets.includes(name));
if (missing.length) fail(`the draft release is missing ${missing.join(", ")}; it was not published`);
if (keepDraft) {
  console.log(`\n  Draft ready, not published: gh release edit ${tag} --repo ${REPO} --draft=false --latest\n`);
  process.exit(0);
}
const live = gh(["release", "edit", `v${version}`, "--repo", REPO, "--draft=false", "--latest"], { stdio: "inherit" });
if (live.status !== 0) fail("could not publish the draft release");
console.log(`\n  Released: https://github.com/${REPO}/releases/tag/v${version}\n`);
