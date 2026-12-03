import { useEffect, useRef, useState } from "react";
import type { TerminalTab } from "../types";
import { Icon } from "./Icon";

interface TabBarProps {
  tabs: TerminalTab[];
  activeTabId: string;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onRename: (tabId: string, title: string) => void;
  onNew: () => void;
}

/** Small state mark in front of a tab's title. */
function TabState({ tab }: { tab: TerminalTab }) {
  switch (tab.runStatus.state) {
    case "running":
      return (
        <span className="eq tab-eq" aria-label="Running">
          <i />
          <i />
          <i />
        </span>
      );
    case "finished":
      return (
        <span
          className={`tab-dot ${tab.runStatus.success ? "is-success" : "is-failed"}`}
          aria-label={tab.runStatus.success ? "Done" : "Failed"}
        />
      );
    case "stopped":
      return <span className="tab-dot is-stopped" aria-label="Stopped" />;
    default:
      return null;
  }
}

/**
 * Terminal tab strip. Double-click a tab (or F2) to rename it, middle-click to close.
 * Ctrl+T / Ctrl+W / Ctrl+Tab are handled in App.
 */
export function TabBar({ tabs, activeTabId, onSelect, onClose, onRename, onNew }: TabBarProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (editingId) inputRef.current?.select();
  }, [editingId]);

  // Keep the active tab in view when there are more tabs than fit.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId, tabs.length]);

  function startEditing(tab: TerminalTab) {
    setEditingId(tab.id);
    setDraftTitle(tab.title);
  }

  function commitEditing() {
    if (editingId) onRename(editingId, draftTitle);
    setEditingId(null);
  }

  return (
    <div className="tabbar">
      <div className="tabbar-scroll" role="tablist" aria-label="Terminal tabs">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const isEditing = tab.id === editingId;
          return (
            <div
              key={tab.id}
              ref={isActive ? activeRef : undefined}
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              className={`tab${isActive ? " is-active" : ""}`}
              title={isEditing ? undefined : `${tab.title} — double-click to rename`}
              onClick={() => onSelect(tab.id)}
              onDoubleClick={() => startEditing(tab)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(tab.id);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "F2") startEditing(tab);
              }}
            >
              <TabState tab={tab} />
              {isEditing ? (
                <input
                  ref={inputRef}
                  className="tab-rename"
                  value={draftTitle}
                  onChange={(e) => setDraftTitle(e.target.value)}
                  onBlur={commitEditing}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter") commitEditing();
                    if (e.key === "Escape") setEditingId(null);
                  }}
                  maxLength={40}
                  spellCheck={false}
                  aria-label="Tab name"
                />
              ) : (
                <span className="tab-title">{tab.title}</span>
              )}
              <button
                type="button"
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.id);
                }}
                tabIndex={-1}
                title={tab.runStatus.state === "running" ? "Stop and close tab" : "Close tab"}
                aria-label={`Close ${tab.title}`}
              >
                <Icon name="clear" size={12} />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="btn btn-flat btn-icon tab-new"
        onClick={onNew}
        title="New tab (Ctrl+T)"
        aria-label="New tab"
      >
        <Icon name="plus" />
      </button>
    </div>
  );
}
