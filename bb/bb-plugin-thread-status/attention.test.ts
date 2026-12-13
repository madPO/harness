import { describe, expect, it } from "vitest";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { selectAttentionThreads } from "./attention";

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

function kinds(overrides: Partial<PluginSidebarThread>) {
  return selectAttentionThreads([thread(overrides)]).map((item) => item.kind);
}

describe("attention selection", () => {
  it.each([
    { hasPendingInteraction: true, status: "active", runtimeStatus: "active" },
    { hasPendingInteraction: true, status: "error", queuedWork: "failed" },
    { indicator: "waiting-for-input", status: "active", runtimeStatus: "error" },
  ] as const)("prioritizes questions and approvals over mixed work and failures: %j", (overrides) => {
    expect(kinds(overrides)).toEqual(["needs-you"]);
  });

  it.each([
    { status: "error" },
    { runtimeStatus: "error" },
    { indicator: "unread-error" },
    { queuedWork: "failed" },
    { indicator: "queued-failed" },
    { status: "active", runtimeStatus: "active", queuedWork: "failed" },
    { status: "active", runtimeStatus: "error", indicator: "runtime" },
    { ...success, status: "error" },
  ] as const)("keeps failures actionable, including during active work: %j", (overrides) => {
    expect(kinds(overrides)).toEqual(["error"]);
  });

  it("distinguishes failed sends from agent failures in guidance", () => {
    const [send] = selectAttentionThreads([thread({ queuedWork: "failed", status: "error" })]);
    const [agent] = selectAttentionThreads([thread({ status: "error" })]);
    expect(send?.title).toMatch(/message failed to send/i);
    expect(send?.title).toMatch(/retry/i);
    expect(agent?.title).toMatch(/agent.*error/i);
    expect(agent?.title).not.toMatch(/failed to send/i);
  });

  it("drops read success without claiming verified task completion", () => {
    const completed = thread(success);
    const [item] = selectAttentionThreads([completed]);
    expect(item?.kind).toBe("done");
    expect(item?.title).toMatch(/turn finished/i);
    expect(item?.title).toMatch(/completion hasn't been verified/i);
    expect(selectAttentionThreads([{ ...completed, isUnread: false, lastReadAt: 100 }])).toEqual([]);
  });

  it("retains a read error until the error state changes", () => {
    const failed = thread({ status: "error", isUnread: true });
    expect(selectAttentionThreads([{ ...failed, isUnread: false }]).map((item) => item.kind)).toEqual(["error"]);
    expect(selectAttentionThreads([{ ...failed, isUnread: false, status: "idle" }])).toEqual([]);
  });

  it.each(["workflows", "backgroundAgents", "backgroundCommands", "planMode"] as const)(
    "does not declare Done while %s activity remains",
    (activity) => {
      const value = thread(success);
      expect(kinds({ ...success, activity: { ...value.activity, [activity]: 1 } })).toEqual([]);
    },
  );

  it.each([
    "runtime", "working-draft", "plan-mode", "background-agent", "background-command", "workflow",
  ] as const)("does not declare Done for a %s indicator", (indicator) => {
    expect(kinds({ ...success, indicator })).toEqual([]);
  });

  it("does not declare Done for pending unsent work", () => {
    expect(kinds({ ...success, queuedWork: "waiting" })).toEqual([]);
    expect(kinds({ ...success, indicator: "queued-waiting" })).toEqual([]);
  });

  it.each([
    {},
    { isUnread: true },
    { indicator: "draft" },
    { queuedWork: "waiting" },
    { status: "starting" },
    { status: "active" },
    { status: "stopping" },
    { runtimeStatus: "waiting-for-host" },
    { runtimeStatus: "provisioning" },
    { ...success, status: "active" },
    { ...success, runtimeStatus: "starting" },
    { ...success, runtimeStatus: "stopping" },
    { ...success, runtimeStatus: "waiting-for-host" },
    { ...success, runtimeStatus: "provisioning" },
  ] as const)("excludes non-attention states: %j", (overrides) => {
    expect(kinds(overrides)).toEqual([]);
  });

  it.each(["status", "runtimeStatus", "indicator", "queuedWork"] as const)(
    "does not infer Done from an unknown %s value",
    (field) => {
      const unknown = { ...thread(success), [field]: "future-provider-state" } as PluginSidebarThread;
      expect(selectAttentionThreads([unknown])).toEqual([]);
    },
  );

  it.each([
    { hasPendingInteraction: true },
    { status: "error" },
    success,
  ] as const)("excludes hidden and archived threads regardless of attention: %j", (overrides) => {
    expect(kinds({ ...overrides, isHidden: true })).toEqual([]);
    expect(kinds({ ...overrides, isArchived: true })).toEqual([]);
  });

  it("orders groups by urgency, then newest attention across projects and child threads", () => {
    const values = [
      thread({ id: "done-old", ...success, latestAttentionAt: 10, updatedAt: 9999 }),
      thread({ id: "error-old", status: "error", latestAttentionAt: 20 }),
      thread({ id: "needs-old", hasPendingInteraction: true, latestAttentionAt: 1 }),
      thread({ id: "done-child", ...success, parentThreadId: "parent", projectId: "project-2",
        latestAttentionAt: 0, experimental_statusChangedAt: 40 }),
      thread({ id: "error-new", status: "error", latestAttentionAt: 30 }),
      thread({ id: "needs-new", hasPendingInteraction: true, experimental_statusChangedAt: 2 }),
    ];
    expect(selectAttentionThreads(values).map((item) => item.thread.id)).toEqual([
      "needs-new", "needs-old", "error-new", "error-old", "done-child", "done-old",
    ]);
  });

  it("uses the later attention timestamp rather than blindly preferring status changes", () => {
    const values = [
      thread({ id: "status-newer", ...success, latestAttentionAt: 5, experimental_statusChangedAt: 20 }),
      thread({ id: "attention-newer", ...success, latestAttentionAt: 30, experimental_statusChangedAt: 1 }),
    ];
    expect(selectAttentionThreads(values).map((item) => item.thread.id)).toEqual(["attention-newer", "status-newer"]);
  });

  it("breaks timestamp ties deterministically by id, independent of input order", () => {
    const first = thread({ id: "a", ...success, latestAttentionAt: 10 });
    const second = thread({ id: "b", ...success, experimental_statusChangedAt: 10 });
    expect(selectAttentionThreads([second, first]).map((item) => item.thread.id)).toEqual(["a", "b"]);
    expect(selectAttentionThreads([first, second]).map((item) => item.thread.id)).toEqual(["a", "b"]);
  });

  it("does not mutate the input array or its thread objects", () => {
    const first = thread({ id: "b", ...success, latestAttentionAt: 1 });
    const second = thread({ id: "a", hasPendingInteraction: true });
    Object.freeze(first.activity);
    Object.freeze(second.activity);
    Object.freeze(first);
    Object.freeze(second);
    const values = Object.freeze([first, second]);
    const before = JSON.stringify(values);
    const items = selectAttentionThreads(values);
    expect(items.map((item) => item.thread.id)).toEqual(["a", "b"]);
    expect(items[0]?.thread).toBe(second);
    expect(items[1]?.thread).toBe(first);
    expect(values).toEqual([first, second]);
    expect(JSON.stringify(values)).toBe(before);
  });
});
