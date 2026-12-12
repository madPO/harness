// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot, type CapturedPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { type ExperimentalTabRegistration, type PluginTimelineRendererProps } from "@get-bb/plugin-sdk/app";
import { rpcContract, type Outcome, type RunView } from "./contract";

const ok = <T,>(value: T): Outcome<T> => ({ schemaVersion: 1, status: "ok", value });
const initialRun: RunView = {
  schemaVersion: 1, threadId: "thread-1", runId: "run-1", generation: 1, state: "running",
  comparison: null, reportId: null, workerState: "active", failure: null,
  createdAt: 1, updatedAt: 2, finishedAt: null,
};
const rowProps: PluginTimelineRendererProps = {
  row: { id: "row-1", threadId: "thread-1", turnId: null, kind: "hand-review/selection", toolName: null, status: "completed", startedAt: 1, completedAt: 2 },
  thread: { id: "thread-1", providerId: "provider" },
  payload: { schemaVersion: 1, runId: "run-1", description: "Review main and the final working copy" },
  presentation: null, Original: () => null,
};

afterEach(cleanup);

type ThreadReviewAction = Extract<ExperimentalTabRegistration, { context: { kind: "thread" }; availability: "action" }>;
function reviewActions(app: CapturedPluginApp) {
  return {
    thread: app.tabs.find((tab): tab is ThreadReviewAction => tab.id === "start-review" && tab.context.kind === "thread" && tab.availability === "action")!,
    "new-thread": app.newThreadPanelActions.find((action) => action.id === "start-review")!,
  };
}


