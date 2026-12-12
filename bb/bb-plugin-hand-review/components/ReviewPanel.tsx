import { useEffect, useRef, useState } from "react";
import { experimental_Icon as Icon, experimental_ProviderModelPicker as ProviderModelPicker, useRpc, useSdk, type ExperimentalProviderModelPickerValue, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { executionSchema, idSchema, panelLaunchSchema, rpcContract, TERMINAL_RUN_STATES, type ExecutionSettings, type PanelLaunch, type RpcOutput, type RunView } from "../contract";
import { errorMessage, unwrap } from "../lib/utils";
import { Button } from "./ui/button";
import { RunReport } from "./RunReport";
import { ReviewPicker } from "./ReviewPicker";

const paramsSchema = z.object({
  panelId: idSchema.refine((value) => value.startsWith("panel-")),
  projectId: idSchema.optional(), hostId: idSchema.optional(), execution: executionSchema.optional(),
});
type PanelOptions = Extract<RpcOutput<"panelOptions">, { status: "ok" }>["value"];
interface ProjectChoice { id: string; name: string }

// Snapshot only. Panel controls never write to the source composer.
export function reviewPanelSeeds(composer: PluginComposerApi | null) {
  if (!composer || composer.scope.kind === "queued-message") return {};
  const { scope, selection } = composer;
  const projectId = scope.kind === "new-thread" ? selection?.projectId ?? scope.projectId : scope.projectId;
  const environment = scope.kind === "new-thread" ? selection?.environment : null;
  const execution = executionSchema.safeParse({
    schemaVersion: 1, providerId: selection?.providerId, model: selection?.model,
    reasoningLevel: selection?.reasoningLevel, serviceTier: selection?.serviceTier ?? "default",
    permissionMode: selection?.permissionMode ?? "auto", sessionOptions: {},
  });
  return {
    ...(projectId ? { projectId } : {}),
    ...(environment?.type === "host" ? { hostId: environment.hostId } : {}),
    ...(execution.success ? { execution: execution.data } : {}),
  };
}

export function ReviewPanel({ params }: { params: unknown }) {
  const parsed = paramsSchema.safeParse(params);
  if (!parsed.success) return <section data-bb-plugin="hand-review" className="hr-surface hr-stack"><h2>Start Review</h2><p role="alert">This panel has no valid review identity. Close this tab and select Start Review again.</p></section>;
  return <PanelSetup key={parsed.data.panelId} seeds={parsed.data} />;
}

function PanelSetup({ seeds }: { seeds: z.infer<typeof paramsSchema> }) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const alive = useRef(true);
  const actionPending = useRef(false);
  const edited = useRef({ project: false, workspace: false, execution: false, head: false, comparison: false });
  const preferredExecution = useRef<ExecutionSettings | null>(seeds.execution ?? null);
  const preferredSettings = useRef<PanelLaunch | null>(null);
  const [projects, setProjects] = useState<ProjectChoice[]>([]);
  const [projectId, setProjectId] = useState(seeds.projectId ?? "");
  const [options, setOptions] = useState<PanelOptions | null>(null);
  const [workspace, setWorkspace] = useState<PanelLaunch["workspace"]>("checkout");
  const [headRef, setHeadRef] = useState("HEAD");
  const [comparisonRef, setComparisonRef] = useState("");
  const [execution, setExecution] = useState<ExecutionSettings | null>(seeds.execution ?? null);
  const [run, setRun] = useState<RunView | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [projectsReload, setProjectsReload] = useState(0);
  const [restoreReload, setRestoreReload] = useState(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let current = true;
    setLoadingProjects(true);
    setProjectError(null);
    void sdk.projects.list().then((value) => {
      if (current) setProjects(value.filter((project) => project.kind === "standard"));
    }).catch((cause) => { if (current) setProjectError(errorMessage(cause)); })
      .finally(() => { if (current) setLoadingProjects(false); });
    return () => { current = false; };
  }, [sdk, projectsReload]);
  useEffect(() => {
    let current = true;
    setRestoring(true);
    setRestoreError(null);
    void rpc.call("getPanelReview", { schemaVersion: 1, panelId: seeds.panelId }).then((response) => {
      const saved = unwrap(rpcContract.getPanelReview.output.parse(response));
      if (saved.run && saved.run.threadId !== seeds.panelId || saved.settings && saved.settings.panelId !== seeds.panelId) throw new Error("BB returned a different panel's review. Reopen this panel.");
      if (!current) return;
      if (saved.settings) {
        if (!edited.current.project) {
          preferredSettings.current = saved.settings;
          setProjectId(saved.settings.projectId);
          if (!edited.current.head) setHeadRef(saved.settings.headRef);
          if (!edited.current.comparison) setComparisonRef(saved.settings.comparisonRef);
          if (!edited.current.execution) {
            preferredExecution.current = saved.settings.execution;
            setExecution(saved.settings.execution);
          }
        }
        if (!edited.current.workspace) setWorkspace(saved.settings.workspace);
      }
      setRun(saved.run);
      setRunId(saved.run?.runId ?? null);
    }).catch((cause) => { if (current) setRestoreError(errorMessage(cause)); })
      .finally(() => { if (current) setRestoring(false); });
    return () => { current = false; };
  }, [rpc, seeds.panelId, restoreReload]);
  useEffect(() => {
    if (!projectId) {
      setLoadingOptions(false);
      setOptions(null);
      setOptionsError(null);
      return;
    }
    if (restoring || restoreError) return;
    let current = true;
    const saved = preferredSettings.current;
    const hostId = saved?.projectId === projectId ? saved.hostId : projectId === seeds.projectId ? seeds.hostId : undefined;
    setLoadingOptions(true);
    setOptionsError(null);
    void rpc.call("panelOptions", { schemaVersion: 1, projectId, ...(hostId ? { hostId } : {}) }).then((response) => {
      const value = unwrap(rpcContract.panelOptions.output.parse(response));
      if (value.projectId !== projectId || hostId && value.hostId !== hostId) throw new Error("BB returned options for a different project source. Retry project options.");
      if (!current) return;
      setOptions(value);
      setExecution(preferredExecution.current ?? value.execution);
      if (!edited.current.workspace) {
        setWorkspace((previous) => value.workspaces.some((choice) => choice.value === previous && choice.available)
          ? previous : value.workspaces.find((choice) => choice.available)?.value ?? "checkout");
      }
      setHeadRef((previous) => previous === "HEAD" || value.branches.some((branch) => branch.ref === previous) ? previous : "HEAD");
      setComparisonRef((previous) => value.branches.some((branch) => branch.ref === previous) ? previous : "");
    }).catch((cause) => { if (current) setOptionsError(errorMessage(cause)); })
      .finally(() => { if (current) setLoadingOptions(false); });
    return () => { current = false; };
  }, [rpc, projectId, restoring, restoreError, seeds.projectId, seeds.hostId, reload]);
  const running = runId !== null && (!run || !TERMINAL_RUN_STATES.includes(run.state) || run.workerState === "stopping");
  const locked = restoring || busy || running;
  const readyOptions = options?.projectId === projectId ? options : null;
  const availableWorkspace = readyOptions?.workspaces.some((choice) => choice.value === workspace && choice.available);
  const selection = panelLaunchSchema.safeParse({ schemaVersion: 1, panelId: seeds.panelId, projectId,
    hostId: readyOptions?.hostId, workspace, headRef, comparisonRef, execution });
  const canStart = !locked && !loadingProjects && projects.some((project) => project.id === projectId) && !projectError && !restoreError && !optionsError && !loadingOptions && availableWorkspace &&
    readyOptions?.headCommit && readyOptions.branches.some((branch) => branch.ref === comparisonRef) &&
    (headRef === "HEAD" || readyOptions.branches.some((branch) => branch.ref === headRef)) && selection.success;
  const changeProject = (next: string) => {
    edited.current.project = true;
    preferredSettings.current = null;
    if (next === projectId) return;
    if (!edited.current.execution) {
      preferredExecution.current = null;
      setExecution(null);
    }
    setProjectId(next); setOptions(null); setOptionsError(null); setHeadRef("HEAD"); setComparisonRef(""); setError(null);
  };
  const changeModel = (value: ExperimentalProviderModelPickerValue) => {
    edited.current.execution = true;
    const next: ExecutionSettings = { schemaVersion: 1, ...value, serviceTier: value.serviceTier ?? "default",
      permissionMode: execution?.permissionMode ?? readyOptions?.execution?.permissionMode ?? "auto", sessionOptions: execution?.sessionOptions ?? {} };
    preferredExecution.current = next;
    setExecution(next);
  };
  const start = async () => {
    if (!canStart || !selection.success || actionPending.current) return;
    actionPending.current = true; setBusy(true); setError(null);
    try {
      const value = unwrap(rpcContract.startReview.output.parse(await rpc.call("startReview", selection.data)));
      if (value.threadId !== seeds.panelId) throw new Error("BB returned a review for another panel. Reopen this panel.");
      if (alive.current) { setRun(value); setRunId(value.runId); }
    } catch (cause) { if (alive.current) setError(errorMessage(cause)); }
    finally { actionPending.current = false; if (alive.current) setBusy(false); }
  };
  const pickerValue: ExperimentalProviderModelPickerValue = {
    providerId: execution?.providerId ?? "", model: execution?.model ?? "",
    reasoningLevel: execution?.reasoningLevel ?? "",
    ...(execution?.serviceTier ? { serviceTier: execution.serviceTier } : {}),
  };
  const hostId = readyOptions?.hostId ?? (preferredSettings.current?.projectId === projectId
    ? preferredSettings.current.hostId : projectId === seeds.projectId ? seeds.hostId : undefined);
  const branchStatus = !projectId ? "Choose a project to see its branches."
    : restoreError ? "Review state couldn't be restored. Retry project options."
    : restoring ? "Restoring review state…"
    : optionsError ? `Branches couldn't be loaded. ${optionsError}`
    : loadingOptions || !readyOptions ? "Loading branches…"
    : !readyOptions.branches.length ? "No branches found in this project."
    : readyOptions.branchesTruncated ? "The branch list is truncated. Refresh project options for more branches." : null;
  return <section data-bb-plugin="hand-review" className="hr-review-panel hr-stack" aria-label="Start Review" aria-busy={restoring || busy}>
    <header className="hr-stack"><h2>Start Review</h2></header>
    <dl className="hr-panel-controls">
      <dt><Icon name="Folder" className="hr-picker-icon" aria-hidden="true" />Project</dt>
      <dd><ReviewPicker label="Project" icon="Folder" value={projectId} placeholder={loadingProjects ? "Loading projects…" : "Choose a project"}
        loading={loadingProjects} onValueChange={changeProject}
        status={loadingProjects ? "Loading projects…" : projectError ? `Projects couldn't be loaded. ${projectError}` : !projects.length ? "No projects found." : null}
        choices={[{ value: "", label: "Choose a project" }, ...projects.map((project) => ({ value: project.id, label: project.name }))]} /></dd>
      <dt><Icon name="FolderGit" fallback="Folder" className="hr-picker-icon" aria-hidden="true" />Workspace</dt>
      <dd><ReviewPicker label="Workspace" icon="Folder" value={workspace} placeholder="Workspace"
        loading={loadingOptions} onValueChange={(next) => { edited.current.workspace = true; setWorkspace(next); }}
        choices={(readyOptions?.workspaces ?? [{ value: "checkout" as const, available: true, reason: null }, { value: "worktree" as const, available: true, reason: null }]).map((choice) =>
          ({ value: choice.value, label: choice.value === "checkout" ? "Project checkout" : "Worktree",
            icon: choice.value === "checkout" ? "Folder" : "FolderGit", disabled: !choice.available, reason: choice.reason }))} /></dd>
      <dt><Icon name="Cpu" fallback="Settings" className="hr-picker-icon" aria-hidden="true" />Model</dt>
      <dd role="group" aria-label="Model">
        <ProviderModelPicker value={pickerValue} onChange={changeModel}
          {...(hostId ? { routing: { kind: "host" as const, hostId } } : {})} className="hr-panel-model" />
      </dd>
      <dt><Icon name="GitBranch" className="hr-picker-icon" aria-hidden="true" />HEAD branch</dt>
      <dd><ReviewPicker label="HEAD branch" icon="GitBranch" value={headRef} placeholder="HEAD branch"
        menuTitle="Start from:" loading={loadingOptions} status={branchStatus} onValueChange={(next) => { edited.current.head = true; setHeadRef(next); }}
        choices={[{ value: "HEAD", label: `Current checkout (HEAD)${readyOptions?.currentBranch ? ` — ${readyOptions.currentBranch}` : ""}`,
          displayLabel: `Current (${readyOptions?.currentBranch?.replace(/^refs\/(?:heads|remotes)\//, "") ?? "HEAD"})` },
          ...(readyOptions?.branches.map((branch) => ({ value: branch.ref, label: `${branch.label} (${branch.kind})`, displayLabel: branch.label })) ?? [])]} /></dd>
      <dt><Icon name="GitBranch" className="hr-picker-icon" aria-hidden="true" />Comparison branch</dt>
      <dd><ReviewPicker label="Comparison branch" icon="GitBranch" value={comparisonRef} placeholder="Choose a comparison branch"
        loading={loadingOptions} status={branchStatus} onValueChange={(next) => { edited.current.comparison = true; setComparisonRef(next); }}
        choices={[{ value: "", label: "Choose a comparison branch" },
          ...(readyOptions?.branches.map((branch) => ({ value: branch.ref, label: `${branch.label} (${branch.kind})`, displayLabel: branch.label })) ?? [])]} /></dd>
    </dl>
    <Button className="hr-panel-start" size="sm" disabled={!canStart} onClick={() => void start()}>{busy ? "Starting analysis…" : "Start analysis"}</Button>
    {restoring && <p role="status">Restoring review state…</p>}
    {loadingOptions && <p role="status">Loading project source and branches…</p>}
    {readyOptions?.branchesTruncated && <p role="status">The branch list is truncated. Choose an available branch or refresh project options.</p>}
    {readyOptions && !readyOptions.headCommit && <p role="alert">This checkout has no HEAD commit. Create a commit before starting analysis.</p>}
    {readyOptions && !execution && <p role="status">Choose a provider and model to enable analysis.</p>}
    {(restoreError || projectError || optionsError) && <div role="alert" className="hr-error hr-stack"><p>{restoreError ?? projectError ?? optionsError}</p><Button variant="outline" disabled={locked} onClick={() => {
      if (restoreError) setRestoreReload((value) => value + 1);
      else if (projectError) setProjectsReload((value) => value + 1);
      else setReload((value) => value + 1);
    }}>Retry project options</Button></div>}
    {error && <p role="alert" className="hr-error">{error}</p>}
    <hr className="hr-panel-divider" />
    {runId && <RunReport key={runId} threadId={seeds.panelId} runId={runId} description="Review the selected branch comparison and captured working copy." panel
      onRunChange={setRun} onRerun={(nextRunId) => {
        setRun(null); setRunId(nextRunId);
      }} />}
  </section>;
}
