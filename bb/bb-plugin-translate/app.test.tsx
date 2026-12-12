// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, mountPluginContentScripts, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { rpcContract } from "./server";
import type { Preferences } from "./languages";

type Translation = { translation: string; detectedLanguage: string | null };
type Handlers = {
  getPreferences?: () => Preferences | Promise<Preferences>;
  setPreferences?: (pair: Preferences) => Preferences | Promise<Preferences>;
  translate?: (input: Preferences & { text: string }) => Translation | Promise<Translation>;
};
const disposeScripts: Array<() => Promise<void>> = [];
const originalRangeRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");


function selectText(text = "Hello world") {
  const surface = document.querySelector("article")!;
  surface.textContent = text;
  const range = document.createRange();
  range.selectNodeContents(surface);
  Object.defineProperty(range, "getBoundingClientRect", {
    value: () => ({ left: 80, top: 100, right: 180, bottom: 120 }),
  });
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
}

async function openSelection(text = "Hello world") {
  selectText(text);
  await act(async () => { await Promise.resolve(); });
  fireEvent.click(screen.getByRole("button", { name: "Translate selected text" }));
}

async function setup(handlers: Handlers = {}) {
  document.body.innerHTML = '<article>Hello world</article><div role="group" aria-label="Selection actions"><div class="flex"><button>Add to chat</button></div></div><button>Outside control</button>';
  const app = await loadPluginApp(() => import("./app"));
  const scripts = await mountPluginContentScripts(app, { pluginId: "translate", generation: 1 });
  disposeScripts.push(() => scripts.lifecycle.dispose());
  const defaults: Preferences = { sourceLanguage: "auto", targetLanguage: "ru" };
  const getPreferences = vi.fn(handlers.getPreferences ?? (() => defaults));
  const setPreferences = vi.fn(handlers.setPreferences ?? ((pair: Preferences) => pair));
  const translate = vi.fn(handlers.translate ?? (() => ({ translation: "Привет, мир", detectedLanguage: "en" })));
  const slot = renderSlot<Record<string, never>, typeof rpcContract>(app.appOverlays[0]!, {}, {
    pluginId: "translate", rpc: {
      getPreferences, setPreferences, translate,
      getOutgoingPreferences: () => ({ sourceLanguage: "auto", targetLanguage: "en" }),
      setOutgoingPreferences: (pair) => pair,
    },
  });
  return { slot, getPreferences, setPreferences, translate };
}

