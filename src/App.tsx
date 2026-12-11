import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { Sidebar } from "./components/Sidebar";
import { TabBar } from "./components/TabBar";
import { TerminalPanel } from "./components/TerminalPanel";
import { CommitDialog } from "./components/CommitDialog";
import {
  addCommitOutput,
  finishCommitRun,
  isProgressRedraw,
  startCommitRun,
  type CommitRun,
} from "./commitProgress";
import type {
  CommandFinishedPayload,
  GitChanges,
  LogEntry,
  PackageManager,
  PackageScriptsResponse,
  TerminalLogPayload,
  TerminalTab,
} from "./types";
import "./App.css";

const MAX_LOG_LINES = 5000;
const RECENT_FOLDERS_KEY = "project-task-runner:recent-folders";
const MAX_RECENT_FOLDERS = 6;
const TOAST_MS = 1800;
/** How often the changed-file list is re-read. */
const GIT_POLL_MS = 2000;
/** Output that means a command wanted input the tab cannot give it. */
const NEEDS_INPUT =
  /terminal prompts disabled|could not read (Username|Password)|Host key verification failed|Please tell me who you are|Waiting for your editor/i;

/** Log lines are batched and committed to state at most this often. */
const LOG_FLUSH_MS = 50;

function formatTimestamp(): string {
  return new Date().toLocaleTimeString("en-GB", { hour12: false });
}

