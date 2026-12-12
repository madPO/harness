// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { DEFAULT_COLLECTION_POLICY, DEFAULT_DISCLOSURE, rpcContract, type ConsentView, type PreparationOutcome, type SelectionInteraction } from "./contract";

const ok = <T,>(value: T) => ({ schemaVersion: 1 as const, status: "ok" as const, value });
const selection: SelectionInteraction = {
  schemaVersion: 1, threadId: "thread-1", runId: "run-1", environmentId: "environment-1",
  host: { hostId: "host-remote", label: "Remote development machine" },
  defaultSelection: null, preparationError: null,
  repositories: [
    { repositoryId: "repo-1", label: "Application", repositoryRoot: "/work/app", branchesTruncated: false, branches: [
      { ref: "refs/heads/main", label: "main", kind: "local" },
      { ref: "refs/remotes/origin/release", label: "origin/release", kind: "remote" },
    ] },
    { repositoryId: "repo-2", label: "Library", repositoryRoot: "/work/library", branchesTruncated: false, branches: [
      { ref: "refs/heads/main", label: "main", kind: "local" },
    ] },
  ],
};
function view(ref = "refs/heads/main", root = "/work/app", id = "preflight-1"): ConsentView {
  return {
    preflightId: id,
    comparison: { schemaVersion: 1, repositoryRoot: root, selectedRef: ref, targetCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "c".repeat(40) },
    execution: { schemaVersion: 1, providerId: "configured-provider", model: "configured-model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default", sessionOptions: { investigation: true } },
    collectionPolicy: DEFAULT_COLLECTION_POLICY, disclosure: DEFAULT_DISCLOSURE,
  };
}
function pending(payload = selection): PluginPendingInteractionProps {
  return {
    interaction: { id: "interaction-1", threadId: "thread-1", title: "Review selection", createdAt: 1, expiresAt: null, payload },
    submit: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined),
  };
}
const selectTarget = (ref = "refs/heads/main") => fireEvent.change(screen.getByLabelText("Target branch"), { target: { value: ref } });
const start = () => screen.getByRole("button", { name: "Start analysis" }) as HTMLButtonElement;
afterEach(cleanup);

