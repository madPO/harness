// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { experimental_makeActionContext } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot, type CapturedPluginApp, type PluginRpcTestHandlers, type RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import { experimental_useAppPanel, useBbNavigate, useComposer, useSdk, type ExperimentalPluginActionContext, type ExperimentalTabRegistration, type ExperimentalThreadActionTabProps, type PluginComposerScope } from "@get-bb/plugin-sdk/app";
import { DEFAULT_COLLECTION_LIMITS, comparisonIdentitySchema, reportSchema, rpcContract, type ExecutionSettings, type Outcome, type PanelLaunch, type ReportLookup, type RpcInput, type RpcOutput, type RunView } from "./contract";

// jsdom has no PointerEvent constructor; Radix reads the standard mouse fields.
beforeAll(() => {
  if (!globalThis.PointerEvent) vi.stubGlobal("PointerEvent", MouseEvent);
});
afterAll(() => vi.unstubAllGlobals());

const ok = <T,>(value: T): Outcome<T> => ({ schemaVersion: 1, status: "ok", value });
const execution: ExecutionSettings = { schemaVersion: 1, providerId: "picked-provider", model: "picked-model", reasoningLevel: "high", serviceTier: "fast", permissionMode: "full", sessionOptions: {} };
const params = { panelId: "panel-test", projectId: "project-a", hostId: "host-a", execution };
const settings: PanelLaunch = { schemaVersion: 1, ...params, workspace: "checkout", headRef: "HEAD", comparisonRef: "refs/heads/main" };
const sourceScope: PluginComposerScope = { kind: "thread", threadId: "source-thread", projectId: "project-a", environmentId: "source-environment" };
const initialRun: RunView = { schemaVersion: 1, threadId: params.panelId, runId: "run-1", generation: 1, state: "running", comparison: null, reportId: null, workerState: "active", failure: null, createdAt: 1, updatedAt: 2, finishedAt: null };
type Options = Extract<RpcOutput<"panelOptions">, { status: "ok" }>["value"];
type ThreadAction = Extract<ExperimentalTabRegistration, { context: { kind: "thread" }; availability: "action" }>;
type PanelRpcContract = Pick<typeof rpcContract, "getPanelReview" | "panelOptions" | "startReview" | "getRun" | "getViewedMappings">;
type PanelTestOptions = Omit<RenderSlotOptions<PanelRpcContract>, "rpc"> & {
  rpc?: Partial<PluginRpcTestHandlers<typeof rpcContract>>;
};
function actions(app: CapturedPluginApp) {
  return { thread: app.tabs.find((tab): tab is ThreadAction => tab.id === "start-review" && tab.availability === "action" && tab.context.kind === "thread")!,
    "new-thread": app.newThreadPanelActions.find((action) => action.id === "start-review")! };
}
interface ProjectFixture {
  id: string; name: string; kind: "standard"; gitRemoteUrl: null; createdAt: number; updatedAt: number;
  sources: { id: string; projectId: string; hostId: string; path: string; type: "local_path"; isDefault: boolean; createdAt: number; updatedAt: number }[];
}
function project(id: string): ProjectFixture {
  return { id, name: id === "project-a" ? "Project A" : "Project B", kind: "standard" as const, gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
    sources: [{ id: `source-${id}`, projectId: id, hostId: id === "project-a" ? "host-a" : "host-b", path: `/work/${id}`, type: "local_path" as const, isDefault: true, createdAt: 1, updatedAt: 1 }] };
}
function options(projectId = "project-a"): Options {
  return { schemaVersion: 1, projectId, hostId: projectId === "project-a" ? "host-a" : "host-b", sourcePath: `/work/${projectId}`,
    branches: [{ ref: "refs/heads/main", label: "main", kind: "local" }, { ref: "refs/heads/feature", label: "feature", kind: "local" }, { ref: "refs/remotes/origin/release", label: "origin/release", kind: "remote" }], branchesTruncated: false,
    currentBranch: "refs/heads/feature", headCommit: "a".repeat(40), execution: projectId === "project-a" ? execution : { ...execution, providerId: "project-b-provider", model: "project-b-model", permissionMode: "auto" },
    workspaces: [{ value: "checkout", label: "Project checkout / current folder", available: true, reason: null }, { value: "worktree", label: "Worktree", available: true, reason: null }] };
}
async function choose(label: string, name: string | RegExp) {
  const trigger = screen.getByRole("button", { name: label });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const item = await screen.findByRole("menuitemradio", { name });
  fireEvent.click(item);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

async function waitForProjectOptions(projectId = "project-a") {
  const expectedProject = project(projectId);
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Project" }).textContent).toBe(expectedProject.name);
    expect(screen.getByRole("button", { name: "HEAD branch" }).textContent).toBe("Current (feature)");
    expect(screen.getByRole("button", { name: "HEAD branch" }).getAttribute("aria-busy")).toBeNull();
    expect(screen.getByRole("button", { name: "Comparison branch" }).getAttribute("aria-busy")).toBeNull();
    expect(screen.getByTestId("bb-provider-model-picker").getAttribute("data-routing-id")).toBe(expectedProject.sources[0]!.hostId);
  });
}