beforeEach(() => {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ left: 80, top: 100, right: 180, bottom: 120 }),
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
    unobserve() {}
  });
});
afterEach(async () => {
  cleanup();
  for (const dispose of disposeScripts.splice(0)) await dispose();
  document.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  if (originalRangeRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", originalRangeRect);
  else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

describe("translation overlay", () => {
  it("translates only after activation, hides the original block, and copies with the BB clipboard", async () => {
    const { slot, translate } = await setup();
    selectText("  Hello\nworld  ");
    await act(async () => { await Promise.resolve(); });
    expect(translate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Translate selected text" }));
    await screen.findByText("Привет, мир");
    expect(translate).toHaveBeenCalledWith({ text: "  Hello\nworld  ", sourceLanguage: "auto", targetLanguage: "ru" });
    expect(screen.queryByRole("region", { name: "Original text" })).toBeNull();
    expect((screen.getByRole("combobox", { name: "Source language" }) as HTMLSelectElement).value).toBe("auto");
    expect((screen.getByRole("combobox", { name: "Target language" }) as HTMLSelectElement).value).toBe("ru");
    fireEvent.click(screen.getByRole("button", { name: "Copy translation" }));
    await screen.findByText("Translation copied.");
    expect(slot.inspection.experimental_clipboardWrites).toEqual([{ text: "Привет, мир" }]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close translation" }));
  });

  it("shows loading, handles translation failure, and retries the same selection", async () => {
    const pending = Promise.withResolvers<Translation>();
    const translate = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValue({ translation: "Recovered", detectedLanguage: "en" });
    await setup({ translate });
    await openSelection();
    await screen.findByText("Translating…");
    await act(async () => { pending.reject(new Error("Unavailable")); });
    await screen.findByRole("button", { name: "Retry translation" });
    fireEvent.click(screen.getByRole("button", { name: "Retry translation" }));
    await screen.findByText("Recovered");
    expect(translate).toHaveBeenCalledTimes(2);
    expect(translate.mock.calls[0]).toEqual(translate.mock.calls[1]);
  });

  it("reports preference load failure and retries saved languages before translating", async () => {
    const getPreferences = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({ sourceLanguage: "en", targetLanguage: "de" });
    const { translate } = await setup({ getPreferences });
    await openSelection();
    await screen.findByRole("button", { name: "Retry languages" });
    expect(translate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry languages" }));
    await screen.findByText("Привет, мир");
    expect(translate).toHaveBeenCalledWith({ text: "Hello world", sourceLanguage: "en", targetLanguage: "de" });
  });

  it("disables concurrent preference writes, preserves the complete pair, and ignores stale translations", async () => {
    const oldTranslation = Promise.withResolvers<Translation>();
    const newTranslation = Promise.withResolvers<Translation>();
    const saved = Promise.withResolvers<Preferences>();
    const translate = vi.fn().mockImplementationOnce(() => oldTranslation.promise).mockImplementationOnce(() => newTranslation.promise);
    const { setPreferences } = await setup({ translate, setPreferences: () => saved.promise });
    await openSelection();
    await screen.findByText("Translating…");
    const target = screen.getByRole("combobox", { name: "Target language" }) as HTMLSelectElement;
    fireEvent.change(target, { target: { value: "de" } });
    await waitFor(() => expect(setPreferences).toHaveBeenCalledWith({ sourceLanguage: "auto", targetLanguage: "de" }));
    expect(target.disabled).toBe(true);
    expect((screen.getByRole("combobox", { name: "Source language" }) as HTMLSelectElement).disabled).toBe(true);
    await act(async () => { newTranslation.resolve({ translation: "Current German result", detectedLanguage: "en" }); });
    await screen.findByText("Current German result");
    await act(async () => { oldTranslation.resolve({ translation: "Stale Russian result", detectedLanguage: "en" }); });
    expect(screen.queryByText("Stale Russian result")).toBeNull();
    await act(async () => { saved.resolve({ sourceLanguage: "auto", targetLanguage: "de" }); });
    await waitFor(() => expect(target.disabled).toBe(false));
    expect(setPreferences).toHaveBeenCalledTimes(1);
  });

  it("waits for a closing popup's save and restores languages on reopening", async () => {
    let persisted: Preferences = { sourceLanguage: "auto", targetLanguage: "ru" };
    const save = Promise.withResolvers<Preferences>();
    const { getPreferences, setPreferences } = await setup({
      getPreferences: () => persisted,
      setPreferences: async (pair) => { await save.promise; persisted = pair; return pair; },
    });
    await openSelection();
    await screen.findByText("Привет, мир");
    fireEvent.change(screen.getByRole("combobox", { name: "Target language" }), { target: { value: "fr" } });
    await waitFor(() => expect(setPreferences).toHaveBeenCalledOnce());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await openSelection("Next selection");
    await screen.findByText("Loading saved languages…");
    expect(getPreferences).toHaveBeenCalledTimes(1);
    await act(async () => { save.resolve({ sourceLanguage: "auto", targetLanguage: "fr" }); });
    await waitFor(() => expect((screen.getByRole("combobox", { name: "Target language" }) as HTMLSelectElement).value).toBe("fr"));
    expect(getPreferences).toHaveBeenCalledTimes(2);
  });

  it("offers retry when language persistence fails without losing the visible selection", async () => {
    const setPreferences = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockImplementation((pair: Preferences) => pair);
    await setup({ setPreferences });
    await openSelection();
    await screen.findByText("Привет, мир");
    fireEvent.change(screen.getByRole("combobox", { name: "Source language" }), { target: { value: "en" } });
    await screen.findByRole("button", { name: "Retry save" });
    expect((screen.getByRole("combobox", { name: "Source language" }) as HTMLSelectElement).value).toBe("en");
    fireEvent.click(screen.getByRole("button", { name: "Retry save" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry save" })).toBeNull());
    expect(setPreferences).toHaveBeenLastCalledWith({ sourceLanguage: "en", targetLanguage: "ru" });
  });

  it("discards results after dismissal or replacement and closes on outside clicks", async () => {
    const previous = Promise.withResolvers<Translation>();
    const translate = vi.fn().mockImplementationOnce(() => previous.promise).mockResolvedValue({ translation: "New selection result", detectedLanguage: "en" });
    await setup({ translate });
    await openSelection("Old selection");
    await screen.findByText("Translating…");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await openSelection("New selection");
    await screen.findByText("New selection result");
    await act(async () => { previous.resolve({ translation: "Closed popup result", detectedLanguage: "en" }); });
    expect(screen.queryByText("Closed popup result")).toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside control" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("rejects oversized selections before sending selected text to the backend", async () => {
    const { translate } = await setup();
    await openSelection("x".repeat(5001));
    await screen.findByText(/Select up to 5,000 characters/);
    expect(translate).not.toHaveBeenCalled();
  });
});