describe("branch selection and click-time preflight", () => {
  it.each(["refs/heads/main", "refs/remotes/origin/release"])("enables %s immediately without awaiting preflight", async (ref) => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending();
    const preflight = Promise.withResolvers<PreparationOutcome<ConsentView>>();
    const inspectSelection = vi.fn(() => preflight.promise);
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, { rpc: { inspectSelection } });
    expect(start().disabled).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText("Target branch"));
    expect(screen.getByRole("group", { name: "Local branches" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Remote-tracking branches" })).toBeTruthy();
    selectTarget(ref);
    expect(start().disabled).toBe(false);
    expect(inspectSelection).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Repository")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/Host:/)).toBeNull();
    expect(screen.queryByRole("region", { name: "Comparison and content access" })).toBeNull();
    fireEvent.click(start());
    expect(props.submit).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Target branch") as HTMLSelectElement).disabled).toBe(true);
    expect(inspectSelection).toHaveBeenCalledWith({
      schemaVersion: 1, threadId: "thread-1", runId: "run-1", repositoryId: "repo-1", selectedRef: ref,
    });
    await act(async () => preflight.resolve(ok(view(ref))));
    await waitFor(() => expect(props.submit).toHaveBeenCalledWith({
      schemaVersion: 1, runId: "run-1", repositoryId: "repo-1", selectedRef: ref, preflightId: "preflight-1", consent: true,
    }));
  });

  it("preflights only the current choice after switching branches before Start", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending();
    const inspectSelection = vi.fn(async () => ok(view("refs/remotes/origin/release")));
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, { rpc: { inspectSelection } });
    selectTarget();
    selectTarget("refs/remotes/origin/release");
    fireEvent.click(start());
    await waitFor(() => expect(props.submit).toHaveBeenCalledWith(expect.objectContaining({ selectedRef: "refs/remotes/origin/release" })));
    expect(inspectSelection).toHaveBeenCalledOnce();
    expect(inspectSelection).toHaveBeenCalledWith(expect.objectContaining({ selectedRef: "refs/remotes/origin/release" }));
  });

  it.each([
    ["another root", view("refs/heads/main", "/another/root")],
    ["another ref", view("refs/remotes/origin/release")],
  ] as const)("rejects preflight for %s without source submission", async (_label, result) => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending();
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, {
      rpc: { inspectSelection: async () => ok(result) },
    });
    selectTarget();
    fireEvent.click(start());
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("comparison changed"));
    expect(props.submit).not.toHaveBeenCalled();
    expect(start().disabled).toBe(false);
  });

  it.each(["outcome", "rejection"])("recovers from a preflight %s without source submission", async (failure) => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending();
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, {
      rpc: { inspectSelection: async () => {
        if (failure === "rejection") throw new Error("Provider unavailable");
        return { schemaVersion: 1, status: "error", error: { schemaVersion: 1, code: "configuration_unavailable", message: "Provider unavailable", retryable: true } };
      } },
    });
    selectTarget();
    fireEvent.click(start());
    await screen.findByText(/Provider unavailable/);
    expect(props.submit).not.toHaveBeenCalled();
    expect(start().disabled).toBe(false);
    expect((screen.getByLabelText("Target branch") as HTMLSelectElement).disabled).toBe(false);
  });

  it("requests a fresh preflight after rejected submission", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending();
    props.submit = vi.fn().mockRejectedValueOnce(new Error("consent_changed")).mockResolvedValue(undefined);
    let count = 0;
    const inspectSelection = vi.fn(async () => ok(view("refs/heads/main", "/work/app", `preflight-${++count}`)));
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, { rpc: { inspectSelection } });
    selectTarget();
    fireEvent.click(start());
    await screen.findByText(/consent_changed/);
    expect(start().disabled).toBe(false);
    fireEvent.click(start());
    await waitFor(() => expect(props.submit).toHaveBeenLastCalledWith(expect.objectContaining({ preflightId: "preflight-2", consent: true })));
    expect(inspectSelection).toHaveBeenCalledTimes(2);
  });

  it("uses the default repository and branch without exposing a repository selector", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending({ ...selection, defaultSelection: { repositoryId: "repo-2", selectedRef: "refs/heads/main" } });
    const inspectSelection = vi.fn(async () => ok(view("refs/heads/main", "/work/library")));
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, { rpc: { inspectSelection } });
    expect(start().disabled).toBe(false);
    expect(inspectSelection).not.toHaveBeenCalled();
    fireEvent.click(start());
    await waitFor(() => expect(props.submit).toHaveBeenCalledWith(expect.objectContaining({ repositoryId: "repo-2", selectedRef: "refs/heads/main" })));
  });

  it.each([null, { repositoryId: "repo-1", selectedRef: "refs/heads/unknown" }])("disables empty or unknown default branch %j", async (defaultSelection) => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending({ ...selection, defaultSelection });
    const inspectSelection = vi.fn(async () => ok(view()));
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, { rpc: { inspectSelection } });
    expect(start().disabled).toBe(true);
    selectTarget();
    expect(start().disabled).toBe(false);
    selectTarget("");
    expect(start().disabled).toBe(true);
    selectTarget("refs/heads/unknown");
    fireEvent.submit(screen.getByRole("form"));
    expect(inspectSelection).not.toHaveBeenCalled();
    expect(props.submit).not.toHaveBeenCalled();
  });

  it.each(["repositories", "branches"])("keeps analysis disabled with no %s", async (missing) => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending({ ...selection, repositories: missing === "repositories" ? [] : [{ ...selection.repositories[0]!, branches: [] }] });
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, { rpc: { inspectSelection: async () => ok(view()) } });
    expect(start().disabled).toBe(true);
    expect(screen.getByText(missing === "repositories" ? /No repository is available/ : /No branch choices are available/)).toBeTruthy();
  });

  it("preserves truncated branch and preparation notices", async () => {
    const app = await loadPluginApp(() => import("./app"));
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, pending({
      ...selection, repositories: [{ ...selection.repositories[0]!, branchesTruncated: true }],
      preparationError: { schemaVersion: 1, code: "configuration_unavailable", message: "Configure the provider", retryable: true },
    }), { rpc: { inspectSelection: async () => ok(view()) } });
    expect(screen.getByText(/Branch choices are incomplete/)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Configure the provider");
    selectTarget();
    expect(start().disabled).toBe(false);
  });

  it("prevents duplicate preflight and submission across double Start and Enter", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending();
    const preflight = Promise.withResolvers<PreparationOutcome<ConsentView>>();
    const submitted = Promise.withResolvers<void>();
    props.submit = vi.fn(() => submitted.promise);
    const inspectSelection = vi.fn(() => preflight.promise);
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, { rpc: { inspectSelection } });
    selectTarget();
    const form = screen.getByRole("form");
    fireEvent.click(start());
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.keyDown(form, { key: "Escape" });
    expect(inspectSelection).toHaveBeenCalledOnce();
    expect(props.cancel).not.toHaveBeenCalled();
    await act(async () => preflight.resolve(ok(view())));
    fireEvent.submit(form);
    expect(props.submit).toHaveBeenCalledOnce();
    await act(async () => submitted.resolve());
  });

  it("submits a valid branch through the keyboard form action", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending();
    renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, { rpc: { inspectSelection: async () => ok(view()) } });
    selectTarget();
    fireEvent.submit(screen.getByRole("form"));
    await waitFor(() => expect(props.submit).toHaveBeenCalledOnce());
  });

  it.each(["button", "Escape"])("cancels using %s and focuses the review chat composer", async (action) => {
    const app = await loadPluginApp(() => import("./app"));
    const props = pending();
    const slot = renderSlot<PluginPendingInteractionProps, Pick<typeof rpcContract, "inspectSelection">>(app.pendingInteractions[0]!, props, {
      rpc: { inspectSelection: async () => ok(view()) },
    });
    if (action === "button") fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    else fireEvent.keyDown(screen.getByRole("form"), { key: "Escape" });
    await waitFor(() => expect(slot.inspection.composer.focusCount).toBe(1));
    expect(props.cancel).toHaveBeenCalledOnce();
    expect(props.submit).not.toHaveBeenCalled();
    expect(slot.inspection.rpcCalls).toEqual([]);
  });
});
