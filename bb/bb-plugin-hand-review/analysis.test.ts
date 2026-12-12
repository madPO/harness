import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createAnalysisAdapter, buildReviewInstructions, buildReviewSpawnArgs } from "./analysis";
import { DEFAULT_COLLECTION_POLICY, DEFAULT_DISCLOSURE, type AnalysisPreparation,
  type ConsentBinding, type ReviewReport } from "./contract";

type Head = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["experimental_headState"]>>;
type Effective = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["defaultExecutionOptions"]>>;
const head: Head = { activePromptMode: null, contextWindowUsage: null, extensionStates: {},
  modelFallback: null, pendingTodos: null, providerCommands: null, sessionOptions: null };
const effective: NonNullable<Effective> = { model: "model", permissionMode: "auto", reasoningLevel: "high",
  serviceTier: "default", source: "client/turn/start" };
const preparation: AnalysisPreparation = { schemaVersion: 1, runId: "run", threadId: "invoker", generation: 1,
  projectId: "project", environmentId: "environment", hostId: "host", repositoryRoot: "/repo/nested",
  execution: { schemaVersion: 1, providerId: "provider", model: "model", permissionMode: "auto",
    reasoningLevel: "high", serviceTier: "default", sessionOptions: {} } };
const binding: ConsentBinding = { schemaVersion: 1, runId: "run", threadId: "invoker", generation: 1,
  environmentId: "environment", hostId: "host", repositoryId: "repo", execution: preparation.execution,
  comparison: { schemaVersion: 1, repositoryRoot: "/repo/nested", selectedRef: "refs/heads/main",
    targetCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "a".repeat(40) },
  collectionPolicy: DEFAULT_COLLECTION_POLICY, disclosure: DEFAULT_DISCLOSURE };
function fixture(options: { head?: Head; effective?: Effective; providerId?: string; environmentId?: string | null } = {}) {
  const host = createFakePluginHost({ pluginId: "hand-review", agentSkillIds: ["hand-review"], sdk: {
    threads: {
      get: async () => makeThreadResponse({ id: "worker", providerId: options.providerId ?? "provider",
        projectId: "project", environmentId: options.environmentId === undefined ? "environment" : options.environmentId }),
      defaultExecutionOptions: async () => options.effective === undefined ? effective : options.effective,
      experimental_headState: async () => options.head ?? head,
      spawn: async () => makeThreadResponse({ id: "worker" }),
      archive: async () => ({ ok: true, archivedThreadIds: ["worker"] }),
      stop: async () => ({ ok: true, progress: "complete", status: "idle" }),
    },
  } });
  return { ...host, adapter: createAnalysisAdapter(host.bb) };
}
const signal = new AbortController().signal;

