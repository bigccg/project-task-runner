# Project Task Runner

A small desktop app for running a project's commands without juggling terminal windows.
Open a folder, then run its `package.json` scripts, git actions or any shell command in
**terminal tabs**, each with its own live output.

Built with [Tauri 2](https://tauri.app), React and Rust. Runs on **Linux** and **Windows**.

## Features

- **Tabs** — every tab runs its own command, so `dev` can keep running while you use git in another.
  Clicking a script while the current tab is busy opens a new tab for it.
- **Scripts** — reads `package.json`, detects npm / pnpm / yarn / bun from the lockfile.
  Folders without a `package.json` work too.
- **Git** — Status, Diff, Log, Fetch, Pull and Push buttons, with the current branch shown.
- **Commit all** — a popup for the message, with *Commit* and *Commit & Push*. *Check .gitignore* lists what is about to be committed, flags secrets, dependency folders, logs and large files, and adds them to `.gitignore` in one click.
- **Run in terminal** — commands that ask for input (passwords, editors) can be sent to a real
  terminal window: right-click a button, or press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> in the command line.
- **Stop** kills the whole process tree, including servers started by `npm run …`.
- Live stdout/stderr with filtering, copy, follow-output and command history (<kbd>↑</kbd> <kbd>↓</kbd>).

### Keyboard

| Keys | Action |
| --- | --- |
| <kbd>Ctrl</kbd>+<kbd>T</kbd> | New tab |
| <kbd>Ctrl</kbd>+<kbd>W</kbd> | Close tab (stops its command) |
| <kbd>Ctrl</kbd>+<kbd>Tab</kbd> / <kbd>Ctrl</kbd>+<kbd>PgUp</kbd>/<kbd>PgDn</kbd> | Switch tabs |
| <kbd>Ctrl</kbd>+<kbd>1</kbd>…<kbd>9</kbd> | Jump to a tab |
| Double-click / <kbd>F2</kbd> on a tab | Rename it |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> | Run the typed command in a terminal window |

## Install

**Windows** — download the `…_x64-setup.exe` (or `.msi`) from the
[latest release](https://github.com/bigccg/project-task-runner/releases/latest).
Windows may warn that the installer is unsigned; choose *More info → Run anyway*.

**Arch Linux** — from the AUR:

```sh
yay -S project-task-runner
```

**Other Linux** — the `.AppImage` or `.deb` from the
[latest release](https://github.com/bigccg/project-task-runner/releases/latest).

"Run in terminal" uses `$TERMINAL` if set, otherwise the first of foot, ghostty, wezterm, kitty,
alacritty, konsole or gnome-terminal it finds. On Windows it opens Command Prompt.

## Build from source

Needs Node.js 20.19+ and Rust (stable), plus the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```sh
npm ci
npm run tauri dev      # run in development
npm run tauri build    # build installers into src-tauri/target/release/bundle
```

Tests: `cargo test --manifest-path src-tauri/Cargo.toml`

Releases are built by GitHub Actions when a `v*` tag is pushed.

## License

[MIT](LICENSE)
