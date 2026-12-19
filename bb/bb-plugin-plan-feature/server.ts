import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default function plugin(bb: BbPluginApi): void {
  bb.agents.configure((context) => ({
    tools: [],
    skills: context.host !== null && context.environment?.path?.trim()
      ? ["plan-feature"]
      : [],
  }));
}
