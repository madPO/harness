import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TEXT_LENGTH } from "./languages";
import {
  parseGoogleResponse, preferencesSchema, REQUEST_TIMEOUT_MS,
  translateText, translationInputSchema,
} from "./translator";

const input = { sourceLanguage: "auto", targetLanguage: "ru", text: "Hello" };
const googleResponse = (translation = "Привет") => Response.json([[[translation, "Hello", null, null]], null, "en"]);
const fakeFetch = (response: Response) => vi.fn<typeof fetch>().mockResolvedValue(response);

function pendingFetch() {
  return vi.fn<typeof fetch>().mockImplementation((_url, init) => {
    const { promise, reject } = Promise.withResolvers<Response>();
    init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    return promise;
  });
}

afterEach(() => vi.useRealTimers());

describe("translation validation", () => {
  it.each(["", " \n\t "])("rejects empty or whitespace-only text %j", (text) => {
    expect(translationInputSchema.safeParse({ ...input, text }).success).toBe(false);
  });

  it("accepts exactly 5,000 code units and rejects oversize without a network request", async () => {
    const request = fakeFetch(googleResponse());
    const text = "😀".repeat(MAX_TEXT_LENGTH / 2);
    await expect(translateText({ ...input, text }, { fetch: request })).resolves.toMatchObject({ translation: "Привет" });
    await expect(translateText({ ...input, text: text + "a" }, { fetch: request })).rejects.toThrow("5,000");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    { sourceLanguage: "invalid", targetLanguage: "ru" },
    { sourceLanguage: "auto", targetLanguage: "auto" },
    { sourceLanguage: "en", targetLanguage: "invalid" },
  ])("rejects unsupported language pairs %j", (preferences) => {
    expect(preferencesSchema.safeParse(preferences).success).toBe(false);
  });

  it("rejects unknown preference fields", () => {
    expect(preferencesSchema.safeParse({ sourceLanguage: "auto", targetLanguage: "ru", text: "private" }).success).toBe(false);
  });
});

describe("Google plain translations", () => {
  it("joins multiple Unicode segments without trimming or introducing spaces", () => {
    expect(parseGoogleResponse([[["  Привет😀\n", "Hello"], ["мир!\t ", "world"]], null, "en"]))
      .toEqual({ translation: "  Привет😀\nмир!\t ", detectedLanguage: "en" });
  });

  it("allows an absent detected language", () => {
    expect(parseGoogleResponse([[["Bonjour"]]])).toEqual({ translation: "Bonjour", detectedLanguage: null });
  });

  it.each([null, {}, [], [null], [[]], [[[null]]], [[[]]], [[["ok"], [42]]], [[[""]]], [[["ok"]], null, 123]])(
    "rejects malformed or empty Google data %j", (data) => {
      expect(() => parseGoogleResponse(data)).toThrow("invalid response");
    },
  );

  it("sends exact selected text, source, and target to the sole keyless endpoint", async () => {
    const request = fakeFetch(googleResponse());
    const text = " \tHello 😀 + & ?\n";
    await translateText({ sourceLanguage: "en", targetLanguage: "ja", text }, { fetch: request });
    const [url, options] = request.mock.calls[0]!;
    const parsedUrl = new URL(String(url));
    expect(parsedUrl.origin + parsedUrl.pathname).toBe("https://translate.googleapis.com/translate_a/single");
    expect(Object.fromEntries(parsedUrl.searchParams)).toEqual({ client: "gtx", sl: "en", tl: "ja", dt: "t", q: text });
    expect(options).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "error" });
  });

  it("reports rate limiting without retrying", async () => {
    const request = fakeFetch(new Response("private upstream body", { status: 429 }));
    await expect(translateText(input, { fetch: request })).rejects.toThrow("rate limiting");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("bounds HTTP errors without exposing response content", async () => {
    await expect(translateText(input, { fetch: fakeFetch(new Response("secret", { status: 503 })) }))
      .rejects.toThrow("Google Translate is unavailable (HTTP 503). Try again later.");
  });

  it("does not leak selected text from network error URLs", async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error("fetch failed https://example.test/?q=private-selection"));
    await expect(translateText(input, { fetch: request })).rejects.toThrow(
      "Could not reach Google Translate. Check your connection and try again.",
    );
  });

  it.each(["<html>blocked</html>", "x".repeat(262145)])("rejects invalid or oversized response bodies", async (body) => {
    await expect(translateText(input, { fetch: fakeFetch(new Response(body)) })).rejects.toThrow("invalid response");
  });

  it("decodes Unicode split across streamed byte chunks", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify([[["😀Привет"]], null, "en"]));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    await expect(translateText(input, { fetch: fakeFetch(new Response(stream)) }))
      .resolves.toEqual({ translation: "😀Привет", detectedLanguage: "en" });
  });
});

describe("request cancellation", () => {
  it.each(["signal", "lifecycleSignal"] as const)("propagates %s cancellation", async (key) => {
    const controller = new AbortController();
    const request = pendingFetch();
    const result = translateText(input, { fetch: request, [key]: controller.signal });
    const assertion = expect(result).rejects.toThrow("Translation cancelled.");
    controller.abort();
    await assertion;
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("does not send an already-cancelled request", async () => {
    const request = fakeFetch(googleResponse());
    await expect(translateText(input, { fetch: request, signal: AbortSignal.abort() }))
      .rejects.toThrow("Translation cancelled.");
    expect(request).not.toHaveBeenCalled();
  });

  it("aborts a stalled request at the timeout", async () => {
    vi.useFakeTimers();
    const request = pendingFetch();
    const assertion = expect(translateText(input, { fetch: request })).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await assertion;
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timeout after success", async () => {
    vi.useFakeTimers();
    await translateText(input, { fetch: fakeFetch(googleResponse()) });
    expect(vi.getTimerCount()).toBe(0);
  });
});
