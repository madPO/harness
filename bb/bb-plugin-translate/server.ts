import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DEFAULT_OUTGOING_PREFERENCES, DEFAULT_PREFERENCES, LANGUAGES } from "./languages";
import {
  preferencesSchema,
  sourceLanguageSchema,
  targetLanguageSchema,
  translationInputSchema,
  translationResultSchema,
  translateText,
} from "./translator";

export const rpcContract = defineRpcContract({
  getPreferences: { input: z.null(), output: preferencesSchema },
  setPreferences: { input: preferencesSchema, output: preferencesSchema },
  getOutgoingPreferences: { input: z.null(), output: preferencesSchema },
  setOutgoingPreferences: { input: preferencesSchema, output: preferencesSchema },
  translate: { input: translationInputSchema, output: translationResultSchema },
});

export default function plugin(bb: BbPluginApi) {
  const codes = LANGUAGES.map(({ code }) => code);
  const labels = Object.fromEntries(LANGUAGES.map(({ code, label }) => [code, label]));
  const settings = bb.settings.define({
    sourceLanguage: {
      type: "select",
      label: "Reading source language",
      options: ["auto", ...codes],
      experimental_optionLabels: { auto: "Detect language", ...labels },
      experimental_schema: sourceLanguageSchema,
      default: DEFAULT_PREFERENCES.sourceLanguage,
    },
    targetLanguage: {
      type: "select",
      label: "Reading target language",
      options: codes,
      experimental_optionLabels: labels,
      experimental_schema: targetLanguageSchema,
      default: DEFAULT_PREFERENCES.targetLanguage,
    },
    outgoingSourceLanguage: {
      type: "select",
      label: "Outgoing source language",
      options: ["auto", ...codes],
      experimental_optionLabels: { auto: "Detect language", ...labels },
      experimental_schema: sourceLanguageSchema,
      default: DEFAULT_OUTGOING_PREFERENCES.sourceLanguage,
    },
    outgoingTargetLanguage: {
      type: "select",
      label: "Outgoing target language",
      options: codes,
      experimental_optionLabels: labels,
      experimental_schema: targetLanguageSchema,
      default: DEFAULT_OUTGOING_PREFERENCES.targetLanguage,
    },
  });
  const lifecycle = new AbortController();
  bb.onDispose(() => lifecycle.abort());
  let activeRequests = 0;
  bb.rpc.register(rpcContract, {
    getPreferences: async () => {
      const { sourceLanguage, targetLanguage } = await settings.get();
      return preferencesSchema.parse({ sourceLanguage, targetLanguage });
    },
    setPreferences: async (preferences) => {
      const { sourceLanguage, targetLanguage } = await settings.experimental_set(preferences);
      return preferencesSchema.parse({ sourceLanguage, targetLanguage });
    },
    getOutgoingPreferences: async () => {
      const { outgoingSourceLanguage, outgoingTargetLanguage } = await settings.get();
      return preferencesSchema.parse({
        sourceLanguage: outgoingSourceLanguage,
        targetLanguage: outgoingTargetLanguage,
      });
    },
    setOutgoingPreferences: async (preferences) => {
      const { outgoingSourceLanguage, outgoingTargetLanguage } = await settings.experimental_set({
        outgoingSourceLanguage: preferences.sourceLanguage,
        outgoingTargetLanguage: preferences.targetLanguage,
      });
      return preferencesSchema.parse({
        sourceLanguage: outgoingSourceLanguage,
        targetLanguage: outgoingTargetLanguage,
      });
    },
    translate: async (input, context) => {
      if (activeRequests >= 4) {
        throw new Error("Too many translations are running. Wait for one to finish.");
      }
      activeRequests++;
      try {
        return await translateText(input, {
          signal: context.experimental_signal,
          lifecycleSignal: lifecycle.signal,
        });
      } finally {
        activeRequests--;
      }
    },
  });
}
