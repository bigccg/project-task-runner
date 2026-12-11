export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export type LogStream = "stdout" | "stderr" | "system";

export type StreamFilter = "all" | "stdout" | "stderr";

export interface PackageScriptsResponse {
  projectName: string | null;
  scripts: string[];
  scriptCommands: Record<string, string>;
  packageManager: PackageManager;
  hasPackageJson: boolean;
  isGitRepo: boolean;
  gitBranch: string | null;
}

export interface TerminalLogPayload {
  tabId: string;
  stream: LogStream;
  line: string;
}

export interface CommandFinishedPayload {
  tabId: string;
  exitCode: number | null;
  success: boolean;
  stopped: boolean;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  stream: LogStream;
  line: string;
}

export type RunStatus =
  | { state: "idle" }
  | { state: "running"; command: string; startedAt: number }
  | { state: "stopped"; command: string; durationMs: number }
  | {
      state: "finished";
      command: string;
      exitCode: number | null;
      success: boolean;
      durationMs: number;
    };

export interface TerminalTab {
  id: string;
  /** Shown in the tab strip: the last command's short name, or a name the user typed. */
  title: string;
  /** True once the user renamed the tab, so new commands stop retitling it. */
  customTitle: boolean;
  logs: LogEntry[];
  runStatus: RunStatus;
}

/** One row of the commit popup's file list. */
export interface GitChange {
  /** Relative to the repository root; ends in `/` when a whole folder is one row. */
  path: string;
  /** Two-letter git porcelain status. */
  status: string;
  /** Already committed, so `.gitignore` has no effect on it. */
  tracked: boolean;
  /** Why this probably should not be committed. */
  warning: string | null;
  count: number;
}

export interface GitChanges {
  total: number;
  /** Warned rows come first. */
  files: GitChange[];
}
