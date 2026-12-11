import { useEffect, useMemo, useRef, useState } from "react";
import type { PackageManager, PackageScriptsResponse } from "../types";
import { Icon, type IconName } from "./Icon";
import { ToggleGroup } from "./ToggleGroup";

interface SidebarProps {
  folderPath: string | null;
  projectData: PackageScriptsResponse | null;
  packageManager: PackageManager;
  recentFolders: string[];
  /** Commands running in any tab, to mark their sidebar rows live. */
  runningCommands: string[];
  isLoadingProject: boolean;
  onSelectFolder: () => void;
  onLoadFolder: (path: string) => void;
  onRefreshProject: () => void;
  onChangePackageManager: (pm: PackageManager) => void;
  onRunCommand: (command: string) => void;
  /** Files `git add -A` would commit; null while unknown. */
  changeCount: number | null;
  /** Opens the commit popup. */
  onCommit: () => void;
  /** Runs a command in the user's own terminal window; no command opens a shell. */
  onOpenInTerminal: (command?: string) => void;
  onToast: (message: string) => void;
}

const PACKAGE_MANAGERS = (["npm", "pnpm", "yarn", "bun"] as const).map((pm) => ({
  value: pm,
  label: pm,
}));

const GIT_ACTIONS: { label: string; command: string; icon: IconName }[] = [
  { label: "Status", command: "git status", icon: "info" },
  { label: "Diff", command: "git diff --stat", icon: "diff" },
  { label: "Log", command: "git log --oneline --graph --decorate -n 40", icon: "list" },
  { label: "Fetch", command: "git fetch --all --prune", icon: "refresh" },
  { label: "Pull", command: "git pull", icon: "download" },
  { label: "Push", command: "git push", icon: "upload" },
];

/** How long rows keep their entrance animation after a project loads. */
const ENTER_WINDOW_MS = 600;

