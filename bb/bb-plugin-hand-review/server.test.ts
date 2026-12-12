import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createFakePluginHost, makeHostResponse, makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext, makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi, MessageDispatchHookContext, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import plugin from "./server";
import {
  DEFAULT_COLLECTION_LIMITS, DEFAULT_COLLECTION_POLICY, DEFAULT_DISCLOSURE, LIMITS,
  captureSchema, consentViewSchema, handReviewContextOutputSchema, handReviewSubmitOutputSchema,
  hostContract, invalidationSchema, reportProposalSchema, rpcContract, selectionInteractionSchema, serializedBytes, workerMetadataSchema,
  type AnalysisThreadSpawnArgs, type Capture, type EvidenceRequest, type Outcome, type ReportProposal,
  type PanelLaunch, type ReviewError, type RpcInput, type RpcOutput, type TextItem,
} from "./contract";

const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of close.splice(0).reverse()) await dispose(); });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const threadCallSchema = z.object({ threadId: z.string() });
const nativeCallSchema = z.object({ method: z.string(), input: z.unknown().optional() });
const source = "export const reviewed = true;\n";
const baseSource = "export const reviewed = false;\n";
function deferred<T>() { return Promise.withResolvers<T>(); }
const head = { activePromptMode: null, contextWindowUsage: null, extensionStates: {}, modelFallback: null,
  pendingTodos: null, providerCommands: null, sessionOptions: null };
const effective = { model: "model", permissionMode: "auto" as const, reasoningLevel: "high" as const,
  serviceTier: "default" as const, source: "client/turn/start" as const };
type Environment = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;
const environment = { id: "env", projectId: "project", hostId: "host", path: "/checkout", name: "Fixture",
  branchName: "feature", baseBranch: "main", defaultBranch: "main", mergeBaseBranch: null,
  additionalPaths: [], createdAt: 1, updatedAt: 1, environmentProviderId: null,
  environmentProviderInstanceKey: null, environmentProviderSelection: null, heldBy: null,
  hostLifecycle: "active" as const, isGitRepo: true, isWorktree: false,
  lifecycle: { phase: "active" as const, retireAt: null, teardown: null }, managed: false,
  status: "ready" as const, statusMessage: null, workspaceProvisionType: "unmanaged" as const };
function success<T>(result: Outcome<T>): T {
  if (result.status === "error") throw new Error(JSON.stringify(result.error));
  return result.value;
}
async function until<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Expected coordinator action did not occur");
}
function proposal(): ReportProposal {
  return reportProposalSchema.parse({ schemaVersion: 1, groups: [{ id: "purpose", title: "Expose a value",
    explanation: "Exports a value used by consumers.", attention: "medium", attentionReason: "Consumers observe this value.",
    keyToReview: "Confirm the intended contract.", files: [{ pathId: "p0" }], crossReferences: [], questions: [], influence: [] }],
    unclassified: { files: [], reason: null }, analyzedPathIds: ["p0"], evidenceRequests: [],
    investigation: { completeness: "not_performed", additionalFilesRead: 0, additionalTextBytes: 0,
      elapsedMilliseconds: 0, limitsReached: [], unfinishedWork: [] } });
}

async function fixture(options: { empty?: boolean; catalogSize?: number; roots?: number; emptyText?: boolean; twoSides?: boolean; nonGit?: boolean } = {}) {
  const state = {
    metadata: { schemaVersion: 1 as const, repositoryRoot: "/canonical/repo", selectedRef: "refs/heads/main",
      targetCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "c".repeat(40) },
    effective: { ...effective }, workerProvider: "provider", workerEnvironment: "env", workerProject: "project",
    invokerEnvironment: "env", environment: structuredClone(environment), captureCount: 0, workerCount: 0,
    captures: new Map<string, { capture: Capture; items: TextItem[] }>(),
    workers: new Map<string, PluginThreadEventPayloads["thread.created"]["thread"]>(),
    released: new Set<string>(), captureChanged: false,
    workerMetadata: new Map<string, z.infer<typeof workerMetadataSchema>>(),
    beforeCapture: null as null | (() => void),
    beforeRead: null as null | (() => void | Promise<void>),
    beforeEvidence: null as null | (() => void | Promise<void>),
    beforeValidation: null as null | (() => void | Promise<void>),
    beforeInspect: null as null | (() => void | Promise<void>),
    evidenceOverride: null as null | ((references: readonly EvidenceRequest[]) => unknown),
    viewed: new Map<string, string>(), nativeUnavailable: false,
    hostDelays: new Map<string, number>(), hostAborted: new Set<string>(), hostFailures: new Map<string, ReviewError>(),
  };
  const launchChanges = new Set<() => void>();
  const branches: { ref: string; label: string; kind: "local" | "remote" }[] = Array.from({ length: options.catalogSize ?? 2 }, (_, index) => ({
    ref: index === 0 ? "refs/heads/main" : `refs/heads/branch-${index}-${"x".repeat(options.catalogSize ? 100 : 0)}`,
    label: index === 0 ? "main" : `branch-${index}`, kind: "local" as const,
  }));
  const repositories = Array.from({ length: options.roots ?? 1 }, (_, index) => ({ label: index === 0 ? "" : `Repository ${index}`,
    rootPath: index === 0 ? "/checkout" : `/checkout/extra-${index}`, source: index === 0 ? "main" as const : "folder" as const }));
  const f = createFakePluginHost({ pluginId: "hand-review", agentSkillIds: ["hand-review"], sdk: {
    subscribe: ({ callback }) => {
      const wake = () => callback({} as never);
      launchChanges.add(wake);
      return () => { launchChanges.delete(wake); };
    },
    threads: {
      get: async ({ threadId }) => {
        if (threadId.startsWith("panel-")) throw new Error("A panel owner is not a BB thread");
        return threadId === "invoker" ? makeThreadResponse({ id: threadId, projectId: "project", environmentId: state.invokerEnvironment, providerId: "provider" })
          : makeThreadResponse({ ...state.workers.get(threadId), id: threadId, projectId: state.workerProject,
            environmentId: state.workerEnvironment, providerId: state.workerProvider });
      },
      defaultExecutionOptions: async () => state.effective,
      experimental_headState: async () => head,
      spawn: async (args) => {
        const worker = makeThreadResponse({ id: `worker-${++state.workerCount}`, projectId: args.projectId, environmentId: "env",
          providerId: args.providerId, parentThreadId: args.parentThreadId ?? null, lifecycleOwnerThreadId: args.lifecycleOwnerThreadId ?? null,
          originPluginId: "hand-review", visibility: args.visibility, createdAt: Date.now() });
        state.workers.set(worker.id, worker);
        state.workerMetadata.set(worker.id, workerMetadataSchema.parse(args.pluginMetadata));
        return worker;
      },
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      stop: async () => ({ ok: true, progress: "complete", status: "idle" }),
      list: async () => [],
      getPluginMetadata: async ({ threadId }) => state.workerMetadata.get(threadId) ?? {},
    },
    projects: {
      get: async ({ projectId }) => ({ id: projectId, name: "Selected project", kind: "standard", gitRemoteUrl: null,
        createdAt: 1, updatedAt: 1, sources: [{ id: "source", projectId, hostId: "host", path: repositories[0]!.rootPath,
          isDefault: true, type: "local_path", createdAt: 1, updatedAt: 1 }] }),
      defaultExecutionOptions: async () => ({ providerId: "provider", model: state.effective.model,
        permissionMode: state.effective.permissionMode, reasoningLevel: state.effective.reasoningLevel, serviceTier: state.effective.serviceTier }),
      branches: async () => ({ branches: ["main", "feature"], remoteBranches: ["origin/release"],
        branchesTruncated: false, remoteBranchesTruncated: false,
        checkout: { kind: "branch", branchName: "feature", headSha: state.metadata.headCommit },
        defaultBranch: "main", defaultBranchRelation: "equal", defaultWorktreeBaseBranch: "main",
        hasUncommittedChanges: true, isWorktree: false, operation: { kind: "none" }, originDefaultBranch: "origin/main", selectedBranch: null }),
    },
    environments: {
      get: async () => state.environment,
      list: async () => [],
      experimental_create: async () => state.environment,
      listProviders: async () => ["project-checkout", "git-worktree"].map((id) => ({
        id, displayName: id, pluginId: "bb", acceptsEmptyInputs: true, availability: { status: "available" as const },
        description: null, icon: null, inputs: null, logoUrl: null, machineAvailability: {}, machineProviderId: null,
        requires: { gitCheckout: true, gitRemote: false, projectCheckout: true, projectless: false },
      })),
    },
    hosts: { get: async ({ hostId }) => makeHostResponse({ id: hostId, name: "Owning machine", status: "connected" }) },
    plugins: { callRpc: async ({ method, input }) => {
      if (method === "repos") return { repos: repositories };
      if (state.nativeUnavailable) throw new Error("Native Git unavailable");
      const request = input as { path?: string; revision?: string; paths?: string[]; query?: { side: string; path: string } };
      if (method === "files") {
        const file = [...state.captures.values()].at(-1)!.capture.manifest.files[0]!;
        return { outcome: "available", truncated: false, shortstat: "", mergeBaseRef: state.metadata.mergeBaseCommit,
          repos: [{ label: "Repository", rootPath: "/canonical/repo", source: "main", error: null }],
          files: [{ path: file.path, previousPath: null, changeKind: file.changeKind, binary: false, origin: file.origin,
            additions: 1, deletions: options.twoSides ? 1 : 0, loadMode: "auto", revision: "opaque captured revision" }],
          initialPatches: [{ path: file.path, truncated: false, patch: options.twoSides
            ? "diff --git a/source.ts b/source.ts\nindex aaa..bbb 100644\n--- a/source.ts\n+++ b/source.ts\n@@ -1 +1 @@\n-before\n+after\n"
            : "diff --git a/source.ts b/source.ts\nnew file mode 100644\nindex 0000000..bbb\n--- /dev/null\n+++ b/source.ts\n@@ -0,0 +1 @@\n+after\n" }] };
      }
      if (method === "fileSide") {
        const text = request.query?.side === "old" ? options.twoSides ? baseSource : null : source;
        return text === null ? { outcome: "unavailable", code: "ENOENT", message: "Absent side" }
          : { outcome: "available", file: { path: "source.ts", content: text, contentEncoding: "utf8", sizeBytes: Buffer.byteLength(text) } };
      }
      if (method === "viewed") return { files: [...state.viewed].map(([path, revision]) => ({ path, revision })) };
      if (method === "markViewed") { state.viewed.set(request.path!, request.revision!); return { ok: true }; }
      if (method === "clearViewed") {
        if (!request.path) throw new Error("Target-wide clear is forbidden");
        state.viewed.delete(request.path); return { ok: true };
      }
      throw new Error(`Unexpected native mutation/read ${method}`);
    } },
  }, experimental_callHostRpc: async ({ method, input, hostId, signal, timeoutMs }) => {
    expect(hostId).toBe("host");
    // The SDK fake forwards deadlines but does not enforce them. Model cancellable host work here.
    const delay = state.hostDelays.get(method);
    if (delay !== undefined) {
      const { promise, resolve, reject } = deferred<void>();
      const cancel = (reason: unknown) => { state.hostAborted.add(method); cleanup(); reject(reason); };
      const abort = () => cancel(signal?.reason);
      const work = setTimeout(() => { cleanup(); resolve(); }, delay);
      const deadline = setTimeout(() => cancel(new Error("host plugin call exceeded its deadline")), timeoutMs ?? 30_000);
      function cleanup() {
        clearTimeout(work);
        clearTimeout(deadline);
        signal?.removeEventListener("abort", abort);
      }
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      await promise;
    }
    const hostFailure = state.hostFailures.get(method);
    if (hostFailure) return { schemaVersion: 1, status: "error", error: hostFailure };
    switch (method) {
      case "inspectRepository": {
        const parsed = hostContract.inspectRepository.input.parse(input);
        if (options.nonGit) return { schemaVersion: 1, status: "error", error: { schemaVersion: 1,
          code: "repository_unavailable", message: "The project source is not a Git repository.", retryable: false } };
        const index = repositories.findIndex((repository) => repository.rootPath === parsed.rootPath);
        return { schemaVersion: 1, status: "ok", value: { schemaVersion: 1,
          repositoryRoot: index === 0 ? "/canonical/repo" : `/canonical/extra-${index}`, objectFormat: "sha1", branches,
          branchesTruncated: false } };
      }
      case "inspectComparison": {
        const parsed = hostContract.inspectComparison.input.parse(input);
        await state.beforeInspect?.();
        return { schemaVersion: 1, status: "ok", value: { ...state.metadata, repositoryRoot: parsed.rootPath, selectedRef: parsed.selectedRef } };
      }
      case "captureComparison": {
        const parsed = hostContract.captureComparison.input.parse(input);
        state.beforeCapture?.();
        if (JSON.stringify(parsed.expectedMetadata) !== JSON.stringify({ ...state.metadata, repositoryRoot: parsed.rootPath, selectedRef: parsed.selectedRef })) {
          return { schemaVersion: 1, status: "error", error: { schemaVersion: 1, code: "comparison_changed", message: "Comparison changed before source read", retryable: true } };
        }
        const captureId = `capture-${++state.captureCount}`;
        const text = options.emptyText ? "" : source;
        const items: TextItem[] = options.empty ? [] : [{ schemaVersion: 1, itemId: `${captureId}-source`, pathId: "p0",
          path: "source.ts", kind: "source", side: "final", digest: digest(text), text, byteLength: Buffer.byteLength(text),
          lineCount: text === "" ? 0 : 1, complete: true }];
        if (options.twoSides && !options.empty) items.unshift({ schemaVersion: 1, itemId: `${captureId}-base`, pathId: "p0",
          path: "source.ts", kind: "source", side: "base", digest: digest(baseSource), text: baseSource,
          byteLength: Buffer.byteLength(baseSource), lineCount: 1, complete: true });
        const revision = { schemaVersion: 1, oldPath: options.twoSides ? "source.ts" : null, newPath: "source.ts",
          base: options.twoSides ? { mode: "100644", content: { state: "present", digest: digest(baseSource), byteLength: Buffer.byteLength(baseSource) } }
            : { mode: null, content: { state: "absent" } },
          final: { mode: "100644", content: { state: "present", digest: digest(text), byteLength: Buffer.byteLength(text) } } };
        const capture = captureSchema.parse({ schemaVersion: 1, captureId, comparison: parsed.expectedMetadata, capturedAt: Date.now(),
          fingerprint: digest(captureId), limits: DEFAULT_COLLECTION_LIMITS,
          manifest: { schemaVersion: 1, completeness: "complete", remainingCount: 0, limitsReached: [], files: options.empty ? [] : [{
            schemaVersion: 1, pathId: "p0", path: "source.ts", previousPath: null, changeKind: options.twoSides ? "modified" : "added", binary: false,
            origin: options.twoSides ? "tracked" : "untracked", revision, revisionFingerprint: digest(JSON.stringify(revision)), textItemIds: items.map((item) => item.itemId), omissionReasons: [],
          }] } });
        state.captures.set(captureId, { capture, items });
        return { schemaVersion: 1, status: "ok", value: capture };
      }
      case "readCapture": {
        const parsed = hostContract.readCapture.input.parse(input);
        await state.beforeRead?.();
        return { schemaVersion: 1, status: "ok", value: { schemaVersion: 1, captureId: parsed.captureId,
          items: state.captures.get(parsed.captureId)!.items } };
      }
      case "validateEvidence": {
        const parsed = hostContract.validateEvidence.input.parse(input);
        await state.beforeEvidence?.();
        if (state.evidenceOverride) return state.evidenceOverride(parsed.references);
        return { schemaVersion: 1, status: "ok", value: { schemaVersion: 1, results: parsed.references.map((reference) => ({
          schemaVersion: 1, state: "validated", evidence: { ...reference, captureId: parsed.captureId, mode: "100644",
            byteLength: Buffer.byteLength(reference.side === "base" ? baseSource : options.emptyText ? "" : source), lineCount: options.emptyText ? 0 : 1,
            validation: "validated", validatedAt: Date.now(), unavailableReason: null },
        })) } };
      }
      case "validateCapture": {
        const parsed = hostContract.validateCapture.input.parse(input);
        await state.beforeValidation?.();
        return { schemaVersion: 1, status: "ok", value: state.captureChanged ? { schemaVersion: 1, state: "changed",
          mismatches: [{ kind: "content", path: "source.ts", message: "Changed final source" }] }
          : { schemaVersion: 1, state: "matching", fingerprint: state.captures.get(parsed.captureId)!.capture.fingerprint } };
      }
      case "releaseCapture": {
        const parsed = hostContract.releaseCapture.input.parse(input);
        state.released.add(parsed.captureId);
        return { schemaVersion: 1, status: "ok", value: { schemaVersion: 1, released: true } };
      }
      case "readEvidence": {
        const parsed = hostContract.readEvidence.input.parse(input);
        const text = parsed.evidence.side === "base" ? baseSource : source;
        return { schemaVersion: 1, status: "ok", value: { schemaVersion: 1, state: "available", evidence: parsed.evidence, text,
          source: parsed.evidence.side === "base" ? "verified_base" : "verified_final" } };
      }
      default: throw new Error(`Unexpected host method ${method}`);
    }
  } });
  close.push(() => f.harness.lifecycle.dispose());
  await plugin(f.bb);
  async function rpc<K extends keyof typeof rpcContract>(method: K, input: RpcInput<K>): Promise<RpcOutput<K>> {
    return await f.harness.behavior.callRpc(method, input) as RpcOutput<K>;
  }
  async function start() {
    const prepared = success(await rpc("prepareReview", { schemaVersion: 1, threadId: "invoker" }));
    await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId === prepared.runId));
    return prepared.runId;
  }
  async function inspect(runId: string, repositoryId = "r0", selectedRef = "refs/heads/main") {
    return success(await rpc("inspectSelection", { schemaVersion: 1, threadId: "invoker", runId, repositoryId, selectedRef }));
  }
  async function consent(runId: string) {
    const view = await inspect(runId);
    const interaction = f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId === runId)!;
    f.harness.behavior.submitInteraction(interaction.id, { schemaVersion: 1, runId, repositoryId: "r0", selectedRef: "refs/heads/main",
      preflightId: view.preflightId, consent: true });
    await until(() => {
      const row = f.bb.storage.database().prepare("SELECT state FROM hand_review_runs WHERE run_id = ?").get(runId) as { state: string };
      return ["running", "completed", "failed"].includes(row.state) ? row.state : undefined;
    });
    return view;
  }
  async function context(runId: string, workerId = `worker-${state.workerCount}`) {
    const value = await f.harness.behavior.callAgentTool("hand_review_context", { schemaVersion: 1, runId }, { threadId: workerId, projectId: "project" });
    if (typeof value !== "string") throw new Error("Expected structured JSON tool output");
    return handReviewContextOutputSchema.parse(JSON.parse(value));
  }
  async function submit(runId: string, value = proposal(), workerId = `worker-${state.workerCount}`) {
    const captureId = state.captures.size ? [...state.captures.keys()].at(-1)! : "missing";
    const output = await f.harness.behavior.callAgentTool("hand_review_submit", { schemaVersion: 1, runId, captureId, proposal: value },
      { threadId: workerId, projectId: "project" });
    if (typeof output !== "string") throw new Error("Expected structured JSON tool output");
    return handReviewSubmitOutputSchema.parse(JSON.parse(output));
  }
  async function settle(workerId = `worker-${state.workerCount}`) {
    return f.harness.behavior.emitThreadEvent("thread.idle", { thread: state.workers.get(workerId)!, lastAssistantText: "Review complete" });
  }
  return { ...f, state, rpc, start, inspect, consent, context, submit, settle, branches, repositories, launchChanges };
}

