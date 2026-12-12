// @vitest-environment jsdom
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import {
  createFakePluginHost, experimental_scanPublicSdkOnly, makeHostResponse,
  makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse,
  type ExperimentalFakeHostRpcCall, type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { BbPluginApi, PluginAgentToolResult, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import type { PluginTimelineRendererProps } from "@get-bb/plugin-sdk/app";
import plugin from "./server";
import hostEntry from "./host";
import {
  LIMITS, handReviewContextOutputSchema, handReviewSubmitOutputSchema, hostContract,
  invalidationSchema, reportProposalSchema, rpcContract, selectionInteractionSchema,
  serializedBytes, timelineAnchorSchema, workerMetadataSchema,
  type AnalysisThreadSpawnArgs, type Capture, type ConsentView, type Outcome,
  type PanelLaunch, type ReportProposal, type ReviewContext, type RpcInput, type RpcOutput, type RunView,
} from "./contract";

const exec = promisify(execFile);
const INVOKER = "reviewing-thread";
const PROJECT = "review-project";
const ENVIRONMENT = "review-environment";
const HOST = "owning-host";
const REF = "refs/heads/target";
const BASE = "export const value = 'base';\n";
const FINAL = "export const value = 'final combined result';\n";
const REMOVED = "export const retired = 'previous behavior';\n";
const STABLE = "export const consumer = 'unchanged consumer';\n";
const ADDED = "export const added = 'untracked evidence';\n";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  cleanup();
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
});
function value<T>(result: Outcome<T>): T {
  if (result.status !== "ok") throw new Error(JSON.stringify(result.error));
  return result.value;
}
function decode(result: PluginAgentToolResult): unknown {
  if (typeof result !== "string") throw new Error("Expected a JSON tool result");
  return JSON.parse(result);
}

