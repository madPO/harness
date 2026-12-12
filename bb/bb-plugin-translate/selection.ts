export type SelectionAnchor = { left: number; top: number; right: number; bottom: number };
export type SelectedText = { text: string; anchor: SelectionAnchor; range: Range };
export type TranslationRequest = SelectedText & { id: number; returnFocus: HTMLElement | null };
export interface SelectionStore {
  getSnapshot(): TranslationRequest | null;
  subscribe(listener: () => void): () => void;
  open(selection: SelectedText, returnFocus: HTMLElement | null): void;
  close(): void;
}

/** Each plugin setup owns one store; selected text never enters persistent storage. */
export function createSelectionStore(): SelectionStore {
  let current: TranslationRequest | null = null;
  let nextId = 0;
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach((listener) => listener());
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    open(selection: SelectedText, returnFocus: HTMLElement | null) {
      current = { ...selection, range: selection.range.cloneRange(), id: ++nextId, returnFocus };
      publish();
    },
    close() {
      if (current === null) return;
      current = null;
      publish();
    },
  };
}

/** Prefer beside the selection, then below/above it; always keep the panel onscreen. */
export function positionPopup(anchor: SelectionAnchor, width: number, height: number, viewportWidth: number, viewportHeight: number) {
  const margin = 8;
  let left = anchor.right + margin;
  let top = anchor.top;
  if (left + width > viewportWidth - margin) {
    if (anchor.left - width - margin >= margin) left = anchor.left - width - margin;
    else {
      left = anchor.left;
      top = anchor.bottom + margin;
      if (top + height > viewportHeight - margin) top = anchor.top - height - margin;
    }
  }
  return {
    left: Math.max(margin, Math.min(left, viewportWidth - width - margin)),
    top: Math.max(margin, Math.min(top, viewportHeight - height - margin)),
  };
}

const OWN_ROOT = '[data-bb-plugin="translate"]';
const NATIVE_TOOLBAR = '[role="group"][aria-label="Selection actions"]';

function isExcluded(node: Node | null): boolean {
  const element = node?.nodeType === 1 ? node as Element : node?.parentElement;
  if (!element) return true;
  if (element.closest(`${OWN_ROOT}, input, textarea, select, [role="textbox"]`)) return true;
  const editable = element.closest('[contenteditable]');
  return editable !== null && editable.getAttribute('contenteditable') !== 'false';
}

export function readSelectedText(document: Document): SelectedText | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const text = selection.toString();
  if (!text.trim() || isExcluded(selection.anchorNode) || isExcluded(selection.focusNode)) return null;
  const range = selection.getRangeAt(0);
  if (isExcluded(range.commonAncestorContainer)) return null;
  // Cross-element selections must not include an editor or plugin-owned content.
  const ancestor = range.commonAncestorContainer;
  if (ancestor.nodeType === 1) {
    for (const element of (ancestor as Element).querySelectorAll(`${OWN_ROOT}, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]`)) {
      if (range.intersectsNode(element)) return null;
    }
  }
  const rect = range.getBoundingClientRect();
  return { text, range, anchor: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } };
}

