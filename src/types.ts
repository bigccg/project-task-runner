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

/** A command placed into a tab's input for the user to finish (e.g. a commit message). */
export interface DraftRequest {
  tabId: string;
  text: string;
  /** Where the caret goes, counted back from the end of `text`. */
  caretFromEnd: number;
  nonce: number;
}
