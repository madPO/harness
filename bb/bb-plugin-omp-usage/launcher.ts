import { z } from "zod";
import { UsageFailure, type UsageLauncher } from "./contract";

const identitySchema = z.object({ id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), dialect: z.string().optional() });
const agentSchema = identitySchema.extend({
  command: z.string().min(1), args: z.array(z.string()).default([]),
  cwd: z.string().min(1).optional(), env: z.record(z.string().regex(/^[^=\0]+$/), z.string().refine(value => !value.includes("\0"))).default({}),
});
export type ProviderSelection = { eligible: false; reason: string } | { eligible: true; agent: unknown };
const unsupported = () => new UsageFailure("unsupported_launcher", "This OMP launcher is unsupported. Use an explicit nono run … -- omp acp launcher.");

/** Resolve only the authoritative provider id, never a provider name or command substring. */
export function selectProvider(providerId: string, customAgents: unknown): ProviderSelection {
  if (!providerId.startsWith("acp-")) return { eligible: false, reason: "This thread does not use OMP." };
  if (typeof customAgents !== "string") throw new UsageFailure("invalid_configuration", "ACP customAgents must be a JSON array.");
  let entries: unknown;
  try { entries = JSON.parse(customAgents); } catch { throw new UsageFailure("invalid_configuration", "ACP customAgents contains invalid JSON."); }
  if (!Array.isArray(entries)) throw new UsageFailure("invalid_configuration", "ACP customAgents must be a JSON array.");
  const matches: unknown[] = [];
  for (const entry of entries) {
    const identity = identitySchema.safeParse(entry);
    if (!identity.success) throw new UsageFailure("invalid_configuration", "An ACP agent has invalid identity metadata.");
    if (`acp-${identity.data.id}` === providerId) matches.push(entry);
  }
  if (matches.length > 1) throw new UsageFailure("invalid_configuration", "Multiple ACP agents match this thread's provider.");
  if (matches.length === 0) return providerId === "acp-omp"
    ? { eligible: true, agent: { id: "omp", dialect: "omp", command: "omp", args: ["acp"], env: {} } }
    : { eligible: false, reason: "This thread does not use a configured OMP provider." };
  const identity = identitySchema.parse(matches[0]);
  return (identity.dialect ?? (identity.id === "omp" ? "omp" : undefined)) === "omp"
    ? { eligible: true, agent: matches[0] }
    : { eligible: false, reason: "This thread's ACP provider does not use the OMP dialect." };
}

/** Reject relative executables, shells, nested wrappers, and ambiguous option layouts. */
function executable(value: string, name: string): boolean {
  return value === name || (isAbsolutePath(value) && value.replaceAll("\\", "/").split("/").at(-1) === name);
}
export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}
const switches: Record<string, true | undefined> = {
  "--allow-cwd": true, "--block-net": true, "--silent": true, "-s": true, "--allow-gpu": true, "--allow-http2": true,
};
const valued: Record<string, true | undefined> = {
  "--profile": true, "-p": true, "--allow": true, "-a": true, "--read": true, "-r": true, "--write": true, "-w": true,
  "--allow-file": true, "--read-file": true, "--write-file": true, "--allow-unix-socket": true,
  "--allow-unix-socket-bind": true, "--allow-unix-socket-dir": true, "--allow-unix-socket-dir-bind": true,
  "--allow-unix-socket-subtree": true, "--allow-unix-socket-subtree-bind": true, "--workdir": true,
  "--network-profile": true, "--allow-domain": true, "--deny-domain": true, "--listen-port": true, "--open-port": true,
  "--allow-connect-port": true, "--upstream-proxy": true, "--upstream-bypass": true, "--credential": true,
  "--allow-endpoint": true, "--env-credential": true, "--extends": true, "--config": true, "-c": true, "--sandbox-policy": true,
};
export function transformLauncher(input: unknown, environmentPath: string): UsageLauncher {
  const parsed = agentSchema.safeParse(input);
  if (!parsed.success) throw unsupported();
  const agent = parsed.data;
  const cwd = agent.cwd ?? environmentPath;
  if (!isAbsolutePath(cwd) || cwd.includes("\0")) throw new UsageFailure("invalid_cwd", "Usage collection requires an absolute working directory.");
  if (!executable(agent.command, "nono") || agent.args[0] !== "run" || agent.args.some(arg => arg.includes("\0"))) throw unsupported();
  const selectors: Record<string, true | undefined> = {};
  let silent = false;
  let index = 1;
  while (index < agent.args.length && agent.args[index] !== "--") {
    const arg = agent.args[index];
    if (Object.hasOwn(switches, arg)) {
      if (arg === "--silent" || arg === "-s") silent = true;
      index++;
      continue;
    }
    if (!Object.hasOwn(valued, arg)) throw unsupported();
    const selector = arg === "-p" ? "--profile" : arg === "-c" ? "--config" : arg;
    if (selector === "--profile" || selector === "--config" || selector === "--workdir" ||
        selector === "--network-profile" || selector === "--sandbox-policy") {
      if (Object.hasOwn(selectors, selector)) throw unsupported();
      selectors[selector] = true;
    }
    const value = agent.args[index + 1];
    if (!value || value.startsWith("-") || value.includes("\0")) throw unsupported();
    index += 2;
  }
  if (selectors["--config"] && selectors["--profile"]) throw unsupported();
  if (agent.args[index] !== "--" || !executable(agent.args[index + 1] ?? "", "omp") ||
    agent.args[index + 2] !== "acp" || agent.args.length !== index + 3 || agent.command.includes("\0")) throw unsupported();
  const args = agent.args.slice(0, index);
  if (!silent) args.push("--silent");
  args.push("--", agent.args[index + 1], "usage", "--json");
  return { command: agent.command, args, cwd, env: agent.env };
}