describe("ordinary review preparation", () => {
  it("reuses exact execution and environment without source or transcript forks", () => {
    const args = buildReviewSpawnArgs(preparation);
    expect(args).toMatchObject({ environment: { type: "reuse", environmentId: "environment" },
      parentThreadId: "invoker", lifecycleOwnerThreadId: "invoker", parentNotifications: "off", visibility: "hidden",
      providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default",
      pluginMetadata: { schemaVersion: 1, runId: "run", invokingThreadId: "invoker", generation: 1 } });
    expect(args.prompt).toContain('"run"');
    expect(args.prompt).not.toContain(preparation.repositoryRoot);
    expect(args).not.toHaveProperty("sourceThreadId");
    expect(args).not.toHaveProperty("input");
    const instructions = buildReviewInstructions(preparation);
    for (const requirement of [JSON.stringify(preparation.repositoryRoot), "cwd", "stage", "commit", "approve",
      "submit review comments", "outside the reviewed worktree", "not enforced read-only", "not a structured submission",
      "human manual-review guide, not an automated code review", "human reviewer owns acceptance",
      "Do not execute tests, builds, or checks, inspect runtime logs, or diagnose or prove defects",
      "bounded relevant dependencies", "not for an exhaustive correctness audit",
      "high, then medium, then low", "Preserve relative order",
      "Ground human review questions and dependencies in available evidence",
      "Do not add uncertainty, questions, or attention because tests were not run",
      "logs were not read, code was not inspected, or verification is unavailable",
      "Do not fabricate certainty, source inspection, or command execution",
      "structured coverage metadata only", "Do not copy coverage accounting facts into report questions or uncertainties"]) {
      expect(instructions).toContain(requirement);
    }
  });
  it("spawns panel analysis without treating its logical owner as a BB thread", () => {
    const args = buildReviewSpawnArgs({ ...preparation, ownerKind: "panel", threadId: "panel-review" });
    expect(args).toMatchObject({ visibility: "hidden", environment: { type: "reuse", environmentId: "environment" },
      providerId: "provider", model: "model",
      pluginMetadata: { runId: "run", invokingThreadId: "panel-review", generation: 1 } });
    expect(args).not.toHaveProperty("parentThreadId");
    expect(args).not.toHaveProperty("lifecycleOwnerThreadId");
    expect(args).not.toHaveProperty("sourceThreadId");
  });
  it("retains parent and lifecycle ownership for explicit legacy thread preparation", () => {
    expect(buildReviewSpawnArgs({ ...preparation, ownerKind: "thread" })).toMatchObject({
      parentThreadId: "invoker", lifecycleOwnerThreadId: "invoker", visibility: "hidden",
    });
  });
  it("configures tools before spawn returns without registering authority or releasing content", async () => {
    const { harness, adapter } = fixture();
    let configured = false;
    harness.sdk.stub("threads.spawn", async () => {
      expect(adapter.configure(preparation)).toMatchObject({ tools: ["hand_review_context", "hand_review_submit"], skills: ["hand-review"] });
      configured = true;
      return makeThreadResponse({ id: "worker" });
    });
    expect(await adapter.spawn(preparation, signal)).toEqual({ schemaVersion: 1, status: "ok", value: { workerId: "worker" } });
    expect(configured).toBe(true);
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.inspection.sdk.callsTo("threads.fork")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });
  it("preserves fast settlement while the coordinator still owns a pending spawn", async () => {
    const { bb, harness, adapter } = fixture();
    const pending = new Set(["run"]);
    const buffered: string[] = [];
    const settled: string[] = [];
    let boundWorker: string | null = null;
    let eventDelivery: Promise<{ errors: unknown[] }> | undefined;
    bb.events.on("thread.idle", ({ thread }) => {
      if (boundWorker === thread.id) settled.push(thread.id);
      else if (pending.has("run")) buffered.push(thread.id);
      else throw new Error("A fast settlement lost its pending-spawn owner");
    });
    harness.sdk.stub("threads.spawn", async () => {
      // Do not await: the SDK holds this event until its own spawn call returns.
      eventDelivery = harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: "fast-worker", createdAt: Date.now() + 1,
          originPluginId: "hand-review", parentThreadId: "invoker" }),
        lastAssistantText: "No structured submission",
      });
      return makeThreadResponse({ id: "fast-worker" });
    });
    const result = await adapter.spawn(preparation, signal);
    if (result.status !== "ok") throw new Error("Expected successful spawn");
    // The adapter's await adds scheduling between SDK return and coordinator binding.
    // Accept either delivery order, but never drop the settlement or publish prose.
    boundWorker = result.value.workerId;
    settled.push(...buffered.splice(0));
    pending.delete("run");
    await eventDelivery;
    expect(settled).toEqual(["fast-worker"]);
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });
  it("does not spawn after pre-dispatch cancellation", async () => {
    const { adapter, harness } = fixture();
    const controller = new AbortController(); controller.abort();
    expect(await adapter.spawn(preparation, controller.signal)).toMatchObject({ status: "error", error: { code: "canceled" } });
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });
  it("preserves worker cleanup identity when cancellation races spawn completion", async () => {
    const { adapter, harness } = fixture();
    const controller = new AbortController();
    harness.sdk.stub("threads.spawn", async () => { controller.abort(); return makeThreadResponse({ id: "fast-worker" }); });
    expect(await adapter.spawn(preparation, controller.signal)).toMatchObject({ status: "ok", value: { workerId: "fast-worker" } });
    await harness.lifecycle.dispose();
  });
});

