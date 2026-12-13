import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_showErrorToast,
  experimental_ProviderIcon as ProviderIcon,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_useSidebarNavigation,
  experimental_useSidebarThreadSplit,
  experimental_useSidebarThreads,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalSidebarHeaderProps,
  type ExperimentalSidebarNavigationProps,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { selectAttentionThreads, type AttentionItem } from "./attention";
import type { rpcContract } from "./server";
import "./app.css";

const groups = [
  { kind: "needs-you", title: "Needs you" },
  { kind: "error", title: "Errors" },
  { kind: "done", title: "Done" },
] as const;
const interactive = "rounded-md hover:bg-muted active:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

function AttentionRow({ item, projectName, active, onNavigate }: {
  item: AttentionItem; projectName: string; active: boolean; onNavigate: () => void;
}) {
  const { thread } = item;
  const navigate = useBbNavigate();
  const { splitProps } = experimental_useSidebarThreadSplit(thread.id);
  const title = thread.displayTitle || thread.title || thread.titleFallback || "Untitled thread";
  return (
    <ThreadActionsContextMenu thread={thread}>
      <a {...splitProps} href={thread.href} className="attention-card" aria-current={active ? "page" : undefined}
        data-sidebar-thread-shortcut-target="" data-sidebar-thread-id={thread.id}
        onClick={(event) => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          navigate.toThread(thread.id);
          onNavigate();
        }}>
        <span className="attention-card-top">
          <span className="attention-project"><span className="attention-project-initial" aria-hidden="true">{projectName.slice(0, 1).toUpperCase()}</span><span className="attention-truncate">{projectName}</span></span>
          <span className={`attention-badge attention-tone-${item.kind}`} title={item.title}>
            <Icon name={item.icon} className="attention-small-icon" aria-hidden="true" />{item.label}
          </span>
        </span>
        <span className="attention-task"><ProviderIcon providerKind="agent" provider={{ id: thread.providerId ?? "" }} fallback="Bot" className="attention-provider" aria-hidden="true" /><span className="attention-truncate">{title}</span></span>
        {thread.environment?.branchName && <span className="attention-branch"><Icon name="GitBranch" className="attention-small-icon" aria-hidden="true" /><span className="attention-truncate">{thread.environment.branchName}</span></span>}
      </a>
    </ThreadActionsContextMenu>
  );
}

function AttentionGroup({ kind, title, items, projectNames, props }: {
  kind: AttentionItem["kind"]; title: string; items: AttentionItem[]; projectNames: Map<string, string>; props: PluginThreadListProps;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [limit, setLimit] = useState(40);
  // Explicit paging bounds the initial render without excluding any eligible thread.
  const visible = items.slice(0, limit);
  return (
    <section className="attention-group" aria-label={title}>
      <h2 className="attention-group-heading"><button type="button" className={`attention-group-toggle attention-tone-${kind}`} aria-expanded={!collapsed} aria-controls={`attention-group-${kind}`} onClick={() => setCollapsed(!collapsed)}>
        {title}<span className="attention-count">{items.length}</span><Icon name={collapsed ? "ChevronRight" : "ChevronDown"} className="attention-small-icon" aria-hidden="true" />
      </button></h2>
      {!collapsed && <div id={`attention-group-${kind}`}>
        <ul className="attention-cards">{visible.map((item) => <li key={item.thread.id}><AttentionRow item={item} projectName={projectNames.get(item.thread.projectId ?? "") ?? "No project"} active={item.thread.id === props.activeThreadId} onNavigate={props.onNavigate} /></li>)}</ul>
        {items.length > limit && <button type="button" className="attention-more" onClick={() => setLimit(limit + 40)}>Show {Math.min(40, items.length - limit)} more · {items.length - limit} remaining</button>}
      </div>}
    </section>
  );
}

export function AttentionSidebar(props: PluginThreadListProps) {
  const { status, threads, projects } = experimental_useSidebarThreads();
  const items = selectAttentionThreads(threads);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  return (
    <div className="attention-sidebar" aria-label="Attention threads" data-compact={props.isCompactViewport || undefined}>
      {status === "error" ? <div role="alert" className="attention-message"><strong>Couldn't load your threads</strong><p>Check your BB connection. Threads will refresh when reconnected.</p></div>
        : status === "loading" ? <p role="status" className="attention-message">Loading threads…</p>
        : items.length === 0 ? <div role="status" className="attention-message"><strong>Nothing needs your attention</strong><p>Questions, failures, and unread completed turns appear here.</p></div>
        : groups.map((group) => {
          const rows = items.filter((item) => item.kind === group.kind);
          return rows.length > 0 && <AttentionGroup key={group.kind} {...group} items={rows} projectNames={projectNames} props={props} />;
        })}
      {status === "ready" && items.some((item) => item.kind === "done") && <p className="attention-footnote">Done means a turn ended, not verified task completion.</p>}
    </div>
  );
}

function useSidebarMode() {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [active, setActive] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(true);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    setBusy(true);
    try {
      const mode = await rpc.call("getSidebarMode", {});
      if (mounted.current && request === generation.current) { setActive(mode.active); setError(null); }
    } catch (error) {
      if (mounted.current && request === generation.current) {
        const message = "Couldn't read sidebar mode. Click the attention button to retry.";
        setError(message);
        experimental_showErrorToast({ error, fallbackMessage: message });
      }
    } finally {
      if (mounted.current && request === generation.current) setBusy(false);
    }
  }, [rpc]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; generation.current++; };
  }, [refresh, connection]);
  useRealtime("sidebar-mode", () => { void refresh(); });
  const toggle = async () => {
    if (busy || changing || active === null) return;
    ++generation.current;
    setChanging(true);
    setError(null);
    try {
      const mode = await rpc.call("setSidebarMode", { active: !active });
      if (mounted.current) {
        setActive(mode.active);
        await refresh();
      }
    } catch (error) {
      if (mounted.current) {
        const message = "Couldn't switch sidebar threads. Click the attention button to try again.";
        setError(message);
        experimental_showErrorToast({ error, fallbackMessage: message });
      }
    } finally {
      if (mounted.current) setChanging(false);
    }
  };
  return { active, busy: busy || changing, error, toggle, refresh };
}

