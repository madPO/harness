import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { definePluginApp, experimental_copyToClipboard, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { DEFAULT_PREFERENCES, LANGUAGES, MAX_TEXT_LENGTH, type Preferences } from "./languages";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { createSelectionStore, mountSelectionAdapter, positionPopup, type SelectionStore, type TranslationRequest } from "./selection";
import { registerComposerTranslation } from "./composer";
import "./app.css";

type Translation = { translation: string; detectedLanguage: string | null };
type PreferenceCoordinator = { pending: Promise<unknown> };

function TranslationPopup({ request, store, preferences }: {
  request: TranslationRequest;
  store: SelectionStore;
  preferences: PreferenceCoordinator;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const panel = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const alive = useRef(true);
  const generation = useRef(0);
  const preferenceGeneration = useRef(0);
  const saving = useRef(false);
  const [languages, setLanguages] = useState<Preferences>(DEFAULT_PREFERENCES);
  const [preferencesState, setPreferencesState] = useState<"loading" | "ready" | "failed">("loading");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "failed">("idle");
  const [result, setResult] = useState<Translation | null>(null);
  const [translating, setTranslating] = useState(false);
  const [translationError, setTranslationError] = useState(false);
  const [clipboard, setClipboard] = useState<"idle" | "copied" | "failed">("idle");
  const tooLong = request.text.length > MAX_TEXT_LENGTH;
  const [position, setPosition] = useState(() => positionPopup(request.anchor, Math.min(420, window.innerWidth - 16), 440, window.innerWidth, window.innerHeight));

  const translate = async (pair: Preferences) => {
    const ticket = ++generation.current;
    setResult(null);
    setClipboard("idle");
    setTranslationError(false);
    if (tooLong) return;
    setTranslating(true);
    try {
      const next = await rpc.call("translate", { ...pair, text: request.text });
      if (alive.current && generation.current === ticket) setResult(next);
    } catch {
      if (alive.current && generation.current === ticket) setTranslationError(true);
    } finally {
      if (alive.current && generation.current === ticket) setTranslating(false);
    }
  };

  const loadPreferences = async () => {
    const ticket = ++preferenceGeneration.current;
    setPreferencesState("loading");
    try {
      // Reopening waits for the previous popup's save, even if that popup closed mid-write.
      await preferences.pending.catch(() => {});
      if (!alive.current || preferenceGeneration.current !== ticket) return;
      const pair = await rpc.call("getPreferences", null);
      if (!alive.current || preferenceGeneration.current !== ticket) return;
      setLanguages(pair);
      setPreferencesState("ready");
      void translate(pair);
    } catch {
      if (alive.current && preferenceGeneration.current === ticket) setPreferencesState("failed");
    }
  };

  const savePreferences = async (pair: Preferences) => {
    if (saving.current) return;
    saving.current = true;
    setSaveState("saving");
    const pending = preferences.pending.catch(() => {}).then(() => rpc.call("setPreferences", pair));
    preferences.pending = pending;
    try {
      await pending;
      if (alive.current) setSaveState("idle");
    } catch {
      if (alive.current) setSaveState("failed");
    } finally {
      saving.current = false;
    }
  };

  useEffect(() => {
    alive.current = true;
    void loadPreferences();
    return () => {
      alive.current = false;
      generation.current += 1;
      preferenceGeneration.current += 1;
    };
    // A keyed popup owns exactly one selected-text request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    const update = () => {
      if (!request.range.commonAncestorContainer.isConnected) {
        store.close();
        return;
      }
      const anchor = request.range.getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      setPosition(positionPopup(anchor, rect.width, rect.height, window.innerWidth, window.innerHeight));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    window.addEventListener("resize", update);
    document.addEventListener("scroll", update, true);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      document.removeEventListener("scroll", update, true);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [request.anchor, request.range, store]);

  useEffect(() => {
    closeButton.current?.focus({ preventScroll: true });
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target)) store.close();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        store.close();
      }
      if (event.key === "Tab" && panel.current) {
        const controls = panel.current.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), [tabindex="0"]');
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", keydown, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", keydown, true);
      // Do not steal focus from an outside control the user just clicked.
      if (panel.current?.contains(document.activeElement) || document.activeElement === document.body) {
        if (request.returnFocus?.isConnected) request.returnFocus.focus({ preventScroll: true });
      }
    };
  }, [request.returnFocus, store]);

  const changeLanguages = (pair: Preferences) => {
    if (saving.current) return;
    setLanguages(pair);
    void savePreferences(pair);
    void translate(pair);
  };
  const detected = result?.detectedLanguage;
  const detectedLabel = LANGUAGES.find((language) => language.code === detected)?.label ?? detected;

  return (
    <div data-bb-plugin="translate" className="bb-translate-popup rounded-lg border border-border bg-popover text-popover-foreground shadow-xl"
      ref={panel} role="dialog" aria-modal="false" aria-labelledby={`bb-translate-title-${request.id}`}
      style={{ left: position.left, top: position.top }}>
      <header className="bb-translate-header">
        <h2 id={`bb-translate-title-${request.id}`} className="text-sm font-semibold">Translate</h2>
        <Button ref={closeButton} variant="ghost" size="icon" aria-label="Close translation" onClick={() => store.close()}>
          <Icon name="X" aria-hidden="true" className="size-4" />
        </Button>
      </header>
      <div className="bb-translate-languages">
        <label className="text-xs font-medium">
          Source
          <select aria-label="Source language" value={languages.sourceLanguage}
            disabled={preferencesState !== "ready" || saveState === "saving"}
            className="bb-translate-select border border-input rounded-md bg-background text-foreground"
            onChange={(event) => changeLanguages({ ...languages, sourceLanguage: event.target.value })}>
            <option value="auto">Detect language</option>
            {LANGUAGES.filter((language) => language.code !== "auto").map((language) => <option key={language.code} value={language.code}>{language.label}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium">
          Target
          <select aria-label="Target language" value={languages.targetLanguage}
            disabled={preferencesState !== "ready" || saveState === "saving"}
            className="bb-translate-select border border-input rounded-md bg-background text-foreground"
            onChange={(event) => changeLanguages({ ...languages, targetLanguage: event.target.value })}>
            {LANGUAGES.filter((language) => language.code !== "auto").map((language) => <option key={language.code} value={language.code}>{language.label}</option>)}
          </select>
        </label>
      </div>
      {preferencesState === "loading" && <p role="status" className="text-xs text-muted-foreground">Loading saved languages…</p>}
      {preferencesState === "failed" && (
        <div role="alert" className="bb-translate-message text-xs">
          <p>Couldn't load saved languages. Retry, or translate with automatic detection into Russian.</p>
          <div className="bb-translate-actions">
            <Button size="sm" variant="outline" onClick={() => void loadPreferences()}>Retry languages</Button>
            <Button size="sm" disabled={translating || tooLong} onClick={() => void translate(DEFAULT_PREFERENCES)}>Translate with defaults</Button>
          </div>
        </div>
      )}
      {saveState === "saving" && <p role="status" className="text-xs text-muted-foreground">Saving languages…</p>}
      {saveState === "failed" && (
        <div role="alert" className="bb-translate-message text-xs">
          <p>Couldn't save languages. This selection uses your choices, but reopening may restore earlier languages.</p>
          <Button size="sm" variant="outline" onClick={() => void savePreferences(languages)}>Retry save</Button>
        </div>
      )}
      <div className="bb-translate-sections">
        <section aria-label="Translated text" className="bb-translate-section border-t border-border" aria-busy={translating}>
          <div className="bb-translate-section-heading">
            <h3 className="text-xs font-medium text-muted-foreground">Translation</h3>
            {result && <Button variant="ghost" size="sm" aria-label="Copy translation" onClick={async () => {
              const ticket = generation.current;
              const copied = await experimental_copyToClipboard({ text: result.translation });
              if (alive.current && generation.current === ticket) setClipboard(copied ? "copied" : "failed");
            }}><Icon name="Copy" aria-hidden="true" className="size-4" />Copy</Button>}
          </div>
          {tooLong && <p role="alert" className="text-sm">Select up to {MAX_TEXT_LENGTH.toLocaleString()} characters. Your selection has {request.text.length.toLocaleString()}.</p>}
          {translating && <p role="status" className="text-sm text-muted-foreground">Translating…</p>}
          {translationError && (
            <div role="alert" className="bb-translate-message text-sm">
              <p>Couldn't translate this selection. Google may be unavailable or limiting requests. Try again shortly.</p>
              <Button variant="outline" size="sm" onClick={() => void translate(languages)}>Retry translation</Button>
            </div>
          )}
          {result && <p className="bb-translate-text text-sm" dir="auto" tabIndex={0}>{result.translation}</p>}
          {detectedLabel && languages.sourceLanguage === "auto" && <p className="text-xs text-muted-foreground">Detected: {detectedLabel}</p>}
          {clipboard === "copied" && <p role="status" className="text-xs text-muted-foreground">Translation copied.</p>}
          {clipboard === "failed" && <p role="alert" className="text-xs">Couldn't copy. Select the translation and copy it manually, or try Copy again.</p>}
        </section>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  registerComposerTranslation(app);
  const store = createSelectionStore();
  const preferences: PreferenceCoordinator = { pending: Promise.resolve() };
  function TranslationOverlay() {
    const request = useSyncExternalStore(store.subscribe, store.getSnapshot, () => null);
    return request ? <TranslationPopup key={request.id} request={request} store={store} preferences={preferences} /> : null;
  }
  app.slots.experimental_appOverlay({ id: "translation-popup", component: TranslationOverlay });
  app.contentScripts.register({
    id: "selection-translation",
    mount: ({ signal }) => mountSelectionAdapter(document, store, signal, (button) => {
      const root = createRoot(button);
      root.render(<><Icon name="translate/translate" aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />Translate</>);
      return () => root.unmount();
    }),
  });
});
