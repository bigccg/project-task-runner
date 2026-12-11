/** Turns git's output into a progress bar and, on failure, a plain explanation. */

/** Output lines kept for the failure details. */
const MAX_DETAIL_LINES = 20;

export interface CommitRun {
  tabId: string;
  folder: string;
  push: boolean;
  phase: "running" | "success" | "failed" | "cancelled";
  /** 0–100, never goes backwards. */
  percent: number;
  step: string;
  /** The commit exists, even if pushing it later fails. */
  committed: boolean;
  /** Last lines git printed. */
  output: string[];
}

export function startCommitRun(tabId: string, folder: string, push: boolean): CommitRun {
  return {
    tabId,
    folder,
    push,
    phase: "running",
    percent: push ? 5 : 15,
    step: "Staging files…",
    committed: false,
    output: [],
  };
}

/** `[main 1a2b3c4] message`, printed once the commit exists. */
const COMMIT_CREATED = /^\[.+ [0-9a-f]{7,40}\] /;

/** Push stages in order, with the slice of the bar each one fills. */
const PUSH_STAGES = [
  { pattern: /Enumerating objects/, from: 40, to: 45, step: "Preparing to push…" },
  { pattern: /Counting objects/, from: 45, to: 52, step: "Preparing to push…" },
  { pattern: /Compressing objects/, from: 52, to: 65, step: "Compressing objects…" },
  { pattern: /Writing objects/, from: 65, to: 92, step: "Uploading to remote…" },
  { pattern: /Resolving deltas/, from: 92, to: 98, step: "Finalizing on remote…" },
];

/** A progress redraw that is not the stage's final line; not worth logging. */
export function isProgressRedraw(line: string): boolean {
  return /:\s+\d+% \(\d+\/\d+\)/.test(line) && !/done\.\s*$/.test(line);
}

export function addCommitOutput(run: CommitRun, line: string): CommitRun {
  if (run.phase !== "running") return run;
  let { percent, step, committed, output } = run;

  if (!isProgressRedraw(line) && line.trim()) {
    output = [...output, line].slice(-MAX_DETAIL_LINES);
  }

  if (!committed && COMMIT_CREATED.test(line)) {
    committed = true;
    percent = Math.max(percent, run.push ? 35 : 90);
    step = run.push ? "Connecting to remote…" : "Finishing…";
  }

  const stage = committed && run.push && PUSH_STAGES.find((item) => item.pattern.test(line));
  if (stage) {
    const done = Number(line.match(/(\d+)%/)?.[1] ?? 0) / 100;
    percent = Math.max(percent, Math.round(stage.from + (stage.to - stage.from) * done));
    step = stage.step;
  }

  return { ...run, percent, step, committed, output };
}

export function finishCommitRun(run: CommitRun, success: boolean, stopped: boolean): CommitRun {
  if (success) return { ...run, phase: "success", percent: 100, step: "Done" };
  return { ...run, phase: stopped ? "cancelled" : "failed" };
}

const KNOWN_PROBLEMS: [RegExp, string][] = [
  [
    /Please tell me who you are|unable to auto-detect email|empty ident/i,
    "Git does not know who you are. Set user.name and user.email, then try again.",
  ],
  [
    /terminal prompts disabled|could not read (Username|Password)|Authentication failed|Permission denied \(publickey|Host key verification failed/i,
    "Authentication with the remote failed. Run git push in a terminal to enter your credentials.",
  ],
  [
    /\[rejected\]|non-fast-forward|fetch first/i,
    "The remote has commits that you do not have yet. Pull the latest changes, then push again.",
  ],
  [
    /has no upstream branch/i,
    "This branch is not linked to a remote branch. Run git push -u origin <branch> once.",
  ],
  [
    /No configured push destination/i,
    "No remote repository is configured. Add one with git remote add origin <url>.",
  ],
  [
    /Could not resolve host|unable to access|Connection (timed out|refused)|Network is unreachable/i,
    "The remote server could not be reached. Check your network connection and try again.",
  ],
  [
    /does not appear to be a git repository|Repository not found/i,
    "The remote repository was not found. Check the remote URL and your access rights.",
  ],
  [
    /index\.lock/i,
    "The repository is locked. If no other Git command is running, a previous one was interrupted: delete the index.lock file shown below, then try again.",
  ],
  [/nothing to commit/i, "There are no changes to commit."],
  [/hook/i, "A Git hook rejected the operation. See the details below."],
];

/** What went wrong, in a sentence a person can act on. */
export function explainFailure(output: string[]): string {
  const text = output.join("\n");
  const known = KNOWN_PROBLEMS.find(([pattern]) => pattern.test(text));
  return known ? known[1] : "Git reported an error. See the details below.";
}
