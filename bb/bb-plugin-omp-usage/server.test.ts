import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost, makeHostResponse, makeThreadResponse, experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "./server";
import { collectionResultSchema, type CollectionResult } from "./contract";

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposals.splice(0).reverse()) await dispose(); });
const launcher = { id: "custom", displayName: "Unrelated display label", dialect: "omp", command: "nono",
  args: ["run", "--profile", "madpo", "--allow-cwd", "--", "omp", "acp"], env: { EXAMPLE_SECRET: "launcher-secret" } };
const snapshot = { generatedAt: 1, collectedAt: 2, reports: [], notices: [], capacity: [] };
type Environment = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;
const environment: Environment = {
  id: "env", projectId: "project", hostId: "remote-host", path: "/thread/checkout", name: "Fixture",
  branchName: "feature", baseBranch: "main", defaultBranch: "main", mergeBaseBranch: null,
  additionalPaths: [], createdAt: 1, updatedAt: 1, environmentProviderId: null,
  environmentProviderInstanceKey: null, environmentProviderSelection: null, heldBy: null,
  hostLifecycle: "active", isGitRepo: true, isWorktree: false,
  lifecycle: { phase: "active", retireAt: null, teardown: null }, managed: false,
  status: "ready", statusMessage: null, workspaceProvisionType: "unmanaged",
};

async function fixture() {
  const state = { providerId: "acp-custom", agents: JSON.stringify([launcher]), environment: structuredClone(environment),
    environmentId: "env" as string | null, projectId: "project", deletedAt: null as number | null,
    host: makeHostResponse({ id: "remote-host", status: "connected" }),
    hostResult: { status: "ok", value: snapshot } as CollectionResult };
  const f = createFakePluginHost({ pluginId: "omp-usage", sdk: {
    threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: state.providerId,
      projectId: "project", environmentId: state.environmentId, deletedAt: state.deletedAt }) },
    environments: { get: async () => state.environment },
    projects: { get: async () => ({ id: state.projectId, name: "Project", kind: "standard", gitRemoteUrl: null,
      createdAt: 1, updatedAt: 1, sources: [{ id: "source", projectId: state.projectId, hostId: "remote-host", path: "/thread/checkout",
        isDefault: true, type: "local_path", createdAt: 1, updatedAt: 1 }] }) },
    hosts: { get: async () => state.host },
    plugins: { getSettings: async () => ({ ok: true, schema: {}, values: { customAgents: state.agents } }) },
  }, experimental_callHostRpc: async () => state.hostResult });
  disposals.push(() => f.harness.lifecycle.dispose());
  plugin(f.bb);
  return { ...f, state, collect: async () => collectionResultSchema.parse(await f.harness.behavior.callRpc("collect", { threadId: "thread" })) };
}