function expectPickersAvailable() {
  for (const name of ["Project", "Workspace", "HEAD branch", "Comparison branch", "Apply execution selection"]) {
    expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false);
  }
}
async function openEveryPicker() {
  expectPickersAvailable();
  for (const name of ["Project", "Workspace", "HEAD branch", "Comparison branch"]) {
    fireEvent.keyDown(screen.getByRole("button", { name }), { key: "ArrowDown" });
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  }
}
function chooseModel(model = "chosen-model") {
  const picker = within(screen.getByTestId("bb-provider-model-picker"));
  fireEvent.change(picker.getByRole("textbox", { name: "Provider ID" }), { target: { value: "manual-provider" } });
  fireEvent.change(picker.getByRole("textbox", { name: "Model" }), { target: { value: model } });
  fireEvent.change(picker.getByRole("textbox", { name: "Reasoning level" }), { target: { value: "low" } });
  fireEvent.click(picker.getByRole("button", { name: "Apply execution selection" }));
}
async function mount(overrides: PanelTestOptions = {}, savedParams: ExperimentalThreadActionTabProps["params"] = params, awaitReady = true) {
  const app = await loadPluginApp(() => import("./app"));
  const startReview = vi.fn(async (_input: RpcInput<"startReview">) => ok(initialRun));
  const panelOptions = vi.fn(async (input: RpcInput<"panelOptions">) => ok(options(input.projectId)));
  const getPanelReview = vi.fn(async () => ok({ run: null, settings: null }));
  const handlers: PluginRpcTestHandlers<PanelRpcContract> = {
    getPanelReview, panelOptions, startReview, getRun: async () => ok(initialRun),
    getViewedMappings: async () => ok({ schemaVersion: 1, mappings: [] }), ...overrides.rpc,
  };
  const slot = renderSlot<ExperimentalThreadActionTabProps, PanelRpcContract>(actions(app).thread, { threadId: "source-thread", environment: null, params: savedParams }, {
    ...overrides, composer: { scope: sourceScope, text: "Keep my unsent draft", selection: execution, ...overrides.composer },
    sdk: { projects: { list: async () => [project("project-a"), project("project-b")] }, ...overrides.sdk },
    rpc: handlers,
  });
  await screen.findByRole("button", { name: "Project" });
  if (awaitReady) {
    await waitFor(() => expect(screen.getByRole("button", { name: "Project" }).textContent).toBe("Project A"));
    await waitFor(() => expect(screen.queryByText("Restoring review state…")).toBeNull());
  }
  return { slot, startReview, panelOptions, getPanelReview };
}
afterEach(cleanup);