/** Observed boundary events provide ordering without sleeps or state polling. */
class Inbox<T> {
  private readonly events: T[] = [];
  private readonly waits: { accepts: (event: T) => boolean; resolve: (event: T) => void }[] = [];
  push(event: T) {
    const index = this.waits.findIndex((wait) => wait.accepts(event));
    if (index < 0) this.events.push(event);
    else this.waits.splice(index, 1)[0]!.resolve(event);
  }
  take(accepts: (event: T) => boolean = () => true): Promise<T> {
    const index = this.events.findIndex(accepts);
    if (index >= 0) return Promise.resolve(this.events.splice(index, 1)[0]!);
    const pending = Promise.withResolvers<T>();
    this.waits.push({ accepts, resolve: pending.resolve });
    return pending.promise;
  }
}
async function gate(promise: Promise<void>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!signal) return promise;
  const canceled = Promise.withResolvers<never>();
  const abort = () => canceled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try { await Promise.race([promise, canceled.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}
type Thread = PluginThreadEventPayloads["thread.created"]["thread"];
type Pending = FakePluginHost["harness"]["inspection"]["pendingInteractions"][number];
type Spawned = { args: AnalysisThreadSpawnArgs; thread: Thread };
type NativeCall = Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0];

async function fixture(options: { escapedText?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hand-review-integration-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "repository");
  const scratch = join(directory, "scratch");
  await mkdir(root);
  const git = async (...args: string[]) => (await exec("git", ["-C", root, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" },
  })).stdout.trim();
  const put = async (path: string, text: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  // Setup mutations precede plugin preparation and remain distinct from collection.
  await git("init", "-b", "main");
  await git("config", "user.name", "Integration fixture");
  await git("config", "user.email", "integration@example.invalid");
  await put("src/value.ts", BASE); await put("removed.ts", REMOVED); await put("stable.ts", STABLE);
  await put(".gitignore", "ignored.txt\n");
  await git("add", "."); await git("commit", "-m", "comparison base");
  await git("branch", "target");
  await put("src/value.ts", "export const value = 'committed';\n");
  await git("add", "src/value.ts"); await git("commit", "-m", "committed layer");
  await put("src/value.ts", "export const value = 'staged';\n");
  await put("stable.ts", "canceled staged change\n");
  await git("add", "src/value.ts", "stable.ts");
  await put("src/value.ts", FINAL); await put("stable.ts", STABLE);
  await rm(join(root, "removed.ts"));
  await put("new.ts", ADDED); await put("ignored.txt", "not admitted\n");
  if (options.escapedText) {
    const largeBytes = 240 * 1024;
    const controlText = "\u0001".repeat(largeBytes - 1) + "\n";
    const writes: Promise<void>[] = [];
    for (let index = 0; index < 8; index++) writes.push(writeFile(join(root, `control-${index}.txt`), controlText));
    for (let index = 0; index < 24; index++) writes.push(writeFile(join(root, `tiny-${index.toString().padStart(2, "0")}.txt`), "tiny\n"));
    await Promise.all(writes);
    const otherBytes = [BASE, FINAL, REMOVED, ADDED].reduce((total, text) => total + Buffer.byteLength(text), 0);
    const remainder = LIMITS.initialTextBytes - 8 * largeBytes - 24 * Buffer.byteLength("tiny\n") - otherBytes;
    await put("control-tail.txt", "\u0001".repeat(remainder - 1) + "\n");
  }
  const snapshot = async () => ({ status: await git("status", "--porcelain=v1", "-z"),
    index: await git("ls-files", "--stage", "-z"), refs: await git("show-ref"), objects: await git("count-objects", "-v"),
    final: await readFile(join(root, "src/value.ts"), "utf8"), stable: await readFile(join(root, "stable.ts"), "utf8") });
  const before = await snapshot();
  const host = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: join(directory, "host-data"), tempDir: scratch },
  });
  cleanups.push(() => host.experimental_dispose());
  const forms = new Inbox<Pending>();
  const spawns = new Inbox<Spawned>();
  const notifications = new Inbox<z.infer<typeof invalidationSchema>>();
  const released = new Inbox<string>();
  const blocked = new Inbox<ExperimentalFakeHostRpcCall>();
  const captures: Capture[] = [];
  const calls: ExperimentalFakeHostRpcCall[] = [];
  const threads = new Map<string, Thread>();
  const metadata = new Map<string, z.infer<typeof workerMetadataSchema>>();
  const anchors = new Map<string, z.infer<typeof timelineAnchorSchema>>();
  const stopped: string[] = [];
  const archived: string[] = [];
  const nativeCalls: string[] = [];
  const viewed = new Map<string, string>();
  const readBatches: { itemIds: string[]; serializedBytes: number }[] = [];
  const controls: {
    dropRealtime: boolean; block?: { method: keyof typeof hostContract; entered: boolean; promise: Promise<void> };
    failMark?: string;
  } = { dropRealtime: false };
  const invoking = makeThreadResponse({ id: INVOKER, projectId: PROJECT, environmentId: ENVIRONMENT, providerId: "provider" });
  threads.set(INVOKER, invoking);
  const completeContext = makeMessageDispatchHookContext({ thread: invoking, project: { id: PROJECT },
    environment: { id: ENVIRONMENT, projectId: PROJECT, hostId: HOST, path: root }, host: { id: HOST, name: "Fixture machine" } });
  if (!completeContext.environment) throw new Error("Expected the SDK's complete environment fixture");
  const environment = completeContext.environment;
  let current: FakePluginHost;
  let nextWorker = 0;
  const lookup = (threadId: string) => {
    const thread = threads.get(threadId);
    if (!thread) throw new Error(`Unknown thread ${threadId}`);
    return thread;
  };
  // This transport delegates every operation to the actual host entry, including failures and cleanup.
  const callHost = async (call: ExperimentalFakeHostRpcCall): Promise<unknown> => {
    expect(call.hostId).toBe(HOST);
    calls.push(call);
    const waiting = controls.block;
    if (waiting?.method === call.method && !waiting.entered) {
      waiting.entered = true; blocked.push(call); await gate(waiting.promise, call.signal);
    }
    const options = { signal: call.signal };
    switch (call.method) {
      case "inspectRepository": return host.experimental_call("inspectRepository", hostContract.inspectRepository.input.parse(call.input), options);
      case "inspectComparison": return host.experimental_call("inspectComparison", hostContract.inspectComparison.input.parse(call.input), options);
      case "captureComparison": {
        const result = await host.experimental_call("captureComparison", hostContract.captureComparison.input.parse(call.input), options);
        if (result.status === "ok") captures.push(result.value);
        return result;
      }
      case "readCapture": {
        const input = hostContract.readCapture.input.parse(call.input);
        const result = await host.experimental_call("readCapture", input, options);
        const bytes = serializedBytes(result);
        expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
        readBatches.push({ itemIds: input.itemIds, serializedBytes: bytes });
        return result;
      }
      case "validateCapture": return host.experimental_call("validateCapture", hostContract.validateCapture.input.parse(call.input), options);
      case "validateEvidence": return host.experimental_call("validateEvidence", hostContract.validateEvidence.input.parse(call.input), options);
      case "readEvidence": return host.experimental_call("readEvidence", hostContract.readEvidence.input.parse(call.input), options);
      case "releaseCapture": {
        const input = hostContract.releaseCapture.input.parse(call.input);
        const result = await host.experimental_call("releaseCapture", input, options);
        released.push(input.captureId); return result;
      }
      default: throw new Error(`Unexpected host operation ${call.method}`);
    }
  };
  const native = async (call: NativeCall): Promise<unknown> => {
    expect(call.pluginId).toBe("bb--git");
    nativeCalls.push(call.method);
    const input = call.input as { environmentId: string; path?: string; revision?: string; paths?: string[];
      query?: { side: "old" | "new"; path: string } };
    expect(input.environmentId).toBe(ENVIRONMENT);
    if (call.method === "repos") return call.outputSchema.parse({ repos: [{ label: "", rootPath: root, source: "main" }] });
    const capture = captures.at(-1);
    if (!capture) throw new Error("Native source reads require a captured comparison");
    if (call.method === "files") return call.outputSchema.parse({ outcome: "available", truncated: false, shortstat: "",
      mergeBaseRef: capture.comparison.mergeBaseCommit, repos: [{ label: "", rootPath: root, source: "main", error: null }],
      files: capture.manifest.files.map((file) => ({ path: file.path, previousPath: file.previousPath, changeKind: file.changeKind,
        binary: file.binary, origin: file.origin, additions: 1, deletions: 1, loadMode: "auto", revision: `native opaque ${file.path}` })),
      initialPatches: capture.manifest.files.map((file) => ({ path: file.path, truncated: false, patch: [
        `diff --git a/${file.path} b/${file.path}`,
        ...(file.revision.base.mode === null ? ["new file mode 100644", "index 0000000..2222222"]
          : file.revision.final.mode === null ? ["deleted file mode 100644", "index 1111111..0000000"] : ["index 1111111..2222222 100644"]),
        `--- a/${file.path}`, `+++ b/${file.path}`, "@@ -1 +1 @@", "-before", "+after", "",
      ].join("\n") })) });
    if (call.method === "fileSide") {
      const query = input.query!;
      const file = capture.manifest.files.find((entry) => entry.path === query.path);
      const side = query.side === "old" ? file?.revision.base : file?.revision.final;
      if (!side || side.content.state === "absent") return call.outputSchema.parse({ outcome: "unavailable", code: "ENOENT", message: "Absent side" });
      const content = query.side === "old" ? await git("show", `${capture.comparison.mergeBaseCommit}:${query.path}`) + "\n"
        : await readFile(join(root, query.path), "utf8");
      return call.outputSchema.parse({ outcome: "available", file: { path: query.path, content, contentEncoding: "utf8", sizeBytes: Buffer.byteLength(content) } });
    }
    if (call.method === "viewed") return call.outputSchema.parse({ files: [...viewed].filter(([path]) => input.paths?.includes(path))
      .map(([path, revision]) => ({ path, revision })) });
    if (call.method === "markViewed") {
      if (controls.failMark === input.path) throw new Error("Fixture native per-file failure");
      viewed.set(input.path!, input.revision!); return call.outputSchema.parse({ ok: true });
    }
    if (call.method === "clearViewed") {
      if (!input.path) throw new Error("Target-wide clearing is forbidden");
      viewed.delete(input.path); return call.outputSchema.parse({ ok: true });
    }
    throw new Error(`Unexpected native operation ${call.method}`);
  };
  current = createFakePluginHost({ pluginId: "hand-review", agentSkillIds: ["hand-review"], experimental_callHostRpc: callHost,
    sdk: {
      subscribe: () => () => undefined,
      threads: {
        get: async ({ threadId }) => lookup(threadId),
        list: async (args) => [...threads.values()].filter((thread) =>
          (args.originPluginId === undefined || thread.originPluginId === args.originPluginId) &&
          (args.parentThreadId === undefined || thread.parentThreadId === args.parentThreadId) &&
          (args.threadIds === undefined || args.threadIds.includes(thread.id)) &&
          (args.archived === true ? thread.archivedAt !== null : thread.archivedAt === null)).slice(args.offset ?? 0, (args.offset ?? 0) + args.limit),
        getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? {},
        experimental_listPluginMetadata: async ({ threadIds }) => ({ threads: threadIds.flatMap((threadId) => {
          const entry = metadata.get(threadId); return entry ? [{ threadId, metadata: entry }] : [];
        }) }),
        defaultExecutionOptions: async () => ({ model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default", source: "client/turn/start" }),
        experimental_headState: async () => ({ activePromptMode: null, contextWindowUsage: null, extensionStates: {}, modelFallback: null,
          pendingTodos: null, providerCommands: null, sessionOptions: null }),
        spawn: async (args) => {
          const thread = makeThreadResponse({ id: `owned-worker-${++nextWorker}`, projectId: PROJECT, environmentId: ENVIRONMENT,
            providerId: args.providerId, parentThreadId: args.parentThreadId ?? null, lifecycleOwnerThreadId: args.lifecycleOwnerThreadId ?? null,
            parentNotifications: "off", visibility: "hidden", originPluginId: "hand-review" });
          threads.set(thread.id, thread); metadata.set(thread.id, workerMetadataSchema.parse(args.pluginMetadata));
          spawns.push({ args, thread }); return thread;
        },
        stop: async ({ threadId }) => {
          if (!metadata.has(threadId)) throw new Error("Attempt to stop an unowned thread");
          stopped.push(threadId); return { ok: true, progress: "complete", status: "idle" };
        },
        archive: async ({ threadId }) => {
          if (!metadata.has(threadId)) throw new Error("Attempt to archive an unowned thread");
          archived.push(threadId); threads.set(threadId, { ...lookup(threadId), archivedAt: Date.now() });
          return { ok: true, archivedThreadIds: [threadId] };
        },
      },
      projects: {
        get: async () => ({ id: PROJECT, name: "Review project", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
          sources: [{ id: "source", projectId: PROJECT, hostId: HOST, path: root, isDefault: true,
            type: "local_path", createdAt: 1, updatedAt: 1 }] }),
        defaultExecutionOptions: async () => ({ providerId: "provider", model: "model",
          permissionMode: "auto", reasoningLevel: "high", serviceTier: "default" }),
        branches: async () => ({ branches: ["main", "target"], remoteBranches: [], branchesTruncated: false, remoteBranchesTruncated: false,
          checkout: { kind: "branch", branchName: "main", headSha: await git("rev-parse", "HEAD") },
          defaultBranch: "main", defaultBranchRelation: "equal", defaultWorktreeBaseBranch: "main",
          hasUncommittedChanges: true, isWorktree: false, operation: { kind: "none" }, originDefaultBranch: null, selectedBranch: null }),
      },
      environments: {
        get: async ({ environmentId }) => { expect(environmentId).toBe(ENVIRONMENT); return environment; },
        list: async () => [],
        experimental_create: async () => environment,
        listProviders: async () => ["project-checkout", "git-worktree"].map((id) => ({
          id, displayName: id, pluginId: "bb", acceptsEmptyInputs: true, availability: { status: "available" as const },
          description: null, icon: null, inputs: null, logoUrl: null, machineAvailability: {}, machineProviderId: null,
          requires: { gitCheckout: true, gitRemote: false, projectCheckout: true, projectless: false },
        })),
      },
      hosts: { get: async ({ hostId }) => { expect(hostId).toBe(HOST); return makeHostResponse({ id: HOST, name: "Fixture machine", status: "connected" }); } },
      plugins: { callRpc: native },
    },
  });
  const install = async (bb: BbPluginApi) => {
    const publish = bb.realtime.publish.bind(bb.realtime);
    vi.spyOn(bb.realtime, "publish").mockImplementation((channel, payload) => {
      if (channel === "runs") notifications.push(invalidationSchema.parse(payload));
      if (controls.dropRealtime) throw new Error("Fixture dropped realtime transport");
      return publish(channel, payload);
    });
    const request = bb.ui.requestInput.bind(bb.ui);
    vi.spyOn(bb.ui, "requestInput").mockImplementation((input, options) => {
      const result = request(input, options);
      const runId = selectionInteractionSchema.parse(input.payload).runId;
      const pending = current.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId === runId);
      if (!pending) throw new Error("The SDK did not retain the requested interaction");
      forms.push(pending); return result;
    });
    await plugin(bb);
  };
  cleanups.push(() => current.harness.lifecycle.dispose());
  await install(current.bb);
  const rpc = async <K extends keyof typeof rpcContract>(method: K, input: RpcInput<K>): Promise<RpcOutput<K>> =>
    rpcContract[method].output.parse(await current.harness.behavior.callRpc(method, input)) as RpcOutput<K>;
  const getRun = async (runId: string, threadId = INVOKER) => value(await rpc("getRun", { schemaVersion: 1, threadId, runId }));
  const waitRun = async (runId: string, accepts: (run: RunView) => boolean, threadId = INVOKER): Promise<RunView> => {
    for (;;) {
      const run = await getRun(runId, threadId);
      if (accepts(run)) return run;
      await notifications.take((event) => event.runId === runId);
    }
  };
  const form = async (runId: string, priorId?: string) => {
    const accepts = (entry: Pending) => entry.id !== priorId && selectionInteractionSchema.parse(entry.payload).runId === runId;
    return current.harness.inspection.pendingInteractions.find(accepts) ?? await forms.take((entry) => accepts(entry) &&
      current.harness.inspection.pendingInteractions.some((pending) => pending.id === entry.id));
  };
  const prepare = async () => {
    const prepared = value(await rpc("prepareReview", { schemaVersion: 1, threadId: INVOKER }));
    await form(prepared.runId); return prepared.runId;
  };
  const inspect = async (runId: string) => value(await rpc("inspectSelection", {
    schemaVersion: 1, threadId: INVOKER, runId, repositoryId: "r0", selectedRef: REF,
  }));
  const consent = async (runId: string, consented?: ConsentView) => {
    const pending = await form(runId);
    const preflight = consented ?? await inspect(runId);
    const submission = { schemaVersion: 1 as const, runId, repositoryId: "r0", selectedRef: REF, preflightId: preflight.preflightId, consent: true };
    if (!pending.describeSubmission) throw new Error("A durable interaction description is required");
    const description = await pending.describeSubmission(submission);
    anchors.set(runId, timelineAnchorSchema.parse(description.payload));
    current.harness.behavior.submitInteraction(pending.id, submission);
    return preflight;
  };
  const start = async (runId?: string) => {
    const id = runId ?? await prepare(); await consent(id);
    const spawned = await spawns.take((entry) => workerMetadataSchema.parse(entry.args.pluginMetadata).runId === id);
    await waitRun(id, (run) => run.state === "running"); return { runId: id, ...spawned };
  };
  const context = async (runId: string, workerId: string) => handReviewContextOutputSchema.parse(decode(
    await current.harness.behavior.callAgentTool("hand_review_context", { schemaVersion: 1, runId }, { threadId: workerId, projectId: PROJECT })));
  const proposal = (review: ReviewContext): ReportProposal => reportProposalSchema.parse({ schemaVersion: 1,
    groups: [{ id: "purpose", title: "Change the exported behavior", explanation: "Consumers receive the final value while retired behavior disappears.",
      attention: "medium", attentionReason: "Consumers can observe this contract change.", keyToReview: "Confirm consumer expectations.",
      files: review.comparison.capture.manifest.files.map(({ pathId }) => ({ pathId })), crossReferences: [], questions: [], influence: [] }],
    unclassified: { files: [], reason: null }, analyzedPathIds: [...new Set(review.items.map((item) => item.pathId))], evidenceRequests: [],
    investigation: { completeness: "not_performed", additionalFilesRead: 0, additionalTextBytes: 0, elapsedMilliseconds: 0, limitsReached: [], unfinishedWork: [] } });
  const submit = async (runId: string, workerId: string, review: ReviewContext, candidate = proposal(review)) =>
    handReviewSubmitOutputSchema.parse(decode(await current.harness.behavior.callAgentTool("hand_review_submit", {
      schemaVersion: 1, runId, captureId: review.comparison.capture.captureId, proposal: candidate,
    }, { threadId: workerId, projectId: PROJECT })));
  const settle = async (thread: Thread, failed = false) => {
    const result = failed ? await current.harness.behavior.emitThreadEvent("thread.failed", { thread, error: "Provider failed" })
      : await current.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Review complete" });
    expect(result.errors).toEqual([]);
  };
  const report = async (reportId: string) => {
    const retained = value(await rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId }));
    if (retained.state !== "available") throw new Error(`Expected retained report, received ${retained.state}`);
    return retained;
  };
  const complete = async () => {
    const running = await start(); const review = value(await context(running.runId, running.thread.id));
    expect(value(await submit(running.runId, running.thread.id, review)).state).toBe("valid");
    await settle(running.thread);
    const run = await waitRun(running.runId, (entry) => entry.state === "completed" && entry.workerState === "archived");
    return { ...running, review, run, retained: await report(run.reportId!) };
  };
  const assertReleased = async (captureId: string) => {
    await released.take((id) => id === captureId);
    expect(host.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    expect(await readdir(scratch)).toEqual([]);
    expect(await host.experimental_call("readCapture", { schemaVersion: 1, captureId, itemIds: [] }))
      .toMatchObject({ status: "error", error: { code: "capture_unavailable" } });
  };
  const render = async (runId: string) => {
    const app = await loadPluginApp(() => import("./app"));
    const payload = anchors.get(runId);
    if (!payload) throw new Error("No completed interaction anchor");
    const props: PluginTimelineRendererProps = { row: { id: `row-${runId}`, threadId: INVOKER, turnId: null,
      kind: "hand-review/selection", toolName: null, status: "completed", startedAt: 1, completedAt: 2 },
      thread: { id: INVOKER, providerId: "provider" }, payload, presentation: null, Original: () => null };
    return renderSlot<PluginTimelineRendererProps, typeof rpcContract>(app.timelineRenderers[0]!, props, {
      context: { threadId: INVOKER, projectId: PROJECT }, composer: { text: "Existing reviewer draft" }, experimental_rpcContract: rpcContract,
      rpc: {
        startReview: (input) => rpc("startReview", rpcContract.startReview.input.parse(input)),
        panelOptions: (input) => rpc("panelOptions", rpcContract.panelOptions.input.parse(input)),
        getPanelReview: (input) => rpc("getPanelReview", rpcContract.getPanelReview.input.parse(input)),
        prepareReview: (input) => rpc("prepareReview", input), inspectSelection: (input) => rpc("inspectSelection", input),
        getRun: (input) => rpc("getRun", input), getReport: (input) => rpc("getReport", input), cancelReview: (input) => rpc("cancelReview", input),
        rerunReview: (input) => rpc("rerunReview", input), getEvidence: (input) => rpc("getEvidence", input),
        getViewedMappings: (input) => rpc("getViewedMappings", input), markFilesViewed: (input) => rpc("markFilesViewed", input),
        clearFilesViewed: (input) => rpc("clearFilesViewed", input), deleteReport: (input) => rpc("deleteReport", input),
      },
    });
  };
  return { get backend() { return current; }, directory, root, scratch, host, git, put, snapshot, before, calls, captures, controls,
    forms, spawns, blocked, stopped, archived, nativeCalls, viewed, readBatches, anchors, rpc, getRun, waitRun, form, prepare, inspect, consent,
    start, context, proposal, submit, settle, report, complete, assertReleased, render,
    async reload() { current = await current.harness.lifecycle.reload(install); await current.harness.behavior.runService("recover-runs").done; },
  };
}

