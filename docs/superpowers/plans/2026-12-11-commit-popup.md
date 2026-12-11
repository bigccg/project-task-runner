# Commit Popup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. The user asked for inline work, no subagents.

**Goal:** "Commit all" opens a popup for the message, with a .gitignore check.

**Architecture:** A new Rust module `git.rs` lists changes and edits `.gitignore`. Committing reuses the
tracked process runner with a constant command string and the message written to its stdin.
A native `<dialog>` component drives it.

**Tech Stack:** Tauri 2, Rust, React 19, TypeScript.

**Spec:** `docs/superpowers/specs/2026-12-11-commit-popup-design.md`

## Global Constraints
- UI copy in English. Linux and Windows. No new dependencies.
- No git commits unless the user asks.

## Review Focus
1. A failed commit leaves `.env` staged: it must still offer Ignore, and Ignore must unstage it.
2. Unignored `node_modules` with thousands of files: one row, not thousands.
3. Message with quotes, `$()`, `%`, newlines, Thai: committed verbatim.
4. Filenames with spaces, `[`, non-ASCII: ignore pattern matches only that file.
5. `.gitignore` without a trailing newline: last rule is not corrupted.

---

### Task 1: Backend `git.rs`
**Files:** Create `src-tauri/src/git.rs`; modify `src-tauri/src/lib.rs`.
**Produces:**
- `git_changes(folder_path) -> GitChanges { total: usize, files: Vec<GitChange> }`
- `GitChange { path, status, tracked: bool, warning: Option<String>, count: usize }`;
  `path` ends in `/` for a collapsed folder; `tracked` means present in HEAD; warned rows sort first.
- `git_ignore(folder_path, path)`: appends the pattern at repo root, unstages the path.

- [ ] Tests on real temp repos for Review Focus 1, 2, 4, 5, plus warning classification. See them fail.
- [ ] Implement, `cargo test` passes.

### Task 2: Backend `git_commit`
**Files:** modify `lib.rs`.
**Produces:** `git_commit(tab_id, folder_path, message, push: bool)`; same events as `run_command`.
- [ ] Split `run_command` into `spawn_tracked(app, tab_id, folder_path, command, stdin: Option<String>)`.
- [ ] `commit_command(push) -> &'static str`: `git add -A && git commit -F -` (+ ` && git push`).
- [ ] Test (Review Focus 3): run `commit_command(false)` through `build_shell_command` with stdin;
  `git log -1 --format=%B` equals the message.

### Task 3: UI
**Files:** Create `src/components/CommitDialog.tsx`; modify `App.tsx`, `Sidebar.tsx`, `TerminalPanel.tsx`,
`types.ts`, `App.css`, `README.md`.
- [ ] Dialog: autofocus message, Ctrl+Enter commits, Esc closes, Commit disabled when blank or no changes,
  "Check .gitignore" list with Ignore buttons, "Commit & Push".
- [ ] Sidebar `Commit all (N)`; count refreshes on load, command finish, window focus.
- [ ] Message kept per folder until the commit succeeds. App shortcuts inactive while the dialog is open.
- [ ] Remove the now unused draft-command path.
- [ ] `npm run build` passes; check the dialog visually.