/** Private BB DOM adapter. Keep version-sensitive toolbar knowledge isolated here. */
export function mountSelectionAdapter(
  document: Document,
  store: SelectionStore,
  signal: AbortSignal,
  renderAction: (button: HTMLButtonElement) => () => void,
) {
  const window = document.defaultView;
  if (!window || signal.aborted) return () => {};
  const owned = new Map<Element, { root: HTMLElement; button: HTMLButtonElement; dispose: () => void }>();
  let fallback: HTMLButtonElement | null = null;
  let disposeFallback: (() => void) | null = null;
  let disposed = false;
  let queued = false;
  let selectionPointer: number | null = null;

  const attachAction = (button: HTMLButtonElement) => {
    let captured: SelectedText | null = null;
    const preserve = (event: Event) => {
      captured = readSelectedText(document);
      // Match the native toolbar's mouse-selection preservation, without copying handlers.
      event.preventDefault();
    };
    button.addEventListener('pointerdown', preserve);
    button.addEventListener('mousedown', preserve);
    button.addEventListener('click', () => {
      const selection = captured ?? readSelectedText(document);
      captured = null;
      if (selection) {
        const active = document.activeElement;
        store.open(selection, active instanceof window.HTMLElement && active !== document.body && !button.contains(active) ? active : button);
      }
    });
    // Do not retain selection text when the pointer leaves without activating.
    button.addEventListener('pointercancel', () => { captured = null; });
    button.addEventListener('pointerleave', () => { captured = null; });
    button.addEventListener('blur', () => { captured = null; });
    return renderAction(button);
  };
  const removeFallback = () => {
    disposeFallback?.();
    disposeFallback = null;
    fallback?.remove();
    fallback = null;
  };
  const update = () => {
    queued = false;
    if (disposed) return;
    for (const [group, entry] of owned) {
      if (!group.isConnected || !group.contains(entry.root)) {
        entry.dispose();
        entry.root.remove();
        owned.delete(group);
      }
    }
    const selection = readSelectedText(document);
    let hasNative = false;
    for (const group of document.querySelectorAll(NATIVE_TOOLBAR)) {
      const original = Array.from(group.querySelectorAll('button')).find((button) =>
        button.getAttribute('aria-label') === 'Add to chat' || button.textContent?.trim() === 'Add to chat');
      if (!original) continue;
      hasNative = true;
      let entry = owned.get(group);
      if (!entry) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = original.className;
        button.textContent = 'Translate';
        button.setAttribute('aria-label', 'Translate selected text');
        button.setAttribute('aria-haspopup', 'dialog');
        button.setAttribute('data-bb-translate-action', 'native');
        let sibling: Element = original;
        while (sibling.parentElement && sibling.parentElement !== group) sibling = sibling.parentElement;
        const root = document.createElement('div');
        root.dataset.bbPlugin = 'translate';
        root.className = sibling === original ? 'flex items-center' : sibling.className;
        root.append(button);
        sibling.after(root);
        const dispose = attachAction(button);
        entry = { root, button, dispose };
        owned.set(group, entry);
      }
      entry.button.disabled = selection === null;
    }
    if (selectionPointer !== null || !selection || hasNative || store.getSnapshot()) {
      removeFallback();
      return;
    }
    if (!fallback) {
      fallback = document.createElement('button');
      fallback.type = 'button';
      fallback.dataset.bbPlugin = 'translate';
      fallback.dataset.bbTranslateAction = 'fallback';
      fallback.className = 'bb-translate-selection-action';
      fallback.textContent = 'Translate';
      fallback.setAttribute('aria-label', 'Translate selected text');
      fallback.setAttribute('aria-haspopup', 'dialog');
      disposeFallback = attachAction(fallback);
      document.body.append(fallback);
    }
    const rect = fallback.getBoundingClientRect();
    const position = positionPopup(selection.anchor, rect.width || 96, rect.height || 36, window.innerWidth, window.innerHeight);
    fallback.style.left = `${position.left}px`;
    fallback.style.top = `${position.top}px`;
  };
  const schedule = () => {
    if (queued || disposed) return;
    queued = true;
    window.queueMicrotask(update);
  };
  const startPointerSelection = (event: PointerEvent) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    const target = event.target;
    if (!(target instanceof window.Node) || isExcluded(target)) return;
    const element = target.nodeType === 1 ? target as Element : target.parentElement;
    if (element?.closest(NATIVE_TOOLBAR)) return;
    selectionPointer = event.pointerId;
    // Floating DOM appearing under a held pointer can alter the browser's selection endpoint.
    removeFallback();
  };
  const finishPointerSelection = (event: PointerEvent) => {
    if (selectionPointer !== event.pointerId) return;
    selectionPointer = null;
    schedule();
  };
  const cancelPointerSelection = () => {
    selectionPointer = null;
    schedule();
  };
  const observer = new window.MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] });
  document.addEventListener('selectionchange', schedule);
  document.addEventListener('pointerdown', startPointerSelection, true);
  document.addEventListener('pointerup', finishPointerSelection, true);
  document.addEventListener('pointercancel', finishPointerSelection, true);
  window.addEventListener('blur', cancelPointerSelection);
  document.addEventListener('keyup', schedule);
  document.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
  const unsubscribe = store.subscribe(schedule);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    selectionPointer = null;
    observer.disconnect();
    document.removeEventListener('selectionchange', schedule);
    document.removeEventListener('pointerdown', startPointerSelection, true);
    document.removeEventListener('pointerup', finishPointerSelection, true);
    document.removeEventListener('pointercancel', finishPointerSelection, true);
    window.removeEventListener('blur', cancelPointerSelection);
    document.removeEventListener('keyup', schedule);
    document.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', schedule);
    signal.removeEventListener('abort', dispose);
    unsubscribe();
    removeFallback();
    for (const entry of owned.values()) {
      entry.dispose();
      entry.root.remove();
    }
    owned.clear();
    store.close();
  };
  signal.addEventListener('abort', dispose, { once: true });
  update();
  return dispose;
}
