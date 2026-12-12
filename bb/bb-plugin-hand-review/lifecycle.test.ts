import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi, PluginAgentToolResult, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost, makeHostResponse, makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext, makeThreadResponse,
  type ExperimentalFakeHostRpcCall, type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "./host";
import { z } from "zod";
import plugin from "./server";
import { createStore } from "./store";
import { calculateCoverage, validateCandidate } from "./report";
import {
  DEFAULT_COLLECTION_LIMITS, DEFAULT_COLLECTION_POLICY, DEFAULT_DISCLOSURE,
  captureSchema, capturedRevisionSchema, evidenceMetadataSchema, handReviewContextOutputSchema,
  handReviewSubmitOutputSchema, hostContract, invalidationSchema, reportProposalSchema,
  rpcContract, selectionInteractionSchema, workerMetadataSchema,
  type AnalysisThreadSpawnArgs, type Capture, type ComparisonIdentity, type ComparisonMetadata,
  type HostInput, type HostOutput, type Outcome, type OwnedRunRequest,
  type ReportProposal, type ReviewStore, type RpcInput, type RpcOutput, type Run, type RunState,
  type PanelLaunch, type RunView, type SelectionInteraction, type TextItem,
} from "./contract";

const ROOT = "/selected/repository";
const INVOKER = "invoking-thread";
const HOST = "selected-host";
const ENVIRONMENT = "selected-environment";
const PROJECT = "selected-project";
const SOURCE = "export const LIFECYCLE_PRIVATE_SOURCE = 42;\n";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const metadata: ComparisonMetadata = { schemaVersion: 1, repositoryRoot: ROOT,
  selectedRef: "refs/heads/main", targetCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "c".repeat(40) };
const execution = { schemaVersion: 1 as const, providerId: "provider", model: "model", permissionMode: "auto" as const,
  reasoningLevel: "high", serviceTier: "default", sessionOptions: {} };
const panelLaunch: PanelLaunch = { schemaVersion: 1, panelId: "panel-lifecycle", projectId: PROJECT, hostId: HOST,
  workspace: "checkout", headRef: "HEAD", comparisonRef: metadata.selectedRef, execution };
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function value<T>(result: Outcome<T>): T {
  if (result.status !== "ok") throw new Error(JSON.stringify(result.error));
  return result.value;
}
const ok = <T>(result: T): Extract<Outcome<T>, { status: "ok" }> => ({ schemaVersion: 1, status: "ok", value: result });
const owned = (run: Run): OwnedRunRequest => ({ threadId: run.threadId, runId: run.runId, expectedGeneration: run.generation });

/** A buffered event inbox, not a timer or a state-polling scheduler. */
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

