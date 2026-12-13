import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export type AttentionKind = "needs-you" | "error" | "done";

export interface AttentionItem {
  readonly thread: PluginSidebarThread;
  readonly kind: AttentionKind;
  readonly label: "Needs you" | "Error" | "Done";
  readonly title: string;
  readonly icon: string;
}

const groupOrder: Record<AttentionKind, number> = {
  "needs-you": 0,
  error: 1,
  done: 2,
};

/** Select current attention facts without remembering or inferring task completion. */
export function selectAttentionThreads(threads: readonly PluginSidebarThread[]): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const thread of threads) {
    if (thread.isHidden || thread.isArchived) continue;

    const { indicator, status, runtimeStatus, activity, queuedWork } = thread;
    if (thread.hasPendingInteraction || indicator === "waiting-for-input") {
      items.push({
        thread,
        kind: "needs-you",
        label: "Needs you",
        title: "The agent needs your approval or an answer. Open the thread to respond.",
        icon: "MessageQuestion",
      });
    } else if (queuedWork === "failed" || indicator === "queued-failed") {
      items.push({
        thread,
        kind: "error",
        label: "Error",
        title: "A queued message failed to send. Open the thread to review and retry the message.",
        icon: "AlertCircle",
      });
    } else if (status === "error" || runtimeStatus === "error" || indicator === "unread-error") {
      items.push({
        thread,
        kind: "error",
        label: "Error",
        title: "The agent encountered an error. Open the thread to review the failure.",
        icon: "AlertCircle",
      });
    } else if (
      indicator === "unread-success" && thread.isUnread &&
      status === "idle" && runtimeStatus === "idle" && queuedWork === "none" &&
      !(activity.workflows > 0 || activity.backgroundAgents > 0 ||
        activity.backgroundCommands > 0 || activity.planMode > 0)
    ) {
      items.push({
        thread,
        kind: "done",
        label: "Done",
        title: "The agent turn finished with an unread success. Task completion hasn't been verified.",
        icon: "Check",
      });
    }
  }

  return items.sort((left, right) => {
    const group = groupOrder[left.kind] - groupOrder[right.kind];
    if (group !== 0) return group;
    const newest = Math.max(right.thread.latestAttentionAt, right.thread.experimental_statusChangedAt) -
      Math.max(left.thread.latestAttentionAt, left.thread.experimental_statusChangedAt);
    if (newest !== 0) return newest;
    return left.thread.id < right.thread.id ? -1 : left.thread.id > right.thread.id ? 1 : 0;
  });
}
