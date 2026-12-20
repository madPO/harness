import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_createProcessLifeline, experimental_trackChildProcesses } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry, { collectProcess, PROCESS_LIMITS } from "./host";
import type { UsageLauncher } from "./contract";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const payload = JSON.stringify({ generatedAt: 1, reports: [], accountsWithoutUsage: [], disabledCredentials: [], capacity: {} });
function node(script: string, env: Record<string, string> = {}): UsageLauncher {
  return { command: process.execPath, args: ["-e", script], cwd: process.cwd(), env };
}
const posix = process.platform === "linux" || process.platform === "darwin";

async function descendant(mode: "hang" | "normal" | "stdout" | "stderr" | "failed") {
  const lifeline = await experimental_createProcessLifeline();
  const tracker = experimental_trackChildProcesses();
  cleanups.push(async () => { await lifeline.close(); tracker.killRunning(); await tracker.waitForExit(); tracker.dispose(); });
  const action = mode === "stdout" ? "process.stdout.write('x'.repeat(2048));" :
    mode === "stderr" ? "process.stderr.write('x'.repeat(2048));" :
    mode === "normal" || mode === "failed" ? "process.send('held');" : "";
  const script = lifeline.holdSource("descendant", action);
  const parent = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e',${JSON.stringify(script)}],{stdio:['ignore','inherit','inherit','ipc']});
    child.on('message',()=>{process.stdout.write(${JSON.stringify(payload)},()=>process.exit(${mode === "failed" ? 9 : 0}));});`;
  return { lifeline, tracker, launcher: node(parent) };
}

describe("bounded usage subprocess", () => {
  it.skipIf(!posix)("returns one JSON observation without claiming upstream freshness", async () => {
    const result = await collectProcess(node(`process.stdout.write(${JSON.stringify(payload)});`), new AbortController().signal);
    expect(result).toMatchObject({ status: "ok", value: { generatedAt: 1, reports: [], notices: [], capacity: [] } });
    if (result.status === "ok") expect(result.value.collectedAt).toBeGreaterThan(1);
  });

  it("rejects unsupported hosts before spawning, rather than silently cleaning only a direct child", async () => {
    const tracker = experimental_trackChildProcesses();
    cleanups.push(() => tracker.dispose());
    expect(await collectProcess(node("throw new Error('must not start')"), new AbortController().signal, { platform: "win32" }))
      .toMatchObject({ status: "error", error: { code: "unsupported_host" } });
    expect(tracker.children).toEqual([]);
  });

  it.skipIf(!posix)("doesn't launch an already canceled request", async () => {
    const controller = new AbortController();
    controller.abort();
    const tracker = experimental_trackChildProcesses();
    cleanups.push(() => tracker.dispose());
    expect(await collectProcess(node(""), controller.signal)).toMatchObject({ status: "error", error: { code: "canceled" } });
    expect(tracker.children).toEqual([]);
  });

  it.skipIf(!posix)("merges worker inheritance with configured ACP environment and preserves cwd", async () => {
    const previous = process.env.OMP_USAGE_TEST_INHERITED;
    process.env.OMP_USAGE_TEST_INHERITED = "inherited";
    cleanups.push(() => { if (previous === undefined) delete process.env.OMP_USAGE_TEST_INHERITED; else process.env.OMP_USAGE_TEST_INHERITED = previous; });
    const directory = await mkdtemp(join(tmpdir(), "omp-usage-cwd-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const canonicalDirectory = await realpath(directory);
    const script = `if(process.env.OMP_USAGE_TEST_INHERITED!=='inherited'||process.env.OMP_USAGE_TEST_CONFIGURED!=='override'||process.cwd()!==${JSON.stringify(canonicalDirectory)})process.exit(8);process.stdout.write(${JSON.stringify(payload)});`;
    const launcher = { ...node(script, { OMP_USAGE_TEST_CONFIGURED: "override" }), cwd: directory };
    expect(await collectProcess(launcher, new AbortController().signal)).toMatchObject({ status: "ok" });
    const overridden = `if(process.env.OMP_USAGE_TEST_INHERITED!=='configured')process.exit(8);process.stdout.write(${JSON.stringify(payload)});`;
    expect(await collectProcess(node(overridden, { OMP_USAGE_TEST_INHERITED: "configured" }), new AbortController().signal)).toMatchObject({ status: "ok" });
  });

  it.skipIf(!posix)("fails safely when spawn or command execution fails without forwarding stderr", async () => {
    expect(await collectProcess({ ...node(""), command: "/missing/omp-usage-test-executable" }, new AbortController().signal))
      .toMatchObject({ status: "error", error: { code: "spawn_failed" } });
    const result = await collectProcess(node(`process.stdout.write(${JSON.stringify(payload)});process.stderr.write('private-token');process.exit(7);`), new AbortController().signal);
    expect(result).toMatchObject({ status: "error", error: { code: "command_failed" } });
    expect(JSON.stringify(result)).not.toContain("private-token");
  });

  it.skipIf(!posix).each([
    `process.stdout.write(${JSON.stringify(`WARN nono diagnostic\n${payload}`)});`,
    `process.stdout.write(${JSON.stringify(`${payload}\nWARN trailing diagnostic`)});`,
    `process.stdout.write(${JSON.stringify(`${payload}\n${payload}`)});`,
    "process.stdout.write(Buffer.from([0xff]));",
    "process.stdout.write('{}');",
  ])("rejects invalid UTF-8, malformed, contaminated, and unsupported output: %s", async script => {
    expect(await collectProcess(node(script), new AbortController().signal)).toMatchObject({ status: "error", error: { code: "invalid_output" } });
  });

  it.skipIf(!posix)("kills descendants when the wrapper exits successfully", async () => {
    const f = await descendant("normal");
    const work = collectProcess(f.launcher, new AbortController().signal);
    const [holder] = await f.lifeline.waitForHolders(1);
    expect(await work).toMatchObject({ status: "ok" });
    await holder!.exited;
    expect(holder!.alive()).toBe(false);
    await f.tracker.waitForExit();
    expect(f.tracker.running()).toEqual([]);
  });

  it.skipIf(!posix)("kills descendants when the wrapper exits unsuccessfully", async () => {
    const f = await descendant("failed");
    const work = collectProcess(f.launcher, new AbortController().signal);
    const [holder] = await f.lifeline.waitForHolders(1);
    expect(await work).toMatchObject({ status: "error", error: { code: "command_failed" } });
    await holder!.exited;
    expect(holder!.alive()).toBe(false);
  });

  it.skipIf(!posix)("kills the process group on request cancellation", async () => {
    const f = await descendant("hang");
    const controller = new AbortController();
    const work = collectProcess(f.launcher, controller.signal);
    const [holder] = await f.lifeline.waitForHolders(1);
    controller.abort();
    expect(await work).toMatchObject({ status: "error", error: { code: "canceled" } });
    await holder!.exited;
    expect(holder!.alive()).toBe(false);
  });

  it.skipIf(!posix)("kills the process group on timeout after the descendant is observed", async () => {
    const f = await descendant("hang");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const work = collectProcess(f.launcher, new AbortController().signal);
    const [holder] = await f.lifeline.waitForHolders(1);
    await vi.advanceTimersByTimeAsync(PROCESS_LIMITS.timeoutMs);
    expect(await work).toMatchObject({ status: "error", error: { code: "timeout" } });
    await holder!.exited;
    expect(holder!.alive()).toBe(false);
  });

  it.skipIf(!posix).each(["stdout", "stderr"] as const)("kills descendants when %s exceeds its bound", async mode => {
    const f = await descendant(mode);
    const work = collectProcess(f.launcher, new AbortController().signal, { stdoutBytes: 1024, stderrBytes: 1024 });
    const [holder] = await f.lifeline.waitForHolders(1);
    expect(await work).toMatchObject({ status: "error", error: { code: "output_limit" } });
    await holder!.exited;
    expect(holder!.alive()).toBe(false);
  });

  it.skipIf(!posix)("aborts active process groups when the host lifecycle is disposed", async () => {
    const f = await descendant("hang");
    const harness = experimental_createHostEntryHarness(hostEntry);
    cleanups.push(() => harness.experimental_dispose());
    const work = harness.experimental_call("collect", f.launcher).catch(() => undefined);
    const [holder] = await f.lifeline.waitForHolders(1);
    await harness.experimental_dispose();
    await work;
    await holder!.exited;
    expect(holder!.alive()).toBe(false);
    expect(harness.experimental_lifecycleSignal.aborted).toBe(true);
    await f.tracker.waitForExit();
    expect(f.tracker.running()).toEqual([]);
  });
});