async function untilReleased(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) return gate;
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason ?? new Error("Operation aborted"));
  signal.addEventListener("abort", abort, { once: true });
  try { await Promise.race([gate, aborted.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

function captureFor(id: string): { capture: Capture; items: TextItem[] } {
  const digest = hash(SOURCE);
  const revision = capturedRevisionSchema.parse({ schemaVersion: 1, oldPath: null, newPath: "src/change.ts",
    base: { mode: null, content: { state: "absent" } },
    final: { mode: "100644", content: { state: "present", digest, byteLength: Buffer.byteLength(SOURCE) } } });
  const capture = captureSchema.parse({ schemaVersion: 1, captureId: id, comparison: metadata,
    capturedAt: Date.now(), fingerprint: hash(id), limits: DEFAULT_COLLECTION_LIMITS,
    manifest: { schemaVersion: 1, completeness: "complete", remainingCount: 0, limitsReached: [], files: [{
      schemaVersion: 1, pathId: "p0", path: "src/change.ts", previousPath: null, changeKind: "added",
      binary: false, origin: "untracked", revision, revisionFingerprint: hash(JSON.stringify(revision)),
      textItemIds: ["source-item"], omissionReasons: [],
    }] } });
  return { capture, items: [{ schemaVersion: 1, itemId: "source-item", pathId: "p0", path: "src/change.ts",
    kind: "source", side: "final", digest, text: SOURCE, byteLength: Buffer.byteLength(SOURCE), lineCount: 1, complete: true }] };
}
function proposal(): ReportProposal {
  return reportProposalSchema.parse({ schemaVersion: 1, groups: [{ id: "purpose", title: "Expose a value",
    explanation: "Exports a value used by consumers.", attention: "medium", attentionReason: "Consumers observe this value.",
    keyToReview: "Confirm the consumer contract.", files: [{ pathId: "p0" }], crossReferences: [], questions: [], influence: [] }],
    unclassified: { files: [], reason: null }, analyzedPathIds: ["p0"], evidenceRequests: [],
    investigation: { completeness: "not_performed", additionalFilesRead: 0, additionalTextBytes: 0,
      elapsedMilliseconds: 0, limitsReached: [], unfinishedWork: [] } });
}

type Thread = PluginThreadEventPayloads["thread.created"]["thread"];
type PendingInteraction = FakePluginHost["harness"]["inspection"]["pendingInteractions"][number];
type Invalidation = z.infer<typeof invalidationSchema>;
type HostHandlers = { [K in keyof typeof hostContract]: (input: HostInput<K>, call: ExperimentalFakeHostRpcCall) => Promise<HostOutput<K>> };
type NativeCall = Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0];
interface StopResult { ok: true; progress: "complete" | "in-progress"; status: Thread["status"] }
type Spawned = { args: AnalysisThreadSpawnArgs; thread: Thread };
interface CaptureResource { capture: Capture; items: TextItem[]; scratch: string; retainedLease: boolean }

async function fixture(options: { seed?: (store: ReviewStore, resources: {
  addCapture: (id: string) => CaptureResource; addWorker: (id: string, run: Run) => void;
}) => void; releaseCapture?: HostHandlers["releaseCapture"] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "hand-review-lifecycle-"));
  const threads = new Map<string, Thread>();
  const workerMetadata = new Map<string, z.infer<typeof workerMetadataSchema>>();
  const captures = new Map<string, CaptureResource>();
  const releases: string[] = [];
  const stopped: string[] = [];
  const archived: string[] = [];
  const cleanupSnapshots: Run[] = [];
  const disposalSnapshots = new Map<string, Run | null>();
  const tracked = new Map<string, string>();
  const calls = new Inbox<ExperimentalFakeHostRpcCall>();
  const spawns = new Inbox<Spawned>();
  const stopEntries = new Inbox<{ threadId: string; run: Run | null }>();
  const forms = new Inbox<PendingInteraction>();
  const invalidations = new Inbox<Invalidation>();
  const releasedCaptures = new Inbox<string>();
  const blockedCalls = new Inbox<ExperimentalFakeHostRpcCall>();
  const controls: {
    spawn?: (spawned: Spawned) => Promise<Thread>;
    stop?: (threadId: string) => Promise<StopResult>;
    models: Map<string, string>;
    captureGate?: Promise<void>;
    lateCapture?: Promise<Capture>;
    readGate?: Promise<void>;
    validationGate?: Promise<void>;
    validationChanged: boolean;
  } = { validationChanged: false, models: new Map() };
  const invoker = makeThreadResponse({ id: INVOKER, projectId: PROJECT, environmentId: ENVIRONMENT,
    providerId: execution.providerId });
  threads.set(INVOKER, invoker);
  threads.set("unrelated-thread", makeThreadResponse({ ...invoker, id: "unrelated-thread" }));
  const dispatchBase = makeMessageDispatchHookContext({ thread: invoker, project: { id: PROJECT },
    environment: { id: ENVIRONMENT, hostId: HOST, path: ROOT }, host: { id: HOST, name: "Owning machine" },
    requestedExecution: { providerId: execution.providerId, model: execution.model, permissionMode: execution.permissionMode,
      reasoningLevel: execution.reasoningLevel, serviceTier: execution.serviceTier },
    executionSources: { providerId: "explicit", model: "explicit", permissionMode: "explicit",
      reasoningLevel: "explicit", serviceTier: "explicit" } });
  const environment = dispatchBase.environment;
  if (!environment) throw new Error("The SDK environment fixture must be complete");
  let current: FakePluginHost;
  let nextWorker = 0;
  let nextCapture = 0;
  const lookup = (threadId: string) => {
    const thread = threads.get(threadId);
    if (!thread) throw new Error(`Unknown fixture thread: ${threadId}`);
    return thread;
  };
  const ledger = <T>(read: (store: ReviewStore) => T): T => {
    const store = createStore(current.bb.storage);
    try { return read(store); } finally { store.dispose(); }
  };
  const addCapture = (id: string): CaptureResource => {
    const scratch = join(directory, id);
    mkdirSync(scratch, { recursive: true }); writeFileSync(join(scratch, "source"), SOURCE);
    const resource = { ...captureFor(id), scratch, retainedLease: true };
    captures.set(id, resource); return resource;
  };
  const resourceFor = (id: string) => {
    const resource = captures.get(id);
    if (!resource) throw new Error(`Unknown fixture capture: ${id}`);
    return resource;
  };
  const addWorker = (id: string, run: Run) => {
    threads.set(id, makeThreadResponse({ id, projectId: PROJECT, environmentId: ENVIRONMENT, providerId: execution.providerId,
      ...(run.panel ? {} : { parentThreadId: run.threadId, lifecycleOwnerThreadId: run.threadId }),
      visibility: "hidden", originPluginId: "hand-review" }));
    workerMetadata.set(id, { schemaVersion: 1, runId: run.runId, invokingThreadId: run.threadId, generation: run.generation });
  };
  const handlers: HostHandlers = {
    async inspectRepository(input) {
      expect(input.rootPath).toBe(ROOT);
      return ok({ schemaVersion: 1, repositoryRoot: ROOT, objectFormat: "sha1", branchesTruncated: false,
        branches: [{ ref: metadata.selectedRef, label: "main", kind: "local" }] });
    },
    async inspectComparison(input) {
      expect(input).toEqual({ schemaVersion: 1, rootPath: ROOT, selectedRef: metadata.selectedRef });
      return ok(metadata);
    },
    async captureComparison(input, call) {
      expect(input.expectedMetadata).toEqual(metadata);
      expect(input.rootPath).toBe(ROOT);
      if (controls.lateCapture) {
        blockedCalls.push(call);
        return ok(await controls.lateCapture);
      }
      if (controls.captureGate) {
        blockedCalls.push(call); await untilReleased(controls.captureGate, call.signal);
      }
      call.signal?.throwIfAborted();
      return ok(addCapture(`capture-${++nextCapture}`).capture);
    },
    async readCapture(input, call) {
      if (controls.readGate) {
        blockedCalls.push(call); await untilReleased(controls.readGate, call.signal);
      }
      call.signal?.throwIfAborted();
      const resource = resourceFor(input.captureId);
      if (!resource.retainedLease) throw new Error("Read after capture release");
      return ok({ schemaVersion: 1, captureId: input.captureId,
        items: resource.items.filter((item) => input.itemIds.includes(item.itemId)) });
    },
    async validateCapture(input, call) {
      if (controls.validationGate) {
        blockedCalls.push(call); await untilReleased(controls.validationGate, call.signal);
      }
      call.signal?.throwIfAborted();
      const capture = resourceFor(input.captureId).capture;
      return ok(controls.validationChanged
        ? { schemaVersion: 1, state: "changed", mismatches: [{ kind: "content", path: "src/change.ts", message: "Captured file changed" }] }
        : { schemaVersion: 1, state: "matching", fingerprint: capture.fingerprint });
    },
    async validateEvidence(input) {
      const resource = resourceFor(input.captureId);
      return ok({ schemaVersion: 1, results: input.references.map((reference) => ({ schemaVersion: 1, state: "validated",
        evidence: evidenceMetadataSchema.parse({ ...reference, captureId: input.captureId, mode: "100644",
          byteLength: resource.items[0]!.byteLength, lineCount: 1, validation: "validated", validatedAt: Date.now(), unavailableReason: null }) })) });
    },
    async readEvidence(input) {
      return ok({ schemaVersion: 1, state: "available", evidence: input.evidence, text: SOURCE, source: "verified_final" });
    },
    async releaseCapture(input, call) {
      expect(call.signal?.aborted).not.toBe(true);
      if (options.releaseCapture) return options.releaseCapture(input, call);
      const resource = resourceFor(input.captureId);
      releases.push(input.captureId);
      const released = resource.retainedLease;
      resource.retainedLease = false; rmSync(resource.scratch, { recursive: true, force: true });
      releasedCaptures.push(input.captureId);
      return ok({ schemaVersion: 1, released });
    },
  };
  const hostDriver = async (call: ExperimentalFakeHostRpcCall): Promise<unknown> => {
    expect(call.hostId).toBe(HOST);
    expect(call.signal).toBeInstanceOf(AbortSignal);
    calls.push(call);
    switch (call.method) {
      case "inspectRepository": return handlers.inspectRepository(hostContract.inspectRepository.input.parse(call.input), call);
      case "inspectComparison": return handlers.inspectComparison(hostContract.inspectComparison.input.parse(call.input), call);
      case "captureComparison": return handlers.captureComparison(hostContract.captureComparison.input.parse(call.input), call);
      case "readCapture": return handlers.readCapture(hostContract.readCapture.input.parse(call.input), call);
      case "validateCapture": return handlers.validateCapture(hostContract.validateCapture.input.parse(call.input), call);
      case "validateEvidence": return handlers.validateEvidence(hostContract.validateEvidence.input.parse(call.input), call);
      case "readEvidence": return handlers.readEvidence(hostContract.readEvidence.input.parse(call.input), call);
      case "releaseCapture": return handlers.releaseCapture(hostContract.releaseCapture.input.parse(call.input), call);
      default: throw new Error(`Unexpected host operation: ${call.method}`);
    }
  };
  const host = createFakePluginHost({ pluginId: "hand-review", agentSkillIds: ["hand-review"],
    experimental_callHostRpc: hostDriver, sdk: {
      subscribe: () => () => undefined,
      threads: {
        get: async ({ threadId }) => lookup(threadId),
        list: async (args) => [...threads.values()].filter((thread) =>
          (args.originPluginId === undefined || thread.originPluginId === args.originPluginId) &&
          (args.parentThreadId === undefined || thread.parentThreadId === args.parentThreadId) &&
          (args.threadIds === undefined || args.threadIds.includes(thread.id)) &&
          (args.archived === true ? thread.archivedAt !== null : thread.archivedAt === null))
          .slice(args.offset ?? 0, (args.offset ?? 0) + args.limit),
        getPluginMetadata: async ({ threadId }) => workerMetadata.get(threadId) ?? {},
        experimental_listPluginMetadata: async ({ threadIds }) => ({ threads: threadIds.flatMap((threadId) => {
          const entry = workerMetadata.get(threadId); return entry ? [{ threadId, metadata: entry }] : [];
        }) }),
        defaultExecutionOptions: async ({ threadId }) => ({ model: controls.models.get(threadId) ?? execution.model,
          permissionMode: execution.permissionMode, reasoningLevel: execution.reasoningLevel,
          serviceTier: execution.serviceTier, source: "client/turn/start" }),
        experimental_headState: async () => ({ activePromptMode: null, contextWindowUsage: null, extensionStates: {},
          modelFallback: null, pendingTodos: null, providerCommands: null, sessionOptions: null }),
        spawn: async (args) => {
          const id = `worker-${++nextWorker}`;
          const entry = workerMetadataSchema.parse(args.pluginMetadata);
          const thread = makeThreadResponse({ id, projectId: PROJECT, environmentId: ENVIRONMENT,
            providerId: execution.providerId, parentThreadId: args.parentThreadId ?? null,
            lifecycleOwnerThreadId: args.lifecycleOwnerThreadId ?? null, parentNotifications: "off", visibility: "hidden",
            originPluginId: "hand-review", createdAt: Date.now() + 1_000 });
          controls.models.set(id, args.model ?? execution.model);
          threads.set(id, thread); workerMetadata.set(id, entry);
          const spawned = { args, thread }; spawns.push(spawned);
          return controls.spawn ? controls.spawn(spawned) : thread;
        },
        archive: async ({ threadId }) => {
          if (threadId === INVOKER || threadId === "unrelated-thread") throw new Error("Cleanup targeted an unowned thread");
          archived.push(threadId);
          threads.set(threadId, { ...lookup(threadId), archivedAt: Date.now() });
          return { ok: true, archivedThreadIds: [threadId] };
        },
        stop: async ({ threadId }) => {
          if (threadId === INVOKER || threadId === "unrelated-thread") throw new Error("Cleanup targeted an unowned thread");
          const owner = workerMetadata.get(threadId);
          const run = owner ? ledger((store) => store.getRun(owner.invokingThreadId, owner.runId)) : null;
          if (run) cleanupSnapshots.push(run);
          stopped.push(threadId); stopEntries.push({ threadId, run });
          return controls.stop ? controls.stop(threadId) : { ok: true, progress: "complete", status: "idle" };
        },
      },
      projects: {
        get: async () => ({ id: PROJECT, name: "Selected project", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
          sources: [{ id: "source", projectId: PROJECT, hostId: HOST, path: ROOT, isDefault: true,
            type: "local_path", createdAt: 1, updatedAt: 1 }] }),
        defaultExecutionOptions: async () => ({ providerId: execution.providerId, model: execution.model,
          permissionMode: execution.permissionMode, reasoningLevel: execution.reasoningLevel, serviceTier: execution.serviceTier }),
        branches: async () => ({ branches: ["main"], remoteBranches: [], branchesTruncated: false, remoteBranchesTruncated: false,
          checkout: { kind: "branch", branchName: "main", headSha: metadata.headCommit },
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
      hosts: { get: async ({ hostId }) => { expect(hostId).toBe(HOST); return makeHostResponse({ id: HOST, name: "Owning machine" }); } },
      plugins: { callRpc: async (call: NativeCall) => {
        const input = z.strictObject({ environmentId: z.string() }).parse(call.input);
        expect(call.pluginId).toBe("bb--git"); expect(input.environmentId).toBe(ENVIRONMENT);
        if (call.method === "repos") return call.outputSchema.parse({ repos: [
          { label: "Repository", rootPath: ROOT, source: "main" },
        ] });
        throw new Error(`Unexpected native operation: ${call.method}`);
      } },
    } });
  current = host;
  const install = async (bb: BbPluginApi) => {
    // Observe public boundaries while preserving the SDK's real implementations.
    const publish = bb.realtime.publish.bind(bb.realtime);
    vi.spyOn(bb.realtime, "publish").mockImplementation((channel, payload) => {
      const result = publish(channel, payload);
      if (channel === "runs") invalidations.push(invalidationSchema.parse(payload));
      return result;
    });
    const requestInput = bb.ui.requestInput.bind(bb.ui);
    vi.spyOn(bb.ui, "requestInput").mockImplementation((request, inputOptions) => {
      const result = requestInput(request, inputOptions);
      const pending = current.harness.inspection.pendingInteractions.find((entry) => entry.payload === request.payload ||
        selectionInteractionSchema.parse(entry.payload).runId === selectionInteractionSchema.parse(request.payload).runId);
      if (pending) forms.push(pending);
      return result;
    });
    bb.onDispose(() => {
      const store = createStore(bb.storage);
      try { for (const [runId, threadId] of tracked) disposalSnapshots.set(runId, store.getRun(threadId, runId)); }
      finally { store.dispose(); }
    });
    await plugin(bb);
  };
  cleanups.push(async () => { await current.harness.lifecycle.dispose(); rmSync(directory, { recursive: true, force: true }); });
  if (options.seed) ledger((store) => options.seed!(store, { addCapture, addWorker }));
  await install(host.bb);
  const rpc = async <K extends keyof typeof rpcContract>(method: K, input: RpcInput<K>): Promise<RpcOutput<K>> =>
    rpcContract[method].output.parse(await current.harness.behavior.callRpc(method, input)) as RpcOutput<K>;
  const getRun = async (runId: string, threadId = INVOKER) => value(await rpc("getRun", { schemaVersion: 1, threadId, runId }));
  const waitRun = async (runId: string, accepts: (run: RunView) => boolean, threadId = INVOKER): Promise<RunView> => {
    for (;;) {
      const run = await getRun(runId, threadId);
      if (accepts(run)) return run;
      await invalidations.take((event) => event.runId === runId && event.threadId === threadId);
    }
  };
  const selection = async (runId: string): Promise<{ interaction: PendingInteraction; payload: SelectionInteraction }> => {
    const matches = (entry: PendingInteraction) => selectionInteractionSchema.parse(entry.payload).runId === runId;
    const pending = current.harness.inspection.pendingInteractions.find(matches)
      ?? await forms.take((entry) => matches(entry) && current.harness.inspection.pendingInteractions.some((active) => active.id === entry.id));
    expect(pending.rendererId).toBe("selection"); expect(pending.title).toBe("Review request");
    return { interaction: pending, payload: selectionInteractionSchema.parse(pending.payload) };
  };
  const replacement = async (priorRunId: string, threadId = INVOKER) => {
    const matches = (entry: PendingInteraction) => {
      const payload = selectionInteractionSchema.parse(entry.payload);
      return payload.runId !== priorRunId && payload.threadId === threadId;
    };
    const pending = current.harness.inspection.pendingInteractions.find(matches)
      ?? await forms.take((entry) => matches(entry) && current.harness.inspection.pendingInteractions.some((active) => active.id === entry.id));
    const payload = selectionInteractionSchema.parse(pending.payload);
    tracked.set(payload.runId, threadId);
    return { runId: payload.runId, ...await selection(payload.runId) };
  };
  const prepare = async (threadId = INVOKER) => {
    const prepared = value(await rpc("prepareReview", { schemaVersion: 1, threadId }));
    tracked.set(prepared.runId, threadId); await selection(prepared.runId); return prepared.runId;
  };
  const consent = async (runId: string, threadId = INVOKER) => {
    const { interaction, payload } = await selection(runId);
    const repositoryId = payload.repositories[0]!.repositoryId;
    const consented = value(await rpc("inspectSelection", { schemaVersion: 1, threadId, runId, repositoryId, selectedRef: metadata.selectedRef }));
    current.harness.behavior.submitInteraction(interaction.id, { schemaVersion: 1, runId, repositoryId,
      selectedRef: metadata.selectedRef, preflightId: consented.preflightId, consent: true });
  };
  const start = async (threadId = INVOKER) => {
    const runId = await prepare(threadId); await consent(runId, threadId);
    const spawned = await spawns.take((entry) => workerMetadataSchema.parse(entry.args.pluginMetadata).runId === runId);
    await waitRun(runId, (run) => run.state === "running", threadId);
    return { runId, ...spawned };
  };
  const startPanel = async () => {
    current.harness.sdk.stub("providers.models", async () => ({ models: [{
      id: execution.model, model: execution.model, displayName: execution.model, description: "Selected review model", isDefault: true,
      reasoningDiscovery: "known", defaultReasoningEffort: execution.reasoningLevel,
      supportedReasoningEfforts: [{ reasoningEffort: execution.reasoningLevel, description: "High" }],
    }], selectedOnlyModels: [] }));
    const started = value(await rpc("startReview", panelLaunch));
    tracked.set(started.runId, panelLaunch.panelId);
    const spawned = await spawns.take((entry) => workerMetadataSchema.parse(entry.args.pluginMetadata).runId === started.runId);
    await waitRun(started.runId, (run) => run.state === "running", panelLaunch.panelId);
    return { runId: started.runId, ...spawned };
  };
  const context = async (runId: string, workerId: string) => handReviewContextOutputSchema.parse(decodeTool(
    await current.harness.behavior.callAgentTool("hand_review_context", { schemaVersion: 1, runId },
      { threadId: workerId, projectId: PROJECT })));
  const submit = async (runId: string, workerId: string, captureId: string, candidate = proposal()) =>
    handReviewSubmitOutputSchema.parse(decodeTool(await current.harness.behavior.callAgentTool("hand_review_submit",
      { schemaVersion: 1, runId, captureId, proposal: candidate }, { threadId: workerId, projectId: PROJECT })));
  const settle = async (thread: Thread, outcome: "completed" | "failed" = "completed") => {
    const result = outcome === "completed"
      ? await current.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Review finished" })
      : await current.harness.behavior.emitThreadEvent("thread.failed", { thread, error: "Provider failed" });
    expect(result.errors).toEqual([]);
  };
  const complete = async (threadId = INVOKER) => {
    const started = await start(threadId);
    const released = value(await context(started.runId, started.thread.id));
    expect(await submit(started.runId, started.thread.id, released.comparison.capture.captureId))
      .toMatchObject({ status: "ok", value: { state: "valid" } });
    await settle(started.thread);
    const run = await waitRun(started.runId, (entry) => entry.state === "completed", threadId);
    await waitRun(started.runId, (entry) => entry.workerState === "archived", threadId);
    const report = value(await rpc("getReport", { schemaVersion: 1, threadId, reportId: run.reportId! }));
    if (report.state !== "available") throw new Error("Expected a retained report");
    return { ...started, run, report, captureId: released.comparison.capture.captureId };
  };
  return { get host() { return current; }, directory, threads, captures, workerMetadata, controls, calls, blockedCalls, spawns,
    stopped, archived, stopEntries, cleanupSnapshots, disposalSnapshots, releases, ledger, addCapture, addWorker,
    rpc, getRun, waitRun, selection, replacement, prepare, consent, start, startPanel, context, submit, settle, complete,
    async waitReleased(captureId: string) {
      if (!releases.includes(captureId)) await releasedCaptures.take((entry) => entry === captureId);
    },
    async recover() { await current.harness.behavior.runService("recover-runs").done; },
    async reload() {
      current = await current.harness.lifecycle.reload(install);
      return current;
    },
    assertReleased(captureId: string) {
      const resource = resourceFor(captureId);
      expect(resource.retainedLease).toBe(false); expect(existsSync(resource.scratch)).toBe(false);
      expect(releases).toContain(captureId);
    },
    assertOwnedCleanup() {
      expect(stopped).not.toContain(INVOKER); expect(stopped).not.toContain("unrelated-thread");
      expect(archived).not.toContain(INVOKER); expect(archived).not.toContain("unrelated-thread");
      for (const id of [...stopped, ...archived]) expect(workerMetadata.has(id)).toBe(true);
    },
  };
}

function decodeTool(result: PluginAgentToolResult): unknown {
  if (typeof result === "string") return JSON.parse(result);
  const texts = result.content.flatMap((part) => part.type === "text" ? [part.text] : []);
  expect(texts).toHaveLength(1);
  return JSON.parse(texts[0]!);
}

function transition(store: ReviewStore, run: Run, nextState: RunState): Run {
  const result = store.transition({ schemaVersion: 1, ...owned(run), expectedStates: [run.state], nextState,
    at: Date.now(), failure: nextState === "failed" || nextState === "interrupted"
      ? { schemaVersion: 1, code: "analysis_failed", message: "Seeded interrupted work", retryable: false } : null });
  if (result.state !== "applied") throw new Error(JSON.stringify(result.error));
  return result.run;
}
function seedRun(store: ReviewStore, id: string, state: "prepared" | "awaiting_consent" | "collecting" | "dispatching" | "running" | "validating" | "canceled",
  resources: { addCapture: (id: string) => CaptureResource; addWorker: (id: string, run: Run) => void },
  comparisonMetadata: ComparisonMetadata = metadata, panel = false): Run {
  const threadId = panel ? `panel-${id}` : `invoker-${id}`;
  let run = store.createPrepared({ schemaVersion: 1, runId: id, threadId, projectId: PROJECT,
    ...(panel ? { panel: { settings: { ...panelLaunch, panelId: threadId } } } : {}),
    environmentId: ENVIRONMENT, hostId: HOST, selection: null, at: Date.now(), repositories: [{
      repositoryId: "repo", repositoryRoot: comparisonMetadata.repositoryRoot, label: "Repository", branchesTruncated: false,
      branches: [{ ref: comparisonMetadata.selectedRef, label: "main", kind: "local" }] }] }).run;
  if (state === "prepared") return run;
  run = transition(store, run, "awaiting_consent");
  if (state === "awaiting_consent") return run;
  const binding = { schemaVersion: 1 as const, threadId: run.threadId, runId: run.runId, generation: run.generation,
    environmentId: ENVIRONMENT, hostId: HOST, repositoryId: "repo", comparison: comparisonMetadata, execution,
    collectionPolicy: DEFAULT_COLLECTION_POLICY, disclosure: DEFAULT_DISCLOSURE };
  const preflightId = `preflight-${id}`;
  run = value(store.savePreflight(owned(run), { schemaVersion: 1, preflightId, binding, createdAt: Date.now(), invalidatedAt: null }));
  run = value(store.saveConsent(owned(run), { schemaVersion: 1, preflightId, binding, consentVersion: 1, consentedAt: Date.now() }));
  run = transition(store, run, "collecting");
  const resource = resources.addCapture(`capture-seeded-${id}`);
  const comparison: ComparisonIdentity = { schemaVersion: 1, environmentId: ENVIRONMENT, hostId: HOST, repositoryId: "repo", capture: resource.capture };
  run = value(store.bindCapture(owned(run), comparison, hash(JSON.stringify(execution)), Date.now()));
  if (state === "collecting") return run;
  run = transition(store, run, "dispatching");
  if (state === "dispatching") return run;
  const workerId = `owned-worker-${id}`; resources.addWorker(workerId, run);
  run = value(store.bindWorker(owned(run), workerId, Date.now()));
  run = transition(store, run, "running");
  if (state === "running") return run;
  if (state === "canceled") return transition(store, run, "canceled");
  const candidate = proposal();
  const context = { comparison, items: resource.items, evidence: [] };
  expect(validateCandidate(candidate, context).state).toBe("valid");
  expect(calculateCoverage(candidate, context).analyzedPathIds).toEqual(["p0"]);
  value(store.saveCandidate(owned(run), workerId, resource.capture.captureId, candidate));
  return transition(store, run, "validating");
}

describe("review cancellation and scheduling races", () => {
  it("commits cancellation before stopping and keeps unconfirmed workers visibly stopping", async () => {
    const f = await fixture(); const running = await f.start();
    const captureId = value(await f.context(running.runId, running.thread.id)).comparison.capture.captureId;
    const stop = Promise.withResolvers<StopResult>(); f.controls.stop = () => stop.promise;
    cleanups.push(() => stop.resolve({ ok: true, progress: "complete", status: "idle" }));
    const cancellation = f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId: running.runId });
    const entered = await f.stopEntries.take();
    expect(entered).toMatchObject({ threadId: running.thread.id, run: { state: "canceled", consent: null, reportId: null } });
    expect((await f.getRun(running.runId)).state).toBe("canceled");
    stop.resolve({ ok: true, progress: "in-progress", status: "stopping" });
    expect(value(await cancellation)).toMatchObject({ state: "canceled", workerState: "stopping", reportId: null });
    f.assertReleased(captureId); f.assertOwnedCleanup();
    await f.settle(running.thread);
    expect(await f.submit(running.runId, running.thread.id, captureId)).toMatchObject({ status: "error" });
    expect(await f.getRun(running.runId)).toMatchObject({ state: "canceled", reportId: null });
    expect(f.ledger((store) => store.getCandidate(INVOKER, running.runId))).toBeNull();
  });

  it("persists a late spawn owner after cancellation without stealing a newer generation", async () => {
    const f = await fixture(); const spawn = Promise.withResolvers<Thread>();
    f.controls.spawn = (pending) => {
      cleanups.push(() => spawn.resolve(pending.thread));
      return spawn.promise;
    };
    f.controls.stop = async () => ({ ok: true, progress: "in-progress", status: "stopping" });
    const runId = await f.prepare(); await f.consent(runId);
    const pending = await f.spawns.take();
    const old = f.ledger((store) => store.getRun(INVOKER, runId))!;
    expect(old.state).toBe("dispatching"); expect(old.workerId).toBeNull();
    expect(value(await f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId })).state).toBe("canceled");
    const newer = value(await f.rpc("rerunReview", { schemaVersion: 1, threadId: INVOKER, priorRunId: runId }));
    await f.selection(newer.runId);
    spawn.resolve(pending.thread);
    await f.stopEntries.take((entry) => entry.threadId === pending.thread.id);
    await f.waitRun(runId, (run) => run.workerState === "stopping");
    expect(f.ledger((store) => store.getRun(INVOKER, runId))).toMatchObject({ state: "canceled", generation: old.generation,
      workerId: pending.thread.id, workerState: "stopping", consent: null, reportId: null });
    expect(f.ledger((store) => store.getCurrentRun(INVOKER))).toMatchObject({ runId: newer.runId, generation: old.generation + 1 });
    f.assertReleased(old.captureId!);
    await f.settle(pending.thread);
    expect(await f.submit(runId, pending.thread.id, old.captureId!)).toMatchObject({ status: "error" });
    expect(await f.getRun(newer.runId)).toMatchObject({ state: "awaiting_consent", reportId: null });
    await f.reload();
    expect(f.ledger((store) => store.getRun(INVOKER, runId))).toMatchObject({ workerId: pending.thread.id, state: "canceled" });
    f.assertOwnedCleanup();
  });

  it("selects safe tools before spawn returns but withholds source and submission authority", async () => {
    const f = await fixture(); const spawn = Promise.withResolvers<Thread>();
    const checked = Promise.withResolvers<{
      toolNames: string[]; skills: string[]; decision: unknown; earlyContext: unknown; earlySubmission: unknown;
    }>();
    f.controls.spawn = async (pending) => {
      cleanups.push(() => spawn.resolve(pending.thread));
      try {
        const entry = workerMetadataSchema.parse(pending.args.pluginMetadata);
        const configured = await f.host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({
          pluginMetadata: entry, thread: { id: pending.thread.id, parentThreadId: INVOKER },
          project: { id: PROJECT }, environment: { id: ENVIRONMENT, path: ROOT }, host: { id: HOST },
          provider: { id: execution.providerId, model: execution.model }, origin: { pluginId: "hand-review" } }));
        const dispatch = f.host.harness.inspection.registrations.hooks["message.dispatch"];
        if (!dispatch) throw new Error("The review dispatch checkpoint is required");
        const decision = await dispatch(makeMessageDispatchHookContext({ thread: pending.thread, project: { id: PROJECT },
          environment: { id: ENVIRONMENT, hostId: HOST, path: ROOT }, host: { id: HOST },
          origin: "plugin", originPluginId: "hand-review", parentThreadId: INVOKER,
          environmentIntent: { kind: "environment", environmentId: ENVIRONMENT }, input: { text: pending.args.prompt },
          requestedExecution: { providerId: execution.providerId, model: execution.model, permissionMode: execution.permissionMode,
            reasoningLevel: execution.reasoningLevel, serviceTier: execution.serviceTier } }));
        const earlyContext = await f.context(entry.runId, pending.thread.id);
        const earlySubmission = await f.submit(entry.runId, pending.thread.id, "capture-1");
        checked.resolve({ toolNames: configured.tools.map((tool) => tool.name), skills: configured.skills, decision, earlyContext, earlySubmission });
      } catch (error) { checked.reject(error); }
      return spawn.promise;
    };
    const runId = await f.prepare(); await f.consent(runId); const pending = await f.spawns.take();
    const { toolNames, skills, decision, earlyContext, earlySubmission } = await checked.promise;
    expect(toolNames).toEqual(["hand_review_context", "hand_review_submit"]);
    expect(skills).toContain("hand-review");
    expect(decision).toEqual({ action: "proceed" });
    expect(earlyContext).toMatchObject({ status: "error", error: { code: "not_ready", retryable: true } });
    expect(earlySubmission).toMatchObject({ status: "error", error: { code: "not_ready", retryable: true } });
    expect(JSON.stringify(earlyContext)).not.toContain(SOURCE);
    expect(f.ledger((store) => store.getRun(INVOKER, runId))?.workerId).toBeNull();
    spawn.resolve(pending.thread); await f.waitRun(runId, (run) => run.state === "running");
    expect(value(await f.context(runId, pending.thread.id)).items[0]!.text).toBe(SOURCE);
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId });
    f.assertReleased("capture-1"); f.assertOwnedCleanup();
  });

  it("buffers settlement arriving before worker binding instead of leaving a run active", async () => {
    const f = await fixture(); let delivery: Promise<{ errors: unknown[] }> | undefined;
    f.controls.spawn = async (pending) => {
      // The public harness holds this event until the SDK spawn call returns.
      delivery = f.host.harness.behavior.emitThreadEvent("thread.idle", { thread: pending.thread,
        lastAssistantText: "Ordinary prose is not a structured report" });
      return pending.thread;
    };
    const runId = await f.prepare(); await f.consent(runId); const pending = await f.spawns.take();
    const failed = await f.waitRun(runId, (run) => run.state === "failed");
    expect(await delivery).toEqual({ errors: [] });
    expect(failed).toMatchObject({ failure: { code: "missing_submission" }, reportId: null });
    expect(f.ledger((store) => store.getRun(INVOKER, runId))?.workerId).toBe(pending.thread.id);
    await f.waitRun(runId, (run) => ["stopped", "archived"].includes(run.workerState));
    f.assertReleased("capture-1"); f.assertOwnedCleanup();
    expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  });

  it("rejects late and duplicate submissions and settlement without replacing an immutable report", async () => {
    const f = await fixture(); const completed = await f.complete();
    const reportId = completed.run.reportId!;
    const before = f.ledger((store) => store.getReport(INVOKER, reportId));
    expect(await f.submit(completed.runId, completed.thread.id, completed.captureId)).toMatchObject({ status: "error" });
    await f.settle(completed.thread); await f.settle(completed.thread, "failed");
    expect(f.ledger((store) => store.getReport(INVOKER, reportId))).toEqual(before);
    expect(await f.getRun(completed.runId)).toMatchObject({ state: "completed", reportId });
    const db = f.host.bb.storage.database();
    expect(db.name).not.toBe(":memory:");
    expect(db.prepare("SELECT COUNT(*) AS count FROM hand_review_reports WHERE run_id = ?").get(completed.runId)).toEqual({ count: 1 });
    expect(f.ledger((store) => store.getCandidate(INVOKER, completed.runId))).toBeNull();
    f.assertReleased(completed.captureId); f.assertOwnedCleanup();
  });

  it("cannot publish when cancellation aborts final capture validation", async () => {
    const f = await fixture(); const running = await f.start();
    const released = value(await f.context(running.runId, running.thread.id));
    const captureId = released.comparison.capture.captureId;
    expect(await f.submit(running.runId, running.thread.id, captureId)).toMatchObject({ status: "ok", value: { state: "valid" } });
    const gate = Promise.withResolvers<void>(); f.controls.validationGate = gate.promise;
    const settlement = f.settle(running.thread);
    await f.waitRun(running.runId, (run) => run.state === "validating");
    const validating = await f.blockedCalls.take((call) => call.method === "validateCapture");
    expect(value(await f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId: running.runId })).state).toBe("canceled");
    gate.resolve(); await settlement;
    expect(validating.signal?.aborted).toBe(true);
    expect(await f.getRun(running.runId)).toMatchObject({ state: "canceled", reportId: null });
    expect(f.ledger((store) => store.getCandidate(INVOKER, running.runId))).toBeNull();
    f.assertReleased(captureId); f.assertOwnedCleanup();
  });

  it("releases capture resources and stops the worker when final validation rejects publication", async () => {
    const f = await fixture(); const running = await f.start();
    const released = value(await f.context(running.runId, running.thread.id)); const captureId = released.comparison.capture.captureId;
    expect(await f.submit(running.runId, running.thread.id, captureId)).toMatchObject({ status: "ok", value: { state: "valid" } });
    f.controls.validationChanged = true; await f.settle(running.thread);
    expect(await f.waitRun(running.runId, (run) => run.state === "failed")).toMatchObject({ reportId: null,
      failure: { code: "capture_inconsistent" } });
    await f.waitRun(running.runId, (run) => ["stopped", "archived"].includes(run.workerState));
    f.assertReleased(captureId); f.assertOwnedCleanup();
  });

  it("releases capture resources after a real SQLite publication transaction fails", async () => {
    const f = await fixture(); const running = await f.start();
    const captureId = value(await f.context(running.runId, running.thread.id)).comparison.capture.captureId;
    expect(await f.submit(running.runId, running.thread.id, captureId)).toMatchObject({ status: "ok", value: { state: "valid" } });
    f.host.bb.storage.database().exec(`CREATE TRIGGER reject_lifecycle_publication
      BEFORE INSERT ON hand_review_reports BEGIN SELECT RAISE(ABORT, 'fixture publication failure'); END`);
    await f.settle(running.thread);
    expect(await f.waitRun(running.runId, (run) => run.state === "failed")).toMatchObject({
      reportId: null, failure: { code: "storage_error" },
    });
    expect(f.host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    expect(f.ledger((store) => store.getCandidate(INVOKER, running.runId))).toBeNull();
    await f.waitRun(running.runId, (run) => run.workerState === "archived");
    f.assertReleased(captureId); f.assertOwnedCleanup();
  });

  it("releases a capture returned after cancellation without binding it to a newer preparation", async () => {
    const f = await fixture(); const returned = Promise.withResolvers<Capture>();
    f.controls.lateCapture = returned.promise;
    const runId = await f.prepare(); await f.consent(runId);
    const collecting = await f.blockedCalls.take((call) => call.method === "captureComparison");
    const resource = f.addCapture("late-capture");
    cleanups.push(() => returned.resolve(resource.capture));
    expect(value(await f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId })).state).toBe("canceled");
    const newer = value(await f.rpc("rerunReview", { schemaVersion: 1, threadId: INVOKER, priorRunId: runId }));
    await f.selection(newer.runId);
    returned.resolve(resource.capture);
    await f.waitReleased(resource.capture.captureId);
    expect(collecting.signal?.aborted).toBe(true);
    expect(f.ledger((store) => store.getRun(INVOKER, runId))).toMatchObject({
      state: "canceled", captureId: null, workerId: null, consent: null, reportId: null,
    });
    expect(f.ledger((store) => store.getCurrentRun(INVOKER))).toMatchObject({
      runId: newer.runId, state: "awaiting_consent", captureId: null, workerId: null,
    });
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(f.host.harness.inspection.experimental_hostRpcCalls.some((call) => call.method === "readCapture")).toBe(false);
    f.assertReleased(resource.capture.captureId); f.assertOwnedCleanup();
  });

  it("refuses source and publication authority to threads carrying copied worker metadata", async () => {
    const f = await fixture(); const running = await f.start();
    const run = f.ledger((store) => store.getRun(INVOKER, running.runId))!;
    const released = value(await f.context(running.runId, running.thread.id));
    const captureId = released.comparison.capture.captureId;
    expect(await f.submit(running.runId, running.thread.id, captureId)).toMatchObject({ status: "ok", value: { state: "valid" } });
    f.addWorker("copied-metadata-worker", run);
    f.workerMetadata.set("unrelated-thread", { ...f.workerMetadata.get(running.thread.id)! });
    const sourceReads = f.host.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "readCapture").length;
    for (const callerId of [INVOKER, "unrelated-thread", "copied-metadata-worker"]) {
      const context = await f.context(running.runId, callerId);
      expect(context).toMatchObject({ status: "error", error: { code: "forbidden" } });
      expect(JSON.stringify(context)).not.toContain(SOURCE);
      expect(await f.submit(running.runId, callerId, captureId)).toMatchObject({ status: "error", error: { code: "forbidden" } });
      await f.settle(f.threads.get(callerId)!);
      await f.settle(f.threads.get(callerId)!, "failed");
    }
    expect(f.host.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "readCapture")).toHaveLength(sourceReads);
    expect(await f.getRun(running.runId)).toMatchObject({ state: "running", reportId: null });
    expect(f.host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    expect(f.ledger((store) => store.getCandidate(INVOKER, running.runId))).toEqual(proposal());
    await f.settle(running.thread);
    await f.waitRun(running.runId, (entry) => entry.state === "completed" && entry.workerState === "archived");
    expect(f.stopped).not.toContain("copied-metadata-worker");
    expect(f.archived).not.toContain("copied-metadata-worker");
    f.assertReleased(captureId); f.assertOwnedCleanup();
  });

  it("keeps duplicate valid submissions provisional until one successful settlement publishes", async () => {
    const f = await fixture(); const running = await f.start();
    const captureId = value(await f.context(running.runId, running.thread.id)).comparison.capture.captureId;
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await f.submit(running.runId, running.thread.id, captureId)).toMatchObject({ status: "ok", value: { state: "valid" } });
      expect(await f.getRun(running.runId)).toMatchObject({ state: "running", reportId: null });
      expect(f.host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    }
    await Promise.all([f.settle(running.thread), f.settle(running.thread)]);
    const completed = await f.waitRun(running.runId, (entry) => entry.state === "completed" && entry.workerState === "archived");
    const retained = value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId: completed.reportId! }));
    await f.settle(running.thread, "failed");
    expect(await f.submit(running.runId, running.thread.id, captureId)).toMatchObject({ status: "error" });
    expect(value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId: completed.reportId! }))).toEqual(retained);
    expect(f.host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 1 });
    f.assertReleased(captureId); f.assertOwnedCleanup();
  });

  it.each(["context", "submission", "queued-dispatch"] as const)(
    "creates fresh consent after bound-worker %s drift without reactivating the old generation", async (entryPoint) => {
      const f = await fixture(); const running = await f.start();
      const original = f.ledger((store) => store.getRun(INVOKER, running.runId))!;
      const captureId = original.captureId!;
      const sourceReads = f.host.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "readCapture").length;
      if (entryPoint === "queued-dispatch") {
        const dispatch = f.host.harness.inspection.registrations.hooks["message.dispatch"];
        if (!dispatch) throw new Error("The review dispatch checkpoint is required");
        expect(await dispatch(makeMessageDispatchHookContext({ thread: running.thread, project: { id: PROJECT },
          environment: { id: ENVIRONMENT, hostId: HOST, path: ROOT }, host: { id: HOST },
          origin: "plugin", originPluginId: "hand-review", parentThreadId: INVOKER,
          environmentIntent: { kind: "environment", environmentId: ENVIRONMENT }, input: { text: running.args.prompt },
          requestedExecution: { providerId: execution.providerId, model: "changed-model", permissionMode: execution.permissionMode,
            reasoningLevel: execution.reasoningLevel, serviceTier: execution.serviceTier } }))).toMatchObject({ action: "reject" });
      } else {
        f.controls.models.set(running.thread.id, "changed-model");
        const result = entryPoint === "context"
          ? await f.context(running.runId, running.thread.id)
          : await f.submit(running.runId, running.thread.id, captureId);
        expect(result).toMatchObject({ status: "error", error: { code: "configuration_unavailable" } });
        expect(JSON.stringify(result)).not.toContain(SOURCE);
      }
      const renewed = await f.replacement(running.runId);
      expect(renewed.payload.defaultSelection).toEqual(original.selection);
      expect(f.ledger((store) => store.getRun(INVOKER, running.runId))).toMatchObject({
        state: "canceled", generation: original.generation, workerId: running.thread.id,
        workerState: "archived", consent: null, reportId: null, failure: { code: "consent_changed" },
        preflight: { invalidatedAt: expect.any(Number) },
      });
      expect(f.ledger((store) => store.getCurrentRun(INVOKER))).toMatchObject({
        runId: renewed.runId, generation: original.generation + 1, state: "awaiting_consent",
        consent: null, captureId: null, workerId: null, reportId: null,
      });
      expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
      expect(f.host.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "captureComparison")).toHaveLength(1);
      expect(f.host.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "readCapture")).toHaveLength(sourceReads);
      expect(value(await f.rpc("prepareReview", { schemaVersion: 1, threadId: INVOKER }))).toMatchObject({ runId: renewed.runId, existing: true });
      expect(await f.submit(running.runId, running.thread.id, captureId)).toMatchObject({ status: "error" });
      await f.settle(running.thread); await f.settle(running.thread, "failed");
      expect(f.ledger((store) => store.getCandidate(INVOKER, running.runId))).toBeNull();
      expect(await f.getRun(renewed.runId)).toMatchObject({ state: "awaiting_consent", reportId: null });
      expect(f.host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
      f.assertReleased(captureId);
      await f.consent(renewed.runId);
      const next = await f.spawns.take((entry) => workerMetadataSchema.parse(entry.args.pluginMetadata).runId === renewed.runId);
      await f.waitRun(renewed.runId, (entry) => entry.state === "running");
      const context = value(await f.context(renewed.runId, next.thread.id));
      expect(context.items[0]!.text).toBe(SOURCE);
      expect(await f.submit(renewed.runId, next.thread.id, context.comparison.capture.captureId))
        .toMatchObject({ status: "ok", value: { state: "valid" } });
      await f.settle(next.thread);
      await f.waitRun(renewed.runId, (entry) => entry.state === "completed" && entry.workerState === "archived");
      expect(await f.getRun(running.runId)).toMatchObject({ state: "canceled", reportId: null });
      expect(f.host.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM hand_review_reports").get()).toEqual({ count: 1 });
      f.assertReleased(context.comparison.capture.captureId); f.assertOwnedCleanup();
    },
  );
});

