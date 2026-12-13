// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import type { ExperimentalSidebarHeaderProps, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { AttentionHeader, AttentionSidebar, AttentionNavigation } from "./app";
import type { rpcContract } from "./server";

function thread(overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id: "thread-1", projectId: "project-1", title: "Example", titleFallback: null,
    displayTitle: "Example", parentThreadId: null, lifecycleOwnerThreadId: null,
    parentNotifications: "auto", sourceThreadId: null, sectionId: null,
    originKind: null, originPluginId: null, providerId: "agent", status: "idle",
    runtimeStatus: "idle", queuedWork: "none", hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none", indicatorLabel: null, isUnread: false, isPinned: false,
    pinnedAt: null, pinSortKey: null, isArchived: false, archivedAt: null,
    href: "/projects/project-1/threads/thread-1", isHidden: false, environment: null,
    experimental_workEnvironmentIds: [], host: null, createdAt: 0, updatedAt: 0,
    lastReadAt: null, latestAttentionAt: 0, experimental_statusChangedAt: 0,
    ...overrides,
  };
}
const success = { indicator: "unread-success", isUnread: true } as const;
const headerProps = { width: 240, controlSize: 32, isCompactViewport: false };
function sidebarProps() {
  return { activeThreadId: "thread-1", activeProjectId: "project-1", isCompactViewport: true, onNavigate: vi.fn(), experimental_scrollElement: document.createElement("div") };
}
function modeRpc(initial = false) {
  let active = initial;
  return {
    getSidebarMode: vi.fn(() => ({ active })),
    setSidebarMode: vi.fn((input: { active: boolean }) => { active = input.active; return { active }; }),
  };
}
afterEach(cleanup);

async function sidebar(threads: PluginSidebarThread[] = [], status: "ready" | "error" | "loading" = "ready", props = sidebarProps()) {
  const app = await loadPluginApp(() => import("./app"));
  const view = renderSlot(app.threadLists[0]!, props, {
    sidebarThreads: { threads, status, projects: [{ id: "project-1", name: "Harness", isPersonal: false, href: "/projects/project-1", settingsHref: "/projects/project-1/settings" }] },
  });
  return { view, props };
}

