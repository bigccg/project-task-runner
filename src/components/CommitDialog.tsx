import { useEffect, useRef, useState } from "react";
import type { CommitRun } from "../commitProgress";
import type { GitChange, GitChanges } from "../types";
import { CommitProgress } from "./CommitProgress";
import { Icon } from "./Icon";

/** Rows drawn at most; warned files sort first, so they are never cut off. */
const MAX_ROWS = 300;

interface CommitDialogProps {
  branch: string | null;
  /** Null while git is still being asked. */
  changes: GitChanges | null;
  /** Why the file list could not be read or updated. */
  error: string | null;
  message: string;
  /** Set once a commit starts: the popup then shows its progress and result. */
  run: CommitRun | null;
  onStop: () => void;
  onMessageChange: (message: string) => void;
  onIgnore: (paths: string[]) => Promise<void>;
  onCommit: (push: boolean) => void;
  onClose: () => void;
}

/** `text` with every case-insensitive occurrence of `query` marked. */
function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const parts: React.ReactNode[] = [];
  let from = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, from)) {
    parts.push(text.slice(from, at));
    parts.push(<mark key={at}>{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  parts.push(text.slice(from));
  return parts;
}

function statusLabel({ status }: GitChange): { letter: string; name: string } {
  if (status === "??" || status.startsWith("A")) return { letter: "A", name: "New" };
  if (status.includes("D")) return { letter: "D", name: "Deleted" };
  if (status.includes("R")) return { letter: "R", name: "Renamed" };
  return { letter: "M", name: "Modified" };
}

export function CommitDialog({
  branch,
  changes,
  error,
  message,
  run,
  onStop,
  onMessageChange,
  onIgnore,
  onCommit,
  onClose,
}: CommitDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const messageRef = useRef<HTMLTextAreaElement | null>(null);
  const [showFiles, setShowFiles] = useState(false);
  const [isIgnoring, setIsIgnoring] = useState(false);
  const [search, setSearch] = useState("");

  // showModal gives the overlay, focus trapping and Esc for free.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const input = messageRef.current;
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  }, []);

  const total = changes?.total ?? 0;
  const warnings = changes?.files.filter((file) => file.warning).length ?? 0;
  // Everything flagged that .gitignore can still affect.
  const recommended =
    changes?.files.filter((file) => file.warning && !file.tracked).map((file) => file.path) ?? [];
  const query = search.trim();
  const matches =
    changes?.files.filter((file) => file.path.toLowerCase().includes(query.toLowerCase())) ?? [];
  const canCommit = message.trim().length > 0 && total > 0;

  function submit(push: boolean) {
    if (canCommit) onCommit(push);
  }

  async function ignore(paths: string[]) {
    setIsIgnoring(true);
    try {
      await onIgnore(paths);
    } finally {
      setIsIgnoring(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog"
      aria-labelledby="commit-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // A press on the dimmed backdrop targets the dialog element itself.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {run ? (
        <CommitProgress run={run} onStop={onStop} onClose={onClose} />
      ) : (
        <form
          className="dialog-body"
          onSubmit={(e) => {
            e.preventDefault();
            submit(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit(false);
            }
          }}
        >
          <header className="dialog-header">
            <div>
              <h2 id="commit-title">Commit all</h2>
              <p className="dim">
                {changes === null
                  ? "Reading changes…"
                  : total === 0
                    ? "Nothing to commit"
                    : `${total} changed ${total === 1 ? "file" : "files"}`}
                {branch && (
                  <>
                    {" on "}
                    <span className="mono">{branch}</span>
                  </>
                )}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-flat btn-icon"
              onClick={onClose}
              aria-label="Close"
              title="Close (Esc)"
            >
              <Icon name="clear" />
            </button>
          </header>

          <textarea
            ref={messageRef}
            className={`commit-message${showFiles ? " is-compact" : ""}`}
            value={message}
            onChange={(e) => onMessageChange(e.target.value)}
            placeholder="What did you change?"
            aria-label="Commit message"
            rows={3}
          />

          <div className="ignore-actions">
            <button
              type="button"
              className="btn check-ignore"
              onClick={() => setShowFiles((shown) => !shown)}
              aria-expanded={showFiles}
              disabled={total === 0}
            >
              <Icon name="search" />
              Check .gitignore
              {warnings > 0 && (
                <span className="warn-badge">
                  {warnings} {warnings === 1 ? "warning" : "warnings"}
                </span>
              )}
            </button>
            {recommended.length > 0 && (
              <button
                type="button"
                className="btn btn-warning"
                onClick={() => void ignore(recommended)}
                disabled={isIgnoring}
                title={`Add to .gitignore:\n${recommended.slice(0, 15).join("\n")}${recommended.length > 15 ? "\n…" : ""}`}
              >
                <Icon name="check" />
                Ignore all recommended ({recommended.length})
              </button>
            )}
          </div>

          {error && (
            <p className="dialog-error selectable" role="alert">
              {error}
            </p>
          )}

          {showFiles && changes && total > 0 && (
            <>
              {warnings === 0 && (
                <p className="all-clear">
                  <Icon name="check" />
                  No suspicious files found.
                </p>
              )}
              <label className="entry file-search">
                <Icon name="search" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    // Enter here must not submit the form and commit.
                    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) e.preventDefault();
                    // First Esc clears the search, the next one closes the popup.
                    if (e.key === "Escape" && search) {
                      e.preventDefault();
                      setSearch("");
                    }
                  }}
                  placeholder="Search files"
                  aria-label="Search files"
                />
                {query && (
                  <span className="dim search-count" role="status">
                    {matches.length} of {changes.files.length}
                  </span>
                )}
                {search && (
                  <button
                    type="button"
                    className="btn btn-flat btn-icon"
                    onClick={() => setSearch("")}
                    aria-label="Clear search"
                  >
                    <Icon name="clear" />
                  </button>
                )}
              </label>
              {matches.length === 0 && <p className="dim no-match">No files match “{query}”.</p>}
              <ul
                className={`boxed-list file-list scroll${query ? " is-searching" : ""}`}
                hidden={matches.length === 0}
              >
                {matches.slice(0, MAX_ROWS).map((file) => {
                  const { letter, name } = statusLabel(file);
                  return (
                    <li
                      key={`${file.status}:${file.path}`}
                      className={`file-row${file.warning ? " is-warned" : ""}`}
                    >
                      <span className={`file-status is-${letter}`} title={name}>
                        {letter}
                      </span>
                      <div className="row-text">
                        <span className="file-path mono selectable" title={file.path}>
                          <Highlight text={file.path} query={query} />
                        </span>
                        {file.warning && (
                          <span className="file-warning">
                            <Icon name="alert" size={12} />
                            {file.warning}
                            {file.count > 1 && ` · ${file.count} files`}
                            {file.tracked && " · already committed, .gitignore won't affect it"}
                          </span>
                        )}
                      </div>
                      {!file.tracked && file.path !== ".gitignore" && (
                        <button
                          type="button"
                          className={`btn btn-small${file.warning ? "" : " btn-flat"}`}
                          onClick={() => void ignore([file.path])}
                          disabled={isIgnoring}
                          title={`Add ${file.path} to .gitignore`}
                        >
                          Ignore
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
              {matches.length > MAX_ROWS && (
                <p className="dim">…and {matches.length - MAX_ROWS} more</p>
              )}
            </>
          )}

          <footer className="dialog-actions">
            <span className="dim dialog-hint">Ctrl+Enter to commit</span>
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn" onClick={() => submit(true)} disabled={!canCommit}>
              <Icon name="upload" />
              Commit &amp; Push
            </button>
            <button type="submit" className="btn btn-suggested" disabled={!canCommit}>
              <Icon name="check" />
              Commit
            </button>
          </footer>
        </form>
      )}
    </dialog>
  );
}