export function AttentionNavigation({ experimental_Original: Original }: ExperimentalSidebarNavigationProps) {
  return <Original />;
}

export function AttentionHeader({ width, controlSize, isCompactViewport }: ExperimentalSidebarHeaderProps) {
  const { status, threads } = experimental_useSidebarThreads();
  const { actions } = experimental_useSidebarNavigation();
  const mode = useSidebarMode();
  const count = status === "ready" ? selectAttentionThreads(threads).length : null;
  const countLabel = count === null ? (status === "error" ? "threads unavailable" : "loading threads") : `${count} threads requiring attention`;
  const label = mode.active === null && mode.error ? "Retry sidebar mode" : mode.active ? "Show all threads" : "Show attention threads";
  const accessibleLabel = `${label}, ${countLabel}${mode.error ? `. ${mode.error}` : ""}`;
  const targetSize = isCompactViewport ? Math.max(48, controlSize) : controlSize;
  const expanded = width >= targetSize * 6;
  const size = Math.min(targetSize, Math.max(0, width / 2));
  const attentionSize = Math.min(isCompactViewport ? targetSize : targetSize * 2, Math.max(0, width - size));
  return (
    <div className="attention-header" style={{ width }}>
      <div className="flex min-w-0 items-center" style={{ width, height: targetSize }}>
        <button type="button" aria-label="New thread" title="New thread"
          className={`inline-flex min-w-0 items-center justify-center gap-1 whitespace-nowrap text-xs ${expanded ? "flex-1 px-2" : "shrink-0"} ${interactive}`}
          style={{ width: expanded ? undefined : size, height: targetSize }}
          onClick={(event) => actions.activate("__bb__/new-thread", { target: event.metaKey || event.ctrlKey ? "tab" : "current" })}>
          <Icon name="Plus" className="size-[var(--bb-sidebar-control-icon-size)] shrink-0" aria-hidden="true" />
          {expanded && <span className="truncate">New thread</span>}
        </button>
        <button type="button" aria-label={accessibleLabel} title={accessibleLabel}
          aria-pressed={mode.active ?? false} disabled={mode.busy} aria-busy={mode.busy}
          className={`inline-flex min-w-0 shrink-0 items-center justify-center gap-1 px-1 text-xs disabled:opacity-50 ${interactive} ${mode.active ? "bg-muted font-semibold" : ""}`}
          style={{ width: attentionSize, minWidth: Math.min(targetSize, attentionSize), height: targetSize }} onClick={() => { void (mode.active === null ? mode.refresh() : mode.toggle()); }}>
          {width >= targetSize * 3 && <Icon name="MessageQuestion" className="size-[var(--bb-sidebar-control-icon-size)] shrink-0" aria-hidden="true" />}
          <span className="truncate tabular-nums">{mode.error ? "!" : count ?? (status === "error" ? "!" : "…")}</span>
        </button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadList({ id: "attention", title: "Attention threads", component: AttentionSidebar });
  app.slots.experimental_sidebarNavigation({ id: "attention-navigation", title: "Attention navigation", placement: "rail", component: AttentionNavigation, headerComponent: AttentionHeader });
});
