import { z } from "zod";
import { LANGUAGES, MAX_TEXT_LENGTH, type Preferences } from "./languages";

const languageCodes = new Set(LANGUAGES.map(({ code }) => code));
export const targetLanguageSchema = z.string().refine(
  (code) => languageCodes.has(code), "Choose a supported target language.",
);
export const sourceLanguageSchema = z.string().refine(
  (code) => code === "auto" || languageCodes.has(code), "Choose a supported source language.",
);
export const preferencesSchema = z.object({
  sourceLanguage: sourceLanguageSchema,
  targetLanguage: targetLanguageSchema,
}).strict();
export const translationInputSchema = preferencesSchema.extend({
  text: z.string().refine((text) => text.length <= MAX_TEXT_LENGTH, "Select at most 5,000 characters.")
    .refine((text) => text.trim().length > 0, "Select some text to translate."),
}).strict();
export const translationResultSchema = z.object({
  translation: z.string().max(131072),
  detectedLanguage: z.string().max(64).nullable(),
}).strict();
export type TranslationInput = Preferences & { text: string };
export type TranslationResult = z.infer<typeof translationResultSchema>;

const MAX_RESPONSE_BYTES = 262144;
export const REQUEST_TIMEOUT_MS = 15000;
const BAD_RESPONSE = "Google Translate returned an invalid response. Try again later.";

/** Parse only plain translated segments; never normalize their whitespace. */
export function parseGoogleResponse(value: unknown): TranslationResult {
  if (!Array.isArray(value) || !Array.isArray(value[0]) || value[0].length === 0) {
    throw new Error(BAD_RESPONSE);
  }
  let translation = "";
  for (const segment of value[0]) {
    if (!Array.isArray(segment) || typeof segment[0] !== "string") throw new Error(BAD_RESPONSE);
    translation += segment[0];
  }
  const detectedLanguage = value[2] == null ? null : value[2];
  const parsed = translationResultSchema.safeParse({ translation, detectedLanguage });
  if (!parsed.success || translation.length === 0) throw new Error(BAD_RESPONSE);
  return parsed.data;
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.body) throw new Error(BAD_RESPONSE);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let json = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error(BAD_RESPONSE);
      }
      json += decoder.decode(value, { stream: true });
    }
    json += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(json);
  } catch {
    throw new Error(BAD_RESPONSE);
  }
}

/** One explicit request, without retries, caching, or alternative providers. */
export async function translateText(
  input: TranslationInput,
  options: { signal?: AbortSignal; lifecycleSignal?: AbortSignal; fetch?: typeof fetch } = {},
): Promise<TranslationResult> {
  const parsed = translationInputSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid translation request.");
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
  const signals = [timeout.signal];
  if (options.signal) signals.push(options.signal);
  if (options.lifecycleSignal) signals.push(options.lifecycleSignal);
  const signal = AbortSignal.any(signals);
  const url = new URL("https://translate.googleapis.com/translate_a/single");
  url.search = new URLSearchParams({
    client: "gtx", sl: input.sourceLanguage, tl: input.targetLanguage, dt: "t", q: input.text,
  }).toString();
  try {
    signal.throwIfAborted();
    const response = await (options.fetch ?? fetch)(url, {
      signal, redirect: "error", credentials: "omit", cache: "no-store",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) {
        throw new Error("Google Translate is rate limiting requests. Wait before trying again.");
      }
      throw new Error(`Google Translate is unavailable (HTTP ${response.status}). Try again later.`);
    }
    return parseGoogleResponse(await readResponse(response));
  } catch (error) {
    if (options.signal?.aborted || options.lifecycleSignal?.aborted) {
      throw new Error("Translation cancelled.");
    }
    if (timeout.signal.aborted) throw new Error("Google Translate timed out. Try again later.");
    if (error instanceof Error && (error.message === BAD_RESPONSE || error.message.startsWith("Google Translate"))) {
      throw error;
    }
    // Never expose fetch errors: their messages can contain the selected text's URL.
    throw new Error("Could not reach Google Translate. Check your connection and try again.");
  } finally {
    clearTimeout(timer);
  }
}
