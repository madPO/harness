import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import plugin, { rpcContract } from "./server";

type Descriptor = {
  default: string;
  options: readonly string[];
  experimental_schema: z.ZodType<string>;
};
type PreferenceMethod = Exclude<keyof typeof rpcContract, "translate">;
type Handler = (input: unknown) => Promise<unknown>;

// A settings-only host avoids the SDK harness's unavailable native SQLite dependency.
// This models partial settings writes and factory reloads, not BB's disk persistence.
function settingsHost(saved: Record<string, string> = {}) {
  let descriptors: Record<string, Descriptor> = {};
  let handlers: Record<string, Handler> = {};
  const effective = () => Object.fromEntries(Object.entries(descriptors).map(
    ([key, descriptor]) => [key, saved[key] ?? descriptor.default],
  ));
  const save = async (patch: Record<string, unknown>) => {
    const validated: Record<string, string> = {};
    for (const [key, value] of Object.entries(patch)) {
      const descriptor = descriptors[key];
      if (!descriptor) throw new Error(`Unknown setting: ${key}`);
      const parsed = descriptor.experimental_schema.parse(value);
      if (!descriptor.options.includes(parsed)) throw new Error(`Unsupported setting: ${key}`);
      validated[key] = parsed;
    }
    Object.assign(saved, validated);
    return effective();
  };
  const bb = {
    settings: {
      define: (next: Record<string, Descriptor>) => {
        descriptors = next;
        return { get: async () => effective(), experimental_set: save };
      },
    },
    rpc: {
      register: (_contract: unknown, next: Record<string, Handler>) => { handlers = next; },
    },
    onDispose: () => {},
  } as unknown as BbPluginApi;
  const reload = () => plugin(bb);
  reload();
  return {
    saved,
    save,
    reload,
    async call(method: PreferenceMethod, input: unknown = null) {
      const contract = rpcContract[method];
      const result = await handlers[method]!(contract.input.parse(input));
      return contract.output.parse(result);
    },
  };
}

describe("independent remembered language preferences", () => {
  it("loads legacy reading values without resetting them or persisting defaults", async () => {
    const host = settingsHost({ sourceLanguage: "fr", targetLanguage: "de" });
    await expect(host.call("getPreferences")).resolves.toEqual({ sourceLanguage: "fr", targetLanguage: "de" });
    await expect(host.call("getOutgoingPreferences")).resolves.toEqual({ sourceLanguage: "auto", targetLanguage: "en" });
    expect(host.saved).toEqual({ sourceLanguage: "fr", targetLanguage: "de" });
  });

  it("keeps reading and outgoing saves independent across factory reloads", async () => {
    const host = settingsHost();
    const reading = { sourceLanguage: "ja", targetLanguage: "ru" };
    const outgoing = { sourceLanguage: "ru", targetLanguage: "en" };
    await expect(host.call("setOutgoingPreferences", outgoing)).resolves.toEqual(outgoing);
    await expect(host.call("getPreferences")).resolves.toEqual({ sourceLanguage: "auto", targetLanguage: "ru" });
    await expect(host.call("setPreferences", reading)).resolves.toEqual(reading);
    await expect(host.call("getOutgoingPreferences")).resolves.toEqual(outgoing);
    expect(host.saved).toEqual({
      sourceLanguage: "ja", targetLanguage: "ru",
      outgoingSourceLanguage: "ru", outgoingTargetLanguage: "en",
    });
    host.reload();
    await expect(host.call("getPreferences")).resolves.toEqual(reading);
    await expect(host.call("getOutgoingPreferences")).resolves.toEqual(outgoing);
    await host.call("setOutgoingPreferences", { sourceLanguage: "auto", targetLanguage: "fr" });
    await expect(host.call("getPreferences")).resolves.toEqual(reading);
  });

  it("reads current settings-page changes without exposing the other pair's keys", async () => {
    const host = settingsHost();
    await host.save({ sourceLanguage: "en", outgoingTargetLanguage: "de" });
    await expect(host.call("getPreferences")).resolves.toEqual({ sourceLanguage: "en", targetLanguage: "ru" });
    await expect(host.call("getOutgoingPreferences")).resolves.toEqual({ sourceLanguage: "auto", targetLanguage: "de" });
  });

  it.each(["setPreferences", "setOutgoingPreferences"] as const)(
    "%s rejects invalid or extra input without changing either pair",
    async (method) => {
      const host = settingsHost({ sourceLanguage: "fr", targetLanguage: "ru" });
      const before = { ...host.saved };
      for (const invalid of [
        { sourceLanguage: "auto", targetLanguage: "auto" },
        { sourceLanguage: "invalid", targetLanguage: "en" },
        { sourceLanguage: "en", targetLanguage: "invalid" },
        { sourceLanguage: "auto", targetLanguage: "en", text: "private draft" },
        { sourceLanguage: "auto", targetLanguage: "en", outgoingTargetLanguage: "fr" },
      ]) {
        await expect(host.call(method, invalid)).rejects.toThrow();
        expect(host.saved).toEqual(before);
      }
    },
  );

});