describe("full public review call chain with real Git and SQLite", () => {
  it("publishes and restores a panel-owned report from real captured Git evidence without a coordinator chat", async () => {
    const f = await fixture();
    const settings: PanelLaunch = { schemaVersion: 1, panelId: "panel-real-git", projectId: PROJECT, hostId: HOST,
      workspace: "checkout", headRef: "HEAD", comparisonRef: REF,
      execution: { schemaVersion: 1, providerId: "provider", model: "model", permissionMode: "auto",
        reasoningLevel: "high", serviceTier: "default", sessionOptions: {} } };
    f.backend.harness.sdk.stub("providers.models", async () => ({ models: [{
      id: "model", model: "model", displayName: "Model", description: "Selected review model", isDefault: true,
      reasoningDiscovery: "known", defaultReasoningEffort: "high",
      supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
    }], selectedOnlyModels: [] }));
    const started = value(await f.rpc("startReview", settings));
    const spawned = await f.spawns.take((entry) => workerMetadataSchema.parse(entry.args.pluginMetadata).runId === started.runId);
    await f.waitRun(started.runId, (run) => run.state === "running", settings.panelId);
    const args = spawned.args;
    expect(f.backend.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    expect(args).toMatchObject({ visibility: "hidden", projectId: PROJECT, environment: { type: "reuse", environmentId: ENVIRONMENT } });
    expect(args).not.toHaveProperty("parentThreadId"); expect(args).not.toHaveProperty("lifecycleOwnerThreadId");
    const review = value(await f.context(started.runId, spawned.thread.id));
    expect(review.comparison.capture.comparison).toMatchObject({ repositoryRoot: f.root, selectedRef: REF });
    expect(review.items.some((item) => item.path === "src/value.ts" && item.side === "final" && item.text === FINAL)).toBe(true);
    expect(review.items.some((item) => item.path === "src/value.ts" && item.side === "base" && item.text === BASE)).toBe(true);
    expect(value(await f.submit(started.runId, spawned.thread.id, review)).state).toBe("valid");
    await f.settle(spawned.thread);
    const completed = await f.waitRun(started.runId, (run) => run.state === "completed" && run.workerState === "archived", settings.panelId);
    expect(f.backend.harness.inspection.pendingInteractions).toEqual([]);
    expect(f.backend.harness.inspection.sdk.callsTo("threads.send")).toEqual([]);
    expect(f.backend.harness.inspection.sdk.callsTo("threads.fork")).toEqual([]);
    const retained = value(await f.rpc("getReport", { schemaVersion: 1, threadId: settings.panelId, reportId: completed.reportId! }));
    expect(retained).toMatchObject({ state: "available", report: { threadId: settings.panelId, execution: settings.execution } });
    if (retained.state !== "available") throw new Error("Expected an available panel report");
    const evidence = retained.report.evidence[0]!;
    expect(value(await f.rpc("getEvidence", { schemaVersion: 1, threadId: settings.panelId,
      reportId: completed.reportId!, evidenceId: evidence.evidenceId }))).toMatchObject({ state: "available" });
    const pathId = retained.comparison.capture.manifest.files.find((file) => file.path === evidence.path)!.pathId;
    expect(value(await f.rpc("markFilesViewed", { schemaVersion: 1, threadId: settings.panelId,
      reportId: completed.reportId!, pathIds: [pathId] })).outcomes).toEqual([expect.objectContaining({ state: "success", viewed: true })]);
    expect(value(await f.rpc("clearFilesViewed", { schemaVersion: 1, threadId: settings.panelId,
      reportId: completed.reportId!, pathIds: [pathId] })).outcomes).toEqual([expect.objectContaining({ state: "success", viewed: false })]);
    await f.assertReleased(review.comparison.capture.captureId);
    await f.reload();
    expect(value(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: settings.panelId })))
      .toEqual({ run: completed, settings });
    expect(f.backend.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(value(await f.rpc("deleteReport", { schemaVersion: 1, threadId: settings.panelId, reportId: completed.reportId!, confirmed: true })))
      .toMatchObject({ reportId: completed.reportId });
    expect(value(await f.rpc("getReport", { schemaVersion: 1, threadId: settings.panelId, reportId: completed.reportId! })))
      .toMatchObject({ state: "deleted" });
    expect(await f.snapshot()).toEqual(f.before);
  });
  it("publishes one consented final-result report atomically at a reloadable interaction anchor", async () => {
    const f = await fixture(); const runId = await f.prepare();
    const pending = await f.form(runId); const selected = await f.inspect(runId);
    expect(selectionInteractionSchema.parse(pending.payload)).toMatchObject({ threadId: INVOKER, runId, environmentId: ENVIRONMENT,
      host: { hostId: HOST }, repositories: [{ repositoryId: "r0", repositoryRoot: f.root, label: f.root }] });
    expect(selected.comparison).toMatchObject({ repositoryRoot: f.root, selectedRef: REF, targetCommit: await f.git("rev-parse", REF),
      headCommit: await f.git("rev-parse", "HEAD"), mergeBaseCommit: await f.git("merge-base", "HEAD", REF) });
    expect(f.calls.map((call) => call.method)).not.toContain("captureComparison");
    expect(f.host.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    expect(f.backend.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    const running = await f.start(runId);
    expect(f.captures).toHaveLength(1);
    expect(hostContract.captureComparison.input.parse(f.calls.find((call) => call.method === "captureComparison")!.input).expectedMetadata).toEqual(selected.comparison);
    expect(running.args).toMatchObject({ environment: { type: "reuse", environmentId: ENVIRONMENT }, providerId: "provider", model: "model",
      parentThreadId: INVOKER, lifecycleOwnerThreadId: INVOKER, parentNotifications: "off" });
    expect(JSON.stringify(running.args)).not.toContain(FINAL.trim());
    const configured = await f.backend.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({
      pluginMetadata: running.args.pluginMetadata, thread: { id: running.thread.id, parentThreadId: INVOKER },
      project: { id: PROJECT }, environment: { id: ENVIRONMENT }, host: { id: HOST }, provider: { id: "provider", model: "model" }, origin: { pluginId: "hand-review" },
    }));
    expect(configured.tools.map((tool) => tool.name)).toEqual(["hand_review_context", "hand_review_submit"]);
    expect(configured.instructions).toContain(f.root);
    const dispatch = f.backend.harness.inspection.registrations.hooks["message.dispatch"];
    if (!dispatch) throw new Error("Missing public dispatch checkpoint");
    const callsBeforeDispatch = f.calls.length;
    expect(await dispatch(makeMessageDispatchHookContext({ thread: running.thread, project: { id: PROJECT },
      environment: { id: ENVIRONMENT, projectId: PROJECT, hostId: HOST, path: f.root }, host: { id: HOST },
      origin: "plugin", originPluginId: "hand-review", parentThreadId: INVOKER, input: { text: running.args.prompt },
      environmentIntent: { kind: "environment", environmentId: ENVIRONMENT },
      requestedExecution: { providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default" },
    }))).toMatchObject({ action: "proceed" });
    expect(f.calls).toHaveLength(callsBeforeDispatch);
    expect(await f.context(runId, INVOKER)).toMatchObject({ status: "error", error: { code: "forbidden" } });
    const review = value(await f.context(runId, running.thread.id));
    expect(review.comparison.capture.manifest.files.map((file) => file.path)).toEqual(["new.ts", "removed.ts", "src/value.ts"]);
    expect(review.items.filter((item) => item.kind === "source").map(({ path, side, text }) => ({ path, side, text })))
      .toEqual(expect.arrayContaining([{ path: "src/value.ts", side: "base", text: BASE }, { path: "src/value.ts", side: "final", text: FINAL },
        { path: "removed.ts", side: "base", text: REMOVED }, { path: "new.ts", side: "final", text: ADDED }]));
    expect(value(await f.submit(runId, running.thread.id, review)).state).toBe("valid");
    expect(await f.getRun(runId)).toMatchObject({ state: "running", reportId: null });
    const db = f.backend.bb.storage.database();
    expect(db.prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    await f.settle(running.thread);
    const run = await f.getRun(runId); const retained = await f.report(run.reportId!);
    expect(run).toMatchObject({ state: "completed", workerState: "archived" });
    expect(retained.report).toMatchObject({ runId, execution: selected.execution, empty: false });
    const reopened = new Database(db.name, { readonly: true });
    try {
      expect(reopened.prepare("SELECT state FROM hand_review_runs WHERE run_id = ?").get(runId)).toEqual({ state: "completed" });
      expect(reopened.prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 1 });
      const persisted = reopened.prepare("SELECT payload FROM hand_review_runs UNION ALL SELECT payload FROM hand_review_reports").all() as { payload: string }[];
      for (const row of persisted) for (const source of [BASE, FINAL, REMOVED, ADDED]) expect(row.payload.includes(source.trim())).toBe(false);
    } finally { reopened.close(); }
    await f.assertReleased(review.comparison.capture.captureId);
    expect(f.stopped).toEqual([running.thread.id]); expect(f.archived).toEqual([running.thread.id]);
    expect(f.nativeCalls).not.toContain("markViewed");
    expect(await f.snapshot()).toEqual(f.before);
    const retainedAnchor = f.anchors.get(runId)!;
    expect(Object.keys(retainedAnchor).sort()).toEqual(["description", "runId", "schemaVersion"]);
    await f.reload();
    expect(await f.getRun(retainedAnchor.runId)).toMatchObject({ state: "completed", reportId: retained.report.reportId });
    expect(await f.report(retained.report.reportId)).toEqual(retained);
    const slot = await f.render(runId);
    await screen.findByRole("article", { name: "Manual review report" });
    fireEvent.click(screen.getByRole("button", { name: "Ask about this group" }));
    expect(slot.inspection.composer.text).toContain("Existing reviewer draft");
    const quoted = slot.inspection.composer.text.split("\n").find((line) => line.startsWith("> {"))!;
    const followup = JSON.parse(quoted.slice(2));
    expect(followup.report).toMatchObject({ reportId: retained.report.reportId, runId, comparison: retained.report.comparison });
    expect(followup.selection.group).toEqual(retained.report.groups[0]);
    expect(slot.inspection.composer.submits).toEqual([]);
  });

  it("requires explicit consent and renews invalid submissions without capture or dispatch", async () => {
    const f = await fixture(); const runId = await f.prepare(); const selected = await f.inspect(runId); const pending = await f.form(runId);
    f.backend.harness.behavior.submitInteraction(pending.id, { schemaVersion: 1, runId, repositoryId: "r0", selectedRef: REF,
      preflightId: selected.preflightId, consent: false });
    const renewed = await f.form(runId, pending.id);
    expect(selectionInteractionSchema.parse(renewed.payload).preparationError?.code).toBe("stale_preflight");
    expect(f.calls.filter((call) => ["captureComparison", "readCapture", "readEvidence"].includes(call.method))).toEqual([]);
    expect(f.backend.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId });
    expect(await f.getRun(runId)).toMatchObject({ state: "canceled", reportId: null });
    expect(await f.snapshot()).toEqual(f.before);
  });

  it.each(["replaced preflight", "target and merge base", "HEAD"] as const)("renews consent after %s changes before capture", async (drift) => {
    const f = await fixture(); const runId = await f.prepare(); const selected = await f.inspect(runId); const pending = await f.form(runId);
    if (drift === "replaced preflight") await f.inspect(runId);
    if (drift === "target and merge base") await f.git("update-ref", REF, "HEAD");
    if (drift === "HEAD") await f.git("update-ref", "HEAD", REF);
    await f.consent(runId, selected);
    const renewed = await f.form(runId, pending.id);
    expect(selectionInteractionSchema.parse(renewed.payload).preparationError?.code)
      .toBe(drift === "replaced preflight" ? "stale_preflight" : "consent_changed");
    expect(f.captures).toEqual([]); expect(f.backend.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    const fresh = await f.inspect(runId);
    expect(fresh.preflightId).not.toBe(selected.preflightId);
    if (drift === "target and merge base") expect(fresh.comparison.mergeBaseCommit).not.toBe(selected.comparison.mergeBaseCommit);
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId });
  });

  it.each(["before context", "after candidate"] as const)("rejects genuinely changed source %s and never publishes stale evidence", async (when) => {
    const f = await fixture(); const running = await f.start();
    let review: ReviewContext | undefined;
    if (when === "after candidate") {
      review = value(await f.context(running.runId, running.thread.id));
      expect(value(await f.submit(running.runId, running.thread.id, review)).state).toBe("valid");
    }
    await f.put("src/value.ts", "export const value = 'changed after capture';\n");
    if (when === "before context") expect(await f.context(running.runId, running.thread.id))
      .toMatchObject({ status: "error", error: { code: "capture_inconsistent" } });
    await f.settle(running.thread);
    expect(await f.getRun(running.runId)).toMatchObject({ state: "failed", reportId: null });
    expect(f.backend.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    await f.assertReleased(f.captures[0]!.captureId);
  });

  it("keeps invalid classifications and authoritative report overflow correctable before successful settlement", async () => {
    const f = await fixture(); const running = await f.start(); const review = value(await f.context(running.runId, running.thread.id));
    const invalid = f.proposal(review); invalid.groups[0]!.files.pop();
    expect(value(await f.submit(running.runId, running.thread.id, review, invalid)))
      .toMatchObject({ state: "invalid", issues: expect.arrayContaining([expect.objectContaining({ code: "missing_classification" })]) });
    const large = f.proposal(review);
    large.groups[0]!.questions = Array.from({ length: 32 }, (_, index) => ({ id: `q${index}`, question: "Confirm intent?",
      observations: ["The exported contract changed."], uncertainty: "x".repeat(16 * 1024), references: [] }));
    const envelope = { schemaVersion: 1, runId: running.runId, captureId: review.comparison.capture.captureId, proposal: large };
    const excess = serializedBytes(envelope) - (LIMITS.reportBytes - 16);
    const last = large.groups[0]!.questions.at(-1)!; last.uncertainty = last.uncertainty.slice(0, last.uncertainty.length - excess);
    expect(serializedBytes(envelope)).toBeLessThanOrEqual(LIMITS.reportBytes);
    expect(value(await f.submit(running.runId, running.thread.id, review, large)))
      .toMatchObject({ state: "invalid", issues: [expect.objectContaining({ code: "oversized_report" })] });
    expect(await f.getRun(running.runId)).toMatchObject({ state: "running", reportId: null });
    expect(value(await f.submit(running.runId, running.thread.id, review)).state).toBe("valid");
    await f.settle(running.thread); expect(await f.getRun(running.runId)).toMatchObject({ state: "completed" });
    await f.assertReleased(review.comparison.capture.captureId);
  });

  it("cancels asynchronous final validation before publication and releases real scratch and leases", async () => {
    const f = await fixture(); const running = await f.start(); const review = value(await f.context(running.runId, running.thread.id));
    await f.submit(running.runId, running.thread.id, review);
    const release = Promise.withResolvers<void>();
    f.controls.block = { method: "validateCapture", entered: false, promise: release.promise };
    const settling = f.settle(running.thread);
    const waiting = await f.blocked.take((call) => call.method === "validateCapture");
    expect(await f.getRun(running.runId)).toMatchObject({ state: "validating", reportId: null });
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId: running.runId });
    expect(waiting.signal?.aborted).toBe(true); release.resolve(); await settling;
    expect(await f.getRun(running.runId)).toMatchObject({ state: "canceled", reportId: null, workerState: "archived" });
    expect(await f.submit(running.runId, running.thread.id, review)).toMatchObject({ status: "error" });
    expect(f.backend.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    await f.assertReleased(review.comparison.capture.captureId);
  });

  it("rolls back a real SQLite publication failure and terminalizes owned resources consistently", async () => {
    const f = await fixture(); const running = await f.start(); const review = value(await f.context(running.runId, running.thread.id));
    await f.submit(running.runId, running.thread.id, review);
    f.backend.bb.storage.database().exec("CREATE TRIGGER reject_publication BEFORE INSERT ON hand_review_reports BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    await f.settle(running.thread);
    expect(await f.getRun(running.runId)).toMatchObject({ state: "failed", reportId: null, failure: { code: "storage_error" }, workerState: "archived" });
    expect(f.backend.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    await f.assertReleased(review.comparison.capture.captureId);
    expect(f.stopped).toEqual([running.thread.id]); expect(f.archived).toEqual([running.thread.id]);
    await f.reload(); expect(await f.getRun(running.runId)).toMatchObject({ state: "failed", reportId: null });
  });

  it("recovers committed reports through the actual app after lost realtime and reconnect", async () => {
    const f = await fixture(); const running = await f.start(); const review = value(await f.context(running.runId, running.thread.id));
    await f.submit(running.runId, running.thread.id, review);
    const slot = await f.render(running.runId); await screen.findByRole("heading", { name: "Analyzing changes" });
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    f.controls.dropRealtime = true; await f.settle(running.thread);
    const run = await f.getRun(running.runId); const retained = await f.report(run.reportId!);
    expect(retained.report.runId).toBe(running.runId);
    const readsBeforeReconnect = slot.inspection.rpcCalls.filter((call) => call.method === "getRun").length;
    await slot.behavior.setRealtimeConnectionState("connected");
    await screen.findByRole("article", { name: "Manual review report" });
    expect(slot.inspection.rpcCalls.filter((call) => call.method === "getRun").length).toBeGreaterThan(readsBeforeReconnect);
    expect(screen.getByText(/Historical captured result/)).toBeTruthy();
    await f.assertReleased(review.comparison.capture.captureId);
  });

  it("preserves dated historical reports when a fully recaptured rerun fails", async () => {
    const f = await fixture(); const first = await f.complete();
    await f.assertReleased(first.review.comparison.capture.captureId);
    await f.put("src/value.ts", "export const value = 'rerun source';\n");
    const rerun = value(await f.rpc("rerunReview", { schemaVersion: 1, threadId: INVOKER, priorRunId: first.runId }));
    const pending = await f.form(rerun.runId);
    expect(selectionInteractionSchema.parse(pending.payload).defaultSelection).toEqual({ repositoryId: "r0", selectedRef: REF });
    const second = await f.start(rerun.runId); const review = value(await f.context(second.runId, second.thread.id));
    expect(review.comparison.capture.captureId).not.toBe(first.review.comparison.capture.captureId);
    expect(review.items).toContainEqual(expect.objectContaining({ path: "src/value.ts", side: "final", text: "export const value = 'rerun source';\n" }));
    await f.settle(second.thread, true);
    expect(await f.getRun(second.runId)).toMatchObject({ state: "failed", reportId: null, failure: { code: "analysis_failed" } });
    expect(await f.report(first.run.reportId!)).toEqual(first.retained);
    expect(f.nativeCalls).not.toContain("clearViewed");
    await f.render(first.runId); await screen.findByRole("article", { name: "Manual review report" });
    expect(screen.getByText(/Historical captured result/)).toBeTruthy();
    await f.assertReleased(review.comparison.capture.captureId);
  });

  it("connects server-issued captured and deleted-source navigation, explicit Viewed outcomes, and durable deletion tombstones", async () => {
    const f = await fixture(); const completed = await f.complete(); const { report, comparison } = completed.retained;
    await f.assertReleased(comparison.capture.captureId);
    expect(report.evidence).toHaveLength(4);
    const registration = hostContract.validateEvidence.input.parse(f.calls.find((call) => call.method === "validateEvidence")!.input);
    expect(report.evidence.map((entry) => entry.evidenceId).sort()).toEqual(registration.references.map((entry) => entry.evidenceId).sort());
    const removed = report.evidence.find((entry) => entry.path === "removed.ts" && entry.side === "base")!;
    const final = report.evidence.find((entry) => entry.path === "src/value.ts" && entry.side === "final")!;
    expect(value(await f.rpc("getEvidence", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId, evidenceId: removed.evidenceId })))
      .toMatchObject({ state: "available", text: REMOVED, source: "verified_base", evidence: { evidenceId: removed.evidenceId } });
    expect(value(await f.rpc("getEvidence", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId, evidenceId: final.evidenceId })))
      .toMatchObject({ state: "available", text: FINAL, source: "verified_final" });
    await f.put("src/value.ts", "newer source must not replace captured text\n");
    expect(value(await f.rpc("getEvidence", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId, evidenceId: final.evidenceId })))
      .toMatchObject({ state: "unavailable", message: "Captured source is no longer available" });
    await f.put("src/value.ts", FINAL);
    expect(f.viewed.size).toBe(0);
    const mappings = value(await f.rpc("getViewedMappings", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId })).mappings;
    expect(mappings).toHaveLength(3); expect(mappings.every((mapping) => mapping.state === "verified")).toBe(true);
    const ids = comparison.capture.manifest.files.map((file) => file.pathId);
    f.controls.failMark = "removed.ts";
    const marked = value(await f.rpc("markFilesViewed", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId, pathIds: ids }));
    expect(marked.outcomes).toEqual(ids.map((pathId, index) => index === 1 ? { pathId, state: "failed", error: expect.objectContaining({ code: "native_unavailable" }) }
      : { pathId, state: "success", viewed: true }));
    expect([...f.viewed.keys()].sort()).toEqual(["new.ts", "src/value.ts"]);
    const cleared = value(await f.rpc("clearFilesViewed", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId, pathIds: [ids[0]!] }));
    expect(cleared.outcomes).toEqual([{ pathId: ids[0], state: "success", viewed: false }]);
    expect([...f.viewed.keys()]).toEqual(["src/value.ts"]);
    const slot = await f.render(completed.runId); await screen.findByRole("article", { name: "Manual review report" });
    const disclosure = screen.getByText("Changed files (3)").closest("details")!;
    disclosure.open = true; fireEvent(disclosure, new Event("toggle"));
    const fileDisclosure = screen.getByLabelText("Details for removed.ts").closest("details")!;
    fileDisclosure.open = true; fireEvent(fileDisclosure, new Event("toggle"));
    fireEvent.click(await screen.findByRole("button", { name: "Inspect captured source for removed.ts" }));
    await screen.findByText(REMOVED.trim());
    expect(screen.queryByRole("button", { name: "Delete report" })).toBeNull();
    value(await f.rpc("deleteReport", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId, confirmed: true }));
    await slot.behavior.emitRealtime("runs", { schemaVersion: 1, threadId: INVOKER, runId: completed.runId });
    await screen.findByRole("heading", { name: "Report deleted" });
    const tombstone = value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId }));
    expect(tombstone).toMatchObject({ state: "deleted", reportId: report.reportId });
    expect(value(await f.rpc("getEvidence", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId, evidenceId: removed.evidenceId })))
      .toMatchObject({ state: "deleted" });
    expect(await f.getRun(completed.runId)).toMatchObject({ state: "completed", reportId: report.reportId, comparison: null });
    expect(f.backend.bb.storage.database().prepare("SELECT payload FROM hand_review_reports WHERE report_id = ?").get(report.reportId))
      .toEqual({ payload: null });
    expect(f.backend.bb.storage.database().prepare("SELECT json_extract(payload, '$.comparison') AS comparison FROM hand_review_runs WHERE run_id = ?").get(completed.runId))
      .toEqual({ comparison: null });
    expect([...f.viewed.keys()]).toEqual(["src/value.ts"]);
    cleanup(); await f.reload();
    expect(value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId: report.reportId }))).toEqual(tombstone);
    await f.render(completed.runId); await screen.findByRole("heading", { name: "Report deleted" });
  });
  it.each(["retained", "changed before settlement"] as const)("validates unchanged investigation evidence when %s", async (state) => {
    const f = await fixture(); const running = await f.start();
    const review = value(await f.context(running.runId, running.thread.id));
    const proposal = f.proposal(review);
    const reference = { schemaVersion: 1 as const, evidenceId: "consumer-reference", path: "stable.ts", side: "final" as const,
      digest: hash(STABLE), range: { start: 1, end: 1 }, role: "dependency" as const,
      relationship: { kind: "unchanged" as const, captureId: review.comparison.capture.captureId } };
    proposal.evidenceRequests = [reference];
    proposal.investigation = { completeness: "incomplete", additionalFilesRead: 1, additionalTextBytes: Buffer.byteLength(STABLE),
      elapsedMilliseconds: 1, limitsReached: [], unfinishedWork: ["Confirm consumer expectations."] };
    proposal.groups[0]!.influence = [{ id: "consumer", observedDependency: "The unchanged consumer uses the exported contract.",
      possibleConsequence: "Consumer assumptions may no longer hold.", recommendation: "Inspect consumer expectations.",
      uncertainty: "The intended contract remains a human decision.", references: [reference] }];
    expect(value(await f.submit(running.runId, running.thread.id, review, proposal)).state).toBe("valid");
    if (state === "changed before settlement") await f.put("stable.ts", "consumer changed after evidence registration\n");
    await f.settle(running.thread);
    const run = await f.getRun(running.runId);
    if (state === "changed before settlement") {
      expect(run).toMatchObject({ state: "failed", reportId: null, workerState: "archived" });
      expect(["invalid_evidence", "digest_mismatch", "capture_inconsistent"]).toContain(run.failure?.code);
      expect(f.backend.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
      expect(f.stopped).toEqual([running.thread.id]);
      expect(f.archived).toEqual([running.thread.id]);
    } else {
      expect(run.state).toBe("completed");
      const retained = await f.report(run.reportId!);
      expect(retained.report.groups[0]!.influence[0]!.references).toEqual([reference]);
      expect(value(await f.rpc("getEvidence", { schemaVersion: 1, threadId: INVOKER, reportId: run.reportId!, evidenceId: reference.evidenceId })))
        .toMatchObject({ state: "available", text: STABLE, source: "verified_final", evidence: { relationship: reference.relationship } });
      await f.put("stable.ts", "later consumer content must not replace investigation evidence\n");
      expect(value(await f.rpc("getEvidence", { schemaVersion: 1, threadId: INVOKER, reportId: run.reportId!, evidenceId: reference.evidenceId })))
        .toMatchObject({ state: "unavailable", message: "Captured source is no longer available" });
    }
    await f.assertReleased(review.comparison.capture.captureId);
  });

  // Real Git revalidation and escaped transport serialization exceed the default five-second budget on some runs.
  it("transports exactly 2 MiB of admitted text in safe batches despite sixfold JSON escaping", { timeout: 15_000 }, async () => {
    const f = await fixture({ escapedText: true });
    const running = await f.start();
    const review = value(await f.context(running.runId, running.thread.id));
    const itemBytes = review.items.reduce((total, item) => total + item.byteLength, 0);
    expect(itemBytes).toBe(LIMITS.initialTextBytes);
    expect(review.comparison.capture.manifest.limitsReached).toEqual([]);
    expect(review.comparison.capture.manifest.files.every((file) => file.omissionReasons.length === 0)).toBe(true);
    expect(new Set(review.items.map((item) => item.itemId)).size).toBe(review.items.length);
    let escapedBytes = 0;
    let tinyFiles = 0;
    for (const item of review.items) {
      expect(item.complete).toBe(true);
      expect(item.byteLength).toBeLessThanOrEqual(LIMITS.textItemBytes);
      // Hash and byte assertions avoid dumping megabytes of sensitive text on failure.
      const actualDigest = hash(item.text);
      expect(actualDigest).toBe(item.digest);
      const expected = item.side === "base" ? item.path === "src/value.ts" ? BASE : REMOVED
        : await readFile(join(f.root, item.path), "utf8");
      expect(actualDigest).toBe(hash(expected));
      if (item.path.startsWith("control-")) escapedBytes += item.byteLength;
      if (item.path.startsWith("tiny-")) tinyFiles++;
    }
    expect(escapedBytes).toBeGreaterThan(1.9 * 1024 * 1024);
    expect(tinyFiles).toBe(24);
    expect(serializedBytes({ schemaVersion: 1, captureId: review.comparison.capture.captureId, items: review.items }))
      .toBeGreaterThan(8 * 1024 * 1024);
    const admittedIds = review.items.map((item) => item.itemId).sort();
    expect(f.readBatches.length).toBeGreaterThan(2);
    for (const batch of f.readBatches) {
      expect(batch.serializedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(batch.itemIds.every((id) => admittedIds.includes(id))).toBe(true);
    }
    expect(value(await f.submit(running.runId, running.thread.id, review)).state).toBe("valid");
    await f.settle(running.thread);
    const run = await f.getRun(running.runId);
    expect(run.state).toBe("completed");
    const retained = await f.report(run.reportId!);
    expect(retained.report.coverage.suppliedTextBytes).toBe(LIMITS.initialTextBytes);
    expect(retained.report.coverage.suppliedTextFiles).toBe(36);
    expect(retained.report.coverage.analyzedPathIds).toEqual(f.proposal(review).analyzedPathIds);
    expect(retained.report.evidence).toHaveLength(review.items.length);
    await f.assertReleased(review.comparison.capture.captureId);
  });
});

