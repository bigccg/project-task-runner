# Commit popup with .gitignore check

## Intent
"Commit all…" currently prefills `git add -A && git commit -m ""` and the user has to type
inside the quotes. Replace that with a popup, let the user check what is about to be committed,
and make the Git area nicer to use.

## Goals
- Clicking "Commit all" opens an overlay popup with a message field, focused.
  `Ctrl+Enter` commits, `Esc` closes. Commit is disabled while the message is blank.
- A "Check .gitignore" button in the popup lists the files that `git add -A` would commit.
  Suspicious files come first with a warning and an "Ignore" button.
- "Commit" and "Commit & Push" buttons. Output appears in a terminal tab like any command.
- The sidebar button shows the number of changed files: `Commit all (4)`.
- Popup and Git section styled to match the existing theme, with light animation.

## Non-goals
Picking individual files to stage, editing `.gitignore` as text, showing diffs, amend,
redesigning the rest of the app.

## Constraints
- UI copy stays English, like the rest of the app.
- Must work on Linux and Windows (CI covers both).

## Approaches
1. **Rust runs git itself (chosen).** The message reaches git without a shell parsing it, so
   quotes and newlines are safe, and it is testable. Costs more backend code.
2. Frontend builds a shell string. Less code, but escaping differs between `sh` and `cmd`.

## Design
- `git_changes(folder)`: parses `git status --porcelain=v1 -z --untracked-files=all` into
  path, status, tracked, and an optional warning reason.
- Warning reasons: secret-looking names (`.env*` except `.env.example`, `*.pem`, `*.key`,
  `id_rsa*`, `id_ed25519*`), dependency or build folders (`node_modules`, `dist`, `target`,
  `__pycache__`, `.venv`), logs and OS junk, files over 5 MB.
- `git_ignore(folder, path)`: appends an anchored, escaped pattern to the repo root
  `.gitignore`, then the list refreshes. A flagged dependency folder is ignored as a whole.
- Tracked files get no "Ignore" button, only a note that `.gitignore` will not affect them.
- Commit: `git add -A`, then `git commit` with the message passed over stdin (`-F -`).
  "& Push" runs `git push` only if the commit succeeded. The process is tracked per tab,
  so Stop works.
- Failure (hook, missing identity, push auth) shows git's output in the tab. The typed
  message is kept for the next time the popup opens.
- The changed-file count refreshes on folder load, after a command finishes, and when the
  window regains focus.