interface PanelRunner {
  bb: BbPluginApi;
  rpc<K extends keyof typeof rpcContract>(method: K, input: RpcInput<K>): Promise<RpcOutput<K>>;
}
describe("panel-owned review analysis", () => {
  const launch: PanelLaunch = { schemaVersion: 1, panelId: "panel-review", projectId: "project", hostId: "host",
    workspace: "checkout", headRef: "HEAD", comparisonRef: "refs/heads/main",
    execution: { schemaVersion: 1, providerId: "provider", model: "model", permissionMode: "auto",
      reasoningLevel: "high", serviceTier: "default", sessionOptions: {} } };
  type SessionSelections = PanelLaunch["execution"]["sessionOptions"];
  const sessionOptions = [
    { id: "choice", label: "Choice", type: "select" as const, value: "x", values: [{ id: "x", label: "X" }, { id: "y", label: "Y" }] },
    { id: "switch", label: "Switch", type: "boolean" as const, value: true },
  ];
  function model(name = "model", options?: typeof sessionOptions) {
    return { id: name, model: name, displayName: name, description: "Selected review model", isDefault: true,
      reasoningDiscovery: "known" as const, defaultReasoningEffort: "high",
      supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
      ...(options === undefined ? {} : { sessionOptions: options }) };
  }
  async function panelFixture(options: Parameters<typeof fixture>[0] = {}) {
    const f = await fixture(options);
    f.harness.sdk.stub("providers.models", async () => ({ models: [model(f.state.effective.model)], selectedOnlyModels: [] }));
    return f;
  }
  it("dispatches a metadata-correlated pending standalone worker without repository I/O", async () => {
    const f = await panelFixture();
    const blocked = deferred<void>();
    const validation = vi.fn(async () => blocked.promise);
    f.harness.sdk.stub("threads.spawn", async (args: AnalysisThreadSpawnArgs) => {
      const worker = makeThreadResponse({ id: "worker-1", projectId: "project", environmentId: "env", providerId: "provider",
        parentThreadId: null, lifecycleOwnerThreadId: null, originPluginId: "hand-review", visibility: "hidden" });
      f.state.workerCount = 1;
      f.state.workers.set(worker.id, worker);
      f.state.workerMetadata.set(worker.id, workerMetadataSchema.parse(args.pluginMetadata));
      f.state.beforeInspect = validation;
      f.state.beforeValidation = validation;
      const calls = f.harness.inspection.experimental_hostRpcCalls.length;
      const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
      try {
        expect(await hook(makeMessageDispatchHookContext({ thread: worker, project: { id: "project" },
          environment, host: { id: "host" }, environmentIntent: { kind: "environment", environmentId: "env" },
          requestedExecution: { providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default" },
          originPluginId: "hand-review", parentThreadId: null, input: { text: args.prompt } })))
          .toEqual({ action: "proceed" });
        expect(validation).not.toHaveBeenCalled();
        expect(f.harness.inspection.experimental_hostRpcCalls).toHaveLength(calls);
        const early = await f.context(workerMetadataSchema.parse(args.pluginMetadata).runId);
        expect(early).toMatchObject({ status: "error", error: { code: "not_ready" } });
        expect(JSON.stringify(early)).not.toContain(source);
      } finally {
        f.state.beforeInspect = null;
        f.state.beforeValidation = null;
        blocked.resolve();
      }
      return worker;
    });
    const run = await running(f);
    f.state.captureChanged = true;
    const result = await f.context(run.runId);
    expect(result).toMatchObject({ status: "error", error: { code: "capture_inconsistent" } });
    expect(JSON.stringify(result)).not.toContain(source);
  });
  it.each(["timeout", "failure"] as const)("rejects pending standalone metadata %s inside the dispatch boundary", async (failure) => {
    const f = await panelFixture();
    const dispatched = deferred<unknown>();
    f.harness.sdk.stub("threads.spawn", async (args: AnalysisThreadSpawnArgs) => {
      const worker = makeThreadResponse({ id: "worker-1", projectId: "project", environmentId: "env", providerId: "provider",
        parentThreadId: null, lifecycleOwnerThreadId: null, originPluginId: "hand-review", visibility: "hidden" });
      f.state.workerCount = 1;
      f.state.workers.set(worker.id, worker);
      f.state.workerMetadata.set(worker.id, workerMetadataSchema.parse(args.pluginMetadata));
      const gate = deferred<unknown>();
      let metadataSignal: AbortSignal | undefined;
      f.harness.sdk.stub("threads.getPluginMetadata", async ({ signal }) => {
        metadataSignal = signal;
        if (failure === "failure") throw new Error("Metadata unavailable");
        return gate.promise;
      });
      const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
      vi.useFakeTimers();
      try {
        let decided = false;
        const pending = Promise.resolve(hook(makeMessageDispatchHookContext({ thread: worker, originPluginId: "hand-review", parentThreadId: null })))
          .then((decision) => { decided = true; return decision; });
        if (failure === "timeout") {
          await vi.advanceTimersByTimeAsync(7999);
          expect(decided).toBe(false);
          expect(metadataSignal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(metadataSignal?.aborted).toBe(true);
        }
        dispatched.resolve(await pending);
      } catch (value) {
        dispatched.reject(value);
      } finally {
        gate.resolve(args.pluginMetadata);
        vi.useRealTimers();
        f.harness.sdk.stub("threads.getPluginMetadata", async ({ threadId }) => f.state.workerMetadata.get(threadId) ?? {});
      }
      return worker;
    });
    success(await f.rpc("startReview", launch));
    expect(await dispatched.promise).toMatchObject({ action: "reject" });
  });
  it.each<{ label: string; overrides: SessionSelections; expected: { choice: string; switch: boolean }; selectedOnly: boolean }>([
    { label: "defaults", overrides: {}, expected: { choice: "x", switch: true }, selectedOnly: false },
    { label: "partial overrides", overrides: { choice: "y" }, expected: { choice: "y", switch: true }, selectedOnly: false },
    { label: "selected-only model overrides", overrides: { choice: "y", switch: false }, expected: { choice: "y", switch: false }, selectedOnly: true },
  ])("persists $label and validates the same session options in its hidden worker", async ({ overrides, expected, selectedOnly }) => {
    const f = await panelFixture();
    const selected = model("model", sessionOptions);
    f.harness.sdk.stub("providers.models", async () => ({
      models: selectedOnly ? [] : [selected], selectedOnlyModels: selectedOnly ? [selected] : [],
    }));
    f.harness.sdk.stub("threads.experimental_headState", async () => ({ ...head, sessionOptions: [
      { id: "choice", label: "Choice", category: null, description: null, type: "select", value: expected.choice,
        pendingValue: null, values: [{ id: "x", label: "X", group: null, description: null }, { id: "y", label: "Y", group: null, description: null }] },
      { id: "switch", label: "Switch", category: null, description: null, type: "boolean", value: expected.switch, pendingValue: null },
    ] }));
    const requested = { ...launch, execution: { ...launch.execution, sessionOptions: overrides } };
    const settings = { ...launch, execution: { ...launch.execution, sessionOptions: expected } };
    const run = await running(f, requested);
    expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId }))).toEqual({ run, settings });
    expect(f.harness.inspection.sdk.callsTo("providers.models")[0]![0]).toMatchObject({
      environmentId: "env", providerId: "provider", selectedModel: "model",
    });
    const spawns = f.harness.inspection.sdk.callsTo("threads.spawn");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]![0]).toMatchObject({ visibility: "hidden", sessionOptions: expected });
    expect(spawns[0]![0]).not.toHaveProperty("parentThreadId");
    expect(spawns[0]![0]).not.toHaveProperty("lifecycleOwnerThreadId");
    const context = success(await f.context(run.runId));
    expect(context.execution).toEqual(settings.execution);
    expect(context.items[0]!.text).toBe(source);
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
  });
  it.each<{ label: string; overrides: SessionSelections }>([
    { label: "unknown option", overrides: { unknown: true } },
    { label: "unsupported select value", overrides: { choice: "missing" } },
    { label: "boolean for select", overrides: { choice: false } },
    { label: "string for boolean", overrides: { switch: "false" } },
  ])("rejects $label before capturing source or spawning a worker", async ({ overrides }) => {
    const f = await panelFixture();
    f.harness.sdk.stub("providers.models", async () => ({ models: [model("model", sessionOptions)], selectedOnlyModels: [] }));
    expect(await f.rpc("startReview", { ...launch, execution: { ...launch.execution, sessionOptions: overrides } }))
      .toMatchObject({ status: "error", error: { code: "configuration_unavailable" } });
    expect(f.state.captureCount).toBe(0);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId }))).toEqual({ run: null, settings: null });
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
  });
  it.each(["catalog unavailable", "selected model missing", "invalid select default"] as const)(
    "rejects %s before capturing source or spawning a worker", async (failure) => {
      const f = await panelFixture();
      f.harness.sdk.stub("providers.models", async () => {
        if (failure === "catalog unavailable") throw new Error("Provider catalog unavailable");
        return { models: failure === "selected model missing" ? [model("other-model")] : [model("model", [
          { id: "choice", label: "Choice", type: "select", value: "missing", values: [{ id: "x", label: "X" }] },
        ])], selectedOnlyModels: [] };
      });
      expect(await f.rpc("startReview", launch)).toMatchObject({ status: "error", error: { code: "configuration_unavailable" } });
      expect(f.state.captureCount).toBe(0);
      expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
      expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId }))).toEqual({ run: null, settings: null });
      expect(f.harness.inspection.pendingInteractions).toEqual([]);
    },
  );
  it.each([
    { checkout: { kind: "detached" as const, headSha: "b".repeat(40) }, code: "invalid_selection" },
    { checkout: { kind: "unborn" as const, branchName: "main" }, code: "unborn_head" },
  ])("rejects unusable current checkout $checkout.kind without provisioning or dispatch", async ({ checkout, code }) => {
    const f = await panelFixture();
    const branches = await f.bb.sdk.projects.branches({ projectId: "project", hostId: "host" });
    f.harness.sdk.stub("projects.branches", async () => ({ ...branches, checkout }));
    expect(await f.rpc("startReview", launch)).toMatchObject({ status: "error", error: { code, message: expect.any(String) } });
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
  });
  it("keeps independent panel generations and cancels only the selected panel's worker", async () => {
    const f = await panelFixture();
    const first = await running(f);
    const otherSettings = { ...launch, panelId: "panel-other" };
    const second = await running(f, otherSettings);
    function workerIdFor(runId: string) {
      for (const [workerId, metadata] of f.state.workerMetadata) {
        if (metadata.runId === runId) return workerId;
      }
      throw new Error(`No fixture worker belongs to run ${runId}`);
    }
    const firstWorkerId = workerIdFor(first.runId);
    const secondWorkerId = workerIdFor(second.runId);
    expect(second.runId).not.toBe(first.runId);
    expect(first.generation).toBe(1); expect(second.generation).toBe(1);
    expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId })))
      .toEqual({ run: first, settings: launch });
    expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: otherSettings.panelId })))
      .toEqual({ run: second, settings: otherSettings });
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: first.threadId, runId: first.runId });
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: second.threadId, runId: second.runId })).state).toBe("running");
    expect(success(await f.context(second.runId, secondWorkerId)).items[0]!.text).toBe(source);
    const stopped = f.harness.inspection.sdk.callsTo("threads.stop").map((call) => threadCallSchema.parse(call[0]).threadId);
    expect(stopped).toContain(firstWorkerId); expect(stopped).not.toContain(secondWorkerId);
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
  });
  it("reports a non-Git project source without creating an environment or worker", async () => {
    const f = await panelFixture({ nonGit: true });
    expect(await f.rpc("startReview", launch)).toMatchObject({ status: "error", error: {
      code: "repository_unavailable", message: "The project source is not a Git repository.",
    } });
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.state.workerCount).toBe(0);
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
  });
  it("surfaces machine-specific provider unavailability before provisioning", async () => {
    const f = await panelFixture();
    const providers = await f.bb.sdk.environments.listProviders({ projectId: "project", hostId: "host" });
    f.harness.sdk.stub("environments.listProviders", async () => providers.map((provider) => ({
      ...provider, machineAvailability: { host: { status: "unavailable" as const, message: "Checkout provider needs setup" } },
    })));
    const options = success(await f.rpc("panelOptions", { schemaVersion: 1, projectId: "project" }));
    expect(options.workspaces.find((workspace) => workspace.value === "checkout")).toMatchObject({
      available: false, reason: "Checkout provider needs setup",
    });
    expect(await f.rpc("startReview", launch)).toMatchObject({ status: "error", error: {
      code: "configuration_unavailable", message: "Checkout provider needs setup",
    } });
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.state.workerCount).toBe(0);
  });
  it("rejects queued execution drift and keeps the failed run inside its panel", async () => {
    const f = await panelFixture();
    const run = await running(f);
    const context = makeMessageDispatchHookContext({ thread: f.state.workers.get("worker-1"), project: { id: "project" },
      environment, host: { id: "host" }, environmentIntent: { kind: "environment", environmentId: "env" },
      requestedExecution: { providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default" },
      originPluginId: "hand-review", parentThreadId: null });
    const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    expect(await hook(context)).toEqual({ action: "proceed" });
    context.requestedExecution.model = "other-model";
    expect(await hook(context)).toMatchObject({ action: "reject" });
    await until(() => f.state.released.has("capture-1") ? true : undefined);
    expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId }))).toMatchObject({
      run: { runId: run.runId, state: "failed", failure: { code: "consent_changed" } }, settings: launch,
    });
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
    expect(f.state.workerCount).toBe(1);
  });
  async function running(f: PanelRunner, settings = launch) {
    const started = success(await f.rpc("startReview", settings));
    await until(asyncRun);
    function asyncRun() {
      const row = f.bb.storage.database().prepare("SELECT state FROM hand_review_runs WHERE run_id = ?").get(started.runId) as { state: string };
      return row.state === "running" ? true : undefined;
    }
    return success(await f.rpc("getRun", { schemaVersion: 1, threadId: settings.panelId, runId: started.runId }));
  }
  it("loads real project options and restores an empty panel without starting analysis", async () => {
    const f = await panelFixture();
    f.branches.push({ ref: "refs/remotes/origin/release", label: "origin/release", kind: "remote" });
    expect(success(await f.rpc("panelOptions", { schemaVersion: 1, projectId: "project" }))).toMatchObject({
      projectId: "project", hostId: "host", sourcePath: "/checkout", execution: launch.execution,
      branches: expect.arrayContaining([{ ref: "refs/remotes/origin/release", label: "origin/release", kind: "remote" }]),
    });
    expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId }))).toEqual({ run: null, settings: null });
    f.harness.sdk.stub("projects.defaultExecutionOptions", async () => null);
    expect(success(await f.rpc("panelOptions", { schemaVersion: 1, projectId: "project" })).execution).toBeNull();
    expect(f.state.captureCount).toBe(0);
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
  });
  it("does not provision after checkout lookup is canceled and permits a fresh start", async () => {
    const f = await panelFixture();
    const listing = deferred<Environment[]>();
    const entered = deferred<AbortSignal | undefined>();
    f.harness.sdk.stub("environments.list", async ({ signal }) => {
      entered.resolve(signal);
      return listing.promise;
    });
    const controller = new AbortController();
    const pending = f.harness.behavior.callRpc("startReview", launch, { signal: controller.signal });
    const signal = await entered.promise;
    controller.abort();
    listing.resolve([]);
    expect(await pending).toMatchObject({ status: "error" });
    expect(signal?.aborted).toBe(true);
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.state.captureCount).toBe(0);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    f.harness.sdk.stub("environments.list", async () => []);
    await running(f);
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toHaveLength(1);
  });
  it.each([
    { heldBy: null, headRef: "HEAD" },
    { heldBy: "user" as const, headRef: "refs/heads/feature" },
  ])("reuses a $heldBy checkout at $headRef without changing its ownership or provisioning", async ({ heldBy, headRef }) => {
    const f = await panelFixture();
    const existing: Environment = { ...environment, id: "existing-checkout", heldBy };
    const before = structuredClone(existing);
    f.branches.push({ ref: "refs/heads/feature", label: "feature", kind: "local" });
    f.state.workerEnvironment = existing.id;
    f.harness.sdk.stub("environments.list", async () => [existing]);
    f.harness.sdk.stub("environments.get", async () => existing);
    const settings = { ...launch, headRef };
    const [first, duplicate] = await Promise.all([f.rpc("startReview", settings), f.rpc("startReview", settings)]);
    expect(success(duplicate).runId).toBe(success(first).runId);
    const run = await running(f, settings);
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("environments.list")).toHaveLength(1);
    expect(f.harness.inspection.sdk.callsTo("environments.list")[0]![0]).toMatchObject({
      projectId: "project", hostId: "host", path: "/checkout", limit: 100, offset: 0,
    });
    expect(f.harness.inspection.sdk.callsTo("environments.get")[0]![0]).toMatchObject({ environmentId: existing.id });
    expect(f.harness.inspection.sdk.callsTo("providers.models")[0]![0]).toMatchObject({ environmentId: existing.id });
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")[0]![0]).toMatchObject({
      environment: { type: "reuse", environmentId: existing.id },
    });
    expect(f.state.captureCount).toBe(1);
    expect(success(await f.context(run.runId)).items[0]!.text).toBe(source);
    expect(success(await f.rpc("cancelReview", { schemaVersion: 1, threadId: launch.panelId, runId: run.runId })).state).toBe("canceled");
    expect(existing).toEqual(before);
    for (const method of ["environments.update", "environments.delete", "environments.experimental_cleanup"]) {
      expect(f.harness.inspection.sdk.callsTo(method)).toEqual([]);
    }
  });
  it.each([
    { field: "projectId", value: "different-project" },
    { field: "hostId", value: "different-host" },
    { field: "path", value: "/different-checkout" },
  ])("does not reuse a checkout with a mismatched $field even if listing returns it", async ({ field, value }) => {
    const f = await panelFixture();
    f.harness.sdk.stub("environments.list", async () => [{ ...environment, id: "wrong-environment", [field]: value }]);
    await running(f);
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toHaveLength(1);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")[0]![0]).toMatchObject({
      environment: { type: "reuse", environmentId: "env" },
    });
    expect(f.harness.inspection.sdk.callsTo("environments.get")[0]![0]).toMatchObject({ environmentId: "env" });
  });
  it.each([true, false])("enumerates full environment pages before deciding checkout reuse: match=$0", async (match) => {
    const f = await panelFixture();
    f.harness.sdk.stub("environments.list", async ({ limit, offset = 0 }) => offset === 0
      ? Array.from({ length: limit }, (_, index) => ({ ...environment, id: `other-${index}`, path: `/other-${index}` }))
      : match ? [environment] : []);
    await running(f);
    expect(f.harness.inspection.sdk.callsTo("environments.list")).toHaveLength(2);
    expect(f.harness.inspection.sdk.callsTo("environments.list")[1]![0]).toMatchObject({ offset: 100, limit: 100 });
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toHaveLength(match ? 0 : 1);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")[0]![0]).toMatchObject({
      environment: { type: "reuse", environmentId: "env" },
    });
  });
  it.each<{ label: string; overrides: Partial<Environment>; code: string }>([
    { label: "own plugin hold", overrides: { heldBy: "plugin:hand-review" }, code: "configuration_unavailable" },
    { label: "another plugin hold", overrides: { heldBy: "plugin:other" }, code: "configuration_unavailable" },
    ...(["creating", "provisioning", "error", "destroyed"] as const).map((status) => ({
      label: status, overrides: { status }, code: "repository_unavailable",
    })),
    ...(["removing", "removed", "cleanup-failed"] as const).map((hostLifecycle) => ({
      label: hostLifecycle, overrides: { hostLifecycle }, code: "repository_unavailable",
    })),
    ...(["retiring", "teardown", "destroyed"] as const).map((phase) => ({
      label: `lifecycle ${phase}`, overrides: { lifecycle: { phase, retireAt: null, teardown: null } }, code: "repository_unavailable",
    })),
    { label: "scheduled retirement", overrides: { lifecycle: { phase: "active", retireAt: 123, teardown: null } },
      code: "repository_unavailable" },
    { label: "teardown recovery", overrides: { lifecycle: { phase: "active", retireAt: null,
      teardown: { attempt: 1, needsRecovery: true, status: "failed" } } }, code: "repository_unavailable" },
  ])("rejects an existing checkout with $label without duplicating it or capturing source", async ({ overrides, code }) => {
    const f = await panelFixture();
    f.harness.sdk.stub("environments.list", async () => [{ ...environment, ...overrides, id: "blocked-checkout" }]);
    expect(await f.rpc("startReview", launch)).toMatchObject({ status: "error", error: {
      code, message: expect.stringMatching(/blocked-checkout.*Worktree/),
    } });
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("providers.models")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(f.state.captureCount).toBe(0);
    expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId }))).toEqual({ run: null, settings: null });
  });
  it.each([
    { path: "/moved-checkout" },
    { projectId: "changed-project" },
    { hostId: "changed-host" },
    { heldBy: "plugin:other" as const },
    { status: "provisioning" as const },
    { lifecycle: { phase: "teardown" as const, retireAt: null, teardown: null } },
  ])("revalidates the reused checkout before model lookup or capture: %j", async (changed) => {
    const f = await panelFixture();
    f.harness.sdk.stub("environments.list", async () => [environment]);
    f.harness.sdk.stub("environments.get", async () => ({ ...environment, ...changed }));
    expect(await f.rpc("startReview", launch)).toMatchObject({ status: "error", error: { message: expect.stringContaining("Worktree") } });
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("providers.models")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(f.state.captureCount).toBe(0);
    expect(f.launchChanges.size).toBe(0);
  });
  it.each([
    "refs/heads/main", "refs/remotes/origin/feature", "refs/remotes/feature",
  ])("rejects alternate checkout ref %s before environment lookup, provisioning, or source capture", async (headRef) => {
    const f = await panelFixture();
    f.branches.push({ ref: "refs/remotes/origin/feature", label: "origin/feature", kind: "remote" },
      { ref: "refs/remotes/feature", label: "feature", kind: "remote" });
    expect(await f.rpc("startReview", { ...launch, headRef })).toMatchObject({ status: "error", error: {
      code: "invalid_selection", message: expect.stringContaining("Worktree"),
    } });
    expect(f.harness.inspection.sdk.callsTo("environments.list")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("providers.models")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    expect(f.state.captureCount).toBe(0);
    expect(f.harness.experimental_hostRpcCalls.map((call) => call.method)).not.toContain("inspectComparison");
  });
  it.each([
    { workspace: "checkout" as const, headRef: "HEAD", provider: { id: "project-checkout", inputs: { path: "/checkout" } } },
    { workspace: "checkout" as const, headRef: "refs/heads/feature",
      provider: { id: "project-checkout", inputs: { path: "/checkout" } } },
    { workspace: "worktree" as const, headRef: "refs/heads/main",
      provider: { id: "git-worktree", inputs: { branch: { kind: "named", name: "main" }, folders: [] } } },
    { workspace: "worktree" as const, headRef: "refs/remotes/origin/release",
      provider: { id: "git-worktree", inputs: { branch: { kind: "named", name: "origin/release" }, folders: [] } } },
    { workspace: "worktree" as const, headRef: "HEAD",
      provider: { id: "git-worktree", inputs: { branch: { kind: "named", name: "b".repeat(40) }, folders: [] } } },
  ])("provisions $workspace at $headRef before spawning only one hidden standalone analysis", async ({ workspace, headRef, provider }) => {
    const f = await panelFixture();
    f.branches.push({ ref: "refs/remotes/origin/release", label: "origin/release", kind: "remote" });
    f.branches.push({ ref: "refs/heads/feature", label: "feature", kind: "local" });
    const run = await running(f, { ...launch, workspace, headRef });
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")[0]![0]).toMatchObject({
      projectId: launch.projectId, hostId: launch.hostId, provider, hold: "user",
    });
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toHaveLength(1);
    expect(f.harness.inspection.sdk.callsTo("environments.list")).toHaveLength(workspace === "checkout" ? 1 : 0);
    const spawns = f.harness.inspection.sdk.callsTo("threads.spawn");
    expect(spawns).toHaveLength(1);
    const args = spawns[0]![0] as AnalysisThreadSpawnArgs;
    expect(spawns[0]![0]).toMatchObject({ visibility: "hidden", projectId: launch.projectId,
      environment: { type: "reuse", environmentId: "env" }, providerId: "provider", model: "model" });
    expect(spawns[0]![0]).not.toHaveProperty("parentThreadId");
    expect(spawns[0]![0]).not.toHaveProperty("lifecycleOwnerThreadId");
    expect(args.prompt).not.toContain("branch-selection widget");
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.send")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.fork")).toEqual([]);
    expect(run.threadId).toBe(launch.panelId);
    expect(success(await f.context(run.runId)).items[0]!.text).toBe(source);
  });
  it("waits for subscribed provisioning changes before source capture or worker spawn", async () => {
    const f = await panelFixture();
    f.harness.sdk.stub("environments.experimental_create", async () => ({ ...f.state.environment, status: "provisioning" }));
    const read = vi.fn(async () => ({ ...f.state.environment, status: "provisioning" as const }));
    f.harness.sdk.stub("environments.get", read);
    const pending = f.rpc("startReview", launch);
    await until(() => read.mock.calls.length ? true : undefined);
    expect(f.state.captureCount).toBe(0); expect(f.state.workerCount).toBe(0);
    f.harness.sdk.stub("environments.get", async () => f.state.environment);
    for (const wake of f.launchChanges) wake();
    success(await pending);
    await until(() => f.state.workerCount === 1 ? true : undefined);
    expect(f.launchChanges.size).toBe(0);
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
  });
  it("captures the chosen project's trusted source, model, and comparison rather than composer state", async () => {
    const f = await panelFixture();
    f.repositories[0]!.rootPath = "/chosen/project";
    f.state.environment.projectId = "chosen-project";
    f.state.environment.path = "/chosen/project";
    f.state.workerProject = "chosen-project";
    f.state.effective.model = "chosen-model";
    f.branches.push({ ref: "refs/remotes/origin/release", label: "origin/release", kind: "remote" });
    const settings = { ...launch, projectId: "chosen-project", comparisonRef: "refs/remotes/origin/release",
      execution: { ...launch.execution, model: "chosen-model" } };
    const run = await running(f, settings);
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")[0]![0]).toMatchObject({
      projectId: "chosen-project", provider: { id: "project-checkout", inputs: { path: "/chosen/project" } },
    });
    const capture = [...f.state.captures.values()][0]!.capture;
    expect(capture.comparison).toMatchObject({ selectedRef: settings.comparisonRef, repositoryRoot: "/canonical/repo" });
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")[0]![0]).toMatchObject({
      projectId: "chosen-project", model: "chosen-model",
    });
    expect(success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId })))
      .toEqual({ run, settings });
    expect(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId: run.runId }))
      .toMatchObject({ status: "error", error: { code: "not_found" } });
  });
  it.each(["project", "host", "head", "comparison", "provider", "provisioning"] as const)(
    "rejects unavailable %s selections without spawning or opening chat consent", async (failure) => {
      const f = await panelFixture();
      if (failure === "project") f.harness.sdk.stub("projects.get", async () => { throw new Error("Project removed"); });
      if (failure === "host") f.harness.sdk.stub("hosts.get", async () => makeHostResponse({ id: "host", status: "disconnected" }));
      if (failure === "provider") f.harness.sdk.stub("environments.listProviders", async () => []);
      if (failure === "provisioning") f.harness.sdk.stub("environments.experimental_create", async () => ({ ...f.state.environment, status: "error" }));
      if (failure === "provisioning") f.harness.sdk.stub("environments.get", async () => ({ ...f.state.environment, status: "error" }));
      const result = await f.rpc("startReview", { ...launch,
        ...(failure === "head" ? { headRef: "refs/heads/missing" } : {}),
        ...(failure === "comparison" ? { comparisonRef: "refs/heads/missing" } : {}) });
      expect(result).toMatchObject({ status: "error", error: { message: expect.any(String) } });
      expect(f.state.workerCount).toBe(0); expect(f.state.captureCount).toBe(0);
      expect(f.harness.inspection.pendingInteractions).toEqual([]);
    });
  it("deduplicates concurrent starts and starts a fresh generation only after explicit cancellation and retry", async () => {
    const f = await panelFixture();
    const [first, duplicate] = await Promise.all([f.rpc("startReview", launch), f.rpc("startReview", launch)]);
    const prior = success(first);
    expect(success(duplicate).runId).toBe(prior.runId);
    await running(f);
    expect(f.harness.inspection.sdk.callsTo("environments.experimental_create")).toHaveLength(1);
    expect(success(await f.rpc("cancelReview", { schemaVersion: 1, threadId: launch.panelId, runId: prior.runId })).state).toBe("canceled");
    expect(f.harness.inspection.sdk.callsTo("environments.delete")).toEqual([]);
    expect(f.state.released.has("capture-1")).toBe(true);
    expect(f.harness.inspection.sdk.callsTo("threads.stop").map((call) => threadCallSchema.parse(call[0]).threadId)).toContain("worker-1");
    const retried = await running(f);
    expect(retried.runId).not.toBe(prior.runId);
    expect(retried.generation).toBe(prior.generation + 1);
    const rerun = success(await f.rpc("rerunReview", { schemaVersion: 1, threadId: launch.panelId, priorRunId: retried.runId }));
    expect(rerun.existing).toBe(false); expect(rerun.runId).not.toBe(retried.runId);
    await until(() => f.state.workerCount === 3 ? true : undefined);
    const restored = success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId }));
    expect(restored).toMatchObject({ settings: launch, run: { runId: rerun.runId, generation: retried.generation + 1 } });
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
  });
  it("fails drift inside the panel and releases source without starting a consent conversation", async () => {
    const f = await panelFixture();
    const run = await running(f);
    f.state.metadata.targetCommit = "d".repeat(40);
    expect(await f.context(run.runId)).toMatchObject({ status: "error", error: { code: "consent_changed" } });
    const restored = success(await f.rpc("getPanelReview", { schemaVersion: 1, panelId: launch.panelId }));
    expect(restored.run).toMatchObject({ runId: run.runId, state: "failed", failure: { code: "consent_changed" }, reportId: null });
    expect(restored.settings).toEqual(launch);
    expect(f.harness.inspection.pendingInteractions).toEqual([]);
    expect(f.state.workerCount).toBe(1); expect(f.state.released.has("capture-1")).toBe(true);
  });
  it("does not grant tools to a different standalone thread with copied panel metadata", async () => {
    const f = await panelFixture();
    const run = await running(f);
    const metadata = f.state.workerMetadata.get("worker-1")!;
    const configuration = makePluginAgentConfigurationContext({ pluginMetadata: metadata,
      thread: { id: "worker-1", parentThreadId: null }, project: { id: "project" }, environment: { id: "env" },
      host: { id: "host" }, provider: { id: "provider", model: "model" }, origin: { pluginId: "hand-review" } });
    expect((await f.harness.behavior.resolveAgentConfiguration(configuration)).tools.map((tool) => tool.name))
      .toEqual(["hand_review_context", "hand_review_submit"]);
    for (const spoof of [
      { ...configuration, thread: { ...configuration.thread, id: "copied-metadata" } },
      { ...configuration, pluginMetadata: { ...metadata, generation: metadata.generation + 1 } },
      { ...configuration, origin: { ...configuration.origin, pluginId: "other-plugin" } },
    ]) expect((await f.harness.behavior.resolveAgentConfiguration(spoof)).tools).toEqual([]);
    expect(await f.context(run.runId, "copied-metadata")).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(f.harness.inspection.sdk.callsTo("threads.get").some((call) => threadCallSchema.parse(call[0]).threadId === launch.panelId)).toBe(false);
  });
});