describe("public SDK-only package boundary", () => {
  it("rejects private SDK dependencies and escaping imports without exempting production modules", () => {
    const packageRoot = dirname(fileURLToPath(import.meta.url));
    const scan = experimental_scanPublicSdkOnly(packageRoot, { allow: [
      /^react(?:\/jsx-runtime)?$/, /^react-dom(?:\/client)?$/, /^@testing-library\/(?:react|dom)$/,
      /^better-sqlite3$/, /^@radix-ui\/react-slot$/, /^class-variance-authority$/, /^clsx$/, /^tailwind-merge$/,
    ] });
    expect(scan.privateDependencies).toEqual([]);
    expect(scan.violations).toEqual([]);
  });

  it("detects a private dependency, private import, private SDK subpath, and relative escape in a disposable package", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hand-review-boundary-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    await writeFile(join(directory, "package.json"), JSON.stringify({ dependencies: { "@bb/private-runtime": "1.0.0" } }));
    await writeFile(join(directory, "server.ts"), [
      'import "@bb/private-runtime";', 'import "@get-bb/plugin-sdk/internal/thread-status";', 'import "../outside.ts";',
    ].join("\n"));
    const scan = experimental_scanPublicSdkOnly(directory);
    expect(scan.privateDependencies).toEqual(["@bb/private-runtime"]);
    expect(scan.violations).toEqual(expect.arrayContaining([
      { file: "server.ts", specifier: "@bb/private-runtime", reason: "private-package" },
      { file: "server.ts", specifier: "@get-bb/plugin-sdk/internal/thread-status", reason: "outside-allowlist" },
      { file: "server.ts", specifier: "../outside.ts", reason: "outside-package" },
    ]));
  });
});