describe("panel-owned review entry", () => {
  it.each(["thread", "new-thread"] as const)("opens a persistent %s tab without starting analysis or touching a draft", async (kind) => {
    const app = await loadPluginApp(() => import("./app"));
    let context: ExperimentalPluginActionContext;
    function Entry() {
      context = { ...experimental_makeActionContext(), composer: useComposer(), sdk: useSdk(), navigate: useBbNavigate(), panel: experimental_useAppPanel() };
      return null;
    }
    const slot = renderSlot({ component: Entry }, {}, { composer: {
      scope: kind === "thread" ? sourceScope : { kind: "new-thread", projectId: "project-a" }, text: "Keep my unsent draft",
      selection: { ...execution, projectId: "project-a", environment: { type: "host", hostId: "host-a", workspace: { type: "unmanaged", path: "/work/project-a" } } },
    }, experimental_panel: { openTab: () => true } });
    const action = actions(app)[kind];
    await act(async () => { await action.run!({ ...context!, threadId: "source-thread", projectId: "project-a", environment: null }); });
    await act(async () => { await action.run!({ ...context!, threadId: "source-thread", projectId: "project-a", environment: null }); });
    const calls = slot.inspection.experimental_panelCalls;
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ method: "openTab", options: { tab: { id: "start-review", context: { kind: "thread" }, availability: "action" }, params: { panelId: expect.stringMatching(/^panel-/), projectId: "project-a", execution } } });
    expect(calls[0]).not.toEqual(calls[1]);
    expect(slot.inspection.rpcCalls).toEqual([]);
    expect(slot.inspection.sdkCalls).toEqual([]);
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(slot.inspection.composer.text).toBe("Keep my unsent draft");
    expect(slot.inspection.composer.selections).toEqual([]);
    expect(slot.inspection.composer.submits).toEqual([]);
  });

  it("restores setup without starting or changing the source draft", async () => {
    const { slot, startReview, getPanelReview } = await mount();
    await waitForProjectOptions();
    const panel = screen.getByRole("region", { name: "Start Review" });
    expect(screen.getByTestId("bb-provider-model-picker").getAttribute("data-routing-id")).toBe("host-a");
    expect(screen.queryByRole("textbox", { name: /permission/i })).toBeNull();
    expect(panel.querySelector("textarea")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getPanelReview).toHaveBeenCalledWith({ schemaVersion: 1, panelId: "panel-test" });
    expect(startReview).not.toHaveBeenCalled();
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    slot.lifecycle.unmount();
    const restored = await mount();
    expect(restored.startReview).not.toHaveBeenCalled();
  });

  it("supports keyboard selection, Escape, checked choices, and focus restoration", async () => {
    const { startReview } = await mount();
    await waitForProjectOptions();
    const trigger = screen.getByRole("button", { name: "Comparison branch" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const placeholder = await screen.findByRole("menuitemradio", { name: "Choose a comparison branch" });
    expect(placeholder.getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(placeholder));
    fireEvent.keyDown(placeholder, { key: "ArrowDown" });
    const main = screen.getByRole("menuitemradio", { name: "main (local)" });
    await waitFor(() => expect(document.activeElement).toBe(main));
    fireEvent.keyDown(main, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.textContent).toBe("main");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const selected = await screen.findByRole("menuitemradio", { name: "main (local)" });
    expect(selected.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "feature (local)" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(selected, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.textContent).toBe("main");
    expect(startReview).not.toHaveBeenCalled();
  });

  it("opens by pointer and preserves compact trigger values with detailed checked menu choices", async () => {
    const { startReview } = await mount();
    await waitForProjectOptions();
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Project checkout");
    expect(screen.getByRole("button", { name: "HEAD branch" }).textContent).toBe("Current (feature)");
    const trigger = screen.getByRole("button", { name: "Comparison branch" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const remote = await screen.findByRole("menuitemradio", { name: "origin/release (remote)" });
    fireEvent.click(remote);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(trigger.textContent).toBe("origin/release");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    expect((await screen.findByRole("menuitemradio", { name: "origin/release (remote)" })).getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await choose("HEAD branch", "feature (local)");
    expect(screen.getByRole("button", { name: "HEAD branch" }).textContent).toBe("feature");
    expect(startReview).not.toHaveBeenCalled();
  });

  it("keeps all menus openable during restore and project loading", async () => {
    const projects = Promise.withResolvers<ProjectFixture[]>();
    const restored = Promise.withResolvers<Outcome<{ run: null; settings: null }>>();
    await mount({ sdk: { projects: { list: () => projects.promise } }, rpc: { getPanelReview: () => restored.promise } }, params, false);
    const trigger = screen.getByRole("button", { name: "Project" });
    expect(trigger.textContent).toBe("Loading projects…");
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    await openEveryPicker();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(within(await screen.findByRole("menu")).getByRole("status").textContent).toBe("Loading projects…");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await choose("Workspace", "Worktree");
    chooseModel();
    await act(async () => {
      projects.resolve([project("project-a"), project("project-b")]);
      restored.resolve(ok({ run: null, settings: null }));
    });
    await waitForProjectOptions();
    expect(trigger.textContent).toBe("Project A");
    expect(trigger.getAttribute("aria-busy")).toBeNull();
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Worktree");
    expect((screen.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe("chosen-model");
  });

  it.each([
    { order: ["model", "workspace", "project", "comparison", "head"] },
    { order: ["workspace", "model", "project", "head", "comparison"] },
    { order: ["project", "comparison", "head", "workspace", "model"] },
    { order: ["project", "head", "comparison", "model", "workspace"] },
  ])("accepts independent selection order $order", async ({ order }) => {
    const metadata = Promise.withResolvers<Outcome<Options>>();
    const { startReview } = await mount({ rpc: { panelOptions: () => metadata.promise } }, { panelId: "panel-test" }, false);
    await waitFor(() => expect(screen.queryByText("Restoring review state…")).toBeNull());
    for (const field of order) {
      if (field === "model") chooseModel();
      if (field === "workspace") await choose("Workspace", "Worktree");
      if (field === "project") {
        await choose("Project", "Project B");
        await openEveryPicker();
        await act(async () => { metadata.resolve(ok({ ...options("project-b"), execution: null })); });
        await waitForProjectOptions("project-b");
      }
      if (field === "comparison") await choose("Comparison branch", "origin/release (remote)");
      if (field === "head") await choose("HEAD branch", "feature (local)");
    }
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(startReview).toHaveBeenCalledWith({ schemaVersion: 1, panelId: "panel-test", projectId: "project-b", hostId: "host-b",
      workspace: "worktree", headRef: "refs/heads/feature", comparisonRef: "refs/remotes/origin/release",
      execution: { schemaVersion: 1, providerId: "manual-provider", model: "chosen-model", reasoningLevel: "low",
        serviceTier: "default", permissionMode: "auto", sessionOptions: {} } });
  });

  it("preserves explicit model and workspace choices through delayed metadata and project switches", async () => {
    const metadata = Promise.withResolvers<Outcome<Options>>();
    const { startReview } = await mount({ rpc: { panelOptions: async (input) => input.projectId === "project-a" ? metadata.promise : ok(options("project-b")) } });
    chooseModel();
    await choose("Workspace", "Worktree");
    await act(async () => { metadata.resolve(ok(options())); });
    await waitForProjectOptions();
    await choose("Project", "Project B");
    await waitForProjectOptions("project-b");
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Worktree");
    expect((screen.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe("chosen-model");
    await choose("Comparison branch", "main (local)");
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(startReview).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-b", workspace: "worktree",
      execution: { ...execution, providerId: "manual-provider", model: "chosen-model", reasoningLevel: "low" } }));
  });

  it("doesn't let delayed restore replace explicit draft choices or the restored run identity", async () => {
    const restored = Promise.withResolvers<Outcome<{ run: RunView; settings: PanelLaunch }>>();
    const { startReview } = await mount({ rpc: { getPanelReview: () => restored.promise } }, params, false);
    await choose("Project", "Project B");
    await choose("Workspace", "Worktree");
    chooseModel();
    await choose("HEAD branch", /Current checkout \(HEAD\)/);
    await act(async () => { restored.resolve(ok({ run: initialRun, settings: { ...settings, headRef: "refs/heads/feature" } })); });
    await waitForProjectOptions("project-b");
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(screen.getByRole("button", { name: "Project" }).textContent).toBe("Project B");
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Worktree");
    expect(screen.getByRole("button", { name: "HEAD branch" }).textContent).toBe("Current (feature)");
    expect(screen.getByRole("button", { name: "Comparison branch" }).textContent).toBe("Choose a comparison branch");
    expect((screen.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe("chosen-model");
    await choose("Comparison branch", "main (local)");
    await openEveryPicker();
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    expect(startReview).not.toHaveBeenCalled();
  });

  it("keeps an in-flight launch and rerun snapshot separate from the editable draft", async () => {
    const completion = Promise.withResolvers<Outcome<RunView>>();
    const startReview = vi.fn(() => completion.promise);
    let active = initialRun;
    const cancelReview = vi.fn(async () => {
      active = { ...active, state: "canceled", workerState: "stopped", finishedAt: 3 };
      return ok(active);
    });
    const rerunReview = vi.fn(async () => ok({ schemaVersion: 1 as const, runId: "run-2", existing: false }));
    const { slot } = await mount({ rpc: { startReview, getRun: async (input) => ok(input.runId === "run-2"
      ? { ...initialRun, runId: "run-2", generation: 2 } : active), cancelReview, rerunReview } });
    await waitForProjectOptions();
    await choose("Comparison branch", "main (local)");
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await openEveryPicker();
    await choose("Project", "Project B");
    await waitForProjectOptions("project-b");
    await choose("Workspace", "Worktree");
    await choose("Comparison branch", "origin/release (remote)");
    chooseModel();
    fireEvent.click(screen.getByRole("button", { name: "Starting analysis…" }));
    expect(startReview).toHaveBeenCalledOnce();
    expect(startReview).toHaveBeenCalledWith(settings);
    await act(async () => { completion.resolve(ok(initialRun)); });
    await screen.findByRole("heading", { name: "Analyzing changes" });
    await openEveryPicker();
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel review" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm cancellation" }));
    await screen.findByRole("heading", { name: "Review canceled" });
    fireEvent.click(screen.getByRole("button", { name: "Rerun full analysis" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm full rerun" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(rerunReview).toHaveBeenCalledWith({ schemaVersion: 1, threadId: "panel-test", priorRunId: "run-1" });
    expect(screen.getByRole("button", { name: "Project" }).textContent).toBe("Project B");
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Worktree");
    expect(screen.getByRole("button", { name: "Comparison branch" }).textContent).toBe("origin/release");
    expect(startReview).toHaveBeenCalledOnce();
    expect(slot.inspection.composer.selections).toEqual([]);
  });

  it("retains an explicitly unavailable workspace instead of silently substituting another", async () => {
    const metadata = Promise.withResolvers<Outcome<Options>>();
    const { startReview } = await mount({ rpc: { panelOptions: () => metadata.promise } });
    await choose("Workspace", "Worktree");
    await act(async () => { metadata.resolve(ok({ ...options(), workspaces: [
      { value: "checkout", label: "Project checkout / current folder", available: true, reason: null },
      { value: "worktree", label: "Worktree", available: false, reason: "Worktree provider unavailable" },
    ] })); });
    await waitForProjectOptions();
    await choose("Comparison branch", "main (local)");
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Worktree");
    fireEvent.keyDown(screen.getByRole("button", { name: "Workspace" }), { key: "ArrowDown" });
    const unavailable = await screen.findByRole("menuitemradio", { name: "Worktree Worktree provider unavailable" });
    expect(unavailable.getAttribute("aria-disabled")).toBe("true");
    expect(unavailable.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    expect(startReview).not.toHaveBeenCalled();
    await choose("Workspace", "Project checkout");
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(startReview).toHaveBeenCalledWith(expect.objectContaining({ workspace: "checkout" }));
  });

  it("clears stale loading and old refs when the project is cleared or switched", async () => {
    const stale = Promise.withResolvers<Outcome<Options>>();
    const panelOptions = vi.fn((input: RpcInput<"panelOptions">) => input.projectId === "project-b" ? stale.promise : Promise.resolve(ok(options())));
    const { startReview } = await mount({ rpc: { panelOptions } });
    await waitForProjectOptions();
    await choose("HEAD branch", "feature (local)");
    await choose("Comparison branch", "main (local)");
    await choose("Project", "Project B");
    await waitFor(() => expect(panelOptions).toHaveBeenLastCalledWith({ schemaVersion: 1, projectId: "project-b" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Comparison branch" }), { key: "ArrowDown" });
    const loadingMenu = await screen.findByRole("menu");
    expect(within(loadingMenu).getByRole("status").textContent).toBe("Loading branches…");
    expect(within(loadingMenu).queryByRole("menuitemradio", { name: "main (local)" })).toBeNull();
    fireEvent.keyDown(loadingMenu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await choose("Project", "Choose a project");
    expect(screen.getByRole("button", { name: "Comparison branch" }).getAttribute("aria-busy")).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "Comparison branch" }), { key: "ArrowDown" });
    expect(within(await screen.findByRole("menu")).getByRole("status").textContent).toBe("Choose a project to see its branches.");
    await act(async () => { stale.resolve(ok(options("project-b"))); });
    expect(screen.queryByRole("menuitemradio", { name: "main (local)" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    await choose("Project", "Project A");
    await waitForProjectOptions();
    expect(screen.getByRole("button", { name: "HEAD branch" }).textContent).toBe("Current (feature)");
    expect(screen.getByRole("button", { name: "Comparison branch" }).textContent).toBe("Choose a comparison branch");
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    expect(startReview).not.toHaveBeenCalled();
  });

  it.each(["error", "empty"] as const)("explains %s branch metadata inside open menus", async (state) => {
    await mount({ rpc: { panelOptions: async () => {
      if (state === "error") throw new Error("Source host offline. Reconnect the host.");
      return ok({ ...options(), branches: [] });
    } } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Comparison branch" }).getAttribute("aria-busy")).toBeNull());
    for (const name of ["HEAD branch", "Comparison branch"]) {
      fireEvent.keyDown(screen.getByRole("button", { name }), { key: "ArrowDown" });
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByRole("status").textContent).toBe(state === "error"
        ? "Branches couldn't be loaded. Source host offline. Reconnect the host." : "No branches found in this project.");
      if (name === "HEAD branch") expect(within(menu).getByText("Start from:")).toBeTruthy();
      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("preserves individually edited fields when saved settings arrive for the same project", async () => {
    const restored = Promise.withResolvers<Outcome<{ run: null; settings: PanelLaunch }>>();
    const { startReview } = await mount({ rpc: { getPanelReview: () => restored.promise } }, params, false);
    await choose("Workspace", "Project checkout");
    await choose("HEAD branch", /Current checkout \(HEAD\)/);
    await choose("Comparison branch", "Choose a comparison branch");
    chooseModel();
    await act(async () => { restored.resolve(ok({ run: null, settings: { ...settings, workspace: "worktree",
      headRef: "refs/heads/feature", comparisonRef: "refs/remotes/origin/release",
      execution: { ...execution, model: "saved-model" } } })); });
    await waitForProjectOptions();
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Project checkout");
    expect(screen.getByRole("button", { name: "HEAD branch" }).textContent).toBe("Current (feature)");
    expect(screen.getByRole("button", { name: "Comparison branch" }).textContent).toBe("Choose a comparison branch");
    expect((screen.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe("chosen-model");
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    await choose("Comparison branch", "main (local)");
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(startReview).toHaveBeenCalledWith({ ...settings,
      execution: { ...execution, providerId: "manual-provider", model: "chosen-model", reasoningLevel: "low" } });
  });

  it("requires a branch belonging to the newly selected project before starting", async () => {
    const nextOptions = { ...options("project-b"), branches: [options("project-b").branches[2]!] };
    const { startReview } = await mount({ rpc: { panelOptions: async (input) => ok(input.projectId === "project-b" ? nextOptions : options()) } });
    await waitForProjectOptions();
    await choose("HEAD branch", "feature (local)");
    await choose("Comparison branch", "main (local)");
    await choose("Project", "Project B");
    await waitForProjectOptions("project-b");
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "HEAD branch" }).textContent).toBe("Current (feature)");
    fireEvent.keyDown(screen.getByRole("button", { name: "Comparison branch" }), { key: "ArrowDown" });
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitemradio", { name: "main (local)" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "origin/release (remote)" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(startReview).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-b", hostId: "host-b",
      headRef: "HEAD", comparisonRef: "refs/remotes/origin/release", execution: nextOptions.execution }));
  });

  it.each([
    { workspace: "checkout", headRef: "HEAD", comparisonRef: "refs/heads/main" },
    { workspace: "worktree", headRef: "HEAD", comparisonRef: "refs/remotes/origin/release" },
    { workspace: "checkout", headRef: "refs/heads/feature", comparisonRef: "refs/remotes/origin/release" },
  ])("starts the explicit $workspace/$headRef comparison in place", async ({ workspace, headRef, comparisonRef }) => {
    const completion = Promise.withResolvers<Outcome<RunView>>();
    const startReview = vi.fn(() => completion.promise);
    const { slot } = await mount({ rpc: { startReview } });
    await waitForProjectOptions();
    await choose("Workspace", workspace === "checkout" ? "Project checkout" : "Worktree");
    await choose("HEAD branch", headRef === "HEAD" ? /Current checkout \(HEAD\)/ : "feature (local)");
    await choose("Comparison branch", comparisonRef === "refs/heads/main" ? "main (local)" : "origin/release (remote)");
    const picker = within(screen.getByTestId("bb-provider-model-picker"));
    fireEvent.change(picker.getByRole("textbox", { name: "Model" }), { target: { value: "chosen-model" } });
    fireEvent.change(picker.getByRole("textbox", { name: "Reasoning level" }), { target: { value: "low" } });
    fireEvent.click(picker.getByRole("button", { name: "Apply execution selection" }));
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    fireEvent.click(screen.getByRole("button", { name: "Starting analysis…" }));
    expect(startReview).toHaveBeenCalledOnce();
    expectPickersAvailable();
    expect(startReview).toHaveBeenCalledWith({ schemaVersion: 1, panelId: "panel-test", projectId: "project-a", hostId: "host-a", workspace, headRef, comparisonRef,
      execution: { ...execution, model: "chosen-model", reasoningLevel: "low" } });
    await act(async () => { completion.resolve(ok(initialRun)); });
    await screen.findByRole("heading", { name: "Analyzing changes" });
    await openEveryPicker();
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(slot.inspection.composer.text).toBe("Keep my unsent draft");
    expect(slot.inspection.composer.selections).toEqual([]);
    expect(slot.inspection.composer.submits).toEqual([]);
  });

  it("drops stale options and seeds the new project's native model instead of the source model", async () => {
    const stale = Promise.withResolvers<Outcome<Options>>();
    const panelOptions = vi.fn((input: RpcInput<"panelOptions">) => input.projectId === "project-a" ? stale.promise : Promise.resolve(ok(options("project-b"))));
    await mount({ rpc: { panelOptions } });
    await waitFor(() => expect(panelOptions).toHaveBeenCalledWith({ schemaVersion: 1, projectId: "project-a", hostId: "host-a" }));
    expectPickersAvailable();
    expect(screen.getByRole("button", { name: "HEAD branch" }).getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("button", { name: "Comparison branch" }).getAttribute("aria-busy")).toBe("true");
    await choose("Project", "Project B");
    await waitFor(() => expect(screen.getByTestId("bb-provider-model-picker").getAttribute("data-routing-id")).toBe("host-b"));
    expect(panelOptions).toHaveBeenLastCalledWith({ schemaVersion: 1, projectId: "project-b" });
    await act(async () => { stale.resolve(ok(options("project-a"))); });
    expect(screen.getByRole("button", { name: "Project" }).textContent).toBe("Project B");
    expect((screen.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe("project-b-model");
    expect(screen.getByRole("button", { name: "Comparison branch" }).textContent).toBe("Choose a comparison branch");
    await waitForProjectOptions("project-b");
  });

  it("shows start failures and allows retry without navigating or changing setup", async () => {
    const startReview = vi.fn().mockRejectedValueOnce(new Error("Host disconnected. Reconnect and try again.")).mockResolvedValueOnce(ok(initialRun));
    const { slot } = await mount({ rpc: { startReview } });
    await waitForProjectOptions();
    await choose("Comparison branch", "main (local)");
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByText("Host disconnected. Reconnect and try again.");
    expect(screen.getByRole("button", { name: "Comparison branch" }).textContent).toBe("main");
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(startReview).toHaveBeenCalledTimes(2);
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("preserves provider-defined reasoning in the native picker and launch payload", async () => {
    const customExecution = { ...execution, reasoningLevel: "provider-adaptive-deep" };
    const { startReview } = await mount({}, { ...params, execution: customExecution });
    await waitForProjectOptions();
    expect((screen.getByRole("textbox", { name: "Reasoning level" }) as HTMLInputElement).value).toBe("provider-adaptive-deep");
    await choose("Comparison branch", "main (local)");
    fireEvent.click(screen.getByRole("button", { name: "Apply execution selection" }));
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(startReview).toHaveBeenCalledWith(expect.objectContaining({ execution: customExecution }));
  });

  it("keeps metadata errors actionable and doesn't fabricate a model or allow an unavailable workspace", async () => {
    const panelOptions = vi.fn().mockRejectedValueOnce(new Error("Source host offline. Reconnect the host.")).mockResolvedValue(ok({ ...options(), execution: null,
      workspaces: [{ value: "checkout", label: "Project checkout / current folder", available: false, reason: "Provider unavailable" }, { value: "worktree", label: "Worktree", available: true, reason: null }] }));
    const { startReview } = await mount({ rpc: { panelOptions } }, { panelId: "panel-test", projectId: "project-a" });
    await screen.findByText("Source host offline. Reconnect the host.");
    fireEvent.click(screen.getByRole("button", { name: "Retry project options" }));
    await screen.findByText("Choose a provider and model to enable analysis.");
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Worktree");
    fireEvent.keyDown(screen.getByRole("button", { name: "Workspace" }), { key: "ArrowDown" });
    const unavailable = await screen.findByRole("menuitemradio", { name: "Project checkout Provider unavailable" });
    expect(unavailable.getAttribute("aria-disabled")).toBe("true");
    expect(unavailable.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("menuitemradio", { name: "Worktree" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(unavailable);
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect((screen.getByRole("textbox", { name: "Model" }) as HTMLInputElement).value).toBe("");
    await choose("Comparison branch", "main (local)");
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    expect(startReview).not.toHaveBeenCalled();
    const picker = within(screen.getByTestId("bb-provider-model-picker"));
    fireEvent.change(picker.getByRole("textbox", { name: "Provider ID" }), { target: { value: "manual-provider" } });
    fireEvent.change(picker.getByRole("textbox", { name: "Model" }), { target: { value: "manual-model" } });
    fireEvent.change(picker.getByRole("textbox", { name: "Reasoning level" }), { target: { value: "high" } });
    fireEvent.click(picker.getByRole("button", { name: "Apply execution selection" }));
    fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(startReview).toHaveBeenCalledWith(expect.objectContaining({ workspace: "worktree",
      execution: { schemaVersion: 1, providerId: "manual-provider", model: "manual-model", reasoningLevel: "high", serviceTier: "default", permissionMode: "auto", sessionOptions: {} } }));
  });

  it("rejects a restored run owned by another panel without launching", async () => {
    const { startReview } = await mount({ rpc: { getPanelReview: async () => ok({ run: { ...initialRun, threadId: "panel-other" }, settings: null }) } });
    await screen.findByText("BB returned a different panel's review. Reopen this panel.");
    expect((screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement).disabled).toBe(true);
    expect(startReview).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Analyzing changes" })).toBeNull();
  });

  it("recovers saved settings and a running review without starting, then cancels only through confirmation", async () => {
    let run = initialRun;
    const cancelReview = vi.fn(async () => { run = { ...run, state: "canceled", workerState: "stopped", finishedAt: 3 }; return ok(run); });
    const { startReview, slot } = await mount({ rpc: { getPanelReview: async () => ok({ run, settings: { ...settings, workspace: "worktree" as const, comparisonRef: "refs/remotes/origin/release" } }), getRun: async () => ok(run), cancelReview } });
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(screen.getByRole("button", { name: "Workspace" }).textContent).toBe("Worktree");
    await openEveryPicker();
    expect(startReview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel review" }));
    expect(cancelReview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm cancellation" }));
    await screen.findByRole("heading", { name: "Review canceled" });
    expect(cancelReview).toHaveBeenCalledWith({ schemaVersion: 1, threadId: "panel-test", runId: "run-1" });
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("keeps retained reports free of management controls and reruns when a report becomes unavailable", async () => {
    const metadata = { schemaVersion: 1, repositoryRoot: "/work/project-a", selectedRef: "refs/heads/main", targetCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "c".repeat(40) } as const;
    const comparison = comparisonIdentitySchema.parse({ schemaVersion: 1, environmentId: "review-environment", hostId: "host-a", repositoryId: "repo-a",
      capture: { schemaVersion: 1, captureId: "capture-1", comparison: metadata, capturedAt: 3, fingerprint: "d".repeat(64), limits: DEFAULT_COLLECTION_LIMITS, manifest: { schemaVersion: 1, files: [], completeness: "complete", remainingCount: 0, limitsReached: [] } } });
    const report = reportSchema.parse({ schemaVersion: 1, reportId: "report-1", runId: "run-1", threadId: "panel-test", generation: 1, publishedAt: 4, execution,
      comparison: { schemaVersion: 1, environmentId: comparison.environmentId, hostId: "host-a", repositoryId: "repo-a", capture: { schemaVersion: 1, captureId: "capture-1", comparison: metadata, capturedAt: 3, fingerprint: "d".repeat(64), manifestCompleteness: "complete", capturedFileCount: 0, remainingCount: 0 } },
      groups: [], unclassified: { files: [], reason: null }, evidence: [], empty: true,
      coverage: { schemaVersion: 1, collectionCompleteness: "complete", collectedMetadataFiles: 0, suppliedTextFiles: 0, suppliedTextBytes: 0, analyzedPathIds: [], metadataOnlyFiles: 0, omittedFiles: 0, omissions: [], remainingCount: 0,
        investigation: { completeness: "not_performed", additionalFilesRead: null, additionalTextBytes: null, elapsedMilliseconds: null, limitsReached: [], unfinishedWork: [] } } });
    const complete: RunView = { ...initialRun, state: "completed", workerState: "stopped", reportId: "report-1", comparison: metadata, finishedAt: 4 };
    const getRun = vi.fn(async (input: RpcInput<"getRun">) => ok(input.runId === "run-2" ? { ...initialRun, runId: "run-2", generation: 2 } : complete));
    const rerunReview = vi.fn(async () => ok({ schemaVersion: 1 as const, runId: "run-2", existing: false }));
    let unavailable = false;
    const deleteReport = vi.fn();
    const { slot, startReview } = await mount({ rpc: { getPanelReview: async () => ok({ run: complete, settings }), getRun,
      getReport: async () => {
        const lookup: ReportLookup = unavailable ? { schemaVersion: 1, state: "unavailable", reportId: "report-1", reason: "Retained report is unavailable" }
          : { schemaVersion: 1, state: "available", report, comparison };
        return ok(lookup);
      }, rerunReview, deleteReport } });
    await screen.findByRole("article", { name: "Manual review report" });
    expect(startReview).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Delete report" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rerun full analysis" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Native Viewed availability" })).toBeNull();
    expect(deleteReport).not.toHaveBeenCalled();
    unavailable = true;
    await slot.behavior.emitRealtime("runs", { schemaVersion: 1, threadId: "panel-test", runId: "run-1" });
    await screen.findByText(/Report unavailable: Retained report is unavailable/);
    fireEvent.click(screen.getByRole("button", { name: "Rerun full analysis" }));
    expect(screen.queryByText(/consent form/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Confirm full rerun" }));
    await screen.findByRole("heading", { name: "Analyzing changes" });
    expect(rerunReview).toHaveBeenCalledWith({ schemaVersion: 1, threadId: "panel-test", priorRunId: "run-1" });
    expect(getRun).toHaveBeenCalledWith({ schemaVersion: 1, threadId: "panel-test", runId: "run-2" });
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(slot.inspection.composer.text).toBe("Keep my unsent draft");
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(slot.inspection.composer.selections).toEqual([]);
  });
});
