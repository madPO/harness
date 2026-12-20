import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { collectionFailure, hostContract, rpcContract, UsageFailure } from "./contract";
import { isAbsolutePath, selectProvider, transformLauncher } from "./launcher";

export { rpcContract } from "./contract";

export default function plugin(bb: BbPluginApi): void {
  const host = bb.hosts.experimental_client({ contract: hostContract });

  async function resolveProvider(threadId: string, signal: AbortSignal) {
    const thread = await bb.sdk.threads.get({ threadId, signal });
    if (thread.id !== threadId || thread.deletedAt !== null) throw new UsageFailure("thread_unavailable", "The owning thread is unavailable.");
    if (!thread.providerId.startsWith("acp-")) return { thread, selection: { eligible: false as const, reason: "This thread does not use OMP." } };
    const settings = await bb.sdk.plugins.getSettings({ pluginId: "provider-acp", signal });
    signal.throwIfAborted();
    return { thread, selection: selectProvider(thread.providerId, settings.values.customAgents ?? "[]") };
  }

  bb.rpc.register(rpcContract, {
    async availability({ threadId }, context) {
      try {
        const { selection } = await resolveProvider(threadId, context.experimental_signal);
        return selection.eligible ? { eligible: true } : selection;
      } catch {
        return { eligible: false, reason: "OMP provider metadata is unavailable for this thread." };
      }
    },
    async collect({ threadId }, context) {
      const signal = context.experimental_signal;
      try {
        const { thread, selection } = await resolveProvider(threadId, signal);
        if (!selection.eligible) throw new UsageFailure("not_omp", selection.reason);
        if (!thread.environmentId) throw new UsageFailure("environment_unavailable", "This thread has no repository environment.");
        const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId, signal });
        if (environment.id !== thread.environmentId || environment.projectId !== thread.projectId || !environment.path ||
            !isAbsolutePath(environment.path) || environment.status !== "ready" || environment.hostLifecycle !== "active" ||
            environment.lifecycle.phase !== "active") {
          throw new UsageFailure("environment_unavailable", "The owning thread environment is unavailable or not ready.");
        }
        const project = await bb.sdk.projects.get({ projectId: thread.projectId, signal });
        if (project.id !== thread.projectId) throw new UsageFailure("project_unavailable", "The owning project is unavailable.");
        const machine = await bb.sdk.hosts.get({ hostId: environment.hostId, signal });
        if (machine.id !== environment.hostId || machine.status !== "connected" || machine.lifecycle.phase !== "active") {
          throw new UsageFailure("host_unavailable", "The owning host is disconnected or unavailable.");
        }
        const launcher = transformLauncher(selection.agent, environment.path);
        signal.throwIfAborted();
        return await host.call("collect", launcher, { hostId: environment.hostId, signal });
      } catch (error) {
        return collectionFailure(signal.aborted ? new UsageFailure("canceled", "Usage collection was canceled.") : error);
      }
    },
  });
}
