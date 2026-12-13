import {
  defineRpcContract,
  experimental_BbHttpError,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";

export const rpcContract = defineRpcContract({
  getSidebarMode: {
    input: z.object({}).strict(),
    output: z.object({ active: z.boolean() }).strict(),
  },
  setSidebarMode: {
    input: z.object({ active: z.boolean() }).strict(),
    output: z.object({ active: z.boolean() }).strict(),
  },
});

const providerKey = "sidebar.threadListProvider";
const nativeProvider = "thread-list/thread-list";
const normalProviderKey = "sidebar.normalThreadListProvider";

export default function threadStatusPlugin(bb: BbPluginApi): void {
  const attentionProvider = `${bb.pluginId}/attention`;

  function normalProvider(value: unknown): string {
    return typeof value === "string" && value.length > 0 &&
      value !== attentionProvider && value !== "__automatic__" && value !== "__builtin__"
      ? value
      : nativeProvider;
  }

  async function readProvider() {
    const { preferences } = await bb.sdk.system.uiPreferences.list();
    const entry = preferences[providerKey];
    if (!entry) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: "The sidebar thread-list preference is unavailable. Update BB and try again.",
      });
    }
    return entry;
  }

  async function writeProvider(value: string, expectedRevision: number) {
    try {
      return await bb.sdk.system.uiPreferences.set({ key: providerKey, value, expectedRevision });
    } catch (error) {
      if (error instanceof experimental_BbHttpError && error.status === 409) {
        throw new experimental_PluginRpcRefusal({
          code: "conflict",
          message: `The sidebar preference changed in another window. Try again. ${error.message}`,
        });
      }
      throw error;
    }
  }

  bb.rpc.register(rpcContract, {
    async getSidebarMode() {
      return { active: (await readProvider()).value === attentionProvider };
    },
    async setSidebarMode({ active }) {
      const current = await readProvider();
      let value = current.value;
      if (active && value !== attentionProvider) {
        // Persist before the CAS so a successful switch always has a reload-safe return target.
        await bb.storage.kv.set(normalProviderKey, normalProvider(value));
        value = (await writeProvider(attentionProvider, current.revision)).value;
      } else if (!active && value === attentionProvider) {
        const remembered = await bb.storage.kv.get<unknown>(normalProviderKey);
        value = (await writeProvider(normalProvider(remembered), current.revision)).value;
      }
      const state = { active: value === attentionProvider };
      bb.realtime.publish("sidebar-mode", state);
      return state;
    },
  });

  bb.onInstall(async () => {
    const current = await readProvider();
    if (current.value === "__automatic__") {
      await writeProvider(nativeProvider, current.revision);
      bb.realtime.publish("sidebar-mode", { active: false });
    }
  });
}
