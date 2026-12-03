import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { Sidebar } from "./components/Sidebar";
import { TabBar } from "./components/TabBar";
import { TerminalPanel } from "./components/TerminalPanel";
import type {
  CommandFinishedPayload,
  DraftRequest,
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
  const [draft, setDraft] = useState<DraftRequest | null>(null);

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

  useEffect(() => {
    let active = true;
    const unlisteners: UnlistenFn[] = [];

    async function attachListeners() {
      const unlistenLog = await listen<TerminalLogPayload>("terminal-log", (event) => {
        if (!active) return;
        const { tabId, stream, line } = event.payload;
        appendLog(tabId, stream, line);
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

        if (/^\s*git\b/.test(finishedCommand)) void refreshProjectInfo();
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
  }, [appendLog, refreshProjectInfo]);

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

  const runInTab = useCallback(
    async (tabId: string, command: string) => {
      if (!folderPath) return;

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
        await invoke("run_command", { tabId, folderPath, command });
      } catch (err) {
        setTabs((prev) =>
          prev.map((tab) => (tab.id === tabId ? { ...tab, runStatus: { state: "idle" } } : tab)),
        );
        setErrorBanner(String(err));
        appendLog(tabId, "stderr", `[Error] ${String(err)}`);
      }
    },
    [folderPath, appendLog],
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

  /** Puts a command in a tab's input for the user to complete, e.g. a commit message. */
  const handleDraftCommand = useCallback(
    (text: string, caretFromEnd = 0) => {
      const tabId = tabForNewWork();
      setActiveTabId(tabId);
      setDraft({ tabId, text, caretFromEnd, nonce: Date.now() });
    },
    [tabForNewWork],
  );

  // Ctrl+T new · Ctrl+W close · Ctrl+Tab / Ctrl+PgUp/PgDn cycle · Ctrl+1…9 jump.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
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
        onDraftCommand={handleDraftCommand}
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
            draft={draft && draft.tabId === tab.id ? draft : null}
            onRunCustomCommand={(cmd) => void runInTab(tab.id, cmd)}
            onStopCommand={() => void stopTab(tab.id)}
            onClearLogs={() => clearTabLogs(tab.id)}
            onDismissError={() => setErrorBanner(null)}
            onToast={showToast}
            onOpenInTerminal={(cmd) => void handleOpenInTerminal(cmd)}
          />
        );
      })}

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