function folderBasename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function Sidebar({
  folderPath,
  projectData,
  packageManager,
  recentFolders,
  runningCommands,
  isLoadingProject,
  onSelectFolder,
  onLoadFolder,
  onRefreshProject,
  onChangePackageManager,
  onRunCommand,
  changeCount,
  onCommit,
  onOpenInTerminal,
  onToast,
}: SidebarProps) {
  const [filterText, setFilterText] = useState("");
  const [isEntering, setIsEntering] = useState(false);

  // Stagger the script rows in once per project load. Rows that reappear
  // while typing in the filter must not animate, so the window is short.
  useEffect(() => {
    if (!projectData) return;
    setIsEntering(true);
    const id = window.setTimeout(() => setIsEntering(false), ENTER_WINDOW_MS);
    return () => window.clearTimeout(id);
  }, [projectData]);

  const filteredScripts = useMemo(() => {
    if (!projectData) return [];
    const query = filterText.trim().toLowerCase();
    if (!query) return projectData.scripts;
    return projectData.scripts.filter((script) => {
      const cmd = projectData.scriptCommands[script] ?? "";
      return script.toLowerCase().includes(query) || cmd.toLowerCase().includes(query);
    });
  }, [projectData, filterText]);

  const installCommand = `${packageManager} install`;
  const projectName = folderPath
    ? projectData?.projectName || folderBasename(folderPath)
    : "Task Runner";

  // Right-click menu on runnable rows: run in a tab, or in a real terminal.
  const [menu, setMenu] = useState<{ x: number; y: number; command: string } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector("button")?.focus();
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  function openMenu(e: React.MouseEvent, command: string) {
    e.preventDefault();
    setMenu({
      x: Math.min(e.clientX, window.innerWidth - 240),
      y: Math.min(e.clientY, window.innerHeight - 120),
      command,
    });
  }

  async function handleCopyPath() {
    if (!folderPath) return;
    try {
      await navigator.clipboard.writeText(folderPath);
      onToast("Path copied");
    } catch {
      onToast("Couldn't copy the path");
    }
  }

  return (
    <aside className="sidebar">
      <header className="headerbar">
        <button
          type="button"
          className="btn btn-flat btn-icon"
          onClick={onSelectFolder}
          disabled={isLoadingProject}
          title="Open folder…"
          aria-label="Open folder"
        >
          <Icon name="folder" />
        </button>
        <h1 className="headerbar-title" title={folderPath ?? undefined}>
          {projectName}
        </h1>
        <button
          type="button"
          className="btn btn-flat btn-icon"
          onClick={onRefreshProject}
          disabled={!folderPath || isLoadingProject}
          title="Reload folder"
          aria-label="Reload folder"
        >
          <Icon name="refresh" className={isLoadingProject ? "spin" : undefined} />
        </button>
      </header>

      <div className="sidebar-scroll scroll">
        {!folderPath ? (
          <div className="status-page">
            <Icon name="terminal" size={64} className="status-icon" />
            <h2>No Project Open</h2>
            <p>Open any folder to run commands and git in tabs. A package.json adds its scripts.</p>
            <button
              type="button"
              className="btn btn-pill btn-suggested"
              onClick={onSelectFolder}
              disabled={isLoadingProject}
            >
              Open Folder…
            </button>
          </div>
        ) : (
          <>
            <ul className="boxed-list">
              <li className="row">
                <div className="row-text">
                  <span className="row-title">Location</span>
                  <span className="row-subtitle mono selectable" title={folderPath}>
                    {folderPath}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-flat btn-icon"
                  onClick={() => onOpenInTerminal()}
                  title="Open a terminal here"
                  aria-label="Open a terminal here"
                >
                  <Icon name="terminal" />
                </button>
                <button
                  type="button"
                  className="btn btn-flat btn-icon"
                  onClick={() => void handleCopyPath()}
                  title="Copy path"
                  aria-label="Copy path"
                >
                  <Icon name="copy" />
                </button>
              </li>
              {projectData?.hasPackageJson && (
                <li className="row row-stacked">
                  <span className="row-title">Package manager</span>
                  <ToggleGroup
                    ariaLabel="Package manager"
                    options={PACKAGE_MANAGERS}
                    value={packageManager}
                    onChange={onChangePackageManager}
                  />
                </li>
              )}
              {projectData?.hasPackageJson && (
                <li>
                  <button
                    type="button"
                    className="row"
                    onClick={() => onRunCommand(installCommand)}
                    onContextMenu={(e) => openMenu(e, installCommand)}
                  >
                    <div className="row-text">
                      <span className="row-title">Install dependencies</span>
                      <span className="row-subtitle mono">{installCommand}</span>
                    </div>
                    <Icon name="download" className="row-suffix" />
                  </button>
                </li>
              )}
            </ul>

            {projectData && (
              <>
                <div className="section-title">
                  <span>Git</span>
                  {projectData.gitBranch && (
                    <span className="dim git-branch" title="Current branch">
                      <Icon name="branch" size={12} />
                      {projectData.gitBranch}
                    </span>
                  )}
                </div>
                {projectData.isGitRepo ? (
                  <>
                    <div className="git-grid">
                      {GIT_ACTIONS.map((action) => (
                        <button
                          key={action.command}
                          type="button"
                          className={`btn git-btn${runningCommands.includes(action.command) ? " is-live" : ""}`}
                          onClick={() => onRunCommand(action.command)}
                          onContextMenu={(e) => openMenu(e, action.command)}
                          title={`${action.command}\nRight-click to run in a terminal (for password prompts)`}
                        >
                          <Icon name={action.icon} />
                          {action.label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="btn btn-suggested git-commit"
                      onClick={onCommit}
                      title="Stage everything and commit"
                    >
                      <Icon name="check" />
                      Commit all
                      {!!changeCount && (
                        <span key={changeCount} className="count-badge">
                          {changeCount}
                        </span>
                      )}
                    </button>
                  </>
                ) : (
                  <ul className="boxed-list">
                    <li>
                      <button
                        type="button"
                        className="row"
                        onClick={() => onRunCommand("git init")}
                      >
                        <div className="row-text">
                          <span className="row-title">Not a git repository</span>
                          <span className="row-subtitle">Create one here with git init</span>
                        </div>
                        <Icon name="plus" className="row-suffix" />
                      </button>
                    </li>
                  </ul>
                )}
              </>
            )}

            {projectData?.hasPackageJson && (
              <>
                <div className="section-title">
                  <span>Scripts</span>
                  {projectData && (
                    <span className="dim">
                      {filterText
                        ? `${filteredScripts.length} of ${projectData.scripts.length}`
                        : projectData.scripts.length}
                    </span>
                  )}
                </div>

                {projectData && projectData.scripts.length > 0 && (
                  <label className="entry search-entry">
                    <Icon name="search" />
                    <input
                      type="text"
                      value={filterText}
                      onChange={(e) => setFilterText(e.target.value)}
                      placeholder="Filter scripts"
                      aria-label="Filter scripts"
                    />
                    {filterText && (
                      <button
                        type="button"
                        className="btn btn-flat btn-icon"
                        onClick={() => setFilterText("")}
                        aria-label="Clear filter"
                      >
                        <Icon name="clear" />
                      </button>
                    )}
                  </label>
                )}

                {projectData && filteredScripts.length === 0 ? (
                  <p className="placeholder">
                    {projectData.scripts.length === 0
                      ? "This package.json has no scripts."
                      : "No scripts match this filter."}
                  </p>
                ) : (
                  <ul className={`boxed-list${isEntering ? " is-entering" : ""}`}>
                    {filteredScripts.map((script, index) => {
                      const fullCommand = `${packageManager} run ${script}`;
                      const body = projectData?.scriptCommands[script] ?? "";
                      const isLive = runningCommands.includes(fullCommand);

                      return (
                        <li key={script} style={{ "--i": index } as React.CSSProperties}>
                          <button
                            type="button"
                            className={`row script-row${isLive ? " is-live" : ""}`}
                            onClick={() => onRunCommand(fullCommand)}
                            onContextMenu={(e) => openMenu(e, fullCommand)}
                            title={
                              body
                                ? `${body}${isLive ? "\n(already running — click to run again in a new tab)" : ""}`
                                : undefined
                            }
                          >
                            <div className="row-text">
                              <span className="row-title">{script}</span>
                              {body && <span className="row-subtitle mono">{body}</span>}
                            </div>
                            {isLive ? (
                              <span className="live-badge">
                                <span className="eq" aria-hidden="true">
                                  <i />
                                  <i />
                                  <i />
                                </span>
                                Running
                              </span>
                            ) : (
                              <Icon name="play" className="row-suffix row-play" />
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </>
        )}

        {recentFolders.length > 0 && (
          <>
            <div className="section-title">
              <span>Recent</span>
            </div>
            <ul className="boxed-list">
              {recentFolders.map((recentPath) => {
                const isCurrent = recentPath === folderPath;
                return (
                  <li key={recentPath}>
                    <button
                      type="button"
                      className="row"
                      onClick={() => onLoadFolder(recentPath)}
                      disabled={isLoadingProject}
                      aria-current={isCurrent ? "true" : undefined}
                      title={recentPath}
                    >
                      <Icon name="folder" className="row-suffix" />
                      <div className="row-text">
                        <span className="row-title">{folderBasename(recentPath)}</span>
                        <span className="row-subtitle mono">{recentPath}</span>
                      </div>
                      {isCurrent && <Icon name="check" className="row-suffix" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
      {menu && (
        <div
          ref={menuRef}
          className="context-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="context-menu-label mono">{menu.command}</div>
          <button
            type="button"
            role="menuitem"
            className="context-item"
            onClick={() => {
              onRunCommand(menu.command);
              setMenu(null);
            }}
          >
            <Icon name="play" />
            Run in tab
          </button>
          <button
            type="button"
            role="menuitem"
            className="context-item"
            onClick={() => {
              onOpenInTerminal(menu.command);
              setMenu(null);
            }}
          >
            <Icon name="terminal" />
            Run in terminal
          </button>
        </div>
      )}
    </aside>
  );
}