describe("authoritative usage coordinator", () => {
  it("keeps availability metadata-only and eligible for unsupported OMP launchers", async () => {
    const f = await fixture();
    f.state.agents = JSON.stringify([{ ...launcher, command: "sh", args: ["-c", "omp acp"], cwd: "relative" }]);
    expect(await f.harness.behavior.callRpc("availability", { threadId: "thread" })).toEqual({ eligible: true });
    expect(f.harness.inspection.experimental_hostRpcCalls).toEqual([]);
    expect(f.harness.inspection.sdk.calls.map(call => call.path)).toEqual(["threads.get", "plugins.getSettings"]);
    expect(await f.collect()).toMatchObject({ status: "error", error: { code: "invalid_cwd" } });
    expect(f.harness.inspection.experimental_hostRpcCalls).toEqual([]);
  });

  it("targets the owning remote host, passes authoritative cwd/env privately, and returns display-only results", async () => {
    const f = await fixture();
    const result = await f.collect();
    expect(result).toEqual({ status: "ok", value: snapshot });
    const calls = f.harness.inspection.experimental_hostRpcCalls;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ hostId: "remote-host", method: "collect", input: { command: "nono", cwd: "/thread/checkout",
      args: ["run", "--profile", "madpo", "--allow-cwd", "--silent", "--", "omp", "usage", "--json"], env: { EXAMPLE_SECRET: "launcher-secret" } } });
    expect(JSON.stringify(result)).not.toContain("launcher-secret");
    expect(f.harness.inspection.logEntries).toEqual([]);
  });

  it("rereads provider settings and thread identity for every collection without cache or fallback", async () => {
    const f = await fixture();
    await f.collect();
    f.state.agents = JSON.stringify([{ ...launcher, cwd: "/another/checkout", args: ["run", "--profile", "second", "--", "/opt/bin/omp", "acp"] }]);
    await f.collect();
    expect(f.harness.inspection.experimental_hostRpcCalls[1]).toMatchObject({ input: { cwd: "/another/checkout",
      args: ["run", "--profile", "second", "--silent", "--", "/opt/bin/omp", "usage", "--json"] } });
    f.state.providerId = "other-provider";
    expect(await f.collect()).toMatchObject({ status: "error", error: { code: "not_omp" } });
    expect(f.harness.inspection.experimental_hostRpcCalls).toHaveLength(2);
  });

  it.each([
    ["missing environment", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.environmentId = null; }, "environment_unavailable"],
    ["environment id mismatch", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.environment.id = "another"; }, "environment_unavailable"],
    ["project mismatch", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.environment.projectId = "another"; }, "environment_unavailable"],
    ["relative cwd", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.environment.path = "relative"; }, "environment_unavailable"],
    ["missing cwd", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.environment.path = ""; }, "environment_unavailable"],
    ["retired environment", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.environment.lifecycle.phase = "retiring"; }, "environment_unavailable"],
    ["unready environment", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.environment.status = "error"; }, "environment_unavailable"],
    ["inactive host", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.environment.hostLifecycle = "removing"; }, "environment_unavailable"],
    ["unavailable project", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.projectId = "another"; }, "project_unavailable"],
    ["disconnected host", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.host.status = "disconnected"; }, "host_unavailable"],
    ["wrong host", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.host.id = "another"; }, "host_unavailable"],
    ["retired host", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.host.lifecycle.phase = "removing"; }, "host_unavailable"],
    ["deleted thread", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.deletedAt = 1; }, "thread_unavailable"],
    ["malformed agents", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.agents = "{}"; }, "invalid_configuration"],
    ["unsupported wrapper", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.agents = JSON.stringify([{ ...launcher, command: "omp", args: ["acp"] }]); }, "unsupported_launcher"],
  ])("rejects %s before starting a host command", async (_label, change, code) => {
    const f = await fixture();
    change(f);
    expect(await f.collect()).toMatchObject({ status: "error", error: { code } });
    expect(f.harness.inspection.experimental_hostRpcCalls).toEqual([]);
  });

  it("keeps non-OMP threads hidden without reading ACP configuration", async () => {
    const f = await fixture();
    f.state.providerId = "codex";
    expect(await f.harness.behavior.callRpc("availability", { threadId: "thread" })).toMatchObject({ eligible: false });
    expect(f.harness.inspection.sdk.calls.map(call => call.path)).toEqual(["threads.get"]);
  });

  it("does not retry partial, empty, or failed host results", async () => {
    const f = await fixture();
    f.state.hostResult = { status: "error", error: { code: "timeout", message: "Usage collection timed out." } };
    expect(await f.collect()).toEqual(f.state.hostResult);
    expect(f.harness.inspection.experimental_hostRpcCalls).toHaveLength(1);
  });

  it("does not forward SDK exception details or launcher settings to clients or logs", async () => {
    const f = await fixture();
    f.harness.sdk.stub("environments.get", async () => { throw new Error("secret env token=private-value"); });
    expect(await f.collect()).toEqual({ status: "error", error: { code: "collection_failed",
      message: "Usage collection failed. Check the owning host and launcher configuration." } });
    expect(f.harness.inspection.logEntries).toEqual([]);
  });

  it("propagates request cancellation to the owning host call", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const f = createFakePluginHost({ pluginId: "omp-usage", sdk: {
      threads: { get: async () => makeThreadResponse({ id: "thread", providerId: "acp-custom", projectId: "project", environmentId: "env" }) },
      plugins: { getSettings: async () => ({ ok: true, schema: {}, values: { customAgents: JSON.stringify([launcher]) } }) },
      environments: { get: async () => environment },
      projects: { get: async () => ({ id: "project", name: "Project", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1, sources: [] }) },
      hosts: { get: async () => makeHostResponse({ id: "remote-host", status: "connected" }) },
    }, experimental_callHostRpc: async ({ signal }) => {
      expect(signal).toBeDefined();
      started.resolve(signal!);
      const stopped = Promise.withResolvers<CollectionResult>();
      signal!.addEventListener("abort", () => stopped.resolve({ status: "error", error: { code: "canceled", message: "Canceled" } }), { once: true });
      return stopped.promise;
    } });
    disposals.push(() => f.harness.lifecycle.dispose());
    plugin(f.bb);
    const controller = new AbortController();
    const request = f.harness.behavior.callRpc("collect", { threadId: "thread" }, { signal: controller.signal }).catch(() => undefined);
    const hostSignal = await started.promise;
    controller.abort();
    await request;
    expect(hostSignal.aborted).toBe(true);
  });

  it("rejects frontend executable details at the strict RPC boundary", async () => {
    const f = await fixture();
    await expect(f.harness.behavior.callRpc("collect", { threadId: "thread", command: "other" })).rejects.toThrow();
    expect(f.harness.inspection.experimental_hostRpcCalls).toEqual([]);
  });

  it("uses public SDK imports and package-local modules only", () => {
    const scan = experimental_scanPublicSdkOnly(fileURLToPath(new URL(".", import.meta.url)), {
      allow: [
        /^react$/,
        /^@testing-library\/react$/,
        /^@radix-ui\/react-slot$/,
        /^class-variance-authority$/,
        /^clsx$/,
        /^tailwind-merge$/,
        /^vitest\/config$/,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});
