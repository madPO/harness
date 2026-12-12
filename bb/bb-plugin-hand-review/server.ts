import { createHash, randomUUID } from "node:crypto";
import type { BbPluginApi, PluginThreadSettledEvent } from "@get-bb/plugin-sdk";
import {
  DEFAULT_COLLECTION_POLICY, DEFAULT_DISCLOSURE, LIMITS, TERMINAL_RUN_STATES,
  consentBindingSchema, consentSubmissionSchema, consentViewSchema, evidenceMetadataSchema,
  handReviewContextInputSchema, handReviewContextOutputSchema, handReviewSubmitInputSchema,
  handReviewSubmitOutputSchema, hostContract, invalidationSchema, reportRequirementsSchema,
  reportSchema, rpcContract, runViewSchema, selectionInteractionSchema, timelineAnchorSchema,
  workerMetadataSchema, serializedBytes, executionSchema, panelLaunchSchema,
  type AnalysisPreparation, type CandidateValidation, type Collector, type ConsentBinding,
  type EvidenceMetadata, type EvidenceRequest, type Outcome, type OwnedRunRequest,
  type PreparationError, type ReportProposal, type ReviewError, type ReviewReport, type RpcOutput, type Run, type RunView,
  type SelectionInteraction, type TextItem, type PanelLaunch,
} from "./contract";
import { createStore } from "./store";
import { calculateCoverage, validateCandidate } from "./report";
import { createAnalysisAdapter } from "./analysis";
import { createComparisonAdapter, discoverRepositories } from "./comparison";
import { formatErrorMessage } from "./errors";

// The frontend imports its contract without loading backend effects.
export { rpcContract } from "./contract";

const ok = <T>(value: T): Extract<Outcome<T>, { status: "ok" }> => ({ schemaVersion: 1, status: "ok", value });
const error = (code: ReviewError["code"], message: string, retryable = false): ReviewError =>
  ({ schemaVersion: 1, code, message, retryable });
class Refusal extends Error {
  constructor(readonly reviewError: ReviewError) { super(reviewError.message); }
}
class HostCallFailure extends Error {
  constructor(readonly method: keyof typeof hostContract, cause: unknown) {
    super(`host.${method}`, { cause });
  }
}
function fail(code: ReviewError["code"], message: string, retryable = false): never {
  throw new Refusal(error(code, message, retryable));
}
function unwrap<T>(result: Outcome<T>): T {
  if (result.status === "error") throw new Refusal(result.error);
  return result.value;
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))) : entry);
}
const same = (left: unknown, right: unknown): boolean => canonical(left) === canonical(right);
const fingerprint = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const owned = (run: Run): OwnedRunRequest => ({ threadId: run.threadId, runId: run.runId, expectedGeneration: run.generation });
const terminal = (run: Run) => TERMINAL_RUN_STATES.includes(run.state);
const runView = (run: Run): RunView => runViewSchema.parse({ schemaVersion: 1,
  runId: run.runId, threadId: run.threadId, generation: run.generation, state: run.state,
  comparison: run.comparison?.capture.comparison ?? run.preflight?.binding.comparison ?? null,
  reportId: run.reportId, workerState: run.workerState, failure: run.failure,
  createdAt: run.createdAt, updatedAt: run.updatedAt, finishedAt: run.finishedAt });
const emptyProposal = (): ReportProposal => ({ schemaVersion: 1, groups: [],
  unclassified: { files: [], reason: null }, analyzedPathIds: [], evidenceRequests: [],
  investigation: { completeness: "not_performed", additionalFilesRead: 0, additionalTextBytes: 0,
    elapsedMilliseconds: 0, limitsReached: [], unfinishedWork: [] } });
const requirements = reportRequirementsSchema.parse({ schemaVersion: 1, maxReportBytes: LIMITS.reportBytes,
  requirePrimaryClassification: true, requireValidatedReferences: true,
  investigationGuidance: { additionalFiles: LIMITS.investigationFiles, textBytes: LIMITS.investigationTextBytes,
    milliseconds: LIMITS.investigationMilliseconds, enforced: false } });

type PreparedResult = Extract<RpcOutput<"prepareReview">, { status: "ok" }>;
type PanelEnvironment = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;

interface Work {
  readonly threadId: string;
  readonly runId: string;
  readonly generation: number;
  readonly controller: AbortController;
  readonly hostLabel: string;
  readonly roots: ReadonlyMap<string, string>;
  items: TextItem[];
  initialEvidence: EvidenceMetadata[];
  preparationError: PreparationError | null;
  selectionSequence: number;
  pendingSpawn: { startedAt: number; events: Map<string, PluginThreadSettledEvent>; configurationErrors: Map<string, PreparationError> } | null;
  task: Promise<void> | null;
  finalizing: boolean;
  submitting: boolean;
  released: boolean;
  cleanup: Promise<void> | null;
}

