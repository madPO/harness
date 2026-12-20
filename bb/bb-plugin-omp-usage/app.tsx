import { useEffect, useLayoutEffect, useState } from "react";
import {
  definePluginApp,
  experimental_usePluginId,
  useComposer,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./contract";
import { UsagePopup } from "./components/UsagePopup";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import "./app.css";

const POPUP_ID = "omp-usage";

export function UsageAction() {
  const composer = useComposer();
  const sdk = useSdk();
  const pluginId = experimental_usePluginId();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const identity = JSON.stringify([composer.key, composer.scope, composer.selection?.providerId]);
  const [available, setAvailable] = useState<string | null>(null);

  useLayoutEffect(() => { setAvailable(null); }, [identity]);
  useEffect(() => {
    if (!threadId) return;
    const controller = new AbortController();
    void sdk.plugins.callRpc({
      pluginId, method: "availability", input: { threadId },
      outputSchema: rpcContract.availability.output, signal: controller.signal,
    }).then((result) => {
      if (!controller.signal.aborted) setAvailable(result.eligible ? identity : null);
    }).catch(() => {
      // Availability failures hide the action; never expose transport details.
      if (!controller.signal.aborted) setAvailable(null);
    });
    return () => controller.abort();
  }, [sdk, pluginId, threadId, identity]);

  if (!threadId || available !== identity) return null;
  return <Button data-bb-plugin="omp-usage" type="button" variant="ghost" size="icon"
    className="bb-omp-usage-action" aria-label="Show usage"
    onClick={() => composer.experimental_openPopup(POPUP_ID)}>
    <Icon name="ChartColumn" aria-hidden="true" className="size-4" />
  </Button>;
}

function ComposerUsagePopup() {
  const composer = useComposer();
  if (composer.scope.kind !== "thread") return null;
  return <UsagePopup key={JSON.stringify([composer.key, composer.scope])} threadId={composer.scope.threadId} />;
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "omp-usage",
    scopes: ["thread"],
    actions: [{ id: "show-usage", component: UsageAction }],
    experimental_popups: [{ id: POPUP_ID, label: "OMP usage", component: ComposerUsagePopup }],
  });
});
