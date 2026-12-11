import { useEffect, useRef, useState } from "react";
import { explainFailure, type CommitRun } from "../commitProgress";

/** Long enough to see the bar reach 100% before the result replaces it. */
const FILL_MS = 550;

interface CommitProgressProps {
  run: CommitRun;
  onStop: () => void;
  /** Hides the popup; a running commit carries on. */
  onClose: () => void;
}

function resultText(run: CommitRun): { title: string; body: string } {
  if (run.phase === "success") {
    return run.push
      ? {
          title: "Push successful",
          body: "Your changes have been committed and pushed to the remote repository.",
        }
      : { title: "Commit successful", body: "Your changes have been committed successfully." };
  }
  const pushOnly = run.push && run.committed;
  const saved = pushOnly ? "Your commit was saved locally but has not been pushed. " : "";
  if (run.phase === "cancelled") {
    return { title: "Operation cancelled", body: saved || "No commit was created." };
  }
  return {
    title: pushOnly ? "Push failed" : "Commit failed",
    body: saved + explainFailure(run.output),
  };
}

export function CommitProgress({ run, onStop, onClose }: CommitProgressProps) {
  const running = run.phase === "running";
  const success = run.phase === "success";
  const [showResult, setShowResult] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (running) {
      setShowResult(false);
      return;
    }
    const id = window.setTimeout(() => setShowResult(true), success ? FILL_MS : 0);
    return () => window.clearTimeout(id);
  }, [running, success]);

  useEffect(() => {
    if (showResult) closeRef.current?.focus();
  }, [showResult]);

  if (!showResult) {
    return (
      <div className="dialog-body progress-view">
        <h2 id="commit-title">{run.push ? "Committing and pushing" : "Committing changes"}</h2>
        <div
          className="progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={run.percent}
          aria-label={run.step}
        >
          <div className="progress-fill" style={{ transform: `scaleX(${run.percent / 100})` }} />
        </div>
        <div className="progress-info">
          <span className="dim">{run.step}</span>
          <span className="progress-percent">{run.percent}%</span>
        </div>
        <footer className="dialog-actions">
          <button type="button" className="btn" onClick={onStop} disabled={!running}>
            Stop
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Run in background
          </button>
        </footer>
      </div>
    );
  }

  const { title, body } = resultText(run);

  return (
    <div className="dialog-body result-view" role={success ? "status" : "alert"}>
      <svg className={`result-icon ${success ? "is-success" : "is-failed"}`} viewBox="0 0 52 52">
        <circle cx="26" cy="26" r="23" pathLength="1" />
        {success ? (
          <path d="m15 27 8 8 15-17" pathLength="1" />
        ) : (
          <path d="m18 18 16 16M34 18 18 34" pathLength="1" />
        )}
      </svg>
      <h2 id="commit-title">{title}</h2>
      <p className="result-body">{body}</p>
      {run.phase === "failed" && run.output.length > 0 && (
        <pre className="result-details mono selectable scroll">{run.output.join("\n")}</pre>
      )}
      <button ref={closeRef} type="button" className="btn btn-pill btn-suggested" onClick={onClose}>
        {success ? "Done" : "Close"}
      </button>
    </div>
  );
}