function loadRecentFolders(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_FOLDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/** Short tab label for a command: `npm run dev` → "dev", `git push origin` → "git push". */
function tabTitleFor(command: string): string {
  const script = command.match(/^(?:npm|pnpm|yarn|bun) run (\S+)/);
  if (script) return script[1];
  const words = command.trim().split(/\s+/);
  const short = words[0] === "git" ? words.slice(0, 2).join(" ") : command.trim();
  return short.length > 24 ? `${short.slice(0, 23)}…` : short;
}

function makeTab(id: string, title: string): TerminalTab {
  return { id, title, customTitle: false, logs: [], runStatus: { state: "idle" } };
}

export function App() {
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const [projectData, setProjectData] = useState<PackageScriptsResponse | null>(null);
  const [packageManager, setPackageManager] = useState<PackageManager>("npm");
  const [recentFolders, setRecentFolders] = useState<string[]>(loadRecentFolders);
  const [isLoadingProject, setIsLoadingProject] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const tabCounter = useRef(1);
  const [tabs, setTabs] = useState<TerminalTab[]>(() => [makeTab("tab-1", "Terminal 1")]);
  const [activeTabId, setActiveTabId] = useState("tab-1");

  // Kept with the folder it describes, so switching folders never shows stale data.
  const [gitState, setGitState] = useState<{
    folder: string;
    changes: GitChanges | null;
    error: string | null;
  } | null>(null);
  const [isCommitOpen, setIsCommitOpen] = useState(false);
  /** The commit whose progress or result the popup is showing. */
  const [commitRun, setCommitRun] = useState<CommitRun | null>(null);
  /** Unfinished commit messages per folder; dropped once the commit succeeds. */
  const [commitMessages, setCommitMessages] = useState<Record<string, string>>({});
  /** Tabs running a commit, with the message it used. */
  const pendingCommits = useRef(new Map<string, { folder: string; message: string }>());

  // Mirrors of state for event handlers that must not re-subscribe on every change.
  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  const folderPathRef = useRef(folderPath);
  useEffect(() => {
    tabsRef.current = tabs;
    activeTabIdRef.current = activeTabId;
    folderPathRef.current = folderPath;
  });

  const [toast, setToast] = useState({ message: "", visible: false });
  const toastTimerRef = useRef<number | undefined>(undefined);
  // Lets callbacks declared above showToast use it.
  const showToastRef = useRef<(message: string) => void>(() => undefined);

  const nextLogId = useRef(1);
  /** Tabs already shown the "run it in a terminal" tip during their current command. */
  const hintedTabs = useRef(new Set<string>());
  const pendingLogs = useRef(new Map<string, LogEntry[]>());
  const flushTimer = useRef<number | null>(null);

  const flushLogs = useCallback(() => {
    flushTimer.current = null;
    const pending = pendingLogs.current;
    if (pending.size === 0) return;
    pendingLogs.current = new Map();

    setTabs((prev) =>
      prev.map((tab) => {
        const added = pending.get(tab.id);
        if (!added) return tab;
        const merged = tab.logs.concat(added);
        return {
          ...tab,
          logs: merged.length > MAX_LOG_LINES ? merged.slice(-MAX_LOG_LINES) : merged,
        };
      }),
    );
  }, []);

  const appendLog = useCallback(
    (tabId: string, stream: LogEntry["stream"], line: string) => {
      const entry: LogEntry = {
        id: nextLogId.current++,
        timestamp: formatTimestamp(),
        stream,
        line,
      };
      const list = pendingLogs.current.get(tabId);
      if (list) list.push(entry);
      else pendingLogs.current.set(tabId, [entry]);

      if (flushTimer.current === null) {
        flushTimer.current = window.setTimeout(flushLogs, LOG_FLUSH_MS);
      }
    },
    [flushLogs],
  );

  useEffect(() => () => window.clearTimeout(flushTimer.current ?? undefined), []);

  /** Re-reads the folder quietly, e.g. so the branch name follows `git checkout`. */
  const refreshProjectInfo = useCallback(async () => {
    const path = folderPathRef.current;
    if (!path) return;
    try {
      const result = await invoke<PackageScriptsResponse>("read_package_scripts", {
        folderPath: path,
      });
      if (folderPathRef.current === path) setProjectData(result);
    } catch {
      // The full reload button reports errors; a silent refresh does not.
    }
  }, []);

  /** The last answer from git, so an unchanged poll re-renders nothing. */
  const lastGitAnswer = useRef("");

  const refreshGitChanges = useCallback(async () => {
    const folder = folderPathRef.current;
    if (!folder) return;
    let next: { folder: string; changes: GitChanges | null; error: string | null };
    try {
      const changes = await invoke<GitChanges>("git_changes", { folderPath: folder });
      next = { folder, changes, error: null };
    } catch (err) {
      next = { folder, changes: null, error: String(err) };
    }
    const answer = JSON.stringify(next);
    if (answer === lastGitAnswer.current) return;
    lastGitAnswer.current = answer;
    setGitState(next);
  }, []);

  // Runs after every load of the folder, including the quiet one after a git command.
  useEffect(() => {
    if (projectData?.isGitRepo) void refreshGitChanges();
  }, [projectData, refreshGitChanges]);

  // Files are usually edited in another window, often with this one still in view.
  useEffect(() => {
    const onFocus = () => void refreshGitChanges();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshGitChanges]);

  useEffect(() => {
    if (!projectData?.isGitRepo) return;
    let timer: number | undefined;
    let cancelled = false;
    // A chain, not an interval: slow repositories never stack up requests,
    // and wait at least ten times as long as git took to answer.
    const schedule = (delay: number) => {
      timer = window.setTimeout(async () => {
        const started = performance.now();
        if (document.visibilityState === "visible") await refreshGitChanges();
        const took = performance.now() - started;
        if (!cancelled) schedule(Math.max(GIT_POLL_MS, took * 10));
      }, delay);
    };
    schedule(GIT_POLL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projectData?.isGitRepo, folderPath, refreshGitChanges]);

  useEffect(() => {
    let active = true;
    const unlisteners: UnlistenFn[] = [];

    async function attachListeners() {
      const unlistenLog = await listen<TerminalLogPayload>("terminal-log", (event) => {
        if (!active) return;
        const { tabId, stream, line } = event.payload;
        const isCommit = pendingCommits.current.has(tabId);
        if (isCommit && stream !== "system") {
          setCommitRun((prev) => (prev?.tabId === tabId ? addCommitOutput(prev, line) : prev));
        }
        // Hundreds of percentage updates would bury the output.
        if (!(isCommit && isProgressRedraw(line))) appendLog(tabId, stream, line);
        if (NEEDS_INPUT.test(line) && !hintedTabs.current.has(tabId)) {
          hintedTabs.current.add(tabId);
          appendLog(
            tabId,
            "system",
            "Tip: this command needs to ask you something. Right-click it in the sidebar → Run in terminal, or type it below and press Ctrl+Shift+Enter.",
          );
        }
      });
      if (!active) {
        unlistenLog();
        return;
      }
      unlisteners.push(unlistenLog);

      const unlistenFinished = await listen<CommandFinishedPayload>("command-finished", (event) => {
        if (!active) return;
        const { tabId, stopped, exitCode, success } = event.payload;

        const tab = tabsRef.current.find((item) => item.id === tabId);
        const finishedCommand = tab?.runStatus.state === "running" ? tab.runStatus.command : "";

        setTabs((prev) =>
          prev.map((item) => {
            if (item.id !== tabId || item.runStatus.state !== "running") return item;
            const { command, startedAt } = item.runStatus;
            const durationMs = Math.max(0, Date.now() - startedAt);
            return {
              ...item,
              runStatus: stopped
                ? { state: "stopped", command, durationMs }
                : { state: "finished", command, exitCode, success, durationMs },
            };
          }),
        );

        const commit = pendingCommits.current.get(tabId);
        pendingCommits.current.delete(tabId);
        if (commit) {
          setCommitRun((prev) =>
            prev?.tabId === tabId ? finishCommitRun(prev, success, stopped) : prev,
          );
          // Bring the result back if the popup was sent to the background.
          if (commit.folder === folderPathRef.current) setIsCommitOpen(true);
        }
        if (commit && success) {
          setCommitMessages((prev) => {
            if (prev[commit.folder] !== commit.message) return prev;
            const { [commit.folder]: _done, ...rest } = prev;
            return rest;
          });
        }

        if (/^\s*git\b/.test(finishedCommand)) void refreshProjectInfo();
        else void refreshGitChanges();
      });
      if (!active) {
        unlistenFinished();
        return;
      }
      unlisteners.push(unlistenFinished);
    }

    void attachListeners();

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [appendLog, refreshProjectInfo, refreshGitChanges]);

  const loadFolder = useCallback(async (selectedPath: string) => {
    setIsLoadingProject(true);
    setErrorBanner(null);

    try {
      const result = await invoke<PackageScriptsResponse>("read_package_scripts", {
        folderPath: selectedPath,
      });

      setFolderPath(selectedPath);
      setProjectData(result);
      setPackageManager(result.packageManager);

      setRecentFolders((prev) => {
        const updated = [selectedPath, ...prev.filter((item) => item !== selectedPath)].slice(
          0,
          MAX_RECENT_FOLDERS,
        );
        try {
          localStorage.setItem(RECENT_FOLDERS_KEY, JSON.stringify(updated));
        } catch {
          // Ignore storage quota issues.
        }
        return updated;
      });
    } catch (err) {
      setErrorBanner(String(err));
    } finally {
      setIsLoadingProject(false);
    }
  }, []);

  const handleSelectFolder = useCallback(async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Select a Project Folder",
      });

      if (typeof selected === "string" && selected.length > 0) {
        await loadFolder(selected);
      }
    } catch (err) {
      setErrorBanner(`Failed to open folder picker: ${String(err)}`);
    }
  }, [loadFolder]);

  const handleRefreshProject = useCallback(async () => {
    if (!folderPath) return;
    await loadFolder(folderPath);
  }, [folderPath, loadFolder]);

  // ---------- Tabs ----------

  const createTab = useCallback((): string => {
    tabCounter.current += 1;
    const n = tabCounter.current;
    const id = `tab-${n}`;
    setTabs((prev) => [...prev, makeTab(id, `Terminal ${n}`)]);
    setActiveTabId(id);
    return id;
  }, []);

  /** The active tab when it is free, otherwise a fresh tab, so nothing is interrupted. */
  const tabForNewWork = useCallback((): string => {
    const active = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current);
    if (active && active.runStatus.state !== "running") return active.id;
    return createTab();
  }, [createTab]);

  const stopTab = useCallback(async (tabId: string) => {
    try {
      await invoke("stop_command", { tabId });
    } catch (err) {
      setErrorBanner(String(err));
    }
  }, []);

  const closeTab = useCallback((tabId: string) => {
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.id === tabId);
    if (index === -1) return;

    if (current[index].runStatus.state === "running") {
      void invoke("stop_command", { tabId }).catch(() => undefined);
    }
    pendingLogs.current.delete(tabId);

    let replacement: TerminalTab | null = null;
    if (current.length === 1) {
      tabCounter.current += 1;
      replacement = makeTab(`tab-${tabCounter.current}`, `Terminal ${tabCounter.current}`);
    }

    setTabs((prev) => {
      const remaining = prev.filter((tab) => tab.id !== tabId);
      return replacement ? [...remaining, replacement] : remaining;
    });

    if (activeTabIdRef.current === tabId) {
      const neighbour = replacement ?? current[index + 1] ?? current[index - 1];
      setActiveTabId(neighbour.id);
    }
  }, []);

  const renameTab = useCallback((tabId: string, title: string) => {
    setTabs((prev) =>
      prev.map((tab) => {
        if (tab.id !== tabId) return tab;
        const trimmed = title.trim();
        if (!trimmed) {
          // Clearing the name hands the title back to the last command.
          const command = tab.runStatus.state === "idle" ? null : tab.runStatus.command;
          return {
            ...tab,
            customTitle: false,
            title: command ? tabTitleFor(command) : tab.title,
          };
        }
        return { ...tab, title: trimmed, customTitle: true };
      }),
    );
  }, []);

  const clearTabLogs = useCallback((tabId: string) => {
    pendingLogs.current.delete(tabId);
    setTabs((prev) => prev.map((tab) => (tab.id === tabId ? { ...tab, logs: [] } : tab)));
  }, []);

  /** Marks the tab as running `command`, then asks the backend to start it. */
  const startInTab = useCallback(
    async (tabId: string, command: string, start: () => Promise<unknown>) => {
      setErrorBanner(null);
      hintedTabs.current.delete(tabId);
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                title: tab.customTitle ? tab.title : tabTitleFor(command),
                runStatus: { state: "running", command, startedAt: Date.now() },
              }
            : tab,
        ),
      );

      try {
        await start();
      } catch (err) {
        pendingCommits.current.delete(tabId);
        setCommitRun((prev) =>
          prev?.tabId === tabId
            ? finishCommitRun({ ...prev, output: [String(err)] }, false, false)
            : prev,
        );
        setTabs((prev) =>
          prev.map((tab) => (tab.id === tabId ? { ...tab, runStatus: { state: "idle" } } : tab)),
        );
        setErrorBanner(String(err));
        appendLog(tabId, "stderr", `[Error] ${String(err)}`);
      }
    },
    [appendLog],
  );

  const runInTab = useCallback(
    async (tabId: string, command: string) => {
      if (!folderPath) return;
      await startInTab(tabId, command, () =>
        invoke("run_command", { tabId, folderPath, command }),
      );
    },
    [folderPath, startInTab],
  );

  /** Sidebar actions: run in the active tab, or a new one if it is busy. */
  const handleRunCommand = useCallback(
    (command: string) => {
      const tabId = tabForNewWork();
      setActiveTabId(tabId);
      void runInTab(tabId, command);
    },
    [tabForNewWork, runInTab],
  );

  const handleOpenInTerminal = useCallback(
    async (command?: string) => {
      if (!folderPath) return;
      try {
        const terminal = await invoke<string>("open_in_terminal", {
          folderPath,
          command: command ?? null,
        });
        showToastRef.current(command ? `Running in ${terminal}` : `Opened ${terminal}`);
      } catch (err) {
        setErrorBanner(String(err));
      }
    },
    [folderPath],
  );

  const openCommitDialog = useCallback(() => {
    setIsCommitOpen(true);
    // Drop an error left over from the last time the popup was open.
    setGitState((prev) => (prev?.changes ? { ...prev, error: null } : prev));
    void refreshGitChanges();
  }, [refreshGitChanges]);

  const handleCommit = useCallback(
    (push: boolean) => {
      if (!folderPath) return;
      const message = commitMessages[folderPath] ?? "";
      const tabId = tabForNewWork();
      setActiveTabId(tabId);
      setCommitRun(startCommitRun(tabId, folderPath, push));
      pendingCommits.current.set(tabId, { folder: folderPath, message });
      void startInTab(tabId, push ? "git commit & push" : "git commit", () =>
        invoke("git_commit", { tabId, folderPath, message, push }),
      );
    },
    [folderPath, commitMessages, tabForNewWork, startInTab],
  );

  const closeCommitDialog = useCallback(() => {
    setIsCommitOpen(false);
    // A finished result is dismissed for good; a running one can be reopened.
    setCommitRun((prev) => (prev?.phase === "running" ? prev : null));
  }, []);

  const handleIgnore = useCallback(
    async (paths: string[]) => {
      if (!folderPath) return;
      try {
        // One at a time: each call rewrites .gitignore.
        for (const path of paths) {
          await invoke("git_ignore", { folderPath, path });
        }
        showToastRef.current(
          paths.length === 1 ? "Added to .gitignore" : `Added ${paths.length} entries to .gitignore`,
        );
        await refreshGitChanges();
      } catch (err) {
        // .gitignore may have been written before the failure, so reload first.
        await refreshGitChanges();
        // Polls with the same result leave this message on screen.
        setGitState((prev) => prev && { ...prev, error: String(err) });
      }
    },
    [folderPath, refreshGitChanges],
  );

  // Ctrl+T new · Ctrl+W close · Ctrl+Tab / Ctrl+PgUp/PgDn cycle · Ctrl+1…9 jump.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      // Tab shortcuts must not act behind an open popup.
      if (document.querySelector("dialog[open]")) return;
      const list = tabsRef.current;
      const index = list.findIndex((tab) => tab.id === activeTabIdRef.current);
      const key = e.key.toLowerCase();

      if (key === "t" && !e.shiftKey) {
        e.preventDefault();
        createTab();
      } else if (key === "w" && !e.shiftKey) {
        e.preventDefault();
        closeTab(activeTabIdRef.current);
      } else if (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp") {
        e.preventDefault();
        const step = e.key === "PageUp" || (e.key === "Tab" && e.shiftKey) ? -1 : 1;
        setActiveTabId(list[(index + step + list.length) % list.length].id);
      } else if (/^[1-9]$/.test(e.key) && !e.shiftKey) {
        e.preventDefault();
        const target = e.key === "9" ? list[list.length - 1] : list[Number(e.key) - 1];
        if (target) setActiveTabId(target.id);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [createTab, closeTab]);

  const showToast = useCallback((message: string) => {
    window.clearTimeout(toastTimerRef.current);
    setToast({ message, visible: true });
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => ({ ...prev, visible: false }));
    }, TOAST_MS);
  }, []);
  showToastRef.current = showToast;

  useEffect(() => () => window.clearTimeout(toastTimerRef.current), []);

  const runningCommands = tabs.flatMap((tab) =>
    tab.runStatus.state === "running" ? [tab.runStatus.command] : [],
  );

  const git = gitState && gitState.folder === folderPath ? gitState : null;

  const tabBar = (
    <TabBar
      tabs={tabs}
      activeTabId={activeTabId}
      onSelect={setActiveTabId}
      onClose={closeTab}
      onRename={renameTab}
      onNew={() => void createTab()}
    />
  );

  return (
    <main className="app">
      <Sidebar
        folderPath={folderPath}
        projectData={projectData}
        packageManager={packageManager}
        recentFolders={recentFolders}
        runningCommands={runningCommands}
        isLoadingProject={isLoadingProject}
        onSelectFolder={() => void handleSelectFolder()}
        onLoadFolder={(path) => void loadFolder(path)}
        onRefreshProject={() => void handleRefreshProject()}
        onChangePackageManager={setPackageManager}
        onRunCommand={handleRunCommand}
        changeCount={git?.changes?.total ?? null}
        onCommit={openCommitDialog}
        onOpenInTerminal={(cmd) => void handleOpenInTerminal(cmd)}
        onToast={showToast}
      />

      {tabs.map((tab) => {
        const isActive = tab.id === activeTabId;
        return (
          <TerminalPanel
            key={tab.id}
            hidden={!isActive}
            isActive={isActive}
            tabBar={isActive ? tabBar : null}
            folderPath={folderPath}
            logs={tab.logs}
            runStatus={tab.runStatus}
            errorBanner={isActive ? errorBanner : null}
            onRunCustomCommand={(cmd) => void runInTab(tab.id, cmd)}
            onStopCommand={() => void stopTab(tab.id)}
            onClearLogs={() => clearTabLogs(tab.id)}
            onDismissError={() => setErrorBanner(null)}
            onToast={showToast}
            onOpenInTerminal={(cmd) => void handleOpenInTerminal(cmd)}
          />
        );
      })}

      {isCommitOpen && folderPath && (
        <CommitDialog
          branch={projectData?.gitBranch ?? null}
          changes={git?.changes ?? null}
          error={git?.error ?? null}
          message={commitMessages[folderPath] ?? ""}
          onMessageChange={(message) =>
            setCommitMessages((prev) => ({ ...prev, [folderPath]: message }))
          }
          onIgnore={handleIgnore}
          run={commitRun?.folder === folderPath ? commitRun : null}
          onStop={() => commitRun && void stopTab(commitRun.tabId)}
          onCommit={handleCommit}
          onClose={closeCommitDialog}
        />
      )}

      <div
        className={`toast${toast.visible ? " is-visible" : ""}`}
        role="status"
        aria-live="polite"
      >
        {toast.message}
      </div>
    </main>
  );
}

export default App;