describe("attention sidebar", () => {
  it("replaces only the selected thread list and delegates the native Rail", async () => {
    const app = await loadPluginApp(() => import("./app"));
    expect(app.threadRowMetadata).toEqual([]);
    expect(app.navPanels).toEqual([]);
    expect(app.contentScripts).toEqual([]);
    expect(app.threadLists).toHaveLength(1);
    expect(app.threadLists[0]).toMatchObject({ id: "attention", component: AttentionSidebar });
    expect(app.experimentalSidebarNavigations[0]).toMatchObject({ placement: "rail", headerComponent: AttentionHeader });
    renderSlot({ component: AttentionNavigation }, { placement: "rail", isCompactViewport: false, experimental_Original: () => <nav aria-label="Native Rail">Native destinations</nav> });
    expect(screen.getByRole("navigation", { name: "Native Rail" })).toBeTruthy();
  });

  it("uses public SDK boundaries", async () => {
    const result = await experimental_scanPublicSdkOnly(import.meta.dirname, { allow: [/^react$/, /^@testing-library\/react$/, /^vitest\/config$/] });
    expect(result.violations).toEqual([]);
    expect(result.privateDependencies).toEqual([]);
  });

  it("groups actionable cards without ordinary or internal threads", async () => {
    await sidebar([
      thread({ id: "done", displayTitle: "Completed turn", ...success }),
      thread({ id: "error", displayTitle: "Failed turn", status: "error" }),
      thread({ id: "question", displayTitle: "Approval needed", hasPendingInteraction: true }),
      thread({ id: "idle", displayTitle: "Quiet thread" }),
      thread({ id: "active", displayTitle: "Busy thread", status: "active", runtimeStatus: "active" }),
      thread({ id: "queued", displayTitle: "Queued thread", queuedWork: "waiting" }),
      thread({ id: "hidden", displayTitle: "Internal thread", isHidden: true, ...success }),
      thread({ id: "archived", displayTitle: "Archived thread", isArchived: true, status: "error" }),
    ]);
    expect(screen.getAllByRole("heading", { level: 2 }).map((node) => node.textContent)).toEqual(["Needs you1", "Errors1", "Done1"]);
    expect(screen.getAllByRole("link").map((node) => node.textContent)).toEqual([
      "HHarnessNeeds youApproval needed", "HHarnessErrorFailed turn", "HHarnessDoneCompleted turn",
    ]);
    expect(screen.getByText(/not verified task completion/)).toBeTruthy();
  });

  it("shows project, task, and branch with active-row and shortcut semantics", async () => {
    const app = await loadPluginApp(() => import("./app"));
    renderSlot(app.threadLists[0]!, sidebarProps(), {
      sidebarThreads: {
        threads: [thread({ projectId: "other-project", hasPendingInteraction: true,
          environment: { id: "env", name: "Checkout", branchName: "feature/attention", path: null, isWorktree: true, providerId: null, workspaceDisplayKind: null } })],
        projects: [{ id: "other-project", name: "Other project", isPersonal: false, href: "/projects/other-project", settingsHref: "/projects/other-project/settings" }],
      },
    });
    const link = screen.getByRole("link");
    const row = within(link);
    expect(row.getByText("Other project")).toBeTruthy();
    expect(row.getByText("feature/attention")).toBeTruthy();
    expect(row.getByText("Example")).toBeTruthy();
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(link.getAttribute("data-sidebar-thread-id")).toBe("thread-1");
    expect(link.hasAttribute("data-sidebar-thread-shortcut-target")).toBe(true);
  });

  it("opens native navigation, closes the drawer, and preserves modified anchors", async () => {
    const { view, props } = await sidebar([thread({ hasPendingInteraction: true })]);
    const link = screen.getByRole("link", { name: /Example/ });
    expect(link.getAttribute("href")).toBe(thread().href);
    for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) fireEvent.click(link, modifiers);
    expect(view.inspection.navigateCalls).toEqual([]);
    expect(props.onNavigate).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(view.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thread-1", options: undefined }]);
    expect(props.onNavigate).toHaveBeenCalledOnce();
    expect(view.inspection.rpcCalls).toEqual([]);
  });

  it("removes a read Done card from a mounted roster", async () => {
    const value = thread(success);
    const { view, props } = await sidebar([value]);
    expect(screen.getByRole("link", { name: /Example/ })).toBeTruthy();
    value.isUnread = false;
    view.lifecycle.rerender(<AttentionSidebar {...props} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Nothing needs your attention")).toBeTruthy();
    value.hasPendingInteraction = true;
    view.lifecycle.rerender(<AttentionSidebar {...props} />);
    expect(within(screen.getByRole("link")).getByText("Needs you")).toBeTruthy();
  });

  it("collapses and expands a group without navigating", async () => {
    const { view } = await sidebar([thread({ hasPendingInteraction: true })]);
    const toggle = screen.getByRole("button", { name: "Needs you 1" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole("link", { name: /Example/ })).toBeTruthy();
    expect(view.inspection.navigateCalls).toEqual([]);
  });

  it("offers every eligible card beyond the initial render boundary", async () => {
    await sidebar(Array.from({ length: 41 }, (_, index) => thread({ id: `thread-${index}`, displayTitle: `Task ${index}`, hasPendingInteraction: true })));
    expect(screen.getAllByRole("link")).toHaveLength(40);
    fireEvent.click(screen.getByRole("button", { name: "Show 1 more · 1 remaining" }));
    expect(screen.getAllByRole("link")).toHaveLength(41);
  });

  it.each([["ready", "Nothing needs your attention"], ["loading", "Loading threads…"], ["error", "Couldn't load your threads"]] as const)("shows the %s state honestly", async (status, message) => {
    await sidebar([], status);
    expect(screen.getByText(message)).toBeTruthy();
  });
});

describe("sidebar mode header", () => {
  it("toggles persisted mode twice without navigating or replacing the native normal list", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const rpc = modeRpc();
    const view = renderSlot<ExperimentalSidebarHeaderProps, typeof rpcContract>({ component: AttentionHeader }, headerProps, { rpc, sidebarThreads: { threads: [thread(success)] } });
    const toggle = await screen.findByRole("button", { name: "Show attention threads, 1 threads requiring attention" });
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
    expect(toggle.getAttribute("aria-label")).toBe("Show all threads, 1 threads requiring attention");
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("false"));
    expect(rpc.setSidebarMode.mock.calls).toEqual([[{ active: true }], [{ active: false }]]);
    expect(view.inspection.navigateCalls).toEqual([]);
    // The only custom list is attention. The server restores the host provider, not a second local list.
    expect(app.threadLists.map((list) => list.id)).toEqual(["attention"]);
    const newThread = screen.getByRole("button", { name: "New thread" });
    fireEvent.click(newThread);
    fireEvent.click(newThread, { ctrlKey: true });
    fireEvent.click(newThread, { metaKey: true });
    expect(view.inspection.sidebarNavigationCalls).toEqual([
      { method: "activate", itemId: "__bb__/new-thread", target: "current" },
      { method: "activate", itemId: "__bb__/new-thread", target: "tab" },
      { method: "activate", itemId: "__bb__/new-thread", target: "tab" },
    ]);
  });

  it("keeps persisted mode on a failed switch and exposes a useful error", async () => {
    await loadPluginApp(() => import("./app"));
    const rpc = { ...modeRpc(), setSidebarMode: vi.fn(async () => { throw new Error("offline"); }) };
    const view = renderSlot<ExperimentalSidebarHeaderProps, typeof rpcContract>({ component: AttentionHeader }, headerProps, { rpc });
    const toggle = screen.getByRole("button", { name: /Show attention threads/ });
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(view.inspection.experimental_errorToasts).toEqual([
      { error: expect.anything(), fallbackMessage: expect.stringContaining("Couldn't switch sidebar threads") },
    ]));
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("title")).toContain("Couldn't switch sidebar threads");
    expect(toggle.getAttribute("aria-label")).toContain("Couldn't switch sidebar threads");
    expect(within(toggle).getByText("!")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(view.inspection.navigateCalls).toEqual([]);
  });

  it("reconciles realtime changes and missed signals after reconnection", async () => {
    await loadPluginApp(() => import("./app"));
    const rpc = modeRpc();
    const view = renderSlot<ExperimentalSidebarHeaderProps, typeof rpcContract>({ component: AttentionHeader }, headerProps, { rpc, realtimeConnectionState: "connected" });
    const toggle = screen.getByRole("button", { name: /Show attention threads/ });
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    rpc.getSidebarMode.mockReturnValue({ active: true });
    await view.behavior.emitRealtime("sidebar-mode", { active: true });
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
    await view.behavior.setRealtimeConnectionState("reconnecting");
    rpc.getSidebarMode.mockReturnValue({ active: false });
    await view.behavior.setRealtimeConnectionState("connected");
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("false"));
    expect(view.inspection.navigateCalls).toEqual([]);
  });

  it("lets the existing compact toggle retry an unavailable mode without navigating", async () => {
    await loadPluginApp(() => import("./app"));
    const getSidebarMode = vi.fn(async () => ({ active: false })).mockRejectedValueOnce(new Error("offline"));
    const setSidebarMode = vi.fn((input: { active: boolean }) => ({ active: input.active }));
    const view = renderSlot<ExperimentalSidebarHeaderProps, typeof rpcContract>({ component: AttentionHeader }, { ...headerProps, width: 96, isCompactViewport: true }, { rpc: { getSidebarMode, setSidebarMode } });
    const toggle = screen.getByRole("button", { name: /Show attention threads/ });
    expect(toggle.hasAttribute("disabled")).toBe(true);
    await waitFor(() => expect(view.inspection.experimental_errorToasts).toEqual([
      { error: expect.anything(), fallbackMessage: expect.stringContaining("Couldn't read sidebar mode") },
    ]));
    expect(screen.getByRole("button", { name: /Retry sidebar mode/ })).toBe(toggle);
    expect(toggle.hasAttribute("disabled")).toBe(false);
    expect(toggle.getAttribute("title")).toContain("Couldn't read sidebar mode");
    expect(toggle.style.height).toBe("48px");
    expect(toggle.style.width).toBe("48px");
    expect(screen.getAllByRole("button")).toHaveLength(2);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-label")).toBe("Show attention threads, 0 threads requiring attention"));
    expect(toggle.hasAttribute("disabled")).toBe(false);
    expect(getSidebarMode).toHaveBeenCalledTimes(2);
    expect(setSidebarMode).not.toHaveBeenCalled();
    expect(view.inspection.navigateCalls).toEqual([]);
  });

  it.each(["loading", "error"] as const)("does not present an unknown %s count as zero", async (status) => {
    await loadPluginApp(() => import("./app"));
    renderSlot<ExperimentalSidebarHeaderProps, typeof rpcContract>({ component: AttentionHeader }, { ...headerProps, width: 96, isCompactViewport: true }, { rpc: modeRpc(), sidebarThreads: { status } });
    expect(screen.getByRole("button", { name: /Show attention threads, (loading threads|threads unavailable)/ })).toBeTruthy();
    expect(screen.queryByText("0")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: /Show attention threads/ }).hasAttribute("disabled")).toBe(false));
  });

  it("preserves compact48 targets and desktop New thread flex allocation", async () => {
    await loadPluginApp(() => import("./app"));
    const props = { width: 178, controlSize: 36, isCompactViewport: true };
    const view = renderSlot<ExperimentalSidebarHeaderProps, typeof rpcContract>({ component: AttentionHeader }, props, { rpc: modeRpc() });
    const newThread = screen.getByRole("button", { name: "New thread" });
    const attention = screen.getByRole("button", { name: /Show attention threads/ });
    expect(newThread.style.width).toBe("48px");
    expect(newThread.style.height).toBe("48px");
    expect(attention.style.minWidth).toBe("48px");
    expect(attention.style.height).toBe("48px");
    view.lifecycle.rerender(<AttentionHeader {...props} controlSize={24} isCompactViewport={false} />);
    expect(newThread.style.height).toBe("24px");
    expect(newThread.style.width).toBe("");
    expect(newThread.classList.contains("flex-1")).toBe(true);
    expect(newThread.classList.contains("whitespace-nowrap")).toBe(true);
    expect(within(newThread).getByText("New thread").classList.contains("truncate")).toBe(true);
    expect(attention.style.width).toBe("48px");
    await waitFor(() => expect(attention.hasAttribute("disabled")).toBe(false));
  });
});
