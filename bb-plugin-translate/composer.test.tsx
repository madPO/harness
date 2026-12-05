// @vitest-environment jsdom
import { useLayoutEffect, useState } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComposer, type ComposerAttachment, type ComposerDraftSnapshot, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot, type PluginRpcTestHandlers, type RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import type { rpcContract } from "./server";
import type { Preferences } from "./languages";

type Translation = { translation: string; detectedLanguage: string | null };
async function setup(
  handlers: Partial<PluginRpcTestHandlers<typeof rpcContract>> = {},
  initial: RenderSlotOptions<typeof rpcContract>["composer"] = { text: "Привет, мир" },
) {
  const app = await loadPluginApp(() => import("./app"));
  const registration = app.composerCustomizations[0]!;
  const Action = registration.actions![0]!.component;
  const Banner = registration.banners![0]!.component;
  const Popup = registration.experimental_popups![0]!.component;
  let handle!: PluginComposerApi;
  // The SDK harness does not mount host-managed popups. Emulate only that boundary.
  function ComposerHostFixture() {
    const composer = useComposer();
    const [open, setOpen] = useState(false);
    handle = composer;
    const scope = JSON.stringify(composer.scope);
    useLayoutEffect(() => {
      setOpen(false);
      const openPopup = composer.experimental_openPopup;
      const closePopup = composer.experimental_closePopup;
      composer.experimental_openPopup = (id) => {
        if (id !== registration.experimental_popups![0]!.id) return false;
        setOpen(true);
        return true;
      };
      composer.experimental_closePopup = () => { setOpen(false); return true; };
      return () => {
        composer.experimental_openPopup = openPopup;
        composer.experimental_closePopup = closePopup;
      };
    }, [composer, composer.key, scope]);
    return <><Action /><Banner />{open && <Popup />}
      <button type="button" onClick={() => void composer.submit()}>Native send fixture</button>
    </>;
  }
  const getPreferences = vi.fn(handlers.getPreferences ?? (() => ({ sourceLanguage: "auto", targetLanguage: "ru" })));
  const setPreferences = vi.fn(handlers.setPreferences ?? ((pair: Preferences) => pair));
  const getOutgoingPreferences = vi.fn(handlers.getOutgoingPreferences ?? (() => ({ sourceLanguage: "auto", targetLanguage: "en" })));
  const setOutgoingPreferences = vi.fn(handlers.setOutgoingPreferences ?? ((pair: Preferences) => pair));
  const translate = vi.fn(handlers.translate ?? (() => ({ translation: "Hello, world", detectedLanguage: "ru" })));
  const slot = renderSlot<Record<string, never>, typeof rpcContract>({ component: ComposerHostFixture }, {}, {
    composer: initial,
    rpc: { getPreferences, setPreferences, getOutgoingPreferences, setOutgoingPreferences, translate },
  });
  return { slot, registration, getPreferences, setPreferences, getOutgoingPreferences, setOutgoingPreferences, translate, getComposer: () => handle };
}

function open() {
  fireEvent.click(screen.getByRole("button", { name: /^Translate draft$/ }));
}

async function ready() {
  await waitFor(() => expect((screen.getByRole("button", { name: "Apply translation" }) as HTMLButtonElement).disabled).toBe(false));
}