/** Own all effects here; SQLite remains the authority for generation and publication. */
export default async function plugin(bb: BbPluginApi) {
  const store = createStore(bb.storage);
  const analysis = createAnalysisAdapter(bb);
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const callHost: typeof host.call = async (method, input, options) => {
    try {
      // Capture scans twice; validation scans once. Keep both bounded without extending other calls.
      return await host.call(method, input, method === "captureComparison" || method === "validateCapture"
        ? { ...options, timeoutMs: 300_000 } : options);
    } catch (value) {
      if (options.signal?.aborted || value instanceof Refusal || value instanceof HostCallFailure) throw value;
      throw new HostCallFailure(method, value);
    }
  };
  const collector: Collector = {
    inspectRepository: (input, options) => callHost("inspectRepository", input, options),
    inspectComparison: (input, options) => callHost("inspectComparison", input, options),
    captureComparison: (input, options) => callHost("captureComparison", input, options),
    readCapture: (input, options) => callHost("readCapture", input, options),
    validateCapture: (input, options) => callHost("validateCapture", input, options),
    validateEvidence: (input, options) => callHost("validateEvidence", input, options),
    readEvidence: (input, options) => callHost("readEvidence", input, options),
    releaseCapture: (input, options) => callHost("releaseCapture", input, options),
  };
  const comparison = createComparisonAdapter(bb, collector);
  const lifecycle = new AbortController();
  const works = new Map<string, Work>();
  const preparations = new Map<string, Promise<PreparedResult>>();
  const preparationControllers = new Map<string, AbortController>();
  const panelStarts = new Map<string, Promise<RunView>>();
  const deletedThreads = new Set<string>();
  const operations = new Set<Promise<unknown>>();
  // Reconciliation must never interrupt a run started after registration.
  const startupRuns = store.listNonterminalRuns();
  const startupWorkers = store.listOwnedWorkers();
  let disposing = false;

  function track<T>(promise: Promise<T>): Promise<T> {
    operations.add(promise);
    void promise.finally(() => operations.delete(promise)).catch(() => undefined);
    return promise;
  }
  function notify(run: Pick<Run, "threadId" | "runId">) {
    try { bb.realtime.publish("runs", invalidationSchema.parse({ schemaVersion: 1, threadId: run.threadId, runId: run.runId })); }
    catch { /* Publication is durable. A disconnected UI refetches the same run. */ }
  }
  function current(work: Work): Run {
    if (disposing || work.controller.signal.aborted) fail("interrupted", "Review work was interrupted.");
    const run = store.getRun(work.threadId, work.runId);
    const owner = store.getCurrentRun(work.threadId);
    if (!run || owner?.runId !== work.runId || owner.generation !== work.generation) fail("stale_generation", "This review no longer owns preparation.");
    if (terminal(run)) fail("invalid_state", "The review run is already terminal.");
    return run;
  }
  function transition(run: Run, nextState: Run["state"], failure: ReviewError | null = null): Run {
    const result = store.transition({ schemaVersion: 1, ...owned(run), expectedStates: [run.state],
      nextState, at: Date.now(), failure });
    if (result.state === "rejected") throw new Refusal(result.error);
    notify(result.run);
    return result.run;
  }
  function caught(value: unknown, signal?: AbortSignal): ReviewError {
    return value instanceof Refusal ? value.reviewError : signal?.aborted
      ? error("interrupted", "Review work was interrupted.", true)
      : error("analysis_failed", value instanceof HostCallFailure
        ? formatErrorMessage(`Review could not finish: host.${value.method}`, value.cause)
        : formatErrorMessage("Review could not finish", value), true);
  }
  function boundary<T>(action: () => T | Promise<T>): Promise<Outcome<T>> {
    return track((async () => {
      try { if (disposing) fail("interrupted", "The review plugin is shutting down.", true); return ok(await action()); }
      catch (value) { return { schemaVersion: 1 as const, status: "error" as const, error: caught(value) }; }
    })());
  }
  const options = (run: Run, signal: AbortSignal) => ({ hostId: run.hostId, signal });
  const signalFor = (signal: AbortSignal) => AbortSignal.any([signal, lifecycle.signal]);
  function workerLifecycleMatches(run: Run, worker: {
    parentThreadId: string | null; lifecycleOwnerThreadId: string | null;
  }): boolean {
    return run.panel ? worker.parentThreadId === null && worker.lifecycleOwnerThreadId === null :
      worker.parentThreadId === run.threadId && worker.lifecycleOwnerThreadId === run.threadId;
  }
  async function workerOwned(run: Run, worker: {
    id: string; originPluginId: string | null; visibility: string;
    parentThreadId: string | null; lifecycleOwnerThreadId: string | null;
  }, signal: AbortSignal): Promise<boolean> {
    if (worker.id === run.threadId || worker.originPluginId !== bb.pluginId ||
      worker.visibility !== "hidden" || !workerLifecycleMatches(run, worker)) return false;
    if (!run.panel) return true;
    const metadata = workerMetadataSchema.safeParse(await bb.sdk.threads.getPluginMetadata({ threadId: worker.id, signal }));
    return metadata.success && metadata.data.runId === run.runId &&
      metadata.data.invokingThreadId === run.threadId && metadata.data.generation === run.generation;
  }

  async function release(run: Run, work?: Work) {
    if (!run.captureId || work?.released) return true;
    try {
      unwrap(await collector.releaseCapture({ schemaVersion: 1, captureId: run.captureId },
        options(run, AbortSignal.timeout(5000))));
      if (work) { work.released = true; work.items = []; work.initialEvidence = []; }
      return true;
    } catch { bb.log.warn("Review capture cleanup remains unconfirmed."); return false; }
  }
  async function cleanup(run: Run, work?: Work) {
    // A canceled pending spawn can acquire its worker while earlier cleanup awaits the host.
    if (work?.cleanup) await work.cleanup;
    const task = (async () => {
      await release(run, work);
      const latest = store.getRun(run.threadId, run.runId);
      if (!latest?.workerId || latest.workerId === latest.threadId || ["stopped", "archived"].includes(latest.workerState)) return;
      unwrap(store.setWorkerState(owned(latest), "stopping", Date.now()));
      notify(latest);
      try {
        const worker = await bb.sdk.threads.get({ threadId: latest.workerId, signal: AbortSignal.timeout(5000) });
        if (!await workerOwned(latest, worker, AbortSignal.timeout(5000))) {
          bb.log.warn("Review worker ownership could not be confirmed; no stop was issued.");
          return;
        }
        const result = await analysis.stopAndArchive(latest.workerId, AbortSignal.timeout(5000));
        unwrap(store.setWorkerState(owned(latest), result.status === "ok" && result.value.confirmedStopped ? "archived" : "stopping", Date.now()));
        notify(latest);
      } catch { bb.log.warn("Review worker cleanup remains unconfirmed."); }
    })();
    if (work) work.cleanup = task;
    try { await task; } finally {
      if (work?.cleanup === task) work.cleanup = null;
      if (work) { work.items = []; work.initialEvidence = []; }
    }
  }
  async function terminate(run: Run, state: "canceled" | "failed" | "interrupted", failure: ReviewError | null = null) {
    const latest = store.getRun(run.threadId, run.runId);
    if (!latest) return;
    const ended = terminal(latest) ? latest : transition(latest, state, failure);
    const work = works.get(run.runId);
    work?.controller.abort();
    await cleanup(ended, work);
  }

  function selectionPayload(run: Run, work: Work): SelectionInteraction {
    return selectionInteractionSchema.parse({ schemaVersion: 1, runId: run.runId, threadId: run.threadId,
      repositories: run.repositories, environmentId: run.environmentId, host: { hostId: run.hostId, label: work.hostLabel },
      defaultSelection: run.selection, preparationError: work.preparationError });
  }
  function budgetCatalog(payload: SelectionInteraction): SelectionInteraction {
    // Account once, then remove whole choices without repeatedly serializing every catalog.
    let bytes = serializedBytes(payload);
    const repositories = [...payload.repositories].sort((a, b) => serializedBytes(b.branches) - serializedBytes(a.branches));
    for (const repository of repositories) {
      const selected = payload.defaultSelection?.repositoryId === repository.repositoryId ? payload.defaultSelection.selectedRef : null;
      while (bytes > LIMITS.interactionBytes && repository.branches.length > 1) {
        const removable = repository.branches.findLastIndex((branch) => branch.ref !== selected);
        if (removable < 0) break;
        bytes -= serializedBytes(repository.branches[removable]) + (repository.branches.length > 1 ? 1 : 0);
        repository.branches.splice(removable, 1);
        if (!repository.branchesTruncated) { repository.branchesTruncated = true; bytes--; }
      }
      if (bytes <= LIMITS.interactionBytes) break;
    }
    if (bytes > LIMITS.interactionBytes) fail("invalid_selection", "Repository choices exceed the interaction limit. Reduce the environment's repository roots.");
    return selectionInteractionSchema.parse(payload);
  }
  async function resolveEnvironment(threadId: string, signal: AbortSignal) {
    const thread = await bb.sdk.threads.get({ threadId, signal });
    if (!thread.environmentId) fail("repository_unavailable", "Select a repository environment before starting review.", true);
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId!, signal });
    if (!environment.path || environment.projectId !== thread.projectId || environment.status !== "ready" || environment.hostLifecycle !== "active") {
      fail("repository_unavailable", "The thread's repository environment is not ready.", true);
    }
    const machine = await bb.sdk.hosts.get({ hostId: environment.hostId, signal });
    if (machine.status !== "connected" || machine.lifecycle.phase !== "active") fail("host_unavailable", "The owning machine is disconnected or unavailable.", true);
    signal.throwIfAborted();
    return { thread, environment, machine };
  }
  async function panelOptions(projectId: string, hostId: string | undefined, signal: AbortSignal):
    Promise<Extract<RpcOutput<"panelOptions">, { status: "ok" }>["value"]> {
    const project = await bb.sdk.projects.get({ projectId, signal });
    if (project.kind !== "standard") fail("repository_unavailable", "Select a project with a Git checkout.", true);
    const source = hostId ? project.sources.find((entry) => entry.hostId === hostId) :
      project.sources.find((entry) => entry.isDefault);
    if (!source) fail("repository_unavailable", "The selected project has no checkout on this machine. Configure its project source.", true);
    const machine = await bb.sdk.hosts.get({ hostId: source!.hostId, signal });
    if (machine.status !== "connected" || machine.lifecycle.phase !== "active") {
      fail("host_unavailable", "The project machine is disconnected or unavailable.", true);
    }
    const [inspected, checkout, defaults, providers] = await Promise.all([
      collector.inspectRepository({ schemaVersion: 1, rootPath: source!.path }, { hostId: source!.hostId, signal }),
      bb.sdk.projects.branches({ projectId, hostId: source!.hostId, signal }),
      bb.sdk.projects.defaultExecutionOptions({ projectId, signal }),
      bb.sdk.environments.listProviders({ projectId, hostId: source!.hostId, signal }),
    ]);
    if (inspected.status === "error") throw new Refusal(inspected.error);
    const currentBranch = checkout.checkout.kind === "branch" ?
      `refs/heads/${checkout.checkout.branchName.replace(/^refs\/heads\//, "")}` : null;
    const headCommit = checkout.checkout.kind === "branch" || checkout.checkout.kind === "detached" ? checkout.checkout.headSha : null;
    const execution = defaults === null ? null : executionSchema.parse({ schemaVersion: 1, ...defaults, sessionOptions: {} });
    const workspaces = (["checkout", "worktree"] as const).map((value) => {
      const providerId = value === "checkout" ? "project-checkout" : "git-worktree";
      const provider = providers.find((entry) => entry.id === providerId);
      const availability = provider?.machineAvailability[source!.hostId] ?? provider?.availability;
      return { value, label: value === "checkout" ? "Project checkout/current folder" : "Worktree",
        available: !!provider && (!availability || availability.status === "available"),
        reason: !provider ? "This workspace provider is unavailable on the project machine." :
          availability && availability.status !== "available" ? availability.message.slice(0, 200) : null };
    });
    signal.throwIfAborted();
    return { schemaVersion: 1, projectId, hostId: source!.hostId, sourcePath: source!.path,
      branches: inspected.value.branches, branchesTruncated: inspected.value.branchesTruncated,
      currentBranch, headCommit, execution, workspaces };
  }
  function requireJoinableCheckout(environment: PanelEnvironment, settings: PanelLaunch, sourcePath: string) {
    if (environment.projectId !== settings.projectId || environment.hostId !== settings.hostId || environment.path !== sourcePath) {
      fail("repository_unavailable", "The existing checkout environment no longer matches the selected project source. Refresh or choose Worktree.", true);
    }
    if (environment.heldBy !== null && environment.heldBy !== "user") {
      fail("configuration_unavailable",
        `Checkout environment ${JSON.stringify(environment.id)} is held by a plugin and cannot accept review threads. Choose Worktree or release the plugin hold.`, true);
    }
    if (environment.status !== "ready" || environment.hostLifecycle !== "active" ||
      environment.lifecycle.phase !== "active" || environment.lifecycle.retireAt !== null || environment.lifecycle.teardown !== null) {
      fail("repository_unavailable",
        `Checkout environment ${JSON.stringify(environment.id)} is unavailable (${environment.status}, ${environment.lifecycle.phase}, ${environment.hostLifecycle}). Restore the environment or choose Worktree.`, true);
    }
  }
  async function findPanelCheckout(settings: PanelLaunch, sourcePath: string, signal: AbortSignal): Promise<string | undefined> {
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      signal.throwIfAborted();
      const page = await bb.sdk.environments.list({ projectId: settings.projectId, hostId: settings.hostId,
        path: sourcePath, limit, offset, signal });
      signal.throwIfAborted();
      const match = page.find((environment) => environment.projectId === settings.projectId &&
        environment.hostId === settings.hostId && environment.path === sourcePath);
      if (match) {
        requireJoinableCheckout(match, settings, sourcePath);
        return match.id;
      }
      if (page.length < limit) return undefined;
    }
  }
  async function waitForPanelEnvironment(environmentId: string, settings: PanelLaunch, signal: AbortSignal, checkoutPath?: string) {
    let changed = Promise.withResolvers<void>();
    const unsubscribe = bb.sdk.subscribe({ event: "environment:changed", environmentId, callback: () => changed.resolve() });
    const abort = () => changed.resolve();
    signal.addEventListener("abort", abort, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        const nextChange = changed.promise;
        const environment = await bb.sdk.environments.get({ environmentId, signal });
        if (checkoutPath !== undefined) {
          if (environment.id !== environmentId) fail("repository_unavailable", "The existing checkout environment changed. Refresh or choose Worktree.", true);
          requireJoinableCheckout(environment, settings, checkoutPath);
        }
        if (environment.projectId !== settings.projectId || environment.hostId !== settings.hostId ||
          environment.hostLifecycle !== "active" || ["error", "destroyed"].includes(environment.status)) {
          fail("repository_unavailable", "Workspace setup failed. Check the project checkout and machine, then start again.", true);
        }
        if (environment.status === "ready" && environment.path) return environment;
        await nextChange;
        signal.throwIfAborted();
        changed = Promise.withResolvers<void>();
      }
    } finally { signal.removeEventListener("abort", abort); unsubscribe(); }
  }
  async function resolvePanelExecution(environmentId: string, execution: PanelLaunch["execution"], signal: AbortSignal):
    Promise<PanelLaunch["execution"]> {
    const catalog = await bb.sdk.providers.models({ environmentId, providerId: execution.providerId,
      selectedModel: execution.model, signal }).catch(() => {
      signal.throwIfAborted();
      return fail("configuration_unavailable", "Cannot read the selected model's session options. Restore provider access and start again.", true);
    });
    signal.throwIfAborted();
    const model = catalog.models.find((entry) => entry.model === execution.model) ??
      catalog.selectedOnlyModels.find((entry) => entry.model === execution.model);
    if (!model) fail("configuration_unavailable", "The selected model is unavailable. Select an available model and start again.", true);
    const sessionOptions: PanelLaunch["execution"]["sessionOptions"] = Object.create(null);
    const declarations = new Map((model.sessionOptions ?? []).map((option) => [option.id, option]));
    for (const option of model.sessionOptions ?? []) {
      if (Object.hasOwn(sessionOptions, option.id)) {
        fail("configuration_unavailable", "The selected model declares duplicate session options. Restore provider configuration and start again.", true);
      }
      if (option.type === "select" ? typeof option.value !== "string" ||
        !option.values.some((value) => value.id === option.value) :
        option.type !== "boolean" || typeof option.value !== "boolean") {
        fail("configuration_unavailable", "The selected model has an unsupported session-option declaration. Restore provider configuration and start again.", true);
      }
      sessionOptions[option.id] = option.value;
    }
    for (const [id, value] of Object.entries(execution.sessionOptions)) {
      const option = declarations.get(id);
      if (!option) {
        fail("configuration_unavailable", `Session option ${JSON.stringify(id)} is unavailable for the selected model. Select the model again.`, true);
      }
      if (option.type === "select" ? typeof value !== "string" || !option.values.some((entry) => entry.id === value) :
        typeof value !== "boolean" || option.fixed === true && value !== option.value) {
        fail("configuration_unavailable", `Session option ${JSON.stringify(id)} has an unsupported value. Select the model again.`, true);
      }
      sessionOptions[id] = value;
    }
    const normalized = executionSchema.safeParse({ ...execution, sessionOptions });
    if (!normalized.success) {
      fail("configuration_unavailable", "The selected model's session options cannot be reproduced. Restore provider configuration and start again.", true);
    }
    return normalized.data;
  }
  async function startPanel(input: PanelLaunch, requestSignal: AbortSignal): Promise<RunView> {
    const settings = panelLaunchSchema.parse(input);
    const existing = store.getCurrentRun(settings.panelId);
    if (existing && !terminal(existing)) {
      if (!existing.panel) fail("forbidden", "This review owner does not belong to a panel.");
      return runView(existing);
    }
    const pending = panelStarts.get(settings.panelId);
    if (pending) return pending;
    const signal = AbortSignal.any([requestSignal, lifecycle.signal, AbortSignal.timeout(65_000)]);
    const task = (async () => {
      const choices = await panelOptions(settings.projectId, settings.hostId, signal);
      const workspace = choices.workspaces.find((entry) => entry.value === settings.workspace)!;
      if (!workspace.available) fail("configuration_unavailable", workspace.reason ?? "The selected workspace is unavailable.", true);
      if (choices.headCommit !== null && settings.workspace === "checkout" && settings.headRef !== "HEAD" && settings.headRef !== choices.currentBranch) {
        fail("invalid_selection", "Project checkout can review only HEAD or its current local branch. Choose Worktree to review another branch.", true);
      }
      if (!choices.branches.some((entry) => entry.ref === settings.comparisonRef) ||
        settings.headRef !== "HEAD" && !choices.branches.some((entry) => entry.ref === settings.headRef)) {
        fail("missing_ref", "A selected branch no longer exists. Refresh the branch selections.", true);
      }
      if (!choices.headCommit) fail("unborn_head", "The project checkout has no committed HEAD. Commit or select a usable Git checkout.", true);
      if (settings.headRef === "HEAD" && !choices.currentBranch && settings.workspace === "checkout") {
        fail("invalid_selection", "The project checkout has a detached HEAD. Select a HEAD branch or use a worktree.", true);
      }
      signal.throwIfAborted();
      const providerBranch = settings.headRef === "HEAD" ? choices.headCommit :
        settings.headRef.replace(/^refs\/(?:heads|remotes)\//, "");
      const existingEnvironmentId = settings.workspace === "checkout" ? await findPanelCheckout(settings, choices.sourcePath, signal) : undefined;
      let environmentId = existingEnvironmentId;
      if (!environmentId) {
        signal.throwIfAborted();
        // The user hold preserves source inspection and permits the analysis worker to join.
        // Checkout always uses the current folder; only Worktree receives a branch to provision.
        const created = bb.sdk.environments.experimental_create({ projectId: settings.projectId, hostId: settings.hostId, hold: "user",
          provider: settings.workspace === "checkout" ? { id: "project-checkout", inputs: {
            path: choices.sourcePath,
          } } : { id: "git-worktree", inputs: {
            branch: { kind: "named", name: providerBranch }, folders: [],
          } } });
        // Create has no SDK signal. A retained user-held environment is safe if the caller disconnects.
        const creationResult = Promise.withResolvers<Awaited<typeof created>>();
        const abortCreation = () => creationResult.reject(signal.reason);
        signal.addEventListener("abort", abortCreation, { once: true });
        void created.then(creationResult.resolve, creationResult.reject);
        if (signal.aborted) abortCreation();
        let creation: Awaited<typeof created>;
        try { creation = await creationResult.promise; }
        finally { signal.removeEventListener("abort", abortCreation); }
        environmentId = creation.id;
      }
      const environment = await waitForPanelEnvironment(environmentId, settings, signal,
        existingEnvironmentId === undefined ? undefined : choices.sourcePath);
      settings.execution = await resolvePanelExecution(environment.id, settings.execution, signal);
      const inspected = await collector.inspectRepository({ schemaVersion: 1, rootPath: environment.path! },
        { hostId: settings.hostId, signal });
      if (inspected.status === "error") throw new Refusal(inspected.error);
      const repository = { repositoryId: "r0", repositoryRoot: inspected.value.repositoryRoot,
        label: inspected.value.repositoryRoot, branches: inspected.value.branches, branchesTruncated: inspected.value.branchesTruncated };
      if (!repository.branches.some((entry) => entry.ref === settings.comparisonRef)) {
        fail("missing_ref", "The comparison branch is unavailable in the prepared workspace.", true);
      }
      signal.throwIfAborted();
      const prepared = store.createPrepared({ schemaVersion: 1, runId: randomUUID(), threadId: settings.panelId,
        projectId: settings.projectId, environmentId: environment.id, hostId: settings.hostId, repositories: [repository],
        selection: { repositoryId: repository.repositoryId, selectedRef: settings.comparisonRef }, panel: { settings }, at: Date.now() });
      if (prepared.existing) return runView(prepared.run);
      const run = prepared.run;
      const work: Work = { threadId: run.threadId, runId: run.runId, generation: run.generation,
        controller: new AbortController(), hostLabel: settings.hostId,
        roots: new Map([[repository.repositoryRoot, environment.path!]]), items: [], initialEvidence: [],
        preparationError: null, selectionSequence: 0, pendingSpawn: null, task: null,
        finalizing: false, submitting: false, released: false, cleanup: null };
      works.set(run.runId, work);
      const abort = () => work.controller.abort(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        if (signal.aborted) abort();
        const binding = await bindingFor(work, repository.repositoryId, settings.comparisonRef);
        if (settings.workspace === "worktree" && settings.headRef === "HEAD" && binding.comparison.headCommit !== choices.headCommit) {
          fail("comparison_changed", "The worktree does not match the selected source HEAD. Start again.", true);
        }
        signal.throwIfAborted();
        const preflight = { schemaVersion: 1 as const, preflightId: randomUUID(), binding, createdAt: Date.now(), invalidatedAt: null };
        unwrap(store.savePreflight(owned(current(work)), preflight));
        unwrap(store.saveConsent(owned(current(work)), { schemaVersion: 1, preflightId: preflight.preflightId,
          binding, consentVersion: 1, consentedAt: Date.now() }));
      } catch (value) {
        await terminate(run, "failed", caught(value, signal));
        throw value;
      } finally { signal.removeEventListener("abort", abort); }
      work.task = track(Promise.resolve().then(() => captureAndDispatch(work)).catch(async (value) => {
        const latest = store.getRun(work.threadId, work.runId);
        if (latest && !terminal(latest)) await terminate(latest, "failed", caught(value, work.controller.signal));
      }));
      return runView(store.getRun(run.threadId, run.runId)!);
    })();
    panelStarts.set(settings.panelId, task);
    try { return await task; }
    finally { if (panelStarts.get(settings.panelId) === task) panelStarts.delete(settings.panelId); }
  }

  async function prepare(threadId: string, defaultSelection: Run["selection"] = null, defaultRoot?: string): Promise<PreparedResult> {
    if (threadId.startsWith("panel-")) fail("forbidden", "Panel reviews must start from their saved panel settings.");
    if (deletedThreads.has(threadId)) fail("not_found", "The invoking thread was deleted.");
    const existing = store.getCurrentRun(threadId);
    if (existing && !terminal(existing)) return ok({ schemaVersion: 1 as const, runId: existing.runId, existing: true });
    const pending = preparations.get(threadId);
    if (pending) return pending;
    const controller = new AbortController();
    preparationControllers.set(threadId, controller);
    const task = (async () => {
      const signal = signalFor(controller.signal);
      const { thread, environment, machine } = await resolveEnvironment(threadId, signal);
      const discovered = unwrap(await discoverRepositories(bb, environment.id, signal));
      const repositories: Run["repositories"] = [];
      const roots = new Map<string, string>();
      for (const repository of discovered) {
        const inspected = await collector.inspectRepository({ schemaVersion: 1, rootPath: repository.rootPath }, { hostId: environment.hostId, signal });
        if (inspected.status === "error") throw new Refusal(inspected.error);
        if (roots.has(inspected.value.repositoryRoot)) continue;
        roots.set(inspected.value.repositoryRoot, repository.rootPath);
        repositories.push({ repositoryId: `r${repositories.length.toString(36)}`, repositoryRoot: inspected.value.repositoryRoot,
          label: repository.label || inspected.value.repositoryRoot, branches: inspected.value.branches, branchesTruncated: inspected.value.branchesTruncated });
      }
      if (!repositories.length) fail("repository_unavailable", "No reviewable Git repositories were found in this environment.", true);
      const defaultRepository = repositories.find((repository) => defaultRoot
        ? repository.repositoryRoot === defaultRoot : repository.repositoryId === defaultSelection?.repositoryId);
      const selection = defaultSelection && defaultRepository?.branches.some((branch) => branch.ref === defaultSelection.selectedRef)
        ? { repositoryId: defaultRepository.repositoryId, selectedRef: defaultSelection.selectedRef } : null;
      const runId = randomUUID();
      const payload = budgetCatalog({ schemaVersion: 1, threadId, runId, environmentId: environment.id,
        host: { hostId: environment.hostId, label: machine.name }, repositories, defaultSelection: selection, preparationError: null });
      signal.throwIfAborted();
      const prepared = store.createPrepared({ schemaVersion: 1, runId, threadId, projectId: thread.projectId,
        environmentId: environment.id, hostId: environment.hostId, repositories: payload.repositories, selection: payload.defaultSelection, at: Date.now() });
      if (!prepared.existing) {
        const run = transition(prepared.run, "awaiting_consent");
        const work: Work = { threadId, runId, generation: run.generation, controller: new AbortController(), hostLabel: machine.name,
          roots, items: [], initialEvidence: [], selectionSequence: 0, preparationError: null,
          pendingSpawn: null, task: null, finalizing: false, submitting: false, released: false, cleanup: null };
        works.set(runId, work);
        // The RPC returns the durable anchor while this generation owns the form's lifetime.
        work.task = track(Promise.resolve().then(() => selectAndRun(work)).catch(async (value) => {
          const latest = store.getRun(threadId, runId);
          if (latest && !terminal(latest)) await terminate(latest, "failed", caught(value, work.controller.signal));
        }));
      }
      return ok({ schemaVersion: 1 as const, runId: prepared.run.runId, existing: prepared.existing });
    })();
    preparations.set(threadId, task);
    try { return await task; } finally { preparations.delete(threadId); preparationControllers.delete(threadId); }
  }

  async function bindingFor(work: Work, repositoryId: string, selectedRef: string): Promise<ConsentBinding> {
    const run = current(work);
    const repository = run.repositories.find((entry) => entry.repositoryId === repositoryId);
    if (!repository || !repository.branches.some((branch) => branch.ref === selectedRef)) fail("invalid_selection", "Select a listed repository and qualified branch.", true);
    const signal = work.controller.signal;
    let execution;
    if (run.panel) {
      const environment = await bb.sdk.environments.get({ environmentId: run.environmentId, signal });
      const machine = await bb.sdk.hosts.get({ hostId: run.hostId, signal });
      if (environment.projectId !== run.projectId || environment.hostId !== run.hostId ||
        environment.status !== "ready" || environment.hostLifecycle !== "active" ||
        environment.path !== work.roots.get(repository!.repositoryRoot) ||
        machine.status !== "connected" || machine.lifecycle.phase !== "active") {
        fail("consent_changed", "The panel workspace or machine changed. Start analysis again.", true);
      }
      const discovered = unwrap(await discoverRepositories(bb, environment.id, signal));
      if (!discovered.some((entry) => entry.rootPath === work.roots.get(repository!.repositoryRoot))) {
        fail("consent_changed", "The selected repository no longer belongs to the panel workspace.", true);
      }
      execution = run.panel.settings.execution;
    } else {
      const { thread, environment } = await resolveEnvironment(run.threadId, signal);
      if (thread.projectId !== run.projectId || environment.id !== run.environmentId || environment.hostId !== run.hostId) {
        fail("consent_changed", "The invoking thread's environment or host changed. Start a new review.", true);
      }
      const roots = unwrap(await discoverRepositories(bb, environment.id, signal));
      if (!roots.some((entry) => entry.rootPath === work.roots.get(repository!.repositoryRoot))) {
        fail("consent_changed", "The selected repository no longer belongs to this environment.", true);
      }
      execution = unwrap(await analysis.resolveExecution(run.threadId, signal));
    }
    const metadata = unwrap(await collector.inspectComparison({ schemaVersion: 1, rootPath: repository!.repositoryRoot, selectedRef }, options(run, signal)));
    if (metadata.repositoryRoot !== repository!.repositoryRoot) fail("comparison_changed", "The canonical repository root changed. Start a new review.", true);
    current(work);
    return consentBindingSchema.parse({ schemaVersion: 1, threadId: run.threadId, runId: run.runId, generation: run.generation,
      environmentId: run.environmentId, hostId: run.hostId, repositoryId,
      comparison: metadata, execution, collectionPolicy: DEFAULT_COLLECTION_POLICY, disclosure: DEFAULT_DISCLOSURE });
  }
  async function inspectSelection(work: Work, repositoryId: string, selectedRef: string) {
    const run = current(work);
    if (!["prepared", "awaiting_consent"].includes(run.state)) fail("stale_preflight", "Selection is no longer awaiting consent.", true);
    const sequence = ++work.selectionSequence;
    unwrap(store.invalidatePreflight(owned(run), Date.now()));
    const binding = await bindingFor(work, repositoryId, selectedRef);
    if (sequence !== work.selectionSequence) fail("stale_preflight", "A newer selection replaced this preflight.", true);
    const preflight = { schemaVersion: 1 as const, preflightId: randomUUID(), binding, createdAt: Date.now(), invalidatedAt: null };
    unwrap(store.savePreflight(owned(current(work)), preflight));
    work.preparationError = null;
    notify(run);
    return consentViewSchema.parse({ preflightId: preflight.preflightId, comparison: binding.comparison,
      execution: binding.execution, collectionPolicy: binding.collectionPolicy, disclosure: binding.disclosure });
  }
  async function verifyBinding(work: Work): Promise<Run> {
    const run = current(work);
    if (!run.consent || !run.selection) fail("consent_changed", "Explicit consent is required before repository content access.", true);
    const binding = await bindingFor(work, run.selection!.repositoryId, run.selection!.selectedRef);
    const latest = current(work);
    if (!latest.consent || !same(latest.consent.binding, binding)) fail("consent_changed", "Comparison, execution, collection policy, or disclosure changed. Review renewed consent before continuing.", true);
    return latest;
  }
  const preparationCodes: Partial<Record<ReviewError["code"], true>> = { invalid_selection: true, missing_ref: true, unborn_head: true,
    missing_merge_base: true, ambiguous_merge_base: true, repository_unavailable: true, host_unavailable: true,
    comparison_changed: true, configuration_unavailable: true, stale_preflight: true, consent_changed: true };
  function preparationError(value: unknown): PreparationError {
    const issue = caught(value);
    return { ...issue, code: preparationCodes[issue.code] ? issue.code as PreparationError["code"] : "repository_unavailable" };
  }
  async function renew(work: Work, issue: PreparationError) {
    const run = current(work);
    if (run.panel) { await terminate(run, "failed", error(issue.code, issue.message, issue.retryable)); return; }
    if (run.workerId || issue.code === "consent_changed" && !(await environmentUnchanged(run, work.controller.signal))) {
      await terminate(run, "canceled", error("consent_changed", issue.message, true));
      await prepare(run.threadId, run.selection, run.repositories.find((entry) => entry.repositoryId === run.selection?.repositoryId)?.repositoryRoot);
      return;
    }
    if (!await release(run, work)) fail("capture_unavailable", "Old captured source cleanup could not be confirmed. Rerun after restoring host access.", true);
    unwrap(store.invalidatePreflight(owned(current(work)), Date.now()));
    work.released = false;
    work.preparationError = issue;
    work.selectionSequence++;
    notify(run);
  }
  async function environmentUnchanged(run: Run, signal: AbortSignal) {
    if (run.panel) fail("forbidden", "Panel reviews do not resolve a coordinator thread.");
    const resolved = await resolveEnvironment(run.threadId, signal);
    return resolved.thread.projectId === run.projectId && resolved.environment.id === run.environmentId && resolved.environment.hostId === run.hostId;
  }
  async function selectAndRun(work: Work) {
    while (!disposing && !work.controller.signal.aborted) {
      const run = current(work);
      const response = await bb.ui.requestInput({ threadId: run.threadId, rendererId: "selection", title: "Review request",
        payload: selectionPayload(run, work), presentation: { label: { pending: "Review request", completed: "Review request" } },
        describeSubmission: () => ({ title: "Review request", payload: timelineAnchorSchema.parse({ schemaVersion: 1,
          runId: run.runId, description: "Guided manual review of the selected comparison" }) }),
      }, { signal: work.controller.signal });
      if (response.outcome === "cancelled") {
        if (!terminal(store.getRun(run.threadId, run.runId)!)) await terminate(run, "canceled");
        return;
      }
      try {
        const parsed = consentSubmissionSchema.safeParse(response.value);
        if (!parsed.success) fail("stale_preflight", "Submit explicit consent for the currently displayed comparison.", true);
        const submission = parsed.data!;
        const latest = current(work);
        const preflight = latest.preflight;
        if (submission.runId !== run.runId || !preflight || preflight.invalidatedAt !== null ||
          submission.preflightId !== preflight.preflightId || submission.repositoryId !== preflight.binding.repositoryId ||
          submission.selectedRef !== preflight.binding.comparison.selectedRef) fail("stale_preflight", "The selected comparison changed. Inspect it again before consenting.", true);
        const binding = await bindingFor(work, submission.repositoryId, submission.selectedRef);
        if (!same(binding, preflight!.binding)) fail("consent_changed", "Comparison or execution changed. Review renewed consent before starting analysis.", true);
        unwrap(store.saveConsent(owned(current(work)), { schemaVersion: 1, preflightId: preflight!.preflightId,
          binding: preflight!.binding, consentVersion: 1, consentedAt: Date.now() }));
        await captureAndDispatch(work);
        if (store.getRun(work.threadId, work.runId)?.state === "awaiting_consent") continue;
        return;
      } catch (value) {
        const latest = store.getRun(work.threadId, work.runId);
        if (!latest || terminal(latest) || work.controller.signal.aborted) return;
        const issue = caught(value);
        if (!preparationCodes[issue.code]) throw value;
        await renew(work, preparationError(value));
      }
    }
  }

  async function readItems(run: Run, work: Work): Promise<TextItem[]> {
    const itemIds = run.comparison!.capture.manifest.files.flatMap((file) => file.textItemIds);
    const items: TextItem[] = [];
    // Four 256 KiB items need at most 6 MiB after JSON escaping. Bounded metadata
    // fits the remaining 2 MiB beneath the host RPC's 8 MiB output ceiling.
    for (let offset = 0; offset < itemIds.length; offset += 4) {
      const batch = itemIds.slice(offset, offset + 4);
      const result = unwrap(await collector.readCapture({ schemaVersion: 1, captureId: run.captureId!, itemIds: batch }, options(run, work.controller.signal)));
      current(work);
      const returned = new Set(result.items.map((item) => item.itemId));
      if (result.captureId !== run.captureId || returned.size !== batch.length || result.items.length !== batch.length ||
        batch.some((itemId) => !returned.has(itemId))) fail("capture_inconsistent", "Captured text no longer matches the admitted manifest.");
      items.push(...result.items);
    }
    const files = new Map(run.comparison!.capture.manifest.files.map((file) => [file.pathId, file]));
    if (new Set(items.map((item) => item.itemId)).size !== itemIds.length) fail("capture_inconsistent", "Captured text repeats an admitted item identity.");
    for (const item of items) {
      const file = files.get(item.pathId);
      const path = item.side === "base" ? file?.revision.oldPath : item.side === "final" ? file?.revision.newPath : file?.path;
      const lineCount = item.text === "" ? 0 : item.text.split("\n").length - (item.text.endsWith("\n") ? 1 : 0);
      if (!file || !file.textItemIds.includes(item.itemId) || item.path !== path || file.binary ||
        [file.revision.base, file.revision.final].some((side) => side.mode === "160000") ||
        createHash("sha256").update(item.text).digest("hex") !== item.digest || lineCount !== item.lineCount) {
        fail("capture_inconsistent", "Captured text identity, digest, or line count changed.");
      }
      if (item.kind === "source" && item.side !== "comparison") {
        const side = file.revision[item.side];
        if (side.content.state !== "present" || side.content.digest !== item.digest || side.content.byteLength !== item.byteLength) {
          fail("capture_inconsistent", "Captured source no longer matches its admitted revision.");
        }
      }
    }
    const limits = run.comparison!.capture.limits;
    if (items.some((item) => item.byteLength > limits.textItemBytes) ||
      items.reduce((bytes, item) => bytes + item.byteLength, 0) > limits.initialTextBytes ||
      new Set(items.map((item) => item.pathId)).size > limits.initialFiles) fail("capture_inconsistent", "Captured text exceeds its admitted collection limits.");
    return items;
  }
  function sourceRequests(run: Run, items: readonly TextItem[]): EvidenceRequest[] {
    const files = new Map(run.comparison!.capture.manifest.files.map((file) => [file.pathId, file]));
    return items.flatMap((item): EvidenceRequest[] => {
      if (item.kind !== "source" || item.side === "comparison" || item.lineCount === 0) return [];
      const file = files.get(item.pathId);
      const side = file?.revision[item.side];
      if (!file || !side || side.mode === null || side.content.state !== "present" || side.content.digest !== item.digest ||
        side.content.byteLength !== item.byteLength) fail("capture_inconsistent", "Admitted source does not match the captured side.");
      return [{ schemaVersion: 1, evidenceId: `source-${fingerprint(item.itemId).slice(0, 32)}`, path: item.path, side: item.side, digest: item.digest,
        range: { start: 1, end: item.lineCount }, role: "observation", relationship: { kind: "changed", pathId: item.pathId } }];
    });
  }
  async function validateReferences(run: Run, work: Work, references: readonly EvidenceRequest[]): Promise<EvidenceMetadata[]> {
    if (!references.length) return [];
    const response = unwrap(await collector.validateEvidence({ schemaVersion: 1, captureId: run.captureId!, references: [...references] }, options(run, work.controller.signal)));
    current(work);
    const byId = new Map(response.results.map((entry) => [entry.state === "validated" ? entry.evidence.evidenceId : entry.evidenceId, entry]));
    if (byId.size !== references.length || response.results.length !== references.length) fail("invalid_evidence", "Evidence validation returned incomplete identities.");
    return references.map((reference) => {
      const result = byId.get(reference.evidenceId);
      if (!result || result.state === "rejected") throw new Refusal(result?.state === "rejected" ? result.error : error("invalid_evidence", "Evidence identity was not validated."));
      if (result.state === "validated") {
        const metadata = evidenceMetadataSchema.parse(result.evidence);
        const { captureId, mode, byteLength, lineCount, validation, validatedAt, unavailableReason, ...registered } = metadata;
        if (captureId !== run.captureId || !same(reference, registered)) fail("invalid_evidence", "Evidence validator returned a different reference identity.");
        if (reference.relationship.kind === "changed") {
          const pathId = reference.relationship.pathId;
          const file = run.comparison!.capture.manifest.files.find((entry) => entry.pathId === pathId);
          const side = file?.revision[reference.side];
          const item = work.items.find((entry) => entry.kind === "source" && entry.pathId === file?.pathId && entry.side === reference.side);
          if (!file || !side || metadata.mode !== side.mode || !["present", "omitted"].includes(side.content.state) ||
            !("digest" in side.content) || metadata.byteLength !== side.content.byteLength || metadata.digest !== side.content.digest ||
            metadata.path !== (reference.side === "base" ? file.revision.oldPath : file.revision.newPath) ||
            (item && metadata.lineCount !== item.lineCount)) fail("invalid_evidence", "Evidence metadata differs from the admitted captured side.");
        }
        return metadata;
      }
      fail("evidence_unavailable", `Evidence ${reference.evidenceId} is unavailable. Remove the unsupported reference and disclose unfinished investigation.`, true);
    });
  }
  async function validateCapture(run: Run, work: Work) {
    const result = unwrap(await collector.validateCapture({ schemaVersion: 1, captureId: run.captureId! }, options(run, work.controller.signal)));
    if (result.state !== "matching" || result.fingerprint !== run.comparison!.capture.fingerprint) fail("capture_inconsistent", "Repository content changed after capture. Run a full review again.", true);
    current(work);
  }
  function preparation(run: Run): AnalysisPreparation {
    return { schemaVersion: 1, runId: run.runId, threadId: run.threadId, generation: run.generation,
      projectId: run.projectId, environmentId: run.environmentId, hostId: run.hostId,
      ...(run.panel ? { ownerKind: "panel" as const } : {}),
      repositoryRoot: run.consent!.binding.comparison.repositoryRoot, execution: run.consent!.binding.execution };
  }
  async function captureAndDispatch(work: Work) {
    let run = await verifyBinding(work);
    run = transition(run, "collecting");
    const binding = run.consent!.binding;
    const capture = unwrap(await collector.captureComparison({ schemaVersion: 1, rootPath: binding.comparison.repositoryRoot,
      selectedRef: binding.comparison.selectedRef, limits: binding.collectionPolicy.limits, expectedMetadata: binding.comparison }, options(run, work.controller.signal)));
    // A canceled collection may return a capture. Release its scratch even though binding must fail.
    try {
      run = current(work);
      run = unwrap(store.bindCapture(owned(run), { schemaVersion: 1, environmentId: run.environmentId, hostId: run.hostId,
        repositoryId: binding.repositoryId, capture }, fingerprint(binding), Date.now()));
    } catch (value) {
      await collector.releaseCapture({ schemaVersion: 1, captureId: capture.captureId }, options(run, AbortSignal.timeout(5000))).catch(() => undefined);
      throw value;
    }
    work.released = false;
    work.items = await readItems(run, work);
    work.initialEvidence = await validateReferences(run, work, sourceRequests(run, work.items));
    if (work.initialEvidence.some((entry) => entry.validation !== "validated")) fail("capture_inconsistent", "Admitted source evidence became unavailable.");
    run = await verifyBinding(work);
    await validateCapture(run, work);
    run = await verifyBinding(work);
    if (capture.manifest.completeness === "complete" && capture.manifest.files.length === 0) {
      transition(current(work), "validating");
      await finalize(work, true);
      return;
    }
    run = transition(current(work), "dispatching");
    work.pendingSpawn = { startedAt: Date.now(), events: new Map(), configurationErrors: new Map() };
    const result = await analysis.spawn(preparation(run), work.controller.signal);
    if (result.status === "error") {
      work.pendingSpawn = null;
      throw new Refusal(work.preparationError ?? result.error);
    }
    const workerId = result.value.workerId;
    if (workerId === run.threadId) { work.pendingSpawn = null; fail("forbidden", "The SDK returned the invoking thread instead of a fresh review worker."); }
    // Always record an SDK return, including exact terminal generations that lost cancellation.
    const bound = store.bindWorker(owned(run), workerId, Date.now());
    const held = work.pendingSpawn?.events.get(workerId);
    const configurationError = work.pendingSpawn?.configurationErrors.get(workerId);
    work.pendingSpawn = null;
    if (bound.status === "error") {
      if (bound.error.code !== "forbidden") {
        try {
          const worker = await bb.sdk.threads.get({ threadId: workerId, signal: AbortSignal.timeout(5000) });
          if (await workerOwned(run, worker, AbortSignal.timeout(5000))) {
            await analysis.stopAndArchive(workerId, AbortSignal.timeout(5000));
          }
        } catch { bb.log.warn("Returned review worker cleanup remains unconfirmed."); }
      }
      throw new Refusal(bound.error);
    }
    if (disposing || terminal(bound.value) || work.controller.signal.aborted) { await cleanup(bound.value, work); return; }
    const drift = work.preparationError ?? configurationError;
    if (drift) { await renew(work, drift); return; }
    transition(bound.value, "running");
    if (held) await settle(work, held);
  }

  async function verifyWorker(run: Run, signal: AbortSignal) {
    const { thread, environment } = await resolveEnvironment(run.workerId!, signal);
    if (thread.projectId !== run.projectId || thread.environmentId !== run.environmentId || environment.id !== run.environmentId || environment.hostId !== run.hostId ||
      !await workerOwned(run, thread, signal)) {
      fail("consent_changed", "The bound review worker's project, environment, host, or lifecycle ownership changed.", true);
    }
    const execution = unwrap(await analysis.verifyExecution(run.workerId!, run.consent!.binding, signal));
    if (!same(execution, run.execution)) fail("consent_changed", "Worker execution changed. Renew consent before continuing.", true);
  }
  async function authorizeTool(runId: string, callerId: string, callerProjectId: string, signal: AbortSignal): Promise<{ run: Run; work: Work }> {
    const work = works.get(runId);
    if (!work) fail("forbidden", "No active review belongs to this caller.");
    const run = current(work!);
    if (!run.workerId && work!.pendingSpawn) fail("not_ready", "Review worker ownership is not bound yet. Retry this tool.", true);
    if (run.workerId !== callerId) fail("forbidden", "Only the bound review worker can access this run.");
    if (callerProjectId !== run.projectId) fail("forbidden", "The tool caller belongs to another project.");
    if (run.state !== "running" || !run.comparison || !run.consent) fail("invalid_state", "The review no longer accepts source or submissions.");
    signal.throwIfAborted();
    try {
      const verified = await verifyBinding(work!);
      await validateCapture(verified, work!);
      const latest = await verifyBinding(work!);
      await verifyWorker(latest, signal);
      signal.throwIfAborted();
      return { run: current(work!), work: work! };
    } catch (value) {
      if (!terminal(store.getRun(run.threadId, run.runId)!)) {
        const issue = caught(value, signal);
        if (preparationCodes[issue.code]) await renew(work!, preparationError(value));
        else if (!signal.aborted) await terminate(run, "failed", issue);
      }
      throw value;
    }
  }
  bb.agents.registerTool({ name: "hand_review_context", description: "Retrieve the consented captured review context for the bound worker.",
    parameters: handReviewContextInputSchema, execute: (input, context) => track((async () => {
      const result = await boundary(async () => {
        const { run, work } = await authorizeTool(input.runId, context.threadId, context.projectId, signalFor(context.signal));
        const items = await readItems(run, work);
        await authorizeTool(input.runId, context.threadId, context.projectId, signalFor(context.signal));
        const latest = current(work);
        if (latest.workerId !== context.threadId || !latest.consent) fail("forbidden", "Review ownership changed before context delivery.");
        return { schemaVersion: 1 as const, runId: run.runId, comparison: latest.comparison!, execution: latest.execution!, items, requirements };
      });
      return JSON.stringify(handReviewContextOutputSchema.parse(result));
    })()) });
  bb.agents.registerTool({ name: "hand_review_submit", description: "Validate a structured report candidate. Publication requires successful worker settlement.",
    parameters: handReviewSubmitInputSchema, execute: (input, context) => track((async () => {
      const result = await boundary(async (): Promise<CandidateValidation> => {
        const { run, work } = await authorizeTool(input.runId, context.threadId, context.projectId, signalFor(context.signal));
        if (input.captureId !== run.captureId) fail("invalid_report", "Submission names another captured comparison.");
        if (work.submitting) fail("not_ready", "Another report candidate is being validated. Retry this submission.", true);
        work.submitting = true;
        try {
          let evidence: EvidenceMetadata[];
          try { evidence = await validateReferences(run, work, input.proposal.evidenceRequests); }
          catch (value) {
            const issue = caught(value);
            if (!["invalid_evidence", "evidence_unavailable", "digest_mismatch", "limit_exceeded"].includes(issue.code)) throw value;
            return { schemaVersion: 1, state: "invalid", issues: [{ code: "invalid_reference", path: "evidenceRequests", message: issue.message }] };
          }
          let registered: Map<string, EvidenceMetadata>;
          try { registered = mergeEvidence(work.initialEvidence, evidence); }
          catch (value) {
            return { schemaVersion: 1, state: "invalid", issues: [{ code: "invalid_reference", path: "evidenceRequests", message: caught(value).message }] };
          }
          const validated = validateCandidate(input.proposal, { comparison: run.comparison!, items: work.items, evidence: [...registered.values()] });
          if (validated.state === "valid") {
            const prospective = reportSchema.safeParse(reportData(run, validated.proposal, work.items, [...registered.values()], false));
            if (!prospective.success) return { schemaVersion: 1, state: "invalid", issues: [{
              code: "oversized_report", path: "", message: "The complete report exceeds its budget after comparison, coverage, and source evidence. Shorten report prose or citations.",
            }] };
            context.signal.throwIfAborted();
            const latest = current(work);
            if (latest.state !== "running") fail("invalid_state", "The review stopped accepting candidates during validation.");
            unwrap(store.saveCandidate(owned(latest), context.threadId, input.captureId, validated.proposal));
          }
          return validated;
        } finally { work.submitting = false; }
      });
      return JSON.stringify(handReviewSubmitOutputSchema.parse(result));
    })()) });

  function mergeEvidence(initial: readonly EvidenceMetadata[], requested: readonly EvidenceMetadata[]) {
    const registered = new Map(initial.map((entry) => [entry.evidenceId, entry]));
    for (const entry of requested) {
      const existing = registered.get(entry.evidenceId);
      if (existing && !same({ ...existing, validatedAt: 0 }, { ...entry, validatedAt: 0 })) fail("invalid_evidence", "An initial source evidence identity cannot be rebound.");
      registered.set(entry.evidenceId, entry);
    }
    return registered;
  }

  bb.agents.configure((context) => {
    const parsed = workerMetadataSchema.safeParse(context.pluginMetadata);
    if (!parsed.success || context.origin.pluginId !== bb.pluginId) return { tools: [], skills: [] };
    const work = works.get(parsed.data.runId);
    if (!work || disposing || work.controller.signal.aborted) return { tools: [], skills: [] };
    const run = store.getRun(work.threadId, work.runId);
    if (!run || terminal(run) || run.generation !== parsed.data.generation || run.threadId !== parsed.data.invokingThreadId || !run.consent ||
      !["dispatching", "running"].includes(run.state) || (run.workerId ? run.workerId !== context.thread.id : !work.pendingSpawn) ||
      (run.panel ? context.thread.parentThreadId !== null : context.thread.parentThreadId !== run.threadId)) return { tools: [], skills: [] };
    if (context.project.id !== run.projectId || context.environment.id !== run.environmentId || context.host.id !== run.hostId ||
      context.provider.id !== run.execution?.providerId || context.provider.model !== run.execution.model) {
      const issue = preparationError(new Refusal(error("consent_changed", "Actual review configuration differs from consent. Review renewed consent before continuing.", true)));
      // Metadata selects configuration only. A pending observation gains authority after the exact SDK worker binds.
      if (run.workerId) track(Promise.resolve().then(async () => {
        const latest = store.getRun(work.threadId, work.runId);
        if (latest && !terminal(latest)) await renew(work, issue);
      }).catch(() => undefined));
      else if (work.pendingSpawn && work.pendingSpawn.configurationErrors.size < 64) work.pendingSpawn.configurationErrors.set(context.thread.id, issue);
      return { tools: [], skills: [] };
    }
    return analysis.configure(preparation(run));
  });

  bb.experimental_hooks.on("message.dispatch", async (context) => {
    let work = [...works.values()].find((entry) => store.getRun(entry.threadId, entry.runId)?.workerId === context.thread.id);
    try {
      if (!work && context.originPluginId === bb.pluginId && context.thread.originPluginId === bb.pluginId) {
        if (context.thread.parentThreadId !== null) {
          // Preserve the legacy parent-bound pending request contract.
          work = [...works.values()].find((entry) => {
            const run = store.getRun(entry.threadId, entry.runId);
            return entry.pendingSpawn && entry.threadId === context.parentThreadId && run && !run.panel &&
              (!run.consent || context.input.text === analysis.buildSpawnArgs(preparation(run)).prompt);
          });
        } else {
          // Metadata correlates standalone pending spawns; only the exact SDK-returned ID gains authority.
          const controller = new AbortController();
          const signal = signalFor(controller.signal);
          const timer = setTimeout(() => controller.abort(new Error("Review worker metadata lookup timed out.")), 8000);
          const interrupted = Promise.withResolvers<never>();
          const abort = () => interrupted.reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
          try {
            const metadata = workerMetadataSchema.safeParse(await Promise.race([
              bb.sdk.threads.getPluginMetadata({ threadId: context.thread.id, signal }), interrupted.promise,
            ]));
            if (metadata.success) {
              const pending = works.get(metadata.data.runId);
              const run = pending && store.getRun(pending.threadId, pending.runId);
              if (pending?.pendingSpawn && run?.panel && run.generation === metadata.data.generation &&
                run.threadId === metadata.data.invokingThreadId && workerLifecycleMatches(run, context.thread)) work = pending;
            }
          } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
          }
        }
      }
      if (!work) {
        if (store.listOwnedWorkers().some((worker) => worker.workerId === context.thread.id)) {
          return { action: "reject", message: "This owned review worker requires interruption cleanup. Rerun explicitly." };
        }
        return { action: "proceed" };
      }
      // Dispatch releases instructions only. Source and publication retain full remote validation.
      const run = current(work);
      if (!["dispatching", "running"].includes(run.state) || !run.consent || !run.selection ||
        !run.comparison || !run.captureId || !run.execution) {
        fail("invalid_state", "Review dispatch requires consent and a captured comparison.");
      }
      const binding = run.consent.binding;
      if (!same(binding, { schemaVersion: 1, threadId: run.threadId, runId: run.runId, generation: run.generation,
        environmentId: run.environmentId, hostId: run.hostId, repositoryId: run.selection.repositoryId,
        comparison: run.comparison.capture.comparison, execution: run.execution,
        collectionPolicy: DEFAULT_COLLECTION_POLICY, disclosure: DEFAULT_DISCLOSURE }) ||
        binding.comparison.selectedRef !== run.selection.selectedRef ||
        run.comparison.environmentId !== run.environmentId || run.comparison.hostId !== run.hostId ||
        run.comparison.repositoryId !== run.selection.repositoryId || run.comparison.capture.captureId !== run.captureId ||
        run.configurationFingerprint !== fingerprint(binding)) {
        fail("consent_changed", "Captured review configuration differs from consent.", true);
      }
      const execution = run.consent!.binding.execution;
      const intent = context.environmentIntent;
      if (context.thread.projectId !== run.projectId || context.project.id !== run.projectId ||
        !workerLifecycleMatches(run, context.thread) ||
        context.thread.originPluginId !== bb.pluginId || context.thread.environmentId !== run.environmentId ||
        context.environment?.id !== run.environmentId || context.environment.projectId !== run.projectId || context.environment.hostId !== run.hostId ||
        context.host?.id !== run.hostId ||
        intent?.kind !== "environment" || intent.environmentId !== run.environmentId ||
        !same(context.requestedExecution, { providerId: execution.providerId, model: execution.model,
          permissionMode: execution.permissionMode, reasoningLevel: execution.reasoningLevel, serviceTier: execution.serviceTier })) {
        fail("consent_changed", "Queued review execution or environment differs from consent.", true);
      }
      return { action: "proceed" };
    } catch (value) {
      const run = work && store.getRun(work.threadId, work.runId);
      if (work && run && !terminal(run)) {
        // Do not await cleanup inside the SDK spawn dispatch checkpoint.
        const issue = preparationError(value);
        if (work.pendingSpawn) work.preparationError = issue;
        else track(Promise.resolve().then(async () => {
          const latest = store.getRun(work!.threadId, work!.runId);
          if (latest && !terminal(latest)) await renew(work!, issue);
        }).catch(() => undefined));
      }
      return { action: "reject", message: caught(value).message };
    }
  });

  function reportData(run: Run, proposal: ReportProposal, items: readonly TextItem[], evidence: EvidenceMetadata[], empty: boolean): ReviewReport {
    const capture = run.comparison!.capture;
    return { schemaVersion: 1, reportId: randomUUID(), runId: run.runId, threadId: run.threadId, generation: run.generation,
      comparison: { schemaVersion: 1, environmentId: run.environmentId, hostId: run.hostId, repositoryId: run.comparison!.repositoryId,
        capture: { schemaVersion: 1, captureId: capture.captureId, comparison: capture.comparison, capturedAt: capture.capturedAt,
          fingerprint: capture.fingerprint, manifestCompleteness: capture.manifest.completeness, capturedFileCount: capture.manifest.files.length,
          remainingCount: capture.manifest.remainingCount } },
      execution: run.execution!, publishedAt: Date.now(), groups: proposal.groups, unclassified: proposal.unclassified,
      coverage: calculateCoverage(proposal, { comparison: run.comparison!, items, evidence }), evidence, empty };
  }

  async function finalize(work: Work, empty = false) {
    if (work.finalizing) return;
    work.finalizing = true;
    try {
      let run = await verifyBinding(work);
      if (run.state !== "validating" || !run.comparison || !run.execution) fail("invalid_state", "Review is not ready for publication.");
      if (!empty) await verifyWorker(run, work.controller.signal);
      const proposal = empty ? emptyProposal() : store.getCandidate(run.threadId, run.runId);
      if (!proposal) fail("missing_submission", "The review session finished without a valid structured report.", true);
      const requested = await validateReferences(run, work, proposal!.evidenceRequests);
      const evidence = mergeEvidence(work.initialEvidence, requested);
      const context = { comparison: run.comparison!, items: work.items, evidence: [...evidence.values()] };
      const validated = validateCandidate(proposal, context);
      if (validated.state === "invalid") fail("invalid_report", "The accepted report no longer has valid captured evidence.", true);
      run = await verifyBinding(work);
      await validateCapture(run, work);
      run = await verifyBinding(work);
      if (!empty) await verifyWorker(run, work.controller.signal);
      run = current(work);
      const capture = run.comparison!.capture;
      const report = reportSchema.parse(reportData(run, proposal!, work.items, [...evidence.values()], empty));
      const published = store.publish({ schemaVersion: 1, ...owned(run), expectedWorkerId: run.workerId, expectedCaptureId: capture.captureId, report });
      if (published.state === "rejected") throw new Refusal(published.error);
      notify(run);
      work.controller.abort();
      await cleanup(store.getRun(run.threadId, run.runId)!, work);
    } catch (value) {
      const run = store.getRun(work.threadId, work.runId);
      if (run && !terminal(run)) {
        const issue = caught(value, work.controller.signal);
        if (preparationCodes[issue.code]) await renew(work, preparationError(value));
        else await terminate(run, "failed", issue);
      }
    } finally { work.finalizing = false; }
  }
  async function settle(work: Work, event: PluginThreadSettledEvent) {
    const run = store.getRun(work.threadId, work.runId);
    if (!run || run.workerId !== event.thread.id || terminal(run) || disposing) return;
    if (event.outcome === "cancelled" && event.entry.originPluginId !== bb.pluginId) return;
    switch (event.outcome) {
      case "completed":
        if (run.state !== "running") return;
        if (!store.getCandidate(run.threadId, run.runId)) {
          await terminate(run, "failed", error("missing_submission", "The review session finished without a valid structured report.", true));
          return;
        }
        transition(run, "validating");
        await finalize(work);
        return;
      case "failed": await terminate(run, "failed", error("analysis_failed", "The ordinary review session failed. Run the review again.", true)); return;
      case "cancelled": await terminate(run, "canceled", error("canceled", "The queued review request was canceled.", true)); return;
      case "archived":
      case "deleted": await terminate(run, "interrupted", error("interrupted", "The owned review session ended before publication.", true)); return;
    }
  }
  const subscriptions = [
    bb.events.on("experimental_thread.settled", (event) => track((async () => {
      const work = [...works.values()].find((entry) => store.getRun(entry.threadId, entry.runId)?.workerId === event.thread.id);
      if (work) { await settle(work, event); return; }
      // Only a pending server-owned spawn can buffer. Publication still needs the SDK-returned exact worker ID.
      if (event.thread.originPluginId !== bb.pluginId) return;
      for (const pending of works.values()) {
        const run = store.getRun(pending.threadId, pending.runId);
        // Buffering grants no authority. Binding consumes only the exact SDK-returned worker ID.
        if (pending.pendingSpawn && run && workerLifecycleMatches(run, event.thread) &&
          event.thread.createdAt >= pending.pendingSpawn.startedAt && pending.pendingSpawn.events.size < 64) {
          pending.pendingSpawn.events.set(event.thread.id, event);
        }
      }
    })())),
    bb.events.on("thread.deleted", ({ thread }) => track((async () => {
      deletedThreads.add(thread.id);
      preparationControllers.get(thread.id)?.abort();
      const preparation = preparations.get(thread.id);
      if (preparation) await preparation.catch(() => undefined);
      const active = works.values();
      for (const work of active) if (work.threadId === thread.id) {
        const run = store.getRun(work.threadId, work.runId);
        if (run && !terminal(run)) await terminate(run, "interrupted", error("interrupted", "The invoking thread was deleted."));
        if (work.task) await work.task;
      }
      for (const worker of store.listOwnedWorkers().filter((entry) => entry.threadId === thread.id)) {
        const run = store.getRun(worker.threadId, worker.runId);
        if (run) await cleanup(run, works.get(run.runId));
      }
      store.deleteThread(thread.id);
      for (const [runId, work] of works) if (work.threadId === thread.id) { notify(work); works.delete(runId); }
    })())),
    host.experimental_onWorkerExit(({ hostId }) => {
      for (const work of works.values()) {
        const run = store.getRun(work.threadId, work.runId);
        if (run && run.hostId === hostId && run.captureId && !terminal(run)) {
          track(terminate(run, "interrupted", error("capture_unavailable", "The source collector stopped. Run the review again.", true)));
        }
      }
    }),
  ];

  bb.rpc.register(rpcContract, {
    startReview: (input, context) => boundary(() => startPanel(input, context.experimental_signal)),
    panelOptions: ({ projectId, hostId }, context) => boundary(() => panelOptions(projectId, hostId, signalFor(context.experimental_signal))),
    getPanelReview: ({ panelId }) => boundary(() => {
      const run = store.getCurrentRun(panelId);
      if (run && !run.panel) fail("forbidden", "This review owner does not belong to a panel.");
      return { run: run ? runView(run) : null, settings: run?.panel?.settings ?? null };
    }),
    prepareReview: ({ threadId }) => boundary(async () => (await prepare(threadId)).value),
    inspectSelection: ({ threadId, runId, repositoryId, selectedRef }) => track((async () => {
      try {
        const work = works.get(runId);
        if (!work || work.threadId !== threadId) fail("stale_preflight", "This selection no longer owns active preparation.", true);
        return ok(await inspectSelection(work!, repositoryId, selectedRef));
      } catch (value) { return { schemaVersion: 1 as const, status: "error" as const, error: preparationError(value) }; }
    })()),
    getRun: ({ threadId, runId }) => boundary(() => {
      const run = store.getRun(threadId, runId);
      if (!run) fail("not_found", "Review run was not found.");
      return runView(run!);
    }),
    getReport: ({ threadId, reportId }) => boundary(() => store.getReport(threadId, reportId)),
    cancelReview: ({ threadId, runId }) => boundary(async () => {
      const run = store.getRun(threadId, runId);
      if (!run) fail("not_found", "Review run was not found.");
      await terminate(run!, "canceled");
      return runView(store.getRun(threadId, runId)!);
    }),
    rerunReview: ({ threadId, priorRunId }, context) => boundary(async () => {
      const prior = store.getRun(threadId, priorRunId);
      if (!prior) fail("not_found", "The earlier review was not found.");
      const active = store.getCurrentRun(threadId);
      if (active && !terminal(active)) {
        if (active.runId !== priorRunId) return { schemaVersion: 1 as const, runId: active.runId, existing: true };
        await terminate(active, "canceled", error("canceled", "A full rerun replaced this analysis."));
      }
      if (prior!.panel) {
        const run = await startPanel(prior!.panel.settings, context.experimental_signal);
        return { schemaVersion: 1 as const, runId: run.runId, existing: false };
      }
      return (await prepare(threadId, prior!.selection, prior!.repositories.find((entry) => entry.repositoryId === prior!.selection?.repositoryId)?.repositoryRoot)).value;
    }),
    getEvidence: ({ threadId, reportId, evidenceId }, context) => boundary(async () => {
      const lookup = store.getReport(threadId, reportId);
      if (lookup.state === "deleted") return { schemaVersion: 1 as const, state: "deleted" as const, message: "Review report deleted." };
      if (lookup.state !== "available") fail("not_found", "Review report was not found.");
      const evidence = store.getEvidence(threadId, reportId, evidenceId);
      if (!evidence) fail("not_found", "Source evidence was not found in this report.");
      const preview = unwrap(await comparison.getEvidence(lookup.report, evidence!, signalFor(context.experimental_signal)));
      const latest = store.getReport(threadId, reportId);
      if (latest.state === "deleted") return { schemaVersion: 1 as const, state: "deleted" as const, message: "Review report deleted." };
      if (latest.state !== "available") fail("not_found", "Review report was deleted with its invoking thread.");
      return preview;
    }),
    getViewedMappings: ({ threadId, reportId }, context) => boundary(async () => {
      const lookup = store.getReport(threadId, reportId);
      if (lookup.state !== "available") fail("not_found", "An available report is required for native Viewed state.");
      return { schemaVersion: 1 as const, mappings: [...unwrap(await comparison.mappings(lookup.state === "available" ? lookup.comparison : fail("not_found", "Review report was not found."), signalFor(context.experimental_signal)))] };
    }),
    markFilesViewed: ({ threadId, reportId, pathIds }, context) => boundary(async () => {
      const lookup = store.getReport(threadId, reportId);
      if (lookup.state !== "available") fail("not_found", "An available report is required for native Viewed actions.");
      try { return unwrap(await comparison.markFilesViewed(lookup.report, lookup.comparison, pathIds, signalFor(context.experimental_signal))); }
      finally { notify(lookup.report); }
    }),
    clearFilesViewed: ({ threadId, reportId, pathIds }, context) => boundary(async () => {
      const lookup = store.getReport(threadId, reportId);
      if (lookup.state !== "available") fail("not_found", "An available report is required for native Viewed actions.");
      try { return unwrap(await comparison.clearFilesViewed(lookup.report, lookup.comparison, pathIds, signalFor(context.experimental_signal))); }
      finally { notify(lookup.report); }
    }),
    deleteReport: ({ threadId, reportId }) => boundary(() => {
      const lookup = store.getReport(threadId, reportId);
      const result = unwrap(store.deleteReport(threadId, reportId, Date.now()));
      if (lookup.state === "available") notify(lookup.report);
      return result;
    }),
  });

  bb.onDispose(async () => {
    disposing = true;
    // Close the durable publication gate before aborting work or requesting a stop.
    for (const run of store.listNonterminalRuns()) transition(run, "interrupted", error("interrupted", "Review was interrupted by plugin shutdown.", true));
    lifecycle.abort();
    for (const work of works.values()) work.controller.abort();
    for (const unsubscribe of subscriptions) if (typeof unsubscribe === "function") unsubscribe();
    await Promise.allSettled([...works.values()].map(async (work) => {
      const run = store.getRun(work.threadId, work.runId);
      if (run) await cleanup(run, work);
    }));
    await Promise.allSettled([...operations]);
    for (const worker of store.listOwnedWorkers()) {
      const run = store.getRun(worker.threadId, worker.runId);
      if (run) await cleanup(run, works.get(run.runId));
    }
    works.clear();
    store.dispose();
  });
  bb.background.service("recover-runs", { start(signal) { return track((async () => {
    for (const run of startupRuns) {
      if (signal.aborted || disposing) return;
      const latest = store.getRun(run.threadId, run.runId);
      if (latest && !terminal(latest)) await terminate(latest, "interrupted", error("interrupted", "Review was interrupted while the plugin was unavailable. Rerun explicitly.", true));
    }
    for (const worker of startupWorkers) {
      if (signal.aborted || disposing) return;
      const run = store.getRun(worker.threadId, worker.runId);
      if (run) await cleanup(run);
    }
    // Recover a spawn that reached core before the server could durably receive its ID.
    const tracked = new Set(store.listOwnedWorkers().map((entry) => entry.workerId));
    for (let offset = 0; !signal.aborted && !disposing; offset += 100) {
      const threads = await bb.sdk.threads.list({ originPluginId: bb.pluginId, includeHidden: true, limit: 100, offset, signal });
      for (const thread of threads) {
        if (tracked.has(thread.id) || thread.originPluginId !== bb.pluginId || thread.visibility !== "hidden") continue;
        let metadata;
        try { metadata = workerMetadataSchema.safeParse(await bb.sdk.threads.getPluginMetadata({ threadId: thread.id, signal })); }
        catch {
          if (signal.aborted || disposing) return;
          bb.log.warn("An orphan review worker's metadata could not be inspected.");
          continue;
        }
        if (!metadata.success || thread.id === metadata.data.invokingThreadId) continue;
        const run = store.getRun(metadata.data.invokingThreadId, metadata.data.runId);
        if (run && run.generation !== metadata.data.generation) continue;
        if (run ? !workerLifecycleMatches(run, thread) : metadata.data.invokingThreadId.startsWith("panel-") ?
          thread.parentThreadId !== null || thread.lifecycleOwnerThreadId !== null :
          thread.parentThreadId !== metadata.data.invokingThreadId || thread.lifecycleOwnerThreadId !== metadata.data.invokingThreadId) continue;
        if (run?.workerId === thread.id && ["stopped", "archived"].includes(run.workerState)) continue;
        if (run && run.generation === metadata.data.generation && terminal(run) && run.state !== "completed" && !run.workerId) {
          const bound = store.bindWorker(owned(run), thread.id, Date.now());
          if (bound.status === "ok") { await cleanup(bound.value); continue; }
        }
        // Core origin, lifecycle ownership, hidden visibility, and validated plugin metadata establish orphan ownership.
        if (!run || terminal(run)) await analysis.stopAndArchive(thread.id, AbortSignal.timeout(5000));
      }
      if (threads.length < 100) break;
    }
    store.pruneFailedRuns(Date.now());
  })()); } });
}