describe("review entry and persisted lifecycle", () => {
  it("moves Start Review exclusively into both native panel Actions lists", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const actions = reviewActions(app);
    expect(actions.thread).toMatchObject({ context: { kind: "thread" }, availability: "action", id: "start-review", title: "Start Review", icon: "FileText" });
    expect(actions["new-thread"]).toMatchObject({ id: "start-review", title: "Start Review", icon: "FileText" });
    expect(app.composerCustomizations.flatMap((item) => item.plusMenu ?? [])).toEqual([]);
    expect(app.threadActions.some((action) => action.id === "start-review")).toBe(false);
  });


  it("refreshes the saved run on valid realtime invalidation and reconnection", async () => {
    const app = await loadPluginApp(() => import("./app"));
    let run = initialRun;
    const getRun = vi.fn(async () => ok(run));
    const slot = renderSlot<PluginTimelineRendererProps, Pick<typeof rpcContract, "getRun">>(app.timelineRenderers[0]!, rowProps, {
      rpc: { getRun }, experimental_rpcContract: { getRun: rpcContract.getRun },
    });
    await screen.findByRole("heading", { name: "Analyzing changes" });
    const reads = getRun.mock.calls.length;
    await slot.behavior.emitRealtime("runs", { schemaVersion: 1, threadId: "other-thread", runId: "run-1" });
    await slot.behavior.emitRealtime("runs", { schemaVersion: 1, threadId: "thread-1", runId: "run-1", unexpected: true });
    expect(getRun.mock.calls.length).toBe(reads);
    run = { ...initialRun, state: "interrupted", workerState: "unknown", finishedAt: 3 };
    await slot.behavior.emitRealtime("runs", { schemaVersion: 1, threadId: "thread-1", runId: "run-1" });
    await screen.findByRole("heading", { name: "Review interrupted" });
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    run = { ...run, state: "failed", failure: { schemaVersion: 1, code: "analysis_failed", message: "Provider disconnected", retryable: true } };
    await slot.behavior.setRealtimeConnectionState("connected");
    await screen.findByText(/Provider disconnected/);
    expect(screen.getByRole("button", { name: "Rerun full analysis" })).toBeTruthy();
  });

  it("requires human cancellation and distinguishes a stopping worker from completion", async () => {
    const app = await loadPluginApp(() => import("./app"));
    let run = initialRun;
    const cancelReview = vi.fn(async () => {
      run = { ...run, state: "canceled", workerState: "stopping", finishedAt: 3 };
      return ok(run);
    });
    renderSlot<PluginTimelineRendererProps, Pick<typeof rpcContract, "getRun" | "cancelReview">>(app.timelineRenderers[0]!, rowProps, {
      rpc: { getRun: async () => ok(run), cancelReview },
    });
    await screen.findByRole("heading", { name: "Analyzing changes" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel review" }));
    expect(cancelReview).not.toHaveBeenCalled();
    expect(document.activeElement?.textContent).toBe("Keep review");
    fireEvent.click(screen.getByRole("button", { name: "Confirm cancellation" }));
    await screen.findByRole("heading", { name: "Review canceled" });
    expect(screen.getByText(/machine hasn't confirmed worker shutdown/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Analysis completed" })).toBeNull();
  });

  it("loads the tombstone even when a completed-deleted run has no comparison", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const getReport = vi.fn(async () => ok({ schemaVersion: 1 as const, state: "deleted" as const, reportId: "report-1", deletedAt: 5, description: "Review report deleted" }));
    renderSlot<PluginTimelineRendererProps, Pick<typeof rpcContract, "getRun" | "getReport">>(app.timelineRenderers[0]!, rowProps, {
      rpc: {
        getRun: async () => ok({ ...initialRun, state: "completed", workerState: "stopped", reportId: "report-1", comparison: null, finishedAt: 4 }),
        getReport,
      },
    });
    await screen.findByRole("heading", { name: "Report deleted" });
    expect(getReport).toHaveBeenCalledWith({ schemaVersion: 1, threadId: "thread-1", reportId: "report-1" });
    expect(screen.queryByRole("article", { name: "Manual review report" })).toBeNull();
  });

  it("renders the underlying failure diagnostic as alert text without interpreting markup", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const message = 'Review could not finish: [HOST_RPC_FAILED] Branch <main> unavailable; caused by: Connection reset';
    renderSlot<PluginTimelineRendererProps, Pick<typeof rpcContract, "getRun">>(app.timelineRenderers[0]!, rowProps, {
      rpc: { getRun: async () => ok({ ...initialRun, state: "failed", workerState: "stopped", finishedAt: 4,
        failure: { schemaVersion: 1, code: "analysis_failed", message, retryable: true } }) },
      experimental_rpcContract: { getRun: rpcContract.getRun },
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(message);
    expect(alert.querySelector("main")).toBeNull();
    expect(alert.textContent).not.toContain("Restore repository and provider access");
  });

  it("offers a full rerun after failure without clearing native Viewed marks", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const rerunReview = vi.fn(async () => ok({ schemaVersion: 1 as const, runId: "run-2", existing: false }));
    const slot = renderSlot<PluginTimelineRendererProps, Pick<typeof rpcContract, "getRun" | "rerunReview">>(app.timelineRenderers[0]!, rowProps, {
      rpc: {
        getRun: async () => ok({ ...initialRun, state: "failed", workerState: "stopped", finishedAt: 4, failure: { schemaVersion: 1, code: "missing_submission", message: "The agent didn't submit a report", retryable: true } }),
        rerunReview,
      },
    });
    const trigger = await screen.findByRole("button", { name: "Rerun full analysis" });
    trigger.focus();
    fireEvent.click(trigger);
    const confirmation = screen.getByRole("alertdialog", { name: "Rerun full analysis?" });
    expect(document.activeElement?.textContent).toBe("Keep review");
    fireEvent.keyDown(confirmation, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(rerunReview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm full rerun" }));
    await screen.findByText(/Full rerun prepared/);
    expect(rerunReview).toHaveBeenCalledWith({ schemaVersion: 1, threadId: "thread-1", priorRunId: "run-1" });
    expect(slot.inspection.rpcCalls.some((call) => /Viewed/.test(call.method))).toBe(false);
  });
});