describe("consent and metadata-only preflight", () => {
  it("returns a durable run while selection waits, without source capture or provider dispatch", async () => {
    const f = await fixture();
    const runId = await f.start();
    expect(success(await f.rpc("prepareReview", { schemaVersion: 1, threadId: "invoker" }))).toEqual({ schemaVersion: 1, runId, existing: true });
    expect(f.repositories[0]!.label).toBe("");
    const selection = selectionInteractionSchema.parse(f.harness.inspection.pendingInteractions[0]!.payload);
    expect(selection.repositories[0]).toMatchObject({ repositoryId: "r0", repositoryRoot: "/canonical/repo", label: "/canonical/repo" });
    expect(f.state.captureCount).toBe(0);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
    const view = await f.inspect(runId);
    expect(Object.keys(view)).toEqual(["preflightId", "comparison", "execution", "collectionPolicy", "disclosure"]);
    expect(view.collectionPolicy).toEqual(DEFAULT_COLLECTION_POLICY);
    expect(view.disclosure).toEqual(DEFAULT_DISCLOSURE);
    expect(view.comparison.repositoryRoot).toBe("/canonical/repo");
    expect(f.harness.inspection.experimental_hostRpcCalls.every((call) => ["inspectRepository", "inspectComparison"].includes(call.method))).toBe(true);
    const description = await f.harness.inspection.pendingInteractions[0]!.describeSubmission!({});
    expect(description.title).toBe("Review request");
    expect(description.payload).toMatchObject({ schemaVersion: 1, runId });
    expect(JSON.stringify(description)).not.toContain(source);
  });
  it("keeps catalogs within 64 KiB with whole qualified refs and truthful truncation", async () => {
    const f = await fixture({ catalogSize: 2000, roots: 2 });
    await f.start();
    const payload = selectionInteractionSchema.parse(f.harness.inspection.pendingInteractions[0]!.payload);
    expect(serializedBytes(payload)).toBeLessThanOrEqual(LIMITS.interactionBytes);
    expect(payload.repositories).toHaveLength(2);
    expect(payload.repositories.every((repository) => repository.branchesTruncated)).toBe(true);
    expect(payload.repositories.every((repository) => repository.branches.some((branch) => branch.ref === "refs/heads/main"))).toBe(true);
    expect(payload.repositories[1]!.repositoryRoot).toBe("/canonical/extra-1");
    expect(payload.repositories[1]!.label).toBe("Repository 1");
    expect(f.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "inspectRepository").map((call) => call.input))
      .toEqual([{ schemaVersion: 1, rootPath: "/checkout" }, { schemaVersion: 1, rootPath: "/checkout/extra-1" }]);
  });
  it("rejects repository/branch substitution and replaced preflight consent", async () => {
    const f = await fixture();
    const runId = await f.start();
    expect(await f.rpc("inspectSelection", { schemaVersion: 1, threadId: "invoker", runId, repositoryId: "outside", selectedRef: "refs/heads/main" }))
      .toMatchObject({ status: "error", error: { code: "invalid_selection" } });
    const first = await f.inspect(runId);
    const second = await f.inspect(runId, "r0", f.branches[1]!.ref);
    expect(first.preflightId).not.toBe(second.preflightId);
    f.harness.behavior.submitInteraction(f.harness.inspection.pendingInteractions[0]!.id, { schemaVersion: 1, runId, repositoryId: "r0",
      selectedRef: "refs/heads/main", preflightId: first.preflightId, consent: true });
    await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).preparationError?.code === "stale_preflight"));
    expect(f.state.captureCount).toBe(0);
    expect(f.state.workerCount).toBe(0);
  });
  it.each(["targetCommit", "headCommit", "mergeBaseCommit", "settings"] as const)("renews consent after %s drifts before collection", async (field) => {
    const f = await fixture();
    const runId = await f.start();
    const view = await f.inspect(runId);
    if (field === "settings") f.state.effective.model = "changed-model";
    else f.state.metadata[field] = "d".repeat(40);
    f.harness.behavior.submitInteraction(f.harness.inspection.pendingInteractions[0]!.id, { schemaVersion: 1, runId, repositoryId: "r0",
      selectedRef: "refs/heads/main", preflightId: view.preflightId, consent: true });
    await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).preparationError?.code === "consent_changed"));
    expect(f.state.captureCount).toBe(0);
    expect(f.state.workerCount).toBe(0);
    const renewed = await f.inspect(runId);
    expect(renewed.preflightId).not.toBe(view.preflightId);
  });
  it("withholds source when consent is missing, malformed, or capture admission changes", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.inspect(runId);
    f.harness.behavior.submitInteraction(f.harness.inspection.pendingInteractions[0]!.id, { schemaVersion: 1, runId, consent: false });
    await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).preparationError !== null));
    expect(f.state.captureCount).toBe(0);
    f.state.beforeCapture = () => { f.state.metadata.headCommit = "e".repeat(40); };
    const view = await f.inspect(runId);
    f.harness.behavior.submitInteraction(f.harness.inspection.pendingInteractions[0]!.id, { schemaVersion: 1, runId, repositoryId: "r0",
      selectedRef: "refs/heads/main", preflightId: view.preflightId, consent: true });
    await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).preparationError?.code === "comparison_changed"));
    expect(f.state.captureCount).toBe(0);
    expect(f.state.workerCount).toBe(0);
  });
});