async function editDraft(composer: PluginComposerApi, update: (draft: ComposerDraftSnapshot) => ComposerDraftSnapshot) {
  await act(async () => { composer.replace(update); });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("native composer translation", () => {
  it("translates only after explicit opening and loaded outgoing preferences, never sending automatically", async () => {
    const languages = Promise.withResolvers<Preferences>();
    const test = await setup({ getOutgoingPreferences: () => languages.promise });
    expect(test.translate).not.toHaveBeenCalled();
    open();
    expect(test.translate).not.toHaveBeenCalled();
    await act(async () => languages.resolve({ sourceLanguage: "auto", targetLanguage: "en" }));
    await ready();
    expect(screen.queryByRole("region", { name: "Original draft" })).toBeNull();
    expect(test.translate).toHaveBeenCalledExactlyOnceWith({ text: "Привет, мир", sourceLanguage: "auto", targetLanguage: "en" });
    expect(test.getPreferences).not.toHaveBeenCalled();
    expect(test.setPreferences).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Draft target language") as HTMLSelectElement).value).toBe("en");
    expect(test.slot.inspection.composer.text).toBe("Привет, мир");
    expect(test.slot.inspection.composer.submits).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    expect(test.slot.inspection.composer.text).toBe("Hello, world");
    expect(screen.queryByRole("button", { name: "Apply translation" })).toBeNull();
    expect(test.slot.inspection.composer.submits).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Undo translation" }));
    expect(test.slot.inspection.composer.draft).toEqual({ text: "Привет, мир", mentions: [], attachments: [] });
    expect(test.slot.inspection.composer.submits).toEqual([]);
    expect(test.slot.inspection.composer.focusCount).toBeGreaterThan(0);
  });

  it("offers the same native popup through the plus menu", async () => {
    const test = await setup();
    const item = test.registration.plusMenu![0]!;
    expect(typeof item.disabled === "function" ? item.disabled(test.getComposer()) : item.disabled).toBe(false);
    await act(async () => { await item.run({ composer: test.getComposer() } as Parameters<typeof item.run>[0]); });
    await ready();
    expect(test.slot.inspection.composer.submits).toEqual([]);
  });

  it("uses remembered outgoing source and target without reading or writing selection preferences", async () => {
    const test = await setup({ getOutgoingPreferences: () => ({ sourceLanguage: "ru", targetLanguage: "de" }) });
    open();
    await ready();
    expect(test.translate).toHaveBeenLastCalledWith({ text: "Привет, мир", sourceLanguage: "ru", targetLanguage: "de" });
    fireEvent.change(screen.getByLabelText("Draft source language"), { target: { value: "uk" } });
    await ready();
    expect(test.setOutgoingPreferences).toHaveBeenCalledWith({ sourceLanguage: "uk", targetLanguage: "de" });
    expect(test.translate).toHaveBeenLastCalledWith({ text: "Привет, мир", sourceLanguage: "uk", targetLanguage: "de" });
    expect(test.getPreferences).not.toHaveBeenCalled();
    expect(test.setPreferences).not.toHaveBeenCalled();
    expect(Array.from((screen.getByLabelText("Draft target language") as HTMLSelectElement).options).some((option) => option.value === "auto")).toBe(false);
  });

  it("translates prose spans sequentially and applies exact mentions with new Unicode offsets", async () => {
    const first = Promise.withResolvers<Translation>();
    const second = Promise.withResolvers<Translation>();
    const original = {
      text: "  Привет 🐈 @pill\nмир  ",
      mentions: [{ kind: "plugin" as const, label: "@pill", pluginId: "another", provider: "items", id: "kept", icon: "File", from: 12, to: 17 }],
    };
    const test = await setup({ translate: (input) => input.text === "Привет 🐈" ? first.promise : second.promise }, original);
    open();
    await waitFor(() => expect(test.translate).toHaveBeenCalledTimes(1));
    expect(test.translate.mock.calls[0]![0].text).toBe("Привет 🐈");
    await act(async () => first.resolve({ translation: "Hello 🌍🌍", detectedLanguage: "ru" }));
    await waitFor(() => expect(test.translate).toHaveBeenCalledTimes(2));
    expect(test.translate.mock.calls[1]![0].text).toBe("мир");
    await act(async () => second.resolve({ translation: "world", detectedLanguage: "ru" }));
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    expect(test.slot.inspection.composer.draft.text).toBe("  Hello 🌍🌍 @pill\nworld  ");
    expect(test.slot.inspection.composer.draft.mentions).toEqual([{ ...original.mentions[0]!, from: 13, to: 18 }]);
    fireEvent.click(screen.getByRole("button", { name: "Undo translation" }));
    expect(test.slot.inspection.composer.draft).toEqual({ ...original, attachments: [] });
  });

  it("preserves attachments and their latest modifications through Apply and Undo", async () => {
    const old: ComposerAttachment = { type: "localFile", path: "old.txt", name: "old.txt", sourceProjectId: "other-project", sizeBytes: 9 };
    const latest: ComposerAttachment = { type: "localImage", path: "/tmp/image.png", name: "image.png", hostId: "machine", mimeType: "image/png", sizeBytes: 20 };
    const test = await setup({}, { text: "Привет, мир", attachments: [old] });
    open();
    await ready();
    await editDraft(test.getComposer(), (draft) => ({ ...draft, attachments: [old, latest] }));
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    expect(test.slot.inspection.composer.draft.attachments).toEqual([old, latest]);
    await editDraft(test.getComposer(), (draft) => ({ ...draft, attachments: [latest] }));
    fireEvent.click(screen.getByRole("button", { name: "Undo translation" }));
    expect(test.slot.inspection.composer.text).toBe("Привет, мир");
    expect(test.slot.inspection.composer.draft.attachments).toEqual([latest]);
  });

  it("rejects stale text results and requires an explicit refresh", async () => {
    const first = Promise.withResolvers<Translation>();
    let calls = 0;
    const test = await setup({ translate: () => ++calls === 1 ? first.promise : { translation: "New translation", detectedLanguage: null } });
    open();
    await waitFor(() => expect(test.translate).toHaveBeenCalledTimes(1));
    await test.slot.behavior.setComposerText("New draft");
    await act(async () => first.resolve({ translation: "Old translation", detectedLanguage: null }));
    expect(screen.getByText("Your draft changed. Translate the current draft before applying.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Apply translation" }) as HTMLButtonElement).disabled).toBe(true);
    expect(test.translate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Translate current draft" }));
    await ready();
    expect(test.translate).toHaveBeenLastCalledWith({ text: "New draft", sourceLanguage: "auto", targetLanguage: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    expect(test.slot.inspection.composer.text).toBe("New translation");
    fireEvent.click(screen.getByRole("button", { name: "Undo translation" }));
    expect(test.slot.inspection.composer.text).toBe("New draft");
  });

  it("invalidates a pending preview when mention metadata changes without text edits", async () => {
    const pending = Promise.withResolvers<Translation>();
    const test = await setup({ translate: () => pending.promise }, {
      text: "Привет @pill", mentions: [{ kind: "thread", label: "@pill", threadId: "old", projectId: "p1", from: 7, to: 12 }],
    });
    open();
    await waitFor(() => expect(test.translate).toHaveBeenCalledTimes(1));
    await editDraft(test.getComposer(), (draft) => ({ ...draft, mentions: [{ ...draft.mentions[0]!, threadId: "new" } as typeof draft.mentions[number]] }));
    await act(async () => pending.resolve({ translation: "Hello", detectedLanguage: null }));
    expect((screen.getByRole("button", { name: "Apply translation" }) as HTMLButtonElement).disabled).toBe(true);
    expect(test.slot.inspection.composer.text).toBe("Привет @pill");
    expect(test.slot.inspection.composer.draft.mentions[0]).toMatchObject({ threadId: "new" });
  });

  it.each(["text", "mention"] as const)("atomically rejects a %s edit immediately before Apply", async (kind) => {
    const test = await setup({}, {
      text: "Привет @pill", mentions: [{ kind: "plugin", label: "@pill", pluginId: "other", provider: "items", id: "original", icon: "File", from: 7, to: 12 }],
    });
    open();
    await ready();
    const composer = test.getComposer();
    const replace = composer.replace;
    vi.spyOn(composer, "replace").mockImplementationOnce((next) => {
      replace((draft) => kind === "text" ? { ...draft, text: draft.text + "!" } : {
        ...draft, mentions: [{ ...draft.mentions[0]!, id: "changed", icon: null } as typeof draft.mentions[number]],
      });
      replace(next);
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    expect(test.slot.inspection.composer.text).toBe(kind === "text" ? "Привет @pill!" : "Привет @pill");
    expect(screen.queryByRole("button", { name: "Undo translation" })).toBeNull();
    expect(screen.getByText("Your draft changed. Translate the current draft before applying.")).toBeTruthy();
  });

  it.each(["text", "mention"] as const)("atomically rejects a %s edit immediately before Undo", async (kind) => {
    const test = await setup({}, {
      text: "Привет @pill", mentions: [{ kind: "thread", label: "@pill", threadId: "original", from: 7, to: 12 }],
    });
    open();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    const applied = test.slot.inspection.composer.draft;
    const composer = test.getComposer();
    const replace = composer.replace;
    vi.spyOn(composer, "replace").mockImplementationOnce((next) => {
      replace((draft) => kind === "text" ? { ...draft, text: draft.text + "!" } : {
        ...draft, mentions: [{ ...draft.mentions[0]!, threadId: "changed" } as typeof draft.mentions[number]],
      });
      replace(next);
    });
    fireEvent.click(screen.getByRole("button", { name: "Undo translation" }));
    expect(test.slot.inspection.composer.text).toBe(applied.text + (kind === "text" ? "!" : ""));
    if (kind === "mention") expect(test.slot.inspection.composer.draft.mentions[0]).toMatchObject({ threadId: "changed" });
    expect(screen.queryByRole("button", { name: "Undo translation" })).toBeNull();
  });

  it("removes Undo after later edits, even if the user later restores the applied text", async () => {
    const test = await setup();
    open();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    await test.slot.behavior.setComposerText("Later edit");
    await test.slot.behavior.setComposerText("Hello, world");
    expect(screen.queryByRole("button", { name: "Undo translation" })).toBeNull();
  });

  it("does not resurrect Undo after successful manual send or a composer scope switch", async () => {
    const test = await setup();
    open();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    fireEvent.click(screen.getByRole("button", { name: "Native send fixture" }));
    await waitFor(() => expect(test.slot.inspection.composer.text).toBe(""));
    await test.slot.behavior.setComposerText("Hello, world");
    expect(screen.queryByRole("button", { name: "Undo translation" })).toBeNull();
    expect(test.slot.inspection.composer.submits).toEqual([{}]);
    open();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    await test.slot.behavior.setComposerScope({ kind: "thread", threadId: "another-thread", projectId: "project-test", environmentId: null });
    expect(screen.queryByRole("button", { name: "Undo translation" })).toBeNull();
  });

  it.each(["close", "scope", "send"] as const)("stops pending segmented work after popup %s", async (event) => {
    const first = Promise.withResolvers<Translation>();
    const test = await setup({ translate: () => first.promise }, {
      text: "Первый @pill второй", mentions: [{ kind: "project", label: "@pill", projectId: "project-1", from: 7, to: 12 }],
    });
    open();
    await waitFor(() => expect(test.translate).toHaveBeenCalledTimes(1));
    if (event === "close") fireEvent.click(screen.getByRole("button", { name: "Close draft translation" }));
    if (event === "scope") await test.slot.behavior.setComposerScope({ kind: "thread", threadId: "other", projectId: "p", environmentId: null });
    if (event === "send") fireEvent.click(screen.getByRole("button", { name: "Native send fixture" }));
    await act(async () => first.resolve({ translation: "First", detectedLanguage: null }));
    expect(test.translate).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Apply translation" })).toBeNull();
  });

  it("ignores an old preference read after closing and reopening", async () => {
    const old = Promise.withResolvers<Preferences>();
    let reads = 0;
    const test = await setup({
      getOutgoingPreferences: () => ++reads === 1 ? old.promise : { sourceLanguage: "auto", targetLanguage: "fr" },
    });
    open();
    await waitFor(() => expect(test.getOutgoingPreferences).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Close draft translation" }));
    open();
    await ready();
    await act(async () => old.resolve({ sourceLanguage: "ru", targetLanguage: "de" }));
    expect(test.translate).toHaveBeenCalledTimes(1);
    expect(test.translate).toHaveBeenLastCalledWith({ text: "Привет, мир", sourceLanguage: "auto", targetLanguage: "fr" });
    expect((screen.getByLabelText("Draft target language") as HTMLSelectElement).value).toBe("fr");
  });

  it("does not translate automatically when the draft changes while preferences load", async () => {
    const saved = Promise.withResolvers<Preferences>();
    const test = await setup({ getOutgoingPreferences: () => saved.promise });
    open();
    await waitFor(() => expect(test.getOutgoingPreferences).toHaveBeenCalledTimes(1));
    await test.slot.behavior.setComposerText("Changed before preferences");
    await act(async () => saved.resolve({ sourceLanguage: "auto", targetLanguage: "en" }));
    expect(test.translate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Translate current draft" }));
    await ready();
    expect(test.translate).toHaveBeenCalledWith({ text: "Changed before preferences", sourceLanguage: "auto", targetLanguage: "en" });
  });

  it("discards closed-popup results after reopening with a newer request", async () => {
    const first = Promise.withResolvers<Translation>();
    let count = 0;
    const test = await setup({ translate: () => ++count === 1 ? first.promise : { translation: "Fresh translation", detectedLanguage: null } });
    open();
    await waitFor(() => expect(test.translate).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Close draft translation" }));
    open();
    await ready();
    await act(async () => first.resolve({ translation: "Stale translation", detectedLanguage: null }));
    expect(screen.queryByText("Stale translation")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Apply translation" }));
    expect(test.slot.inspection.composer.text).toBe("Fresh translation");
  });

  it("stops the replaced language request before scheduling another span", async () => {
    const old = Promise.withResolvers<Translation>();
    const test = await setup({ translate: (input) => input.targetLanguage === "en" ? old.promise : { translation: input.text + " FR", detectedLanguage: null } }, {
      text: "Первый @pill второй", mentions: [{ kind: "project", label: "@pill", projectId: "p", from: 7, to: 12 }],
    });
    open();
    await waitFor(() => expect(test.translate).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("Draft target language"), { target: { value: "fr" } });
    await ready();
    await act(async () => old.resolve({ translation: "Old", detectedLanguage: null }));
    expect(test.translate.mock.calls.filter(([input]) => input.targetLanguage === "en")).toHaveLength(1);
    expect(test.translate.mock.calls.filter(([input]) => input.targetLanguage === "fr").map(([input]) => input.text)).toEqual(["Первый", "второй"]);
  });

  it("serializes preference writes across closing and reopening before loading the final choice", async () => {
    const firstSave = Promise.withResolvers<Preferences>();
    let saved: Preferences = { sourceLanguage: "auto", targetLanguage: "en" };
    let saves = 0;
    const test = await setup({
      getOutgoingPreferences: () => saved,
      setOutgoingPreferences: async (pair) => {
        if (++saves === 1) await firstSave.promise;
        saved = pair;
        return pair;
      },
    });
    open();
    await ready();
    fireEvent.change(screen.getByLabelText("Draft target language"), { target: { value: "de" } });
    fireEvent.change(screen.getByLabelText("Draft target language"), { target: { value: "fr" } });
    await waitFor(() => expect(test.setOutgoingPreferences).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Close draft translation" }));
    open();
    expect(test.getOutgoingPreferences).toHaveBeenCalledTimes(1);
    await act(async () => firstSave.resolve({ sourceLanguage: "auto", targetLanguage: "de" }));
    await ready();
    expect(test.setOutgoingPreferences.mock.calls.map(([pair]) => pair.targetLanguage)).toEqual(["de", "fr"]);
    expect(test.getOutgoingPreferences).toHaveBeenCalledTimes(2);
    expect((screen.getByLabelText("Draft target language") as HTMLSelectElement).value).toBe("fr");
    expect(test.translate).toHaveBeenLastCalledWith({ text: "Привет, мир", sourceLanguage: "auto", targetLanguage: "fr" });
  });

  it("retries preference loads, preference saves, and translation errors without losing the draft", async () => {
    let reads = 0;
    let saves = 0;
    let calls = 0;
    const test = await setup({
      getOutgoingPreferences: () => { if (++reads === 1) throw new Error("offline"); return { sourceLanguage: "auto", targetLanguage: "en" }; },
      setOutgoingPreferences: (pair) => { if (++saves === 1) throw new Error("offline"); return pair; },
      translate: () => { if (++calls === 1) throw new Error("offline"); return { translation: "Hello", detectedLanguage: null }; },
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Retry languages" }));
    fireEvent.click(await screen.findByRole("button", { name: "Retry translation" }));
    await ready();
    fireEvent.change(screen.getByLabelText("Draft target language"), { target: { value: "de" } });
    fireEvent.click(await screen.findByRole("button", { name: "Retry save" }));
    await waitFor(() => expect(test.setOutgoingPreferences).toHaveBeenCalledTimes(2));
    expect(test.slot.inspection.composer.text).toBe("Привет, мир");
    expect(test.slot.inspection.composer.submits).toEqual([]);
  });

  it.each([
    { text: "" },
    { text: " \n\t " },
    { text: "@pill", mentions: [{ kind: "project" as const, label: "@pill", projectId: "p", from: 0, to: 5 }] },
    { text: "x".repeat(5001) },
    { text: "Hello", isSubmitting: true },
  ])("disables translation for nontranslatable or submitting drafts %#", async (draft) => {
    const test = await setup({}, draft);
    expect((screen.getByRole("button", { name: /^Translate draft$/ }) as HTMLButtonElement).disabled).toBe(true);
    const item = test.registration.plusMenu![0]!;
    expect(typeof item.disabled === "function" ? item.disabled(test.getComposer()) : item.disabled).toBe(true);
    expect(test.getOutgoingPreferences).not.toHaveBeenCalled();
    expect(test.translate).not.toHaveBeenCalled();
  });

  it.each(["", "x".repeat(5001)])("handles an empty or oversized current draft after explicit refresh %#", async (text) => {
    const test = await setup();
    open();
    await ready();
    await test.slot.behavior.setComposerText(text);
    fireEvent.click(screen.getByRole("button", { name: "Translate current draft" }));
    expect((screen.getByRole("button", { name: "Apply translation" }) as HTMLButtonElement).disabled).toBe(true);
    expect(test.translate).toHaveBeenCalledTimes(1);
    expect(screen.getByText(text ? /Translate up to 5,000 characters/ : "Add text outside mentions to translate your draft.")).toBeTruthy();
  });
});