describe("effective configuration admission", () => {
  it("resolves effective settings rather than project defaults", async () => {
    const { adapter, harness } = fixture();
    expect(await adapter.resolveExecution("invoker", signal)).toEqual({ schemaVersion: 1, status: "ok", value: preparation.execution });
    expect(harness.inspection.sdk.callsTo("projects.defaultExecutionOptions")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });
  it.each([
    { effective: null },
    { effective: { ...effective, model: "" } },
    { head: { ...head, activePromptMode: { mode: "plan" as const, prompt: "plan", providerId: "provider" } } },
    { head: { ...head, modelFallback: { detectedAt: 1, fallbackModel: "other", originalModel: "model", message: "fallback", reason: "provider" as const, sourceSeq: 1 } } },
    { head: { ...head, sessionOptions: [{ id: "option", category: null, description: null, label: "Option", type: "select" as const,
      pendingValue: null, value: "missing", values: [] }] } },
    { head: { ...head, sessionOptions: [{ id: "option", category: null, description: null, label: "Option", type: "boolean" as const,
      pendingValue: true, value: false }] } },
  ])("rejects missing, fallback, pending, or unsupported configuration %#", async (options) => {
    const { adapter, harness } = fixture(options);
    expect(await adapter.resolveExecution("invoker", signal)).toMatchObject({ status: "error", error: { code: "configuration_unavailable" } });
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });
  it("reproduces supported select and boolean values without dropping false", async () => {
    const { adapter, harness } = fixture({ head: { ...head, sessionOptions: [
      { id: "switch", category: null, description: null, label: "Switch", type: "boolean", pendingValue: null, value: false },
      { id: "choice", category: null, description: null, label: "Choice", type: "select", pendingValue: null, value: "x",
        values: [{ id: "x", label: "X", group: null, description: null }] },
    ] } });
    const resolved = await adapter.resolveExecution("invoker", signal);
    expect(resolved).toMatchObject({ status: "ok", value: { sessionOptions: { switch: false, choice: "x" } } });
    if (resolved.status !== "ok") throw new Error("Expected admitted settings");
    expect(adapter.buildSpawnArgs({ ...preparation, execution: resolved.value }).sessionOptions).toEqual({ switch: false, choice: "x" });
    await harness.lifecycle.dispose();
  });
  it("preserves lookup diagnostics without changing configuration failure semantics", async () => {
    const { adapter, harness } = fixture();
    harness.sdk.stub("threads.experimental_headState", async () => { throw new Error("offline"); });
    expect(await adapter.resolveExecution("invoker", signal)).toMatchObject({ status: "error", error: {
      code: "configuration_unavailable", retryable: true, message: "Cannot read effective thread execution settings: offline",
    } });
    await harness.lifecycle.dispose();
  });
  it("rechecks changed queued execution, provider and environment before context release", async () => {
    const { adapter, harness } = fixture();
    harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "worker", environmentId: "other", providerId: "provider" }));
    expect(await adapter.verifyExecution("worker", binding, signal)).toMatchObject({ status: "error" });
    harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "worker", environmentId: "environment", providerId: "fallback" }));
    harness.sdk.stub("environments.get", async () => ({
      additionalPaths: [], baseBranch: null, branchName: "main", createdAt: 1, defaultBranch: "main",
      environmentProviderId: null, environmentProviderInstanceKey: null, environmentProviderSelection: null,
      heldBy: null, hostId: "host", hostLifecycle: "active", id: "environment", isGitRepo: true,
      isWorktree: false, lifecycle: { phase: "active", retireAt: null, teardown: null }, managed: false,
      mergeBaseBranch: null, name: null, path: "/repo", projectId: "project", status: "ready",
      statusMessage: null, updatedAt: 1, workspaceProvisionType: "unmanaged",
    }));
    expect(await adapter.verifyExecution("worker", binding, signal)).toMatchObject({ status: "error" });
    harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "worker", environmentId: "environment", providerId: "provider" }));
    harness.sdk.stub("threads.defaultExecutionOptions", async () => ({ ...effective, model: "queued-other-model" }));
    expect(await adapter.verifyExecution("worker", binding, signal)).toMatchObject({ status: "error" });
    await harness.lifecycle.dispose();
  });
});