describe("review teardown and restart recovery", () => {
  it("restores persisted panel settings on reload without resuming its independent hidden worker", async () => {
    const f = await fixture();
    const running = await f.startPanel();
    expect(running.thread.parentThreadId).toBeNull();
    expect(running.thread.lifecycleOwnerThreadId).toBeNull();
    const captureId = f.ledger((store) => store.getRun(panelLaunch.panelId, running.runId))!.captureId!;
    const restoredBefore = value(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: panelLaunch.panelId }));
    expect(restoredBefore).toMatchObject({ run: { runId: running.runId, state: "running" }, settings: panelLaunch });
    await f.reload(); await f.recover();
    const restored = value(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: panelLaunch.panelId }));
    expect(restored).toMatchObject({ run: { runId: running.runId, state: "interrupted", workerState: "archived" }, settings: panelLaunch });
    expect(f.stopped).toContain(running.thread.id); expect(f.archived).toContain(running.thread.id);
    f.assertReleased(captureId); f.assertOwnedCleanup();
    expect(f.host.harness.inspection.pendingInteractions).toEqual([]);
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toEqual([]);
    expect(f.host.harness.inspection.sdk.callsTo("threads.get").some((call) =>
      z.object({ threadId: z.string() }).parse(call[0]).threadId === panelLaunch.panelId)).toBe(false);
  });
  it("reconciles persisted panel workers and a standalone spawn whose return was not persisted", async () => {
    const seeded: Run[] = [];
    const f = await fixture({ seed: (store, resources) => {
      seeded.push(seedRun(store, "panel-running", "running", resources, metadata, true));
      seeded.push(seedRun(store, "panel-dispatching", "dispatching", resources, metadata, true));
      seeded.push(seedRun(store, "panel-canceled", "canceled", resources, metadata, true));
    } });
    const lostSpawn = seeded.find((run) => run.state === "dispatching")!;
    f.addWorker("panel-orphan-worker", lostSpawn);
    f.addWorker("panel-spoof-wrong-origin", lostSpawn);
    f.threads.set("panel-spoof-wrong-origin", { ...f.threads.get("panel-spoof-wrong-origin")!, originPluginId: "other-plugin" });
    f.addWorker("panel-spoof-wrong-generation", lostSpawn);
    f.workerMetadata.set("panel-spoof-wrong-generation", { ...f.workerMetadata.get("panel-spoof-wrong-generation")!,
      generation: lostSpawn.generation + 1 });
    await f.recover();
    for (const prior of seeded) {
      const restored = value(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: prior.threadId }));
      expect(restored).toMatchObject({ run: { runId: prior.runId,
        state: prior.state === "canceled" ? "canceled" : "interrupted", workerState: "archived" }, settings: prior.panel!.settings });
      f.assertReleased(prior.captureId!);
    }
    expect(f.stopped).toContain("panel-orphan-worker"); expect(f.archived).toContain("panel-orphan-worker");
    for (const spoof of ["panel-spoof-wrong-origin", "panel-spoof-wrong-generation"]) {
      expect(f.stopped).not.toContain(spoof); expect(f.archived).not.toContain(spoof);
    }
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(f.host.harness.inspection.pendingInteractions).toEqual([]);
    f.assertOwnedCleanup();
  });
  it("aborts an in-flight collection on disposal without dispatching or publishing", async () => {
    const f = await fixture(); const gate = Promise.withResolvers<void>(); f.controls.captureGate = gate.promise;
    const runId = await f.prepare(); await f.consent(runId);
    const collecting = await f.blockedCalls.take((call) => call.method === "captureComparison");
    const database = f.host.bb.storage.database();
    await f.host.harness.lifecycle.dispose(); gate.resolve();
    expect(collecting.signal?.aborted).toBe(true);
    expect(f.disposalSnapshots.get(runId)).toMatchObject({ state: "interrupted", reportId: null, workerId: null, consent: null });
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(f.captures.size).toBe(0); expect(database.open).toBe(false);
  });

  it.each(["reload", "disable"] as const)("interrupts active work and releases source during %s", async (operation) => {
    const f = await fixture(); const running = await f.start();
    const originalHost = f.host; const captureId = f.ledger((store) => store.getRun(INVOKER, running.runId))!.captureId!;
    const gate = Promise.withResolvers<void>(); f.controls.readGate = gate.promise;
    const reading = f.context(running.runId, running.thread.id);
    const call = await f.blockedCalls.take((entry) => entry.method === "readCapture");
    if (operation === "reload") await f.reload();
    else await originalHost.harness.lifecycle.dispose(); // BB uses the same teardown for disable.
    gate.resolve();
    const outcome = await reading;
    expect(call.signal?.aborted).toBe(true); expect(outcome).toMatchObject({ status: "error" });
    expect(JSON.stringify(outcome)).not.toContain(SOURCE);
    expect(f.disposalSnapshots.get(running.runId)).toMatchObject({ state: "interrupted", reportId: null, consent: null });
    expect(f.cleanupSnapshots.every((run) => run.state === "interrupted")).toBe(true);
    expect(f.stopped).toContain(running.thread.id); expect(f.archived).toContain(running.thread.id);
    f.assertReleased(captureId); f.assertOwnedCleanup();
    if (operation === "reload") {
      expect(await f.getRun(running.runId)).toMatchObject({ state: "interrupted", reportId: null });
      await f.recover();
      expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
      expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
      expect(f.host.harness.inspection.experimental_hostRpcCalls.filter((entry) => entry.method === "readCapture")).toEqual([]);
    }
  });

  it("reconciles unfinished generations and terminal orphan workers without resuming or resending source", async () => {
    const states = ["prepared", "awaiting_consent", "collecting", "dispatching", "running", "validating", "canceled"] as const;
    const seeded: Run[] = [];
    const f = await fixture({ seed: (store, resources) => {
      for (const state of states) seeded.push(seedRun(store, `recovery-${state}`, state, resources));
    } });
    f.threads.set("metadata-only-unrelated", makeThreadResponse({ id: "metadata-only-unrelated", projectId: PROJECT,
      environmentId: ENVIRONMENT, providerId: execution.providerId, parentThreadId: INVOKER, originPluginId: "other-plugin" }));
    f.workerMetadata.set("metadata-only-unrelated", { schemaVersion: 1, runId: seeded[0]!.runId,
      invokingThreadId: seeded[0]!.threadId, generation: seeded[0]!.generation });
    const lostSpawn = seeded.find((run) => run.state === "dispatching")!;
    f.addWorker("orphan-return-not-persisted", lostSpawn);
    for (const id of ["wrong-lifecycle-owner", "visible-metadata-copy", "wrong-parent-metadata"]) f.addWorker(id, lostSpawn);
    f.threads.set("wrong-lifecycle-owner", { ...f.threads.get("wrong-lifecycle-owner")!, lifecycleOwnerThreadId: "unrelated-thread" });
    f.threads.set("visible-metadata-copy", { ...f.threads.get("visible-metadata-copy")!, visibility: f.threads.get(INVOKER)!.visibility });
    f.threads.set("wrong-parent-metadata", { ...f.threads.get("wrong-parent-metadata")!, parentThreadId: "unrelated-thread" });
    f.threads.set("unowned-hidden-thread", makeThreadResponse({ id: "unowned-hidden-thread", projectId: PROJECT,
      environmentId: ENVIRONMENT, providerId: execution.providerId, parentThreadId: INVOKER,
      lifecycleOwnerThreadId: INVOKER, visibility: "hidden", originPluginId: "hand-review" }));
    await f.recover();
    for (const prior of seeded) {
      const recovered = f.ledger((store) => store.getRun(prior.threadId, prior.runId));
      expect(recovered).toMatchObject({ state: prior.state === "canceled" ? "canceled" : "interrupted", reportId: null, consent: null });
      if (prior.workerId) {
        expect(f.stopped).toContain(prior.workerId); expect(f.archived).toContain(prior.workerId);
        expect(recovered?.workerState).toMatch(/^(stopped|archived)$/);
      }
      if (prior.captureId) f.assertReleased(prior.captureId);
      expect(f.ledger((store) => store.getCandidate(prior.threadId, prior.runId))).toBeNull();
    }
    expect(f.ledger((store) => store.listNonterminalRuns())).toEqual([]);
    expect(f.stopped).not.toContain("metadata-only-unrelated"); expect(f.archived).not.toContain("metadata-only-unrelated");
    expect(f.stopped).not.toContain("unowned-hidden-thread"); expect(f.archived).not.toContain("unowned-hidden-thread");
    for (const id of ["wrong-lifecycle-owner", "visible-metadata-copy", "wrong-parent-metadata"]) {
      expect(f.stopped).not.toContain(id); expect(f.archived).not.toContain(id);
    }
    expect(f.ledger((store) => store.getRun(lostSpawn.threadId, lostSpawn.runId))).toMatchObject({
      state: "interrupted", workerId: "orphan-return-not-persisted", workerState: "archived",
    });
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(f.host.harness.inspection.pendingInteractions).toEqual([]);
    expect(f.host.harness.inspection.experimental_hostRpcCalls.every((call) => call.method === "releaseCapture")).toBe(true);
    const stopped = [...f.stopped]; const archived = [...f.archived];
    const expectedWorkers = new Set([...seeded.flatMap((run) => run.workerId ? [run.workerId] : []), "orphan-return-not-persisted"]);
    expect(new Set(stopped)).toEqual(expectedWorkers); expect(new Set(archived)).toEqual(expectedWorkers);
    await f.recover(); expect(f.stopped).toEqual(stopped); expect(f.archived).toEqual(archived);
    f.assertOwnedCleanup();
  });

  it("limits startup interruption to persisted startup work rather than a newly consented run", async () => {
    let seeded!: Run;
    const f = await fixture({ seed: (store, resources) => { seeded = seedRun(store, "startup-only", "running", resources); } });
    const running = await f.start();
    const sourceReads = f.host.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "readCapture").length;
    await f.recover();
    expect(f.ledger((store) => store.getRun(seeded.threadId, seeded.runId))).toMatchObject({
      state: "interrupted", workerState: "archived", reportId: null, consent: null,
    });
    expect(await f.getRun(running.runId)).toMatchObject({ state: "running", reportId: null });
    expect(f.stopped).not.toContain(running.thread.id); expect(f.archived).not.toContain(running.thread.id);
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toEqual([]);
    expect(f.host.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "readCapture")).toHaveLength(sourceReads);
    f.assertReleased(seeded.captureId!);
    expect(value(await f.context(running.runId, running.thread.id)).items[0]!.text).toBe(SOURCE);
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: INVOKER, runId: running.runId });
    f.assertOwnedCleanup();
  });

  it("aborts source delivery only when the selected collector worker exits", async () => {
    const f = await fixture(); const running = await f.start();
    const captureId = f.ledger((store) => store.getRun(INVOKER, running.runId))!.captureId!;
    const gate = Promise.withResolvers<void>(); f.controls.readGate = gate.promise;
    const reading = f.context(running.runId, running.thread.id);
    const call = await f.blockedCalls.take((entry) => entry.method === "readCapture");
    await f.host.harness.behavior.experimental_emitHostWorkerExit("unrelated-host");
    expect(call.signal?.aborted).toBe(false);
    expect(await f.getRun(running.runId)).toMatchObject({ state: "running", reportId: null });
    await f.host.harness.behavior.experimental_emitHostWorkerExit(HOST);
    await f.waitRun(running.runId, (run) => run.state === "interrupted" && run.workerState === "archived");
    gate.resolve();
    const result = await reading;
    expect(call.signal?.aborted).toBe(true);
    expect(result).toMatchObject({ status: "error" }); expect(JSON.stringify(result)).not.toContain(SOURCE);
    expect(f.ledger((store) => store.getRun(INVOKER, running.runId))).toMatchObject({
      consent: null, reportId: null, failure: { code: "capture_unavailable" },
    });
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toEqual([]);
    f.assertReleased(captureId); f.assertOwnedCleanup();
  });

  it("keeps recovery workers stopping when the machine cannot confirm termination", async () => {
    let seeded!: Run;
    const f = await fixture({ seed: (store, resources) => { seeded = seedRun(store, "unconfirmed", "running", resources); } });
    f.controls.stop = async () => ({ ok: true, progress: "in-progress", status: "stopping" });
    await f.recover();
    expect(f.ledger((store) => store.getRun(seeded.threadId, seeded.runId))).toMatchObject({ state: "interrupted", workerState: "stopping", reportId: null });
    expect(f.cleanupSnapshots[0]).toMatchObject({ state: "interrupted", consent: null });
    f.assertReleased(seeded.captureId!); f.assertOwnedCleanup();
    await f.reload();
    expect(f.ledger((store) => store.getRun(seeded.threadId, seeded.runId))).toMatchObject({ state: "interrupted", workerState: "stopping" });
    await f.recover();
    expect(f.ledger((store) => store.getRun(seeded.threadId, seeded.runId))?.workerState).toBe("stopping");
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it("releases real collector scratch and its retained host-worker lease during startup recovery", async () => {
    const directory = mkdtempSync(join(tmpdir(), "hand-review-lifecycle-real-host-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const root = join(directory, "repository"); mkdirSync(root);
    const exec = promisify(execFile);
    const git = async (...args: string[]) => exec("git", ["-C", root, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" },
    });
    await git("init", "-b", "main");
    await git("config", "user.name", "Lifecycle fixture");
    await git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(root, "file.txt"), "base\n");
    await git("add", "file.txt"); await git("commit", "-m", "base");
    writeFileSync(join(root, "file.txt"), "final\n");
    const scratch = join(directory, "worker-scratch");
    const host = experimental_createHostEntryHarness(hostEntry, { experimental_paths: {
      dataDir: join(directory, "host-data"), tempDir: scratch,
    } });
    cleanups.push(() => host.experimental_dispose());
    const inspected = value(await host.experimental_call("inspectComparison", {
      schemaVersion: 1, rootPath: root, selectedRef: "refs/heads/main",
    }));
    const captured = value(await host.experimental_call("captureComparison", {
      schemaVersion: 1, rootPath: root, selectedRef: inspected.selectedRef,
      limits: DEFAULT_COLLECTION_LIMITS, expectedMetadata: inspected,
    }));
    expect(host.experimental_getRetainedWorkerLeaseCount()).toBe(1);
    expect(readdirSync(scratch)).not.toEqual([]);
    let seeded!: Run;
    const f = await fixture({
      releaseCapture: (input, call) => host.experimental_call("releaseCapture", input, { signal: call.signal }),
      seed: (store, resources) => {
        seeded = seedRun(store, "real-collector-recovery", "running", { ...resources,
          addCapture: () => ({ capture: captured, items: [], scratch, retainedLease: true }),
        }, inspected);
      },
    });
    await f.recover();
    expect(host.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    expect(readdirSync(scratch)).toEqual([]);
    expect(await host.experimental_call("readCapture", {
      schemaVersion: 1, captureId: captured.captureId, itemIds: [],
    })).toMatchObject({ status: "error", error: { code: "capture_unavailable" } });
    expect(f.ledger((store) => store.getRun(seeded.threadId, seeded.runId))).toMatchObject({
      state: "interrupted", workerState: "archived", reportId: null,
    });
    expect(f.host.harness.inspection.experimental_hostRpcCalls.every((call) =>
      call.hostId === HOST && call.method === "releaseCapture")).toBe(true);
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    f.assertOwnedCleanup();
  });
});

describe("historical review retention and deletion", () => {
  it("retains the original immutable report when a full rerun fails", async () => {
    const f = await fixture(); const first = await f.complete();
    const retained = structuredClone(first.report);
    const rerun = value(await f.rpc("rerunReview", { schemaVersion: 1, threadId: INVOKER, priorRunId: first.runId }));
    const selecting = await f.selection(rerun.runId);
    expect(selecting.payload.defaultSelection).toEqual({ repositoryId: first.report.comparison.repositoryId, selectedRef: metadata.selectedRef });
    await f.consent(rerun.runId); const spawned = await f.spawns.take((entry) => workerMetadataSchema.parse(entry.args.pluginMetadata).runId === rerun.runId);
    await f.waitRun(rerun.runId, (run) => run.state === "running"); await f.settle(spawned.thread, "failed");
    expect(await f.waitRun(rerun.runId, (run) => run.state === "failed")).toMatchObject({ reportId: null, failure: { code: "analysis_failed" } });
    expect(value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId: first.run.reportId! }))).toEqual(retained);
    expect(await f.getRun(first.runId)).toMatchObject({ state: "completed", reportId: first.run.reportId, generation: first.run.generation });
    await f.waitRun(rerun.runId, (run) => run.workerState === "archived");
    f.assertReleased(first.captureId); f.assertReleased("capture-2"); f.assertOwnedCleanup();
  });

  it("deletes retained evidence while preserving the completed run and durable report tombstone", async () => {
    const f = await fixture(); const completed = await f.complete();
    expect(completed.report.report.evidence.length).toBeGreaterThan(0);
    const reportId = completed.run.reportId!; const evidenceId = completed.report.report.evidence[0]!.evidenceId;
    const callsBefore = f.host.harness.inspection.experimental_hostRpcCalls.length;
    const deletion = value(await f.rpc("deleteReport", { schemaVersion: 1, threadId: INVOKER, reportId, confirmed: true }));
    expect(await f.getRun(completed.runId)).toMatchObject({ state: "completed", reportId, comparison: null });
    const tombstone = value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId }));
    expect(tombstone).toMatchObject({ state: "deleted", reportId, deletedAt: deletion.deletedAt });
    expect(value(await f.rpc("getEvidence", { schemaVersion: 1, threadId: INVOKER, reportId, evidenceId }))).toMatchObject({ state: "deleted" });
    expect(f.ledger((store) => store.getEvidence(INVOKER, reportId, evidenceId))).toBeNull();
    expect(f.host.harness.inspection.experimental_hostRpcCalls).toHaveLength(callsBefore);
    await f.reload();
    expect(value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId }))).toEqual(tombstone);
    expect(await f.submit(completed.runId, completed.thread.id, completed.captureId)).toMatchObject({ status: "error" });
    await f.settle(completed.thread);
    expect(value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId }))).toEqual(tombstone);
    f.assertReleased(completed.captureId); f.assertOwnedCleanup();
  });

  it("deletes invoking-thread reports and active work without touching another thread's report", async () => {
    const f = await fixture(); const first = await f.complete(); const unrelated = await f.complete("unrelated-thread");
    const runId = value(await f.rpc("rerunReview", { schemaVersion: 1, threadId: INVOKER, priorRunId: first.runId })).runId;
    await f.selection(runId); await f.consent(runId);
    const pending = await f.spawns.take((entry) => workerMetadataSchema.parse(entry.args.pluginMetadata).runId === runId);
    await f.waitRun(runId, (run) => run.state === "running");
    const captureId = f.ledger((store) => store.getRun(INVOKER, runId))!.captureId!;
    const event = await f.host.harness.behavior.emitThreadEvent("thread.deleted", { thread: f.threads.get(INVOKER)! });
    expect(event.errors).toEqual([]);
    expect(await f.rpc("getRun", { schemaVersion: 1, threadId: INVOKER, runId })).toMatchObject({ status: "error", error: { code: "not_found" } });
    expect(value(await f.rpc("getReport", { schemaVersion: 1, threadId: INVOKER, reportId: first.run.reportId! }))).toMatchObject({ state: "unavailable" });
    expect(f.ledger((store) => store.getRun(INVOKER, first.runId))).toBeNull();
    expect(f.ledger((store) => store.getReport("unrelated-thread", unrelated.run.reportId!))).toEqual(unrelated.report);
    expect(f.ledger((store) => store.getCandidate(INVOKER, runId))).toBeNull();
    f.assertReleased(captureId); f.assertReleased(first.captureId);
    expect(f.stopped).toContain(pending.thread.id); f.assertOwnedCleanup();
    await f.settle(pending.thread);
    expect(await f.submit(runId, pending.thread.id, captureId)).toMatchObject({ status: "error" });
    expect(f.ledger((store) => store.getRun(INVOKER, runId))).toBeNull();
  });
});