describe("unexpected error propagation", () => {
  it.each([
    new Error("Branch transport disconnected"),
    "Branch transport disconnected",
    { code: "HOST_RPC_FAILED", message: "Branch transport disconnected", response: { body: "Do not serialize" } },
    undefined,
  ])("returns underlying diagnostics through the RPC boundary %#", async (failure) => {
    const f = await fixture();
    const runId = await f.start();
    f.state.beforeInspect = () => { throw failure; };
    const result = await f.rpc("inspectSelection", {
      schemaVersion: 1, threadId: "invoker", runId, repositoryId: "r0", selectedRef: "refs/heads/main",
    });
    const detail = failure === undefined ? "No error details were provided."
      : failure instanceof Error || typeof failure === "string" ? "Branch transport disconnected"
      : "[HOST_RPC_FAILED] Branch transport disconnected";
    expect(result).toMatchObject({ status: "error", error: {
      code: "repository_unavailable", retryable: true, message: `Review could not finish: host.inspectComparison: ${detail}`,
    } });
  });
  it("preserves nested codes and bounded diagnostics without exposing exception payloads", async () => {
    const f = await fixture();
    const runId = await f.start();
    f.state.beforeInspect = () => { throw {
      code: "HOST_RPC_FAILED", message: "Branch transport disconnected",
      cause: { code: "ECONNRESET", message: `Socket disconnected ${"界".repeat(1024)}` },
      response: { body: "Do not serialize" }, stack: "Do not expose stack",
    }; };
    const result = await f.rpc("inspectSelection", {
      schemaVersion: 1, threadId: "invoker", runId, repositoryId: "r0", selectedRef: "refs/heads/main",
    });
    if (result.status !== "error") throw new Error("Expected failed inspection");
    expect(result.error).toMatchObject({ code: "repository_unavailable", retryable: true });
    expect(result.error.message).toMatch(/^Review could not finish: host\.inspectComparison: \[HOST_RPC_FAILED\] Branch transport disconnected; caused by: \[ECONNRESET\] Socket disconnected /);
    expect(Buffer.byteLength(result.error.message, "utf8")).toBeLessThanOrEqual(1024);
    expect(result.error.message).toMatch(/…$/);
    expect(result.error.message).not.toContain("Do not serialize");
    expect(result.error.message).not.toContain("Do not expose stack");
  });
  it("preserves returned typed host failures through the public RPC", async () => {
    const f = await fixture();
    const runId = await f.start();
    const failure: ReviewError = { schemaVersion: 1, code: "missing_ref",
      message: "The selected branch no longer exists.", retryable: false };
    f.state.hostFailures.set("inspectComparison", failure);
    expect(await f.rpc("inspectSelection", {
      schemaVersion: 1, threadId: "invoker", runId, repositoryId: "r0", selectedRef: "refs/heads/main",
    })).toEqual({ schemaVersion: 1, status: "error", error: failure });
  });
  it("persists capture failure diagnostics and still releases the capture", async () => {
    const f = await fixture();
    const runId = await f.start();
    f.state.beforeRead = () => { throw new Error("Capture stream failed", { cause: new Error("Connection reset") }); };
    await f.consent(runId);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }))).toMatchObject({
      state: "failed", failure: { code: "analysis_failed", retryable: true,
        message: "Review could not finish: host.readCapture: Capture stream failed; caused by: Connection reset" },
    });
    await until(() => f.state.released.has("capture-1") ? true : undefined);
    expect(f.state.workerCount).toBe(0);
  });
  it("persists adapter dispatch diagnostics without replacing the refusal message", async () => {
    const f = await fixture();
    const runId = await f.start();
    f.harness.sdk.stub("threads.spawn", async () => { throw new Error("Selected model is not supported by this provider"); });
    await f.consent(runId);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }))).toMatchObject({
      state: "failed", failure: { code: "analysis_failed", retryable: true,
        message: "The ordinary review session could not be spawned: Selected model is not supported by this provider" },
    });
    await until(() => f.state.released.has("capture-1") ? true : undefined);
  });
});

