# Claude Terminal

A Windows desktop terminal for the Claude Code CLI, with a green-on-black "matrix" look. Each terminal runs its own `claude` session, and a side panel shows what that session is doing while it works.

Built with Tauri 2, Rust and TypeScript. The installer is about 1.6 MB.

## Features

- Split terminals right or down as often as you like and drag the dividers. Each one can work in a different project folder.
- The sessions panel on the left lists your project folders and every past conversation in each one. Click a conversation to read it, then resume it in a terminal with one click. Running sessions are marked live.
- The operator panel on the right shows the current activity (thinking, reading, editing, waiting for you), uptime, prompt and tool counts, how full the context window is, and an estimated cost for the session and the whole project.
- The FILES tab shows the project folder as a tree. Files changed in the current session are listed at the top and tagged NEW or EDIT, and clicking any file opens a preview.
- Drop files on a terminal to paste their paths. Paste an image to hand it to Claude.
- Built-in updates: Settings checks GitHub for a new version and installs it over the current one.

Cost figures are estimates at public API prices, calculated from the token counts Claude Code writes to its session files. On a subscription plan they are not what you pay.

## Requirements

- Windows 10 or 11
- The [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) installed, with `claude` on your PATH

## Install

Download `ClaudeTerminal_<version>_x64-setup.exe` from the [latest release](https://github.com/PourquoiPasMoi/claude-terminal/releases/latest) and run it. After that, new versions arrive through Settings > Updates, so there is no need to uninstall first.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| Ctrl+Shift+D | Split the terminal to the right |
| Ctrl+Shift+E | Split the terminal down |
| Ctrl+Shift+W | Close the terminal |
| Esc | Close the file preview or settings |

## How it works

When the app starts `claude`, it passes an extra settings file that adds hooks for that session only. The hooks report each event (prompt sent, tool started, reply finished) to a small local HTTP server inside the app, which drives the operator panel. Your own Claude settings are not changed.

Conversation lists, context size and costs come from the session files Claude Code keeps in `%USERPROFILE%\.claude\projects`. Nothing is sent anywhere.

## Building from source

You need Node.js 20+, Rust (stable) and the Tauri 2 prerequisites for Windows.

```sh
npm install
npm run tauri dev      # run with hot reload
npm run tauri build    # build the installer
```

`npm run dev` on its own opens the UI in a browser with a recorded demo session, which is handy for working on the look without building the app.

### Releasing

```sh
node scripts/release.mjs notes/v0.3.0.md
```

The script checks that the version matches in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, builds and signs the installer, writes the `latest.json` file the updater reads, and publishes the GitHub release. It needs the updater signing key at `~/.tauri/claude-terminal.key`.

## License

No license has been chosen yet, so all rights are reserved.

This project is not affiliated with or endorsed by Anthropic. Claude is a trademark of Anthropic.
