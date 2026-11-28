// One-command release:   node scripts/release.mjs notes/v<version>.md [--no-publish]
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
fs.writeFileSync(path.join(out, "latest.json"), JSON.stringify(latest, null, 2));
console.log(`\n  Files ready in ${out}`);

if (!publish) process.exit(0);

const gh = spawnSync(
  "gh",
  [
    "release", "create", `v${version}`,
    path.join(out, setupName), path.join(out, "ClaudeTerminal.exe"), path.join(out, "latest.json"),
    "--repo", REPO, "--title", `Claude Terminal ${version}`, "--notes-file", notesFile, "--latest",
  ],
  { stdio: "inherit" },
);
if (gh.status !== 0) fail("gh release create failed");
console.log(`\n  Released: https://github.com/${REPO}/releases/tag/v${version}\n`);