describe("bounded host collection deadlines", () => {
  afterEach(() => { vi.useRealTimers(); });

  async function delayedCollection(method: string, milliseconds: number) {
    const f = await fixture();
    const runId = await f.start();
    const view = await f.inspect(runId);
    const interaction = f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId === runId)!;
    f.state.hostDelays.set(method, milliseconds);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f.harness.behavior.submitInteraction(interaction.id, { schemaVersion: 1, runId, repositoryId: "r0", selectedRef: "refs/heads/main",
      preflightId: view.preflightId, consent: true });
    await vi.advanceTimersByTimeAsync(0);
    return { f, runId };
  }

  it.each(["captureComparison", "validateCapture"])("allows %s to finish past the default 30 seconds", async (method) => {
    const { f, runId } = await delayedCollection(method, 40_000);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "collecting", failure: null, workerState: "not_spawned" });
    expect(f.state.workerCount).toBe(0);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "running", failure: null, workerState: "active" });
    expect([...f.state.workers.keys()]).toEqual(["worker-1"]);
    expect(f.state.hostAborted.has(method)).toBe(false);
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: "invoker", runId });
    expect(f.state.released.has("capture-1")).toBe(true);
  });

  it.each([
    ["captureComparison", 300_000],
    ["validateCapture", 300_000],
    ["readCapture", 30_000],
  ] as const)("fails and cancels %s at its bounded deadline", async (method, deadline) => {
    const { f, runId } = await delayedCollection(method, deadline + 1);
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).state).toBe("collecting");
    await vi.advanceTimersByTimeAsync(1);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }))).toMatchObject({
      state: "failed", failure: { code: "analysis_failed", retryable: true,
        message: `Review could not finish: host.${method}: host plugin call exceeded its deadline` },
      workerState: "not_spawned", reportId: null,
    });
    expect(f.state.hostAborted.has(method)).toBe(true);
    expect(f.state.captureCount).toBe(method === "captureComparison" ? 0 : 1);
    expect(f.state.workerCount).toBe(0);
    expect([...f.state.released]).toEqual(method === "captureComparison" ? [] : ["capture-1"]);
  });

  it("lets user cancellation abort extended final validation and clean up its capture and worker", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await f.submit(runId);
    f.state.hostDelays.set("validateCapture", 40_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const settlement = f.settle();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).state).toBe("validating");
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: "invoker", runId });
    expect((await settlement).errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "canceled", failure: null, reportId: null, workerState: "archived" });
    expect(f.state.hostAborted.has("validateCapture")).toBe(true);
    expect([...f.state.released]).toEqual(["capture-1"]);
    expect(f.harness.inspection.sdk.callsTo("threads.stop").map((call) => threadCallSchema.parse(call[0]).threadId)).toEqual(["worker-1"]);
    expect(f.harness.inspection.sdk.callsTo("threads.archive").map((call) => threadCallSchema.parse(call[0]).threadId)).toEqual(["worker-1"]);
  });
});