describe("adapter exception diagnostics", () => {
  it("includes RPC details when dispatch fails", async () => {
    const { adapter, harness } = fixture();
    harness.sdk.stub("threads.spawn", async () => { throw { code: "MODEL_NOT_FOUND", message: "Model preview-7 is unavailable" }; });
    expect(await adapter.spawn(preparation, signal)).toMatchObject({ status: "error", error: {
      code: "analysis_failed", retryable: true,
      message: "The ordinary review session could not be spawned: [MODEL_NOT_FOUND] Model preview-7 is unavailable",
    } });
    await harness.lifecycle.dispose();
  });
  it("includes verification failures without releasing repository context", async () => {
    const { adapter, harness } = fixture();
    harness.sdk.stub("environments.get", async () => { throw "Host transport closed"; });
    expect(await adapter.verifyExecution("worker", binding, signal)).toMatchObject({ status: "error", error: {
      code: "configuration_unavailable", retryable: true,
      message: "Cannot verify the review session configuration; repository context remains withheld: Host transport closed",
    } });
    await harness.lifecycle.dispose();
  });
  it("keeps canceled lookup and dispatch messages unchanged", async () => {
    const { adapter, harness } = fixture();
    const controller = new AbortController();
    controller.abort(new Error("Cancellation reason must not replace the existing message"));
    expect(await adapter.resolveExecution("invoker", controller.signal)).toMatchObject({ status: "error", error: {
      code: "configuration_unavailable", message: "Execution configuration lookup was canceled.", retryable: true,
    } });
    expect(await adapter.spawn(preparation, controller.signal)).toMatchObject({ status: "error", error: {
      code: "canceled", message: "Review dispatch was canceled.", retryable: true,
    } });
    harness.sdk.stub("threads.get", async () => { throw new Error("Cancellation reason must remain hidden"); });
    expect(await adapter.verifyExecution("worker", binding, controller.signal)).toMatchObject({ status: "error", error: {
      code: "configuration_unavailable",
      message: "Cannot verify the review session configuration; repository context remains withheld.", retryable: true,
    } });
    await harness.lifecycle.dispose();
  });
});

describe("worker cleanup and discussion", () => {
  it.each(["in-progress", "complete"] as const)("reports stop progress %s honestly", async (progress) => {
    const { adapter, harness } = fixture();
    harness.sdk.stub("threads.stop", async () => ({ ok: true, progress, status: progress === "complete" ? "idle" : "stopping" }));
    expect(await adapter.stopAndArchive("worker", signal)).toEqual({ schemaVersion: 1, status: "ok", value: { confirmedStopped: progress === "complete" } });
    await harness.lifecycle.dispose();
  });
  it("attempts stop after archival fails and never claims cleanup success", async () => {
    const { adapter, harness } = fixture();
    harness.sdk.stub("threads.archive", async () => { throw new Error("archive failed"); });
    expect(await adapter.stopAndArchive("worker", signal)).toMatchObject({ status: "error" });
    expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(1);
    await harness.lifecycle.dispose();
  });
  it("reports unconfirmed termination after stop fails", async () => {
    const { adapter, harness } = fixture();
    harness.sdk.stub("threads.stop", async () => { throw new Error("stop failed"); });
    expect(await adapter.stopAndArchive("worker", signal)).toMatchObject({ status: "ok", value: { confirmedStopped: false } });
    await harness.lifecycle.dispose();
  });
  it("carries explicit report/capture/group context without sending discussion", async () => {
    const { adapter, harness } = fixture();
    const report: ReviewReport = { schemaVersion: 1, reportId: "report", runId: "run", threadId: "invoker", generation: 1,
      comparison: { schemaVersion: 1, environmentId: "environment", hostId: "host", repositoryId: "repo",
        capture: { schemaVersion: 1, captureId: "capture", comparison: binding.comparison, capturedAt: 1,
          fingerprint: "a".repeat(64), manifestCompleteness: "complete", capturedFileCount: 1, remainingCount: 0 } },
      execution: preparation.execution, publishedAt: 1, groups: [{ id: "group", title: "Purpose", explanation: "Behavior",
        attention: "high", attentionReason: "Consequence", keyToReview: "Check consumer", files: [{ pathId: "p0" }],
        crossReferences: [], questions: [], influence: [] }], unclassified: { files: [], reason: null },
      coverage: { schemaVersion: 1, collectionCompleteness: "complete", collectedMetadataFiles: 1,
        suppliedTextFiles: 1, suppliedTextBytes: 10, analyzedPathIds: ["p0"], metadataOnlyFiles: 0,
        omittedFiles: 0, omissions: [], remainingCount: 0, investigation: { completeness: "complete",
          additionalFilesRead: 0, additionalTextBytes: 0, elapsedMilliseconds: 0, limitsReached: [], unfinishedWork: [] } },
      evidence: [], empty: false };
    const followup = adapter.buildFollowUp(report, "group");
    for (const id of ["report", "capture", "group", "/repo/nested", "Check consumer"]) expect(followup).toContain(id);
    expect(() => adapter.buildFollowUp(report, "unknown")).toThrow("does not belong");
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    await harness.lifecycle.dispose();
  });
});
