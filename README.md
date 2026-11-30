# Claude Terminal

A desktop terminal for the Claude Code CLI, for Windows and macOS, with a green-on-black "matrix" look. Each terminal runs its own `claude` session, and a side panel shows what that session is doing while it works.

Built with Tauri 2, Rust and TypeScript. The Windows installer is about 3 MB.

## Features

- Chat view: each terminal shows the conversation as a chat in the terminal's style, with Claude's replies formatted, edits as diffs, commands with their output, and buttons for permission questions. Claude keeps running in the real terminal behind it; Ctrl+Shift+T switches between the two, and Settings turns the chat view off.
- Split terminals right or down as often as you like and drag the dividers. Each one can work in a different project folder, with its own model and thinking effort, picked from the button in its header.
- A dashboard opens when the app starts. It charts cost per day and shows totals for the last 7, 30 or 90 days or all time, the time worked per project and per conversation, your plan limits, cost by project and by model, and the latest conversations. It updates while Claude works. DASHBOARD in the title bar brings it back, and clicking a project's name in the sessions panel shows that project's dashboard.
- The sessions panel on the left lists your project folders and every past conversation in each one. Click a conversation to read it, then resume it in a terminal with one click. Running sessions are marked live, and a small walking Claude shows which ones are busy.
- Code sessions you ran in the Claude app on this computer appear too, tagged APP, and you can resume them here. The app finds every folder you have used Claude in on its own.
- Search all your past conversations from the box at the top of the sessions panel. Matches are marked when you open a result.
- Export any conversation as Markdown or as a web page.
- Save a layout (the open terminals, their folders, conversations and split sizes) and reopen it later with one click.
- The operator panel on the right shows what Claude is doing right now, uptime, prompt and tool counts, how full the context window is, your plan limits (the 5-hour and weekly ones, kept up to date while you work) and an estimated cost for the session and the whole project. To get the space back, Claude can float over the app instead: drag it anywhere, and click it for a speech bubble with all of that.
- Its tabs: FILES is the project as a tree, with a right-click menu to attach a file or folder to your prompt, copy its path, open it, show it in Explorer or open a terminal there. GIT shows the branch and changed files, opens each diff, and commits the files you tick. ACTIVITY is a log of the session. CONTEXT shows what fills the context window: memory files, skills and MCP servers.
- A PLAN tab per project. When Claude makes a plan it asks whether to add it there (or adds it right away, if you prefer), then ticks each step off as it finishes it, so you can see what is done and what is left. You can add, edit and tick steps yourself, and ask Claude to do any step from its right-click menu. The PLAN button in a terminal's header opens the plans at full height.
- The MAP shows Claude working live: the file it reads or edits glows, little Claudes sit on the files being read or written and run along the links between them, and new files get a card the moment Claude creates them. LIVE follows Claude and dims every file the current turn hasn't touched.
- On the map you can show one folder only, turn link types on and off, see a file's blast radius (every file a change to it could reach), and ask Claude about a file from its right-click menu.
- Focus view (on by default) keeps code out of the terminal. Writes, edits and commands show in a WORK panel under each terminal instead, as full diffs and output.
- When the app is in the background, Windows notifications tell you that Claude needs your permission or an answer, or has finished, and the taskbar button flashes.
- Saved prompts: keep the prompts you type often and send them from a list that also has every slash command.
- Four themes (Matrix, Amber, Cobalt, Slate), a font picker and adjustable text size.
- Drop files on a terminal to paste their paths. Paste an image to hand it to Claude.
- A VISION tab shows every image Claude looks at (screenshots, image files, images you paste) as a hologram.
- Remote Control per terminal: a REMOTE button lets you follow and answer that session from the Claude app on your phone.
- Your computers, connected. Claude Terminal on a Windows PC and a Mac find each other on the same network; press CONNECT on one, check that both show the same six digits, and confirm. A computer somewhere else joins with a one-time invite code. From then on the conversations of the projects they share stay in step every few seconds, on the same network or across the internet, and each computer's other projects are listed on the others.
- Keep a project's files in sync between your computers: right-click a project in the sessions panel and choose Keep files in sync. From then on every connected computer that has the project holds the same files, a few seconds after each change and in both directions. Computers that were apart catch up when they meet again; if both changed the same file, the newer one is kept and the other goes to a backup folder next to the project. Packages, build output and the .git folder stay out of it; Claude is told to check the packages on the computer it runs on, and how to bring git up to date after a commit made on the other one. Two arrows next to a project's name show it is in sync.
- A memory that grows with your work and is shared by all your computers. Claude notes what is worth keeping as it works, and with "Learn from every conversation" on, each finished conversation is read once more in the background and what matters (where the project stands, decisions, reusable pieces, mistakes and their fixes, your preferences) is added to the memory folder. Every Claude session started in the app reads its index.
- Copy a whole project from another computer with GET. Only the files that matter travel, packed into one compressed stream: packages, build output and whatever the project's .gitignore leaves out stay behind. When the project arrives, its own installers (npm, pnpm, yarn, bun, pip, uv, poetry, cargo, go and more) rebuild the packages for this computer.
- Tray icon with a menu, an option to start with Windows (and hidden in the tray), and close-to-tray.
- Built-in updates: Settings checks GitHub for a new version and installs it over the current one.