describe("authoritative consent identity", () => {
  it("rejects stale asynchronous selection completion without replacing the newer preflight", async () => {
    const f = await fixture();
    const runId = await f.start();
    const entered = deferred<void>();
    const release = deferred<void>();
    f.state.beforeInspect = async () => { f.state.beforeInspect = null; entered.resolve(); await release.promise; };
    const older = f.rpc("inspectSelection", { schemaVersion: 1, threadId: "invoker", runId, repositoryId: "r0", selectedRef: "refs/heads/main" });
    await entered.promise;
    const newer = await f.inspect(runId, "r0", f.branches[1]!.ref);
    release.resolve();
    expect(await older).toMatchObject({ status: "error", error: { code: "stale_preflight" } });
    const row = f.bb.storage.database().prepare("SELECT payload FROM hand_review_runs WHERE run_id = ?").get(runId) as { payload: string };
    expect(JSON.parse(row.payload).preflight.preflightId).toBe(newer.preflightId);
    expect(f.state.captureCount).toBe(0);
  });
  it.each(["collectionPolicy", "disclosure"] as const)("rejects an altered persisted %s without content access", async (field) => {
    const f = await fixture();
    const runId = await f.start();
    await f.inspect(runId);
    const db = f.bb.storage.database();
    const row = db.prepare("SELECT payload FROM hand_review_runs WHERE run_id = ?").get(runId) as { payload: string };
    const invalid = JSON.parse(row.payload);
    if (field === "collectionPolicy") invalid.preflight.binding.collectionPolicy.limits.initialFiles--;
    else invalid.preflight.binding.disclosure.wording += "\nDifferent disclosure";
    db.prepare("UPDATE hand_review_runs SET payload = ? WHERE run_id = ?").run(JSON.stringify(invalid), runId);
    try {
      expect(await f.rpc("inspectSelection", { schemaVersion: 1, threadId: "invoker", runId, repositoryId: "r0", selectedRef: "refs/heads/main" }))
        .toMatchObject({ status: "error" });
      expect(f.state.captureCount).toBe(0);
      expect(f.state.workerCount).toBe(0);
    } finally { db.prepare("UPDATE hand_review_runs SET payload = ? WHERE run_id = ?").run(row.payload, runId); }
  });
  it("rejects missing execution settings before consent and never substitutes defaults", async () => {
    const f = await fixture();
    const runId = await f.start();
    f.harness.sdk.stub("threads.defaultExecutionOptions", async () => null);
    expect(await f.rpc("inspectSelection", { schemaVersion: 1, threadId: "invoker", runId, repositoryId: "r0", selectedRef: "refs/heads/main" }))
      .toMatchObject({ status: "error", error: { code: "configuration_unavailable" } });
    expect(f.state.captureCount).toBe(0);
    expect(f.state.workerCount).toBe(0);
  });
  it("renews consent after capture when settings drift, releasing the rejected generation's capture", async () => {
    const f = await fixture();
    const runId = await f.start();
    f.state.beforeRead = () => { f.state.beforeRead = null; f.state.effective.model = "new-model"; };
    const view = await f.inspect(runId);
    f.harness.behavior.submitInteraction(f.harness.inspection.pendingInteractions[0]!.id,
      { schemaVersion: 1, runId, repositoryId: "r0", selectedRef: "refs/heads/main", preflightId: view.preflightId, consent: true });
    const pending = await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).preparationError?.code === "consent_changed"));
    expect(selectionInteractionSchema.parse(pending.payload).runId).toBe(runId);
    expect(f.state.released.has("capture-1")).toBe(true);
    expect(f.state.workerCount).toBe(0);
    expect((await f.inspect(runId)).execution.model).toBe("new-model");
  });
});

describe("worker configuration, dispatch, and source release", () => {
  it.each(["comparison", "capture"] as const)("dispatches immediately while %s validation remains blocked at source authorization", async (validation) => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const gate = deferred<void>();
    const entered = deferred<void>();
    const blocked = vi.fn(async () => { entered.resolve(); await gate.promise; });
    if (validation === "comparison") f.state.beforeInspect = blocked;
    else f.state.beforeValidation = blocked;
    const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    const context = makeMessageDispatchHookContext({ thread: f.state.workers.get("worker-1"), project: { id: "project" },
      environment, host: { id: "host" }, environmentIntent: { kind: "environment", environmentId: "env" },
      requestedExecution: { providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default" },
      originPluginId: "hand-review", parentThreadId: "invoker" });
    const calls = f.harness.inspection.experimental_hostRpcCalls.length;
    vi.useFakeTimers();
    try {
      const decision = await hook(context);
      expect(decision).toEqual({ action: "proceed" });
      expect(blocked).not.toHaveBeenCalled();
      expect(f.harness.inspection.experimental_hostRpcCalls).toHaveLength(calls);
      let delivered = false;
      const pending = f.context(runId).then((result) => { delivered = true; return result; });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(10_001);
      expect(delivered).toBe(false);
      expect(f.harness.inspection.experimental_hostRpcCalls.slice(calls).map((call) => call.method)).not.toContain("readCapture");
      if (validation === "comparison") f.state.metadata.targetCommit = "d".repeat(40);
      else f.state.captureChanged = true;
      gate.resolve();
      const result = await pending;
      expect(result).toMatchObject({ status: "error", error: { code: validation === "comparison" ? "consent_changed" : "capture_inconsistent" } });
      expect(JSON.stringify(result)).not.toContain(source);
      expect(f.harness.inspection.experimental_hostRpcCalls.slice(calls).map((call) => call.method)).not.toContain("readCapture");
    } finally { gate.resolve(); vi.useRealTimers(); }
  });
  it.each(["consent", "selection", "comparison", "captureId", "state"] as const)("rejects dispatch with missing or invalid persisted %s", async (field) => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const db = f.bb.storage.database();
    const row = db.prepare("SELECT payload FROM hand_review_runs WHERE run_id = ?").get(runId) as { payload: string };
    const invalid = JSON.parse(row.payload);
    invalid[field] = field === "state" ? "collecting" : null;
    if (field === "captureId") invalid.comparison = null;
    db.prepare("UPDATE hand_review_runs SET state = ?, payload = ? WHERE run_id = ?").run(invalid.state, JSON.stringify(invalid), runId);
    const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    expect(await hook(makeMessageDispatchHookContext({ thread: f.state.workers.get("worker-1") })))
      .toMatchObject({ action: "reject" });
  });
  it("rejects canceled worker dispatch without repository validation", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: "invoker", runId });
    const inspect = vi.fn();
    f.state.beforeInspect = inspect;
    f.state.beforeValidation = inspect;
    const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    expect(await hook(makeMessageDispatchHookContext({ thread: f.state.workers.get("worker-1") })))
      .toMatchObject({ action: "reject" });
    expect(inspect).not.toHaveBeenCalled();
    const result = await f.context(runId);
    expect(result).toMatchObject({ status: "error" });
    expect(JSON.stringify(result)).not.toContain(source);
  });
  it("configures only the owned pending spawn and returns retryable not_ready before binding", async () => {
    const f = await fixture();
    const runId = await f.start();
    let early: unknown;
    let configured: string[] = [];
    f.harness.sdk.stub("threads.spawn", async (args: AnalysisThreadSpawnArgs) => {
      const configuration = makePluginAgentConfigurationContext({ pluginMetadata: args.pluginMetadata,
        thread: { id: "worker-1", parentThreadId: "invoker" }, project: { id: "project" }, environment: { id: "env" },
        host: { id: "host" }, provider: { id: "provider", model: "model" }, origin: { pluginId: "hand-review" } });
      configured = (await f.harness.behavior.resolveAgentConfiguration(configuration)).tools.map((tool) => tool.name);
      early = await f.context(runId, "worker-1");
      const unrelated = await f.harness.behavior.resolveAgentConfiguration({ ...configuration, thread: { ...configuration.thread, parentThreadId: "other" } });
      expect(unrelated.tools).toEqual([]);
      const worker = makeThreadResponse({ id: "worker-1", projectId: "project", environmentId: "env", providerId: "provider",
        parentThreadId: "invoker", lifecycleOwnerThreadId: "invoker", originPluginId: "hand-review", visibility: "hidden" });
      f.state.workerCount = 1;
      f.state.workers.set(worker.id, worker);
      const blocked = deferred<void>();
      const validation = vi.fn(async () => blocked.promise);
      f.state.beforeInspect = validation;
      f.state.beforeValidation = validation;
      const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
      try {
        expect(await hook(makeMessageDispatchHookContext({ thread: worker, project: { id: "project" },
          environment, host: { id: "host" }, environmentIntent: { kind: "environment", environmentId: "env" },
          requestedExecution: { providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default" },
          originPluginId: "hand-review", parentThreadId: "invoker", input: { text: args.prompt } })))
          .toEqual({ action: "proceed" });
        expect(validation).not.toHaveBeenCalled();
      } finally {
        f.state.beforeInspect = null;
        f.state.beforeValidation = null;
        blocked.resolve();
      }
      return worker;
    });
    await f.consent(runId);
    expect(configured).toEqual(["hand_review_context", "hand_review_submit"]);
    expect(early).toMatchObject({ status: "error", error: { code: "not_ready", retryable: true } });
    expect(JSON.stringify(early)).not.toContain(source);
    const args = f.harness.inspection.sdk.callsTo("threads.spawn")[0]![0];
    expect(JSON.stringify(args)).not.toContain(source);
    expect(args).toMatchObject({ environment: { type: "reuse", environmentId: "env" }, parentNotifications: "off" });
    expect(success(await f.context(runId)).items[0]!.text).toBe(source);
    expect(await f.context(runId, "invoker")).toMatchObject({ status: "error", error: { code: "forbidden" } });
  });
  it("rejects queued execution and environment intent drift without releasing source", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    const context = makeMessageDispatchHookContext({ thread: f.state.workers.get("worker-1"), project: { id: "project" },
      environment, host: { id: "host" }, environmentIntent: { kind: "environment", environmentId: "env" },
      requestedExecution: { providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default" },
      originPluginId: "hand-review", parentThreadId: "invoker" });
    expect(await hook(context)).toEqual({ action: "proceed" });
    const changed: MessageDispatchHookContext = { ...context, environmentIntent: { kind: "environment", environmentId: "other-env" } };
    expect(await hook(changed)).toMatchObject({ action: "reject" });
    await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId !== runId));
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }))).toMatchObject({ state: "canceled", failure: { code: "consent_changed" } });
    expect(f.state.captureCount).toBe(1);
    expect(f.state.workerCount).toBe(1);
  });
  it("rechecks worker fallback and content identity before plugin-owned context release", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    f.state.workerProvider = "fallback-provider";
    expect(await f.context(runId)).toMatchObject({ status: "error", error: { code: "configuration_unavailable" } });
    expect(f.harness.inspection.sdk.callsTo("threads.stop").every((call) => threadCallSchema.parse(call[0]).threadId !== "invoker")).toBe(true);
  });
});

