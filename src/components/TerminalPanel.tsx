import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DraftRequest, LogEntry, RunStatus, StreamFilter } from "../types";
import { Icon } from "./Icon";
import { ToggleGroup } from "./ToggleGroup";

interface TerminalPanelProps {
  /** Inactive tabs stay mounted (keeping scroll, filter and input) but hidden. */
  hidden: boolean;
  isActive: boolean;
  /** Tab strip, rendered under the header of the visible panel only. */
  tabBar: React.ReactNode;
  draft: DraftRequest | null;
  folderPath: string | null;
  logs: LogEntry[];
  runStatus: RunStatus;
  errorBanner: string | null;
  onRunCustomCommand: (command: string) => void;
  onStopCommand: () => void;
  onClearLogs: () => void;
  onDismissError: () => void;
  onToast: (message: string) => void;
  /** Runs a command in the user's own terminal window; no command opens a shell. */
  onOpenInTerminal: (command?: string) => void;
}

/** Distance from the bottom (px) that still counts as "following" the output. */
const FOLLOW_THRESHOLD = 32;

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Run status in the content header. The outer box animates its width to the
 * measured width of the new content, so state changes read as one shape
 * morphing rather than two labels swapping.
 */
function RunStatusPill({ status }: { status: RunStatus }) {
  const [now, setNow] = useState(() => Date.now());
  const [width, setWidth] = useState<number>();
  const innerRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (status.state !== "running") return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [status]);

  const contentKey = status.state === "idle" ? "idle" : `${status.state}:${status.command}`;

  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const measure = () => setWidth(inner.offsetWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [contentKey]);

  let tone = "";
  let content: React.ReactNode;

  switch (status.state) {
    case "idle":
      content = (
        <>
          <span className="status-dot" />
          Ready
        </>
      );
      break;
    case "running":
      tone = "status-running";
      content = (
        <>
          <span className="eq" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="status-cmd">{status.command}</span>
          <span className="status-time">{formatDuration(now - status.startedAt)}</span>
        </>
      );
      break;
    case "stopped":
      tone = "status-stopped";
      content = (
        <>
          <span className="status-dot" />
          Stopped
          <span className="status-cmd">{status.command}</span>
          <span className="status-time">{formatDuration(status.durationMs)}</span>
        </>
      );
      break;
    case "finished":
      tone = status.success ? "status-success" : "status-failed";
      content = (
        <>
          <span className="status-dot" />
          {status.success ? "Done" : `Failed (${status.exitCode ?? "signal"})`}
          <span className="status-cmd">{status.command}</span>
          <span className="status-time">{formatDuration(status.durationMs)}</span>
        </>
      );
      break;
  }

  return (
    <div className={`status ${tone}`} style={{ width }} role="status">
      <span key={contentKey} ref={innerRef} className="status-inner">
        {content}
      </span>
    </div>
  );
}

