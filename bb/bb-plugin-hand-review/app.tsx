import { definePluginApp, experimental_showErrorToast, type ExperimentalPluginActionContext, type PluginTimelineRendererProps } from "@get-bb/plugin-sdk/app";
import { timelineAnchorSchema } from "./contract";
import { Selection } from "./components/Selection";
import { ReviewPanel, reviewPanelSeeds } from "./components/ReviewPanel";
import { RunReport } from "./components/RunReport";
import "./app.css";

function ReviewRequest({ row, payload, thread }: PluginTimelineRendererProps) {
  const parsed = timelineAnchorSchema.safeParse(payload);
  if (!parsed.success || row.threadId !== thread.id) return <section data-bb-plugin="hand-review" className="hr-surface"><p role="alert">This review request is invalid. Select Start review to prepare another review.</p></section>;
  return <RunReport key={`${thread.id}:${parsed.data.runId}`} threadId={thread.id} runId={parsed.data.runId} description={parsed.data.description} />;
}


export default definePluginApp((app) => {
  const run = (context: ExperimentalPluginActionContext) => {
    const opened = context.panel.openTab({
      tab: { id: "start-review", context: { kind: "thread" }, availability: "action" },
      params: { panelId: `panel-${crypto.randomUUID()}`, ...reviewPanelSeeds(context.composer) },
    });
    if (!opened) experimental_showErrorToast({
      error: new Error("BB couldn't open the review panel."),
      fallbackMessage: "Open the side panel, then select Start Review again.",
    });
  };
  app.slots.experimental_tab({
    context: { kind: "thread" }, availability: "action",
    id: "start-review", title: "Start Review", icon: "FileText", component: ReviewPanel, run,
  });
  app.slots.experimental_newThreadPanelAction({
    id: "start-review", title: "Start Review", icon: "FileText", component: ReviewPanel, run,
  });
  app.slots.pendingInteraction({ id: "selection", component: Selection });
  app.slots.experimental_timelineRenderer({ kind: "hand-review/selection", component: ReviewRequest });
});