describe("spawn and context ownership races", () => {
  it.each(["provider", "model", "project", "environment", "host", "generation"] as const)("withholds configuration for mismatched %s", async (field) => {
    const f = await fixture();
    const runId = await f.start();
    f.harness.sdk.stub("threads.spawn", async (args: AnalysisThreadSpawnArgs) => {
      const context = makePluginAgentConfigurationContext({ pluginMetadata: field === "generation" ? { ...args.pluginMetadata, generation: 999 } : args.pluginMetadata,
        thread: { id: "worker-1", parentThreadId: "invoker" }, project: { id: "project" }, environment: { id: "env" },
        host: { id: "host" }, provider: { id: "provider", model: "model" }, origin: { pluginId: "hand-review" } });
      if (field === "provider") context.provider.id = "other";
      if (field === "model") context.provider.model = "other";
      if (field === "project") context.project.id = "other";
      if (field === "environment") context.environment.id = "other";
      if (field === "host") context.host.id = "other";
      expect((await f.harness.behavior.resolveAgentConfiguration(context)).tools).toEqual([]);
      const worker = makeThreadResponse({ id: "worker-1", projectId: "project", environmentId: "env", providerId: "provider",
        parentThreadId: "invoker", lifecycleOwnerThreadId: "invoker", originPluginId: "hand-review", visibility: "hidden" });
      f.state.workerCount = 1; f.state.workers.set(worker.id, worker); return worker;
    });
    if (field === "generation") {
      await f.consent(runId);
      expect(success(await f.context(runId)).items[0]!.text).toBe(source);
    } else {
      const view = await f.inspect(runId);
      f.harness.behavior.submitInteraction(f.harness.inspection.pendingInteractions[0]!.id,
        { schemaVersion: 1, runId, repositoryId: "r0", selectedRef: "refs/heads/main", preflightId: view.preflightId, consent: true });
      await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId !== runId));
      expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
        .toMatchObject({ state: "canceled", failure: { code: "consent_changed" } });
      expect(f.state.released.has("capture-1")).toBe(true);
    }
  });
  it("buffers fast successful settlement until the exact worker binds, then fails missing structured submission", async () => {
    const f = await fixture();
    const runId = await f.start();
    const spawned = deferred<void>();
    let delivery: Promise<{ errors: unknown[] }> | undefined;
    f.harness.sdk.stub("threads.spawn", async () => {
      const worker = makeThreadResponse({ id: "worker-1", projectId: "project", environmentId: "env", providerId: "provider",
        parentThreadId: "invoker", lifecycleOwnerThreadId: "invoker", originPluginId: "hand-review", visibility: "hidden", createdAt: Date.now() });
      f.state.workerCount = 1; f.state.workers.set(worker.id, worker);
      delivery = f.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "No structured report" });
      spawned.resolve();
      return worker;
    });
    await f.consent(runId);
    await spawned.promise;
    expect((await delivery!).errors).toEqual([]);
    const run = success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }));
    expect(run).toMatchObject({ state: "failed", failure: { code: "missing_submission" }, reportId: null });
    expect(f.state.released.has("capture-1")).toBe(true);
  });
  it("never accepts a settlement from another same-parent worker as authority", async () => {
    const f = await fixture();
    const runId = await f.start();
    let unrelated: Promise<{ errors: unknown[] }> | undefined;
    f.harness.sdk.stub("threads.spawn", async () => {
      const impostor = makeThreadResponse({ id: "not-returned", projectId: "project", environmentId: "env",
        parentThreadId: "invoker", lifecycleOwnerThreadId: "invoker", originPluginId: "hand-review", visibility: "hidden", createdAt: Date.now() });
      unrelated = f.harness.behavior.emitThreadEvent("thread.failed", { thread: impostor, error: "Unrelated failure" });
      const worker = makeThreadResponse({ ...impostor, id: "worker-1", providerId: "provider" });
      f.state.workerCount = 1; f.state.workers.set(worker.id, worker); return worker;
    });
    await f.consent(runId);
    expect((await unrelated!).errors).toEqual([]);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).state).toBe("running");
    expect(await f.context(runId, "not-returned")).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(f.harness.inspection.sdk.callsTo("threads.stop").some((call) => threadCallSchema.parse(call[0]).threadId === "not-returned")).toBe(false);
  });
  it.each(["project", "environment", "host", "execution"] as const)("renews consent when queued %s differs from preparation", async (field) => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const context = makeMessageDispatchHookContext({ thread: f.state.workers.get("worker-1"), project: { id: "project" },
      environment, host: { id: "host" }, environmentIntent: { kind: "environment", environmentId: "env" },
      requestedExecution: { providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default" },
      originPluginId: "hand-review", parentThreadId: "invoker" });
    if (field === "project") context.project.id = "other";
    if (field === "environment") context.environment!.id = "other";
    if (field === "host") context.host!.id = "other";
    if (field === "execution") context.requestedExecution.model = "other";
    const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    expect(await hook(context)).toMatchObject({ action: "reject" });
    const pending = await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId !== runId));
    expect(selectionInteractionSchema.parse(pending.payload).defaultSelection).toEqual({ repositoryId: "r0", selectedRef: "refs/heads/main" });
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).state).toBe("canceled");
    expect(f.state.workerCount).toBe(1);
    expect(f.state.released.has("capture-1")).toBe(true);
  });
  it("rejects caller project substitution without reading captured text", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const reads = f.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "readCapture").length;
    const output = await f.harness.behavior.callAgentTool("hand_review_context", { schemaVersion: 1, runId },
      { threadId: "worker-1", projectId: "other" });
    expect(JSON.parse(output as string)).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(f.harness.inspection.experimental_hostRpcCalls.filter((call) => call.method === "readCapture")).toHaveLength(reads);
  });
  it("rechecks capture after context reads and withholds source if content changes mid-release", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    f.state.beforeRead = () => { f.state.captureChanged = true; };
    const context = await f.context(runId);
    expect(context).toMatchObject({ status: "error", error: { code: "capture_inconsistent" } });
    expect(JSON.stringify(context)).not.toContain(source);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).state).toBe("failed");
  });
});

describe("candidate validation and immutable publication", () => {
  it("publishes only after valid submission and successful settlement, including uncited source navigation metadata", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    expect(success(await f.submit(runId))).toMatchObject({ state: "valid" });
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).reportId).toBeNull();
    expect((await f.settle()).errors).toEqual([]);
    const run = success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }));
    expect(run.state).toBe("completed");
    const lookup = success(await f.rpc("getReport", { schemaVersion: 1, threadId: "invoker", reportId: run.reportId! }));
    if (lookup.state !== "available") throw new Error("Expected retained report");
    expect(lookup.report.evidence).toHaveLength(1);
    expect(lookup.report.evidence[0]).toMatchObject({ path: "source.ts", range: { start: 1, end: 1 }, validation: "validated" });
    expect(lookup.report.coverage.analyzedPathIds).toEqual(["p0"]);
    expect(f.state.released.has(lookup.comparison.capture.captureId)).toBe(true);
    expect(success(await f.rpc("getEvidence", { schemaVersion: 1, threadId: "invoker", reportId: run.reportId!, evidenceId: lookup.report.evidence[0]!.evidenceId })))
      .toMatchObject({ state: "available", text: source, source: "verified_final" });
    expect(await f.rpc("getReport", { schemaVersion: 1, threadId: "other", reportId: run.reportId! })).toMatchObject({ status: "ok", value: { state: "unavailable" } });
    expect(f.harness.inspection.realtimeSignals).toContainEqual({ channel: "runs", payload: { schemaVersion: 1, threadId: "invoker", runId } });
    expect(f.harness.inspection.sdk.callsTo("plugins.callRpc").every((call) => !["markViewed", "clearViewed"].includes(nativeCallSchema.parse(call[0]).method))).toBe(true);
  });
  it("keeps invalid classification and unavailable evidence correctable", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const missing = proposal();
    missing.groups = [];
    expect(success(await f.submit(runId, missing))).toMatchObject({ state: "invalid", issues: [{ code: "missing_classification" }] });
    const cited = proposal();
    cited.evidenceRequests = [{ schemaVersion: 1, evidenceId: "investigated", path: "unchanged.ts", side: "final", digest: digest(source),
      range: { start: 1, end: 1 }, role: "dependency", relationship: { kind: "unchanged", captureId: "capture-1" } }];
    f.state.evidenceOverride = (references) => ({ schemaVersion: 1, status: "ok", value: { schemaVersion: 1,
      results: references.map((reference) => ({ schemaVersion: 1, state: "unavailable", evidenceId: reference.evidenceId, reason: "File exceeds the item limit" })) } });
    expect(success(await f.submit(runId, cited))).toMatchObject({ state: "invalid", issues: [{ code: "invalid_reference" }] });
    f.state.evidenceOverride = null;
    expect(success(await f.submit(runId))).toMatchObject({ state: "valid" });
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).state).toBe("running");
    await f.settle();
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).state).toBe("completed");
  });
  it("rejects a proposal whose final report metadata would exceed 512 KiB before accepting its candidate", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const value = proposal();
    value.groups[0]!.questions = Array.from({ length: 32 }, (_, index) => ({ id: `q${index}`, question: "Confirm intent?",
      observations: ["A value is exported."], uncertainty: "x".repeat(16 * 1024), references: [] }));
    const envelope = { schemaVersion: 1, runId, captureId: "capture-1", proposal: value };
    const excess = serializedBytes(envelope) - (LIMITS.reportBytes - 16);
    const last = value.groups[0]!.questions.at(-1)!;
    last.uncertainty = last.uncertainty.slice(0, last.uncertainty.length - excess);
    expect(serializedBytes(envelope)).toBeLessThanOrEqual(LIMITS.reportBytes);
    expect(success(await f.submit(runId, value))).toMatchObject({ state: "invalid", issues: [{ code: "oversized_report" }] });
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).state).toBe("running");
    expect(success(await f.submit(runId))).toMatchObject({ state: "valid" });
  });
  it("rejects malformed, oversized, mismatched-capture, duplicate-membership, and late proposals", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await expect(f.harness.behavior.callAgentTool("hand_review_submit", { schemaVersion: 1, runId, captureId: "capture-1", proposal: {} })).rejects.toThrow();
    const oversized = proposal();
    oversized.groups[0]!.explanation = "x".repeat(LIMITS.reportBytes);
    await expect(f.submit(runId, oversized)).rejects.toThrow();
    const duplicate = proposal();
    duplicate.groups[0]!.files.push({ pathId: "p0" });
    expect(success(await f.submit(runId, duplicate))).toMatchObject({ state: "invalid", issues: [{ code: "duplicate_membership" }] });
    const mismatch = await f.harness.behavior.callAgentTool("hand_review_submit", { schemaVersion: 1, runId, captureId: "other", proposal: proposal() }, { threadId: "worker-1", projectId: "project" });
    expect(JSON.parse(mismatch as string)).toMatchObject({ status: "error", error: { code: "invalid_report" } });
    await f.submit(runId);
    await f.settle();
    expect(await f.submit(runId)).toMatchObject({ status: "error", error: { code: "interrupted" } });
  });
  it("publishes an empty comparison without a worker and never invents evidence for empty source", async () => {
    const empty = await fixture({ empty: true });
    const runId = await empty.start();
    await empty.consent(runId);
    const run = success(await empty.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }));
    const lookup = success(await empty.rpc("getReport", { schemaVersion: 1, threadId: "invoker", reportId: run.reportId! }));
    expect(lookup).toMatchObject({ state: "available", report: { empty: true, groups: [], evidence: [] } });
    expect(empty.state.workerCount).toBe(0);
    const zero = await fixture({ emptyText: true });
    const zeroRun = await zero.start();
    await zero.consent(zeroRun);
    await zero.submit(zeroRun);
    await zero.settle();
    const zeroView = success(await zero.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId: zeroRun }));
    expect(success(await zero.rpc("getReport", { schemaVersion: 1, threadId: "invoker", reportId: zeroView.reportId! })))
      .toMatchObject({ state: "available", report: { empty: false, evidence: [] } });
  });
  it("preserves historical publication across a failed full rerun and exposes a deletion tombstone", async () => {
    const f = await fixture();
    const first = await f.start();
    await f.consent(first);
    await f.submit(first);
    await f.settle();
    const prior = success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId: first }));
    const rerun = success(await f.rpc("rerunReview", { schemaVersion: 1, threadId: "invoker", priorRunId: first }));
    expect(rerun.runId).not.toBe(first);
    await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId === rerun.runId));
    expect(selectionInteractionSchema.parse(f.harness.inspection.pendingInteractions[0]!.payload).defaultSelection).toEqual({ repositoryId: "r0", selectedRef: "refs/heads/main" });
    await f.consent(rerun.runId);
    await f.settle();
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId: rerun.runId })))
      .toMatchObject({ state: "failed", failure: { code: "missing_submission" } });
    expect(success(await f.rpc("getReport", { schemaVersion: 1, threadId: "invoker", reportId: prior.reportId! }))).toMatchObject({ state: "available" });
    await f.rpc("deleteReport", { schemaVersion: 1, threadId: "invoker", reportId: prior.reportId!, confirmed: true });
    expect(success(await f.rpc("getReport", { schemaVersion: 1, threadId: "invoker", reportId: prior.reportId! }))).toMatchObject({ state: "deleted" });
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId: first }))).toMatchObject({ state: "completed", reportId: prior.reportId, comparison: null });
  });
});