export function TerminalPanel({
  hidden,
  isActive,
  tabBar,
  draft,
  folderPath,
  logs,
  runStatus,
  errorBanner,
  onRunCustomCommand,
  onStopCommand,
  onClearLogs,
  onDismissError,
  onToast,
  onOpenInTerminal,
}: TerminalPanelProps) {
  const [autoScroll, setAutoScroll] = useState(true);
  const [streamFilter, setStreamFilter] = useState<StreamFilter>("all");
  const [customCmd, setCustomCmd] = useState("");
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Lines with an id above this were not on screen last render: only they fade in.
  const lastRenderedIdRef = useRef(0);
  const animateAfterId = lastRenderedIdRef.current;

  const isRunning = runStatus.state === "running";

  // A sidebar action (e.g. "Commit all…") asked this tab to prefill its input.
  useEffect(() => {
    if (!draft) return;
    setCustomCmd(draft.text);
    setHistoryIndex(-1);
    const id = window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      const caret = Math.max(0, draft.text.length - draft.caretFromEnd);
      input.setSelectionRange(caret, caret);
    });
    return () => window.cancelAnimationFrame(id);
  }, [draft]);

  // Switching to a tab, or a command ending, puts the cursor back in the command line.
  useEffect(() => {
    if (isActive && !isRunning) inputRef.current?.focus();
  }, [isActive, isRunning]);

  const visibleLogs = useMemo(() => {
    if (streamFilter === "all") return logs;
    return logs.filter((entry) => entry.stream === streamFilter || entry.stream === "system");
  }, [logs, streamFilter]);

  const stderrCount = useMemo(
    () => logs.reduce((count, entry) => count + (entry.stream === "stderr" ? 1 : 0), 0),
    [logs],
  );

  useEffect(() => {
    const last = logs[logs.length - 1];
    lastRenderedIdRef.current = last ? last.id : 0;
  }, [logs]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (autoScroll && viewport) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [visibleLogs, autoScroll]);

  function handleScroll() {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    setAutoScroll(distance < FOLLOW_THRESHOLD);
  }

  async function handleCopyLogs() {
    if (visibleLogs.length === 0) return;
    const text = visibleLogs.map((entry) => entry.line).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      onToast(`Copied ${visibleLogs.length} ${visibleLogs.length === 1 ? "line" : "lines"}`);
    } catch {
      onToast("Couldn't copy the output");
    }
  }

  function handleSubmitCustom(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = customCmd.trim();
    if (!trimmed || !folderPath || isRunning) return;
    onRunCustomCommand(trimmed);
    rememberCommand(trimmed);
    setCustomCmd("");
    setAutoScroll(true);
  }

  function rememberCommand(command: string) {
    setCmdHistory((prev) => [command, ...prev.filter((c) => c !== command)].slice(0, 30));
    setHistoryIndex(-1);
  }

  /** Sends the typed command to an external terminal, where prompts can be answered. */
  function handleRunInTerminal() {
    if (!folderPath) return;
    const trimmed = customCmd.trim();
    if (trimmed) {
      rememberCommand(trimmed);
      setCustomCmd("");
    }
    onOpenInTerminal(trimmed || undefined);
  }

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && e.ctrlKey && e.shiftKey) {
      e.preventDefault();
      handleRunInTerminal();
      return;
    }
    if (cmdHistory.length === 0) return;

    if (e.key === "ArrowUp") {
      e.preventDefault();
      const next = Math.min(historyIndex + 1, cmdHistory.length - 1);
      setHistoryIndex(next);
      setCustomCmd(cmdHistory[next]);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (historyIndex <= 0) {
        setHistoryIndex(-1);
        setCustomCmd("");
      } else {
        const next = historyIndex - 1;
        setHistoryIndex(next);
        setCustomCmd(cmdHistory[next]);
      }
    }
  }

  const filterOptions: { value: StreamFilter; label: React.ReactNode }[] = [
    { value: "all", label: "All" },
    { value: "stdout", label: "Output" },
    {
      value: "stderr",
      label: (
        <>
          Errors
          {stderrCount > 0 && <span className="toggle-count">{stderrCount}</span>}
        </>
      ),
    },
  ];

  return (
    <section className="content" hidden={hidden}>
      <header className="headerbar">
        <RunStatusPill status={runStatus} />
        <div className="spacer" />
        <button
          type="button"
          className="btn btn-flat btn-icon"
          onClick={() => void handleCopyLogs()}
          disabled={visibleLogs.length === 0}
          title="Copy output"
          aria-label="Copy output"
        >
          <Icon name="copy" />
        </button>
        <button
          type="button"
          className="btn btn-flat btn-icon"
          onClick={onClearLogs}
          disabled={logs.length === 0}
          title="Clear output"
          aria-label="Clear output"
        >
          <Icon name="trash" />
        </button>
        <button
          type="button"
          className="btn btn-destructive"
          onClick={onStopCommand}
          disabled={!isRunning}
        >
          <Icon name="stop" />
          Stop
        </button>
      </header>

      {tabBar}

      {errorBanner && (
        <div className="banner" role="alert">
          <Icon name="alert" />
          <span className="banner-text selectable">{errorBanner}</span>
          <button type="button" className="btn" onClick={onDismissError}>
            Dismiss
          </button>
        </div>
      )}

      <div className="log-toolbar">
        <ToggleGroup
          ariaLabel="Show output"
          options={filterOptions}
          value={streamFilter}
          onChange={setStreamFilter}
        />
        <div className="spacer" />
        <button
          type="button"
          className="btn btn-flat"
          aria-pressed={autoScroll}
          onClick={() => setAutoScroll((v) => !v)}
          title="Keep the newest output in view"
        >
          <Icon name="arrow-down" />
          {autoScroll ? "Following" : "Follow"}
        </button>
      </div>

      <div className="log-wrap">
        <div
          ref={viewportRef}
          onScroll={handleScroll}
          className="log-card scroll selectable"
          tabIndex={0}
          aria-label="Command output"
        >
          {visibleLogs.length === 0 ? (
            <div className="log-empty">
              <Icon name="terminal" size={48} className="status-icon" />
              <strong>
                {logs.length > 0
                  ? "Nothing to show"
                  : folderPath
                    ? "No output yet"
                    : "No project open"}
              </strong>
              <span>
                {logs.length > 0
                  ? "No lines match this filter. Switch to All to see everything."
                  : folderPath
                    ? "Run a script or git action from the sidebar, or type any command below, e.g. git status."
                    : "Open a project folder to run its scripts here."}
              </span>
            </div>
          ) : (
            visibleLogs.map((entry) => (
              <div
                key={entry.id}
                className={`log-line ${entry.stream}${entry.id > animateAfterId ? " is-new" : ""}`}
              >
                <span className="log-time">{entry.timestamp}</span>
                <span className="log-text">{entry.line}</span>
              </div>
            ))
          )}
        </div>

        <button
          type="button"
          className={`btn jump${!autoScroll && visibleLogs.length > 0 ? " is-visible" : ""}`}
          onClick={() => setAutoScroll(true)}
          tabIndex={autoScroll ? -1 : 0}
        >
          <Icon name="arrow-down" />
          Jump to latest
        </button>
      </div>

      <form onSubmit={handleSubmitCustom} className="command-bar">
        <label className="entry">
          <span className="prompt-sign" aria-hidden="true">
            $
          </span>
          <input
            ref={inputRef}
            type="text"
            value={customCmd}
            onChange={(e) => {
              setCustomCmd(e.target.value);
              setHistoryIndex(-1);
            }}
            onKeyDown={handleInputKeyDown}
            disabled={!folderPath || isRunning}
            spellCheck={false}
            autoComplete="off"
            aria-label="Command"
            placeholder={
              folderPath
                ? "Run a command, e.g. git status (↑ ↓ for history)"
                : "Open a project folder first"
            }
          />
        </label>
        <button
          type="button"
          className="btn btn-icon"
          onClick={handleRunInTerminal}
          disabled={!folderPath}
          title={
            customCmd.trim()
              ? "Run in a terminal window, where it can ask for passwords (Ctrl+Shift+Enter)"
              : "Open a terminal in this folder"
          }
          aria-label="Run in terminal"
        >
          <Icon name="terminal" />
        </button>
        <button
          type="submit"
          className="btn btn-suggested"
          disabled={!folderPath || isRunning || !customCmd.trim()}
        >
          Run
        </button>
      </form>
    </section>
  );
}