## Requirements

- Windows 10 or 11, or macOS 11 (Big Sur) or later, on Apple Silicon or Intel
- The [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) installed, with `claude` on your PATH

## Install

Get the files from the [latest release](https://github.com/PourquoiPasMoi/claude-terminal/releases/latest). After that, new versions arrive through Settings > Updates on both systems, so there is no need to reinstall.

**Windows:** run `ClaudeTerminal_<version>_x64-setup.exe`.

**macOS:** open `ClaudeTerminal_<version>_universal.dmg` and drag Claude Terminal into Applications. The app is not signed with an Apple developer certificate, so the first time macOS will refuse to open it. Right-click the app in Applications, choose Open, then Open again. If macOS says the app is damaged, run this once in Terminal and try again:

```sh
xattr -cr "/Applications/Claude Terminal.app"
```

On a Mac, the shortcuts below use Cmd instead of Ctrl.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| Ctrl+Shift+D | Split the terminal to the right |
| Ctrl+Shift+E | Split the terminal down |
| Ctrl+Shift+W | Close the terminal |
| Ctrl+Shift+T | Switch between the chat view and the terminal |
| Ctrl+Shift+J | Show or hide the work panel |
| Ctrl+Shift+K | Saved prompts and commands |
| Ctrl+Shift+F | Search past conversations |
| Ctrl+= / Ctrl+- / Ctrl+0 | Bigger, smaller or default text |
| Ctrl+A | Select what you typed in the prompt (twice for the whole terminal) |
| Shift+Enter | New line in the prompt |
| Esc | Close the preview, the dashboard or settings |

## How it works

When the app starts `claude`, it passes an extra settings file that adds hooks for that session only. The hooks report each event (prompt sent, tool started, reply finished) to a small local HTTP server inside the app, which drives the operator panel. Your own Claude settings are not changed.

Conversation lists, search, context size, costs and the dashboard come from the session files Claude Code keeps in `%USERPROFILE%\.claude\projects` (`~/.claude/projects` on a Mac). The GIT tab runs your own `git`. The only thing the app asks the internet for is your plan limits, which it reads from Anthropic with the login Claude Code already has, and update checks on GitHub.

Connected computers talk over QUIC with TLS 1.3. Each computer has its own key, made on first use and kept on that computer; the public half is its identity, so a connection is encrypted from one computer to the other and always reaches the computer it was meant for. A computer only answers the ones you connected to it, and DISCONNECT in Settings ends that. On the same network they talk directly. Across the internet they find each other through the public discovery and relay servers of the [iroh](https://www.iroh.computer) project and then connect directly when the routers allow it; when they don't, a relay passes the packets on, still encrypted and unreadable to it. There is no account and nothing is stored on a server. "Reach them over the internet too" in Settings turns the internet part off.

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

The script works from the Windows PC and from the Mac. It checks that the version matches in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, opens a draft release, and starts the builds: on Windows the installer is built locally and macOS on GitHub; on a Mac both are built on GitHub. macOS is built for Apple Silicon and Intel on two machines at once and joined into one universal app. The GitHub builds put their files straight on the draft, so the releasing computer only downloads the two update files, signs them with the updater key at `~/.tauri/claude-terminal.key` (which never goes to GitHub), adds the `latest.json` the updater reads, and publishes. `--windows-only` skips macOS; `--win-run=<id>` and `--mac-run=<id>` reuse a finished build; running it again after a failure carries on with the same draft.

## License

No license has been chosen yet, so all rights are reserved.

This project is not affiliated with or endorsed by Anthropic. Claude is a trademark of Anthropic.