describe("final validation and durable report actions", () => {
  it("registers both admitted source sides without requiring model citations", async () => {
    const f = await fixture({ twoSides: true });
    const runId = await f.start();
    await f.consent(runId);
    await f.submit(runId);
    await f.settle();
    const run = success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }));
    const lookup = success(await f.rpc("getReport", { schemaVersion: 1, threadId: "invoker", reportId: run.reportId! }));
    if (lookup.state !== "available") throw new Error("Expected retained report");
    expect(lookup.report.evidence.map((entry) => entry.side).sort()).toEqual(["base", "final"]);
    for (const evidence of lookup.report.evidence) {
      expect(evidence).toMatchObject({ mode: "100644", range: { start: 1, end: 1 }, validation: "validated" });
      expect(success(await f.rpc("getEvidence", { schemaVersion: 1, threadId: "invoker", reportId: run.reportId!, evidenceId: evidence.evidenceId })))
        .toMatchObject({ state: "available", text: evidence.side === "base" ? baseSource : source });
    }
    const payloads = f.bb.storage.database().prepare("SELECT payload FROM hand_review_runs UNION ALL SELECT payload FROM hand_review_reports").all() as { payload: string }[];
    expect(payloads.every((row) => !row.payload.includes(source.trim()) && !row.payload.includes(baseSource.trim()))).toBe(true);
  });
  it.each(["digest", "path", "line count"] as const)("rejects altered admitted source %s before spawning", async (field) => {
    const f = await fixture();
    const runId = await f.start();
    f.state.beforeRead = () => {
      const item = [...f.state.captures.values()][0]!.items[0]!;
      if (field === "digest") item.digest = digest("different source");
      if (field === "path") item.path = "other.ts";
      if (field === "line count") item.lineCount = 2;
    };
    await f.consent(runId);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "failed", failure: { code: "capture_inconsistent" }, reportId: null });
    expect(f.state.workerCount).toBe(0);
    expect(f.state.released.has("capture-1")).toBe(true);
  });
  it("keeps a candidate correctable when evidence attempts to rebind an initial source ID", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const value = proposal();
    const registration = f.harness.inspection.experimental_hostRpcCalls.find((call) => call.method === "validateEvidence")!;
    const initial = hostContract.validateEvidence.input.parse(registration.input).references[0]!;
    value.evidenceRequests = [{ ...initial, role: "dependency" }];
    expect(success(await f.submit(runId, value))).toMatchObject({ state: "invalid", issues: [{ code: "invalid_reference" }] });
    expect(success(await f.submit(runId))).toMatchObject({ state: "valid" });
  });
  it("cannot accept or publish a candidate canceled during asynchronous evidence validation", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const entered = deferred<void>();
    const release = deferred<void>();
    f.state.beforeEvidence = async () => { entered.resolve(); await release.promise; };
    const value = proposal();
    value.evidenceRequests = [{ schemaVersion: 1, evidenceId: "citation", path: "source.ts", side: "final", digest: digest(source),
      range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: "p0" } }];
    const submission = f.submit(runId, value);
    await entered.promise;
    await f.rpc("cancelReview", { schemaVersion: 1, threadId: "invoker", runId });
    release.resolve();
    expect(await submission).toMatchObject({ status: "error" });
    await f.settle();
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }))).toMatchObject({ state: "canceled", reportId: null });
    expect(f.bb.storage.database().prepare("SELECT count(*) AS count FROM hand_review_candidates").get()).toEqual({ count: 0 });
  });
  it("requires unchanged investigation evidence to survive final host validation", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    const value = proposal();
    value.investigation = { completeness: "incomplete", additionalFilesRead: 1, additionalTextBytes: Buffer.byteLength(source),
      elapsedMilliseconds: 10, limitsReached: [], unfinishedWork: ["Confirm downstream effects"] };
    value.evidenceRequests = [{ schemaVersion: 1, evidenceId: "consumer", path: "consumer.ts", side: "final", digest: digest(source),
      range: { start: 1, end: 1 }, role: "dependency", relationship: { kind: "unchanged", captureId: "capture-1" } }];
    expect(success(await f.submit(runId, value))).toMatchObject({ state: "valid" });
    f.state.evidenceOverride = (references) => ({ schemaVersion: 1, status: "ok", value: { schemaVersion: 1,
      results: references.map((reference) => ({ schemaVersion: 1, state: "rejected", evidenceId: reference.evidenceId,
        error: { schemaVersion: 1, code: "digest_mismatch", message: "Unchanged consumer changed", retryable: false } })) } });
    await f.settle();
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "failed", failure: { code: "digest_mismatch" }, reportId: null });
    expect(f.state.released.has("capture-1")).toBe(true);
  });
  it("refuses publication when capture changes after candidate acceptance", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await f.submit(runId);
    f.state.captureChanged = true;
    await f.settle();
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "failed", failure: { code: "capture_inconsistent" }, reportId: null });
    expect(f.state.released.has("capture-1")).toBe(true);
  });
  it("opens a fresh target-defaulted anchor when execution drifts after a worker binds", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await f.submit(runId);
    f.state.effective.model = "changed";
    await f.settle();
    const pending = await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId !== runId));
    const payload = selectionInteractionSchema.parse(pending.payload);
    expect(payload.defaultSelection).toEqual({ repositoryId: "r0", selectedRef: "refs/heads/main" });
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "canceled", failure: { code: "consent_changed" }, reportId: null });
    expect(f.state.workerCount).toBe(1);
    expect(f.state.captureCount).toBe(1);
    expect(f.state.released.has("capture-1")).toBe(true);
  });
  it("rolls back failed publication and releases capture and owned worker resources", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await f.submit(runId);
    f.bb.storage.database().exec("CREATE TRIGGER reject_review_publication BEFORE INSERT ON hand_review_reports BEGIN SELECT RAISE(ABORT, 'fixture publication failure'); END");
    await f.settle();
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "failed", failure: { code: "storage_error" }, reportId: null });
    expect(f.bb.storage.database().prepare("SELECT count(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    expect(f.state.released.has("capture-1")).toBe(true);
    expect(f.harness.inspection.sdk.callsTo("threads.stop").map((call) => threadCallSchema.parse(call[0]).threadId)).toEqual(["worker-1"]);
  });
  it("keeps durable publication and deletion successful when realtime delivery fails", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await f.submit(runId);
    vi.spyOn(f.bb.realtime, "publish").mockImplementation(() => { throw new Error("Disconnected client"); });
    await f.settle();
    const run = success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }));
    expect(run.state).toBe("completed");
    expect(success(await f.rpc("getReport", { schemaVersion: 1, threadId: "invoker", reportId: run.reportId! })).state).toBe("available");
    expect(await f.rpc("deleteReport", { schemaVersion: 1, threadId: "invoker", reportId: run.reportId!, confirmed: true })).toMatchObject({ status: "ok" });
    expect(success(await f.rpc("getEvidence", { schemaVersion: 1, threadId: "invoker", reportId: run.reportId!, evidenceId: "deleted" })))
      .toMatchObject({ state: "deleted" });
  });
  it("keeps duplicate submissions and settlement idempotent without competing reports", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await f.submit(runId);
    await f.submit(runId);
    await f.settle();
    const run = success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }));
    await f.settle();
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).reportId).toBe(run.reportId);
    expect(f.bb.storage.database().prepare("SELECT count(*) AS count FROM hand_review_reports").get()).toEqual({ count: 1 });
  });
});

describe("native Viewed RPC ownership and invalidation", () => {
  it("mutates only explicitly selected captured files and invalidates after mark, clear, and deletion", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId); await f.submit(runId); await f.settle();
    const run = success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }));
    const reportId = run.reportId!;
    const read = success(await f.rpc("getViewedMappings", { schemaVersion: 1, threadId: "invoker", reportId }));
    expect(read.mappings).toMatchObject([{ state: "verified", pathId: "p0", viewed: false }]);
    const before = f.harness.inspection.realtimeSignals.length;
    expect(success(await f.rpc("markFilesViewed", { schemaVersion: 1, threadId: "invoker", reportId, pathIds: ["p0"] })))
      .toMatchObject({ outcomes: [{ pathId: "p0", state: "success", viewed: true }], refreshed: true });
    expect(f.state.viewed.get("source.ts")).toBe("opaque captured revision");
    expect(success(await f.rpc("clearFilesViewed", { schemaVersion: 1, threadId: "invoker", reportId, pathIds: ["p0"] })))
      .toMatchObject({ outcomes: [{ pathId: "p0", state: "success", viewed: false }] });
    expect(f.state.viewed.size).toBe(0);
    expect(await f.rpc("markFilesViewed", { schemaVersion: 1, threadId: "other", reportId, pathIds: ["p0"] }))
      .toMatchObject({ status: "error", error: { code: "not_found" } });
    expect(await f.rpc("markFilesViewed", { schemaVersion: 1, threadId: "invoker", reportId, pathIds: ["unknown"] }))
      .toMatchObject({ status: "error", error: { code: "not_found" } });
    await expect(f.harness.behavior.callRpc("deleteReport", { schemaVersion: 1, threadId: "invoker", reportId, confirmed: false })).rejects.toThrow();
    await f.rpc("deleteReport", { schemaVersion: 1, threadId: "invoker", reportId, confirmed: true });
    expect(f.harness.inspection.realtimeSignals.slice(before).filter((entry) => entry.channel === "runs" && invalidationSchema.parse(entry.payload).runId === runId).length)
      .toBeGreaterThanOrEqual(3);
    expect(await f.rpc("getViewedMappings", { schemaVersion: 1, threadId: "invoker", reportId })).toMatchObject({ status: "error" });
    expect(f.harness.inspection.sdk.callsTo("plugins.callRpc").map((call) => nativeCallSchema.parse(call[0])).filter((call) => call.method === "clearViewed").map((call) => call.input))
      .toEqual([{ environmentId: "env", target: { type: "all", mergeBaseBranch: "refs/heads/main" }, path: "source.ts" }]);
  });
  it("returns native unavailability without custom Viewed state and tolerates lost mutation invalidations", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId); await f.submit(runId); await f.settle();
    const reportId = success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })).reportId!;
    f.state.nativeUnavailable = true;
    vi.spyOn(f.bb.realtime, "publish").mockImplementation(() => { throw new Error("Lost invalidation"); });
    expect(success(await f.rpc("markFilesViewed", { schemaVersion: 1, threadId: "invoker", reportId, pathIds: ["p0"] })))
      .toMatchObject({ outcomes: [{ pathId: "p0", state: "unavailable" }], refreshed: false });
    expect(f.state.viewed.size).toBe(0);
    expect(success(await f.rpc("getReport", { schemaVersion: 1, threadId: "invoker", reportId })).state).toBe("available");
  });
});

describe("execution settings consent", () => {
  it.each(["permission", "reasoning", "service tier", "session options"] as const)("requires renewed consent for changed %s", async (field) => {
    const f = await fixture();
    const runId = await f.start();
    const view = await f.inspect(runId);
    if (field === "permission") f.harness.sdk.stub("threads.defaultExecutionOptions", async () => ({ ...effective, permissionMode: "full" }));
    if (field === "reasoning") f.harness.sdk.stub("threads.defaultExecutionOptions", async () => ({ ...effective, reasoningLevel: "low" }));
    if (field === "service tier") f.harness.sdk.stub("threads.defaultExecutionOptions", async () => ({ ...effective, serviceTier: "fast" }));
    if (field === "session options") f.harness.sdk.stub("threads.experimental_headState", async () => ({ ...head, sessionOptions: [
      { id: "feature", category: null, description: null, label: "Feature", type: "boolean", pendingValue: null, value: false },
    ] }));
    f.harness.behavior.submitInteraction(f.harness.inspection.pendingInteractions[0]!.id,
      { schemaVersion: 1, runId, repositoryId: "r0", selectedRef: "refs/heads/main", preflightId: view.preflightId, consent: true });
    await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).preparationError?.code === "consent_changed"));
    expect(f.state.captureCount).toBe(0);
    expect(f.state.workerCount).toBe(0);
    expect((await f.inspect(runId)).preflightId).not.toBe(view.preflightId);
  });
  it.each(["targetCommit", "headCommit", "mergeBaseCommit"] as const)("opens a fresh consent anchor when bound %s changes", async (field) => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    f.state.metadata[field] = "d".repeat(40);
    expect(await f.context(runId)).toMatchObject({ status: "error", error: { code: "consent_changed" } });
    const pending = await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).runId !== runId));
    expect(selectionInteractionSchema.parse(pending.payload).defaultSelection).toEqual({ repositoryId: "r0", selectedRef: "refs/heads/main" });
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "canceled", reportId: null });
    expect(f.state.workerCount).toBe(1);
    expect(f.state.captureCount).toBe(1);
    expect(f.state.released.has("capture-1")).toBe(true);
  });
});

describe("settings drift during final capture checks", () => {
  it("reopens consent without spawning when settings change during pre-dispatch validation", async () => {
    const f = await fixture();
    const runId = await f.start();
    f.state.beforeValidation = () => { f.state.beforeValidation = null; f.state.effective.model = "changed"; };
    const view = await f.inspect(runId);
    f.harness.behavior.submitInteraction(f.harness.inspection.pendingInteractions[0]!.id,
      { schemaVersion: 1, runId, repositoryId: "r0", selectedRef: "refs/heads/main", preflightId: view.preflightId, consent: true });
    const pending = await until(() => f.harness.inspection.pendingInteractions.find((entry) => selectionInteractionSchema.parse(entry.payload).preparationError?.code === "consent_changed"));
    expect(selectionInteractionSchema.parse(pending.payload).runId).toBe(runId);
    expect(f.state.workerCount).toBe(0);
    expect(f.state.released.has("capture-1")).toBe(true);
  });
  it("withholds context when settings change during its capture validation", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    f.state.beforeValidation = () => { f.state.beforeValidation = null; f.state.effective.model = "changed"; };
    const result = await f.context(runId);
    expect(result).toMatchObject({ status: "error", error: { code: "consent_changed" } });
    expect(JSON.stringify(result)).not.toContain(source);
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId }))).toMatchObject({ state: "canceled", reportId: null });
  });
  it("refuses publication when settings change inside the last capture validation", async () => {
    const f = await fixture();
    const runId = await f.start();
    await f.consent(runId);
    await f.submit(runId);
    f.state.beforeValidation = () => { f.state.beforeValidation = null; f.state.effective.model = "changed"; };
    await f.settle();
    expect(success(await f.rpc("getRun", { schemaVersion: 1, threadId: "invoker", runId })))
      .toMatchObject({ state: "canceled", failure: { code: "consent_changed" }, reportId: null });
    expect(f.bb.storage.database().prepare("SELECT count(*) AS count FROM hand_review_reports").get()).toEqual({ count: 0 });
    expect(f.state.released.has("capture-1")).toBe(true);
  });
});
