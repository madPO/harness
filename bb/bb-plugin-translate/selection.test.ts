// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSelectionStore, mountSelectionAdapter, positionPopup, readSelectedText } from "./selection";

const anchor = { left: 80, top: 100, right: 180, bottom: 120 };
const disposers: Array<() => void> = [];
const renderAction = () => () => {};

function select(element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  Object.defineProperty(range, "getBoundingClientRect", { value: () => anchor });
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
}

async function flushMutations() {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  document.body.innerHTML = "";
  document.getSelection()?.removeAllRanges();
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

describe("selection extraction", () => {
  it.each(["article", "aside"])("keeps exact selected text in %s", (tag) => {
    const surface = document.createElement(tag);
    surface.textContent = "  Hello\nworld!  ";
    document.body.append(surface);
    select(surface);
    const extracted = readSelectedText(document);
    expect(extracted).toMatchObject({ text: "  Hello\nworld!  ", anchor });
    expect(extracted?.range.toString()).toBe("  Hello\nworld!  ");
  });

  it("ignores empty, whitespace, editable, and plugin-owned selections", () => {
    expect(readSelectedText(document)).toBeNull();
    for (const markup of ['<p> \n </p>', '<div contenteditable="true">Secret draft</div>', '<div data-bb-plugin="translate">Translation</div>']) {
      document.body.innerHTML = markup;
      select(document.body.firstElementChild!);
      expect(readSelectedText(document)).toBeNull();
    }
  });
});

describe("BB selection toolbar adapter", () => {
  it.each(["article", "aside"])("adds Translate beside Add to chat in %s without replacing its action", async (tag) => {
    document.body.innerHTML = `<${tag}>Selected text</${tag}><div role="group" aria-label="Selection actions"><div class="flex"><button class="native-button">Add to chat</button></div></div>`;
    select(document.querySelector(tag)!);
    const original = document.querySelector("button")!;
    const addToChat = vi.fn();
    original.addEventListener("click", addToChat);
    const store = createSelectionStore();
    const controller = new AbortController();
    disposers.push(mountSelectionAdapter(document, store, controller.signal, renderAction));
    await flushMutations();
    const action = document.querySelector<HTMLButtonElement>('[data-bb-translate-action="native"]')!;
    expect(action.className).toBe(original.className);
    expect(document.querySelector('[data-bb-translate-action="fallback"]')).toBeNull();
    original.click();
    expect(addToChat).toHaveBeenCalledOnce();
    action.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    document.getSelection()?.removeAllRanges();
    action.click();
    expect(store.getSnapshot()?.text).toBe("Selected text");
    expect(document.querySelector("button")).toBe(original);
    controller.abort();
    expect(store.getSnapshot()).toBeNull();
    expect(document.querySelector('[data-bb-translate-action]')).toBeNull();
    expect(original.isConnected).toBe(true);
  });

  it("does not duplicate actions after DOM changes and removes the fallback when the native toolbar appears", async () => {
    document.body.innerHTML = '<aside>Sidebar title</aside>';
    select(document.querySelector("aside")!);
    const controller = new AbortController();
    disposers.push(mountSelectionAdapter(document, createSelectionStore(), controller.signal, renderAction));
    expect(document.querySelectorAll('[data-bb-translate-action="fallback"]')).toHaveLength(1);
    const toolbar = document.createElement("div");
    toolbar.setAttribute("role", "group");
    toolbar.setAttribute("aria-label", "Selection actions");
    toolbar.innerHTML = '<div class="flex"><button>Add to chat</button></div>';
    document.body.append(toolbar);
    await flushMutations();
    toolbar.append(document.createElement("span"));
    await flushMutations();
    expect(document.querySelectorAll('[data-bb-translate-action="native"]')).toHaveLength(1);
    expect(document.querySelector('[data-bb-translate-action="fallback"]')).toBeNull();
    controller.abort();
    document.dispatchEvent(new Event("selectionchange"));
    document.body.append(document.createElement("div"));
    await flushMutations();
    expect(document.querySelector('[data-bb-translate-action]')).toBeNull();
  });

  it.each(["pointerup", "pointercancel"])("defers the fallback throughout a pointer drag until %s", async (completion) => {
    document.body.innerHTML = '<aside>Real pointer selection</aside><button>Outside control</button>';
    const surface = document.querySelector("aside")!;
    const store = createSelectionStore();
    const controller = new AbortController();
    disposers.push(mountSelectionAdapter(document, store, controller.signal, renderAction));
    const start = new MouseEvent("pointerdown", { bubbles: true, button: 0 });
    Object.defineProperty(start, "pointerId", { value: 7 });
    surface.dispatchEvent(start);
    select(surface);
    await flushMutations();
    expect(document.querySelector('[data-bb-translate-action="fallback"]')).toBeNull();
    document.dispatchEvent(new Event("selectionchange"));
    window.dispatchEvent(new Event("resize"));
    await flushMutations();
    expect(document.querySelector('[data-bb-translate-action="fallback"]')).toBeNull();
    const finish = new MouseEvent(completion, { bubbles: true, button: 0 });
    Object.defineProperty(finish, "pointerId", { value: 7 });
    surface.dispatchEvent(finish);
    await flushMutations();
    const action = document.querySelector<HTMLButtonElement>('[data-bb-translate-action="fallback"]');
    expect(action).not.toBeNull();
    action!.click();
    expect(store.getSnapshot()?.text).toBe("Real pointer selection");
    controller.abort();
    surface.dispatchEvent(start);
    surface.dispatchEvent(finish);
    await flushMutations();
    expect(document.querySelector('[data-bb-translate-action]')).toBeNull();
  });

  it("opens the fallback only on explicit activation and removes it when selection clears", async () => {
    document.body.innerHTML = '<aside>  Sidebar title  </aside>';
    select(document.querySelector("aside")!);
    const store = createSelectionStore();
    const controller = new AbortController();
    disposers.push(mountSelectionAdapter(document, store, controller.signal, renderAction));
    expect(store.getSnapshot()).toBeNull();
    document.querySelector<HTMLButtonElement>('[data-bb-translate-action="fallback"]')!.click();
    expect(store.getSnapshot()?.text).toBe("  Sidebar title  ");
    await flushMutations();
    expect(document.querySelector('[data-bb-translate-action="fallback"]')).toBeNull();
    document.getSelection()?.removeAllRanges();
    store.close();
    await flushMutations();
    expect(document.querySelector('[data-bb-translate-action]')).toBeNull();
  });
});

describe("popup placement", () => {
  it("prefers the selection's right side", () => {
    expect(positionPopup(anchor, 420, 400, 1200, 900)).toEqual({ left: 188, top: 100 });
  });

  it("clamps to narrow and short viewports", () => {
    expect(positionPopup({ left: 350, right: 380, top: 650, bottom: 680 }, 374, 680, 390, 700)).toEqual({ left: 8, top: 8 });
  });
});
