import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { collectionFailure, hostContract, UsageFailure, type UsageLauncher, type CollectionResult } from "./contract";
import { parseUsage } from "./usage";

export const PROCESS_LIMITS = { timeoutMs: 20_000, stdoutBytes: 1024 * 1024, stderrBytes: 64 * 1024 } as const;
interface ProcessOptions { timeoutMs?: number; stdoutBytes?: number; stderrBytes?: number; platform?: NodeJS.Platform }
const pending = new Set<Promise<CollectionResult>>();
const disposal = new AbortController();

/** Each child owns a detached POSIX process group, including descendants surviving parent exit. */
export async function collectProcess(launcher: UsageLauncher, signal: AbortSignal, options: ProcessOptions = {}): Promise<CollectionResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "freebsd" && platform !== "openbsd" &&
      platform !== "aix" && platform !== "sunos") {
    return collectionFailure(new UsageFailure("unsupported_host", "This host can't guarantee usage process-tree cleanup. No command was started."));
  }
  if (signal.aborted) return collectionFailure(new UsageFailure("canceled", "Usage collection was canceled."));
  if (!isAbsolute(launcher.cwd)) return collectionFailure(new UsageFailure("invalid_cwd", "Usage collection requires an absolute working directory."));
  const limits = { ...PROCESS_LIMITS, ...options };
  const { promise, resolve } = Promise.withResolvers<CollectionResult>();
  let child: ChildProcess;
  try {
    child = spawn(launcher.command, launcher.args, {
      cwd: launcher.cwd, env: { ...process.env, ...launcher.env }, shell: false, detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    resolve(collectionFailure(new UsageFailure("spawn_failed", "The owning host couldn't start the usage launcher. Check the launcher configuration.")));
    return promise;
  }
  let failure: UsageFailure | undefined;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stdout: Buffer[] = [];
  let groupKilled = false;
  const killGroup = () => {
    if (groupKilled || child.pid === undefined) return;
    try {
      // SIGKILL is intentional: wrappers and descendants must not survive any completion path.
      process.kill(-child.pid, "SIGKILL");
      groupKilled = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") { groupKilled = true; return; }
      failure = new UsageFailure("cleanup_failed", "The host couldn't terminate the usage process group. Check host process permissions.");
      // Never present direct-child-only cleanup as successful process-tree cleanup.
      try { child.kill("SIGKILL"); } catch { /* The explicit cleanup failure remains authoritative. */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  };
  const stop = (error: UsageFailure) => {
    failure ??= error;
    killGroup();
  };
  const cancel = () => stop(new UsageFailure("canceled", "Usage collection was canceled."));
  const timer = setTimeout(() => stop(new UsageFailure("timeout", "Usage collection exceeded 20 seconds. Check OMP and nono on the owning host.")), limits.timeoutMs);
  signal.addEventListener("abort", cancel, { once: true });
  child.stdout!.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > limits.stdoutBytes) stop(new UsageFailure("output_limit", "Usage output exceeded 1 MiB. Check the launcher's stdout output."));
    else if (!failure) stdout.push(chunk);
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > limits.stderrBytes) stop(new UsageFailure("output_limit", "Usage diagnostics exceeded 64 KiB. Check the launcher on the owning host."));
  });
  child.once("error", () => stop(new UsageFailure("spawn_failed", "The owning host couldn't start the usage launcher. Check the launcher configuration.")));
  child.once("exit", (code, exitSignal) => {
    if (!failure && (code !== 0 || exitSignal !== null)) failure = new UsageFailure("command_failed", "The usage launcher failed. Check OMP and nono on the owning host.");
    // A successful wrapper may exit while its descendants still hold stdout/stderr open.
    killGroup();
  });
  child.once("close", () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    killGroup();
    if (failure) { resolve(collectionFailure(failure)); return; }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(stdout, stdoutBytes));
      resolve({ status: "ok", value: parseUsage(text, Date.now()) });
    } catch (error) {
      resolve(collectionFailure(error instanceof UsageFailure ? error : new UsageFailure("invalid_output", "OMP returned invalid UTF-8 output. Check the launcher on the owning host.")));
    }
  });
  if (signal.aborted) cancel();
  return promise;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    collect: (launcher, context) => {
      const signal = AbortSignal.any([context.signal, context.lifecycle.signal, disposal.signal]);
      const work = collectProcess(launcher, signal);
      pending.add(work);
      void work.finally(() => pending.delete(work));
      return work;
    },
  },
  dispose: async () => {
    disposal.abort();
    await Promise.allSettled([...pending]);
  },
});
