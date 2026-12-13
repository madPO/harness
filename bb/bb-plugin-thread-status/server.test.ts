import { afterEach, describe, expect, it } from "vitest";
import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { createFakePluginHost, type FakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const key = "sidebar.threadListProvider";
const native = "thread-list/thread-list";
const attention = "thread-status/attention";
const hosts: FakePluginHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(({ harness }) => harness.lifecycle.dispose()));
});

function setup(initial = native) {
  let value = initial;
  let revision = 7;
  let missing = false;
  let conflict = false;
  const writes: unknown[] = [];
  const host = createFakePluginHost({
    pluginId: "thread-status",
    sdk: {
      system: {
        uiPreferences: {
          list: async () => ({ preferences: missing ? {} : { [key]: { value, revision } } }),
          set: async (input) => {
            writes.push(input);
            if (conflict || input.expectedRevision !== revision) {
              throw new experimental_BbHttpError({
                status: 409, code: "revision_conflict", body: null, message: "Revision changed",
              });
            }
            expect(input.key).toBe(key);
            if (input.key !== key || typeof input.value !== "string") {
              throw new Error("Expected a string sidebar thread-list provider");
            }
            value = input.value;
            revision++;
            return { key, value, revision };
          },
        },
      },
    },
  });
  hosts.push(host);
  plugin(host.bb);
  return {
    ...host,
    writes,
    current: () => value,
    replace(next: string) { value = next; revision++; },
    removeKey() { missing = true; },
    conflict() { conflict = true; },
    get: () => host.harness.behavior.callRpc("getSidebarMode", {}),
    set: (active: boolean) => host.harness.behavior.callRpc("setSidebarMode", { active }),
  };
}

describe("sidebar mode controller", () => {
  it("switches the core preference both ways with its actual revision and broadcasts state", async () => {
    const host = setup();
    expect(await host.get()).toEqual({ active: false });
    expect(await host.set(true)).toEqual({ active: true });
    expect(host.current()).toBe(attention);
    expect(await host.get()).toEqual({ active: true });
    expect(await host.set(false)).toEqual({ active: false });
    expect(host.current()).toBe(native);
    expect(host.writes).toEqual([
      { key, value: attention, expectedRevision: 7 },
      { key, value: native, expectedRevision: 8 },
    ]);
    expect(host.harness.inspection.realtimeSignals).toEqual([
      { channel: "sidebar-mode", payload: { active: true } },
      { channel: "sidebar-mode", payload: { active: false } },
    ]);
    expect(host.harness.inspection.sdk.calls.every((call) => call.path.startsWith("system.uiPreferences."))).toBe(true);
  });

  it("keeps repeated requests idempotent and preserves an externally selected normal provider", async () => {
    const host = setup();
    await host.set(false);
    await host.set(true);
    await host.set(true);
    expect(host.writes).toHaveLength(1);
    host.replace("other/list");
    expect(await host.set(false)).toEqual({ active: false });
    expect(host.current()).toBe("other/list");
    expect(host.writes).toHaveLength(1);
    expect(host.harness.inspection.realtimeSignals).toHaveLength(4);
  });

  it("remembers a third-party normal provider across factory reload", async () => {
    const host = setup("wrangler/thread-list");
    await host.set(true);
    const reloaded = await host.harness.lifecycle.reload(plugin);
    hosts.push(reloaded);
    await reloaded.harness.behavior.callRpc("setSidebarMode", { active: true });
    await reloaded.harness.behavior.callRpc("setSidebarMode", { active: false });
    expect(host.current()).toBe("wrangler/thread-list");
  });

  it.each(["__automatic__", "__builtin__"])("normalizes %s to explicit native mode", async (initial) => {
    const host = setup(initial);
    await host.set(true);
    await host.set(false);
    expect(host.current()).toBe(native);
  });

  it("falls back to native when no normal provider was saved", async () => {
    const host = setup(attention);
    await host.set(false);
    expect(host.current()).toBe(native);
  });

  it("does not restore a persisted attention provider as normal", async () => {
    const host = setup(attention);
    await host.bb.storage.kv.set("sidebar.normalThreadListProvider", attention);
    await host.set(false);
    expect(host.current()).toBe(native);
  });

  it("surfaces CAS conflicts without retrying or announcing success", async () => {
    const host = setup();
    host.conflict();
    await expect(host.set(true)).rejects.toMatchObject({ code: "conflict" });
    expect(host.current()).toBe(native);
    expect(host.writes).toHaveLength(1);
    expect(host.harness.inspection.realtimeSignals).toEqual([]);
  });

  it("reports an unavailable preference instead of pretending attention is off", async () => {
    const host = setup();
    host.removeKey();
    await expect(host.get()).rejects.toMatchObject({ code: "not_found" });
    await expect(host.set(true)).rejects.toMatchObject({ code: "not_found" });
    expect(host.writes).toEqual([]);
  });

  it.each(["__automatic__", native, "third-party/list", attention])("only initializes automatic mode during install: %s", async (initial) => {
    const host = setup(initial);
    await host.harness.lifecycle.install();
    expect(host.current()).toBe(initial === "__automatic__" ? native : initial);
    expect(host.writes).toHaveLength(initial === "__automatic__" ? 1 : 0);
  });
});
