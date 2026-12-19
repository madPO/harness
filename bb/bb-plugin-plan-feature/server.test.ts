import { afterEach, describe, expect, test } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const hosts: FakePluginHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(({ harness }) => harness.lifecycle.dispose()));
});

async function setup() {
  const host = createFakePluginHost({
    pluginId: "plan-feature",
    agentSkillIds: ["plan-feature"],
  });
  hosts.push(host);
  await plugin(host.bb);
  return host.harness;
}

function supportedContext() {
  return makePluginAgentConfigurationContext({
    environment: { path: "/projects/Planning Project" },
  });
}

describe("planning skill availability", () => {
  test.each(["codex", "another-provider"])(
    "offers planning for a host-backed project using %s without provider-specific assumptions",
    async (providerId) => {
      const harness = await setup();
      const context = supportedContext();
      context.provider.id = providerId;
      expect(await harness.behavior.resolveAgentConfiguration(context)).toEqual({
        tools: [],
        skills: ["plan-feature"],
        instructions: null,
      });
    },
  );

  test.each([
    ["missing environment", { environment: null }],
    ["missing host", { host: null }],
    ["missing environment and host", { environment: null, host: null }],
    ["null project path", { environment: { ...supportedContext().environment!, path: null } }],
    ["empty project path", { environment: { ...supportedContext().environment!, path: "" } }],
    ["whitespace project path", { environment: { ...supportedContext().environment!, path: " \t\n " } }],
  ] as const)("withholds unusable planning with %s", async (_label, overrides) => {
    const harness = await setup();
    expect(await harness.behavior.resolveAgentConfiguration({
      ...supportedContext(),
      ...overrides,
    })).toEqual({ tools: [], skills: [], instructions: null });
  });

  test("re-evaluates availability when a session gains and loses an execution host", async () => {
    const harness = await setup();
    const context = supportedContext();
    expect((await harness.behavior.resolveAgentConfiguration({
      ...context,
      environment: null,
      host: null,
    })).skills).toEqual([]);
    expect((await harness.behavior.resolveAgentConfiguration(context)).skills).toEqual(["plan-feature"]);
    expect((await harness.behavior.resolveAgentConfiguration({ ...context, host: null })).skills).toEqual([]);
  });
});
