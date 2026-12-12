import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useComposer, useRpc, type ComposerDraft, type PluginAppBuilder, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { DEFAULT_OUTGOING_PREFERENCES, LANGUAGES, type Preferences } from "./languages";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { draftTranslationProblem, planDraftTranslation, rebuildTranslatedDraft, sameDraft } from "./composer-draft";

const POPUP_ID = "translate-draft-preview";
type Undo = { original: ComposerDraft; applied: ComposerDraft };
type Session = {
  undo: Undo | null;
  epoch: number;
  listeners: Set<() => void>;
};
type PreferencesQueue = { pending: Promise<unknown> };
type Preview = { original: ComposerDraft; translated: ComposerDraft };

function identity(composer: PluginComposerApi): string {
  return JSON.stringify([composer.key, composer.scope]);
}

function setUndo(session: Session, undo: Undo | null) {
  if (session.undo === undo) return;
  session.undo = undo;
  for (const listener of session.listeners) listener();
}

function canTranslate(composer: PluginComposerApi): boolean {
  return !composer.isSubmitting && draftTranslationProblem(composer.draft) === null;
}

function DraftPreview({ session, preferences }: { session: Session; preferences: PreferencesQueue }) {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const openingIdentity = useRef(identity(composer)).current;
  const request = useRef<ComposerDraft>(composer.draft);
  const alive = useRef(false);
  const generation = useRef(0);
  const preferenceGeneration = useRef(0);
  const changed = useRef(false);
  const [original, setOriginal] = useState(request.current);
  const [languages, setLanguages] = useState<Preferences>(DEFAULT_OUTGOING_PREFERENCES);
  const [preferencesState, setPreferencesState] = useState<"loading" | "ready" | "failed">("loading");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "failed">("idle");
  const [state, setState] = useState<"idle" | "loading" | "ready" | "failed" | "changed">("idle");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [applyError, setApplyError] = useState(false);
  const live = () => alive.current && identity(composer) === openingIdentity;

  const markChanged = () => {
    changed.current = true;
    generation.current++;
    setPreview(null);
    setState("changed");
  };

  const translate = async (pair: Preferences, refresh = false) => {
    if (!live() || composer.isSubmitting) return;
    if (refresh) {
      request.current = composer.draft;
      changed.current = false;
      setOriginal(request.current);
    }
    const snapshot = request.current;
    if (changed.current || !sameDraft(composer.draft, snapshot)) {
      markChanged();
      return;
    }
    const ticket = ++generation.current;
    const epoch = session.epoch;
    setPreview(null);
    setApplyError(false);
    if (draftTranslationProblem(snapshot)) {
      setState("idle");
      return;
    }
    setState("loading");
    const current = () => live() && generation.current === ticket && session.epoch === epoch;
    try {
      const plan = planDraftTranslation(snapshot);
      const translations: string[] = [];
      for (const text of plan.requests) {
        if (!current()) return;
        if (!sameDraft(composer.draft, snapshot)) {
          markChanged();
          return;
        }
        const result = await rpc.call("translate", { text, ...pair });
        if (!current()) return;
        translations.push(result.translation);
      }
      if (!current()) return;
      if (!sameDraft(composer.draft, snapshot)) {
        markChanged();
        return;
      }
      setPreview({ original: snapshot, translated: rebuildTranslatedDraft(plan, translations) });
      setState("ready");
    } catch {
      if (current()) {
        if (!sameDraft(composer.draft, snapshot)) markChanged();
        else setState("failed");
      }
    }
  };

  const loadPreferences = async () => {
    const ticket = ++preferenceGeneration.current;
    setPreferencesState("loading");
    try {
      await preferences.pending;
      if (!live() || ticket !== preferenceGeneration.current) return;
      const pair = await rpc.call("getOutgoingPreferences", null);
      if (!live() || ticket !== preferenceGeneration.current) return;
      setLanguages(pair);
      setPreferencesState("ready");
      await translate(pair);
    } catch {
      if (live() && ticket === preferenceGeneration.current) setPreferencesState("failed");
    }
  };

  const savePreferences = (pair: Preferences) => {
    const ticket = ++preferenceGeneration.current;
    setSaveState("saving");
    const pending = preferences.pending.then(() => rpc.call("setOutgoingPreferences", pair));
    // Keep the queue alive after failures, including across popup unmounts.
    preferences.pending = pending.catch(() => undefined);
    void pending.then(() => {
      if (live() && ticket === preferenceGeneration.current) setSaveState("idle");
    }, () => {
      if (live() && ticket === preferenceGeneration.current) setSaveState("failed");
    });
  };

  useEffect(() => {
    alive.current = true;
    void loadPreferences();
    const unsubscribe = composer.onSubmitted(() => {
      session.epoch++;
      setUndo(session, null);
      generation.current++;
      preferenceGeneration.current++;
      alive.current = false;
      setPreview(null);
      setState("changed");
      composer.experimental_closePopup();
    });
    return () => {
      alive.current = false;
      generation.current++;
      preferenceGeneration.current++;
      unsubscribe();
    };
  }, [composer, session]);

  useLayoutEffect(() => {
    if (!sameDraft(composer.draft, request.current)) markChanged();
  }, [composer.draft]);

  const close = () => {
    alive.current = false;
    generation.current++;
    preferenceGeneration.current++;
    composer.experimental_closePopup();
  };

  const apply = () => {
    if (!preview || state !== "ready" || !live() || changed.current || composer.isSubmitting) return;
    let applied = false;
    try {
      composer.replace((latest) => {
        if (!live() || composer.isSubmitting || !sameDraft(latest, preview.original)) return latest;
        applied = true;
        return preview.translated;
      });
    } catch {
      setApplyError(true);
      return;
    }
    if (!applied) {
      markChanged();
      return;
    }
    setUndo(session, { original: preview.original, applied: preview.translated });
    close();
    composer.focus();
  };

  const changeLanguages = (pair: Preferences) => {
    setLanguages(pair);
    savePreferences(pair);
    void translate(pair);
  };
  const problem = draftTranslationProblem(original);
  const draftChanged = state === "changed";
  const applicable = state === "ready" && preview !== null && !composer.isSubmitting && !changed.current
    && sameDraft(composer.draft, preview.original);

  return (
    <div data-bb-plugin="translate" className="bb-translate-composer-preview bg-popover text-popover-foreground">
      <header className="bb-translate-header">
        <h2 className="text-sm font-semibold">Translate draft</h2>
        <Button type="button" variant="ghost" size="icon" aria-label="Close draft translation" onClick={close}>
          <Icon name="X" aria-hidden="true" className="size-4" />
        </Button>
      </header>
      <div className="bb-translate-languages">
        <label className="text-xs font-medium">Source
          <select aria-label="Draft source language" className="bb-translate-select border border-input rounded-md bg-background text-foreground"
            value={languages.sourceLanguage} disabled={preferencesState !== "ready"}
            onChange={(event) => changeLanguages({ ...languages, sourceLanguage: event.target.value })}>
            <option value="auto">Detect language</option>
            {LANGUAGES.map((language) => <option key={language.code} value={language.code}>{language.label}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium">Target
          <select aria-label="Draft target language" className="bb-translate-select border border-input rounded-md bg-background text-foreground"
            value={languages.targetLanguage} disabled={preferencesState !== "ready"}
            onChange={(event) => changeLanguages({ ...languages, targetLanguage: event.target.value })}>
            {LANGUAGES.map((language) => <option key={language.code} value={language.code}>{language.label}</option>)}
          </select>
        </label>
      </div>
      {preferencesState === "loading" && <p role="status" className="text-xs text-muted-foreground">Loading outgoing languages…</p>}
      {preferencesState === "failed" && <div role="alert" className="bb-translate-message text-sm">
        <p>Couldn't load outgoing languages. Retry to translate your draft.</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void loadPreferences()}>Retry languages</Button>
      </div>}
      {saveState === "saving" && <p role="status" className="text-xs text-muted-foreground">Saving outgoing languages…</p>}
      {saveState === "failed" && <div role="alert" className="bb-translate-message text-sm">
        <p>Couldn't save outgoing languages. Retry to remember your choices.</p>
        <Button type="button" variant="outline" size="sm" onClick={() => savePreferences(languages)}>Retry save</Button>
      </div>}
      {draftChanged && <div role="status" className="bb-translate-message text-sm">
        <p>Your draft changed. Translate the current draft before applying.</p>
        <Button type="button" variant="outline" size="sm" disabled={preferencesState !== "ready" || composer.isSubmitting}
          onClick={() => void translate(languages, true)}>Translate current draft</Button>
      </div>}
      <section aria-label="Translated draft" className="bb-translate-section border-t border-border" aria-busy={state === "loading"}>
        <h3 className="text-xs font-medium text-muted-foreground">Translation</h3>
        {problem && !draftChanged && <p role="status" className="text-sm">{problem}</p>}
        {state === "loading" && <p role="status" className="text-sm text-muted-foreground">Translating…</p>}
        {state === "failed" && <div role="alert" className="bb-translate-message text-sm">
          <p>Couldn't translate your draft. Google may be unavailable or limiting requests. Try again shortly.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void translate(languages)}>Retry translation</Button>
        </div>}
        {preview && <p className="bb-translate-text text-sm" dir="auto" tabIndex={0}>{preview.translated.text}</p>}
      </section>
      {applyError && <p role="alert" className="text-sm">Couldn't apply the translation. Try again while this composer is available.</p>}
      <div className="bb-translate-actions">
        <Button type="button" size="sm" disabled={!applicable} onClick={apply}>Apply translation</Button>
        <Button type="button" size="sm" variant="ghost" onClick={close}>Cancel</Button>
      </div>
    </div>
  );
}

export function registerComposerTranslation(app: PluginAppBuilder): void {
  const sessions = new WeakMap<PluginComposerApi, Session>();
  const preferences: PreferencesQueue = { pending: Promise.resolve() };
  const getSession = (composer: PluginComposerApi) => {
    let session = sessions.get(composer);
    if (!session) {
      session = { undo: null, epoch: 0, listeners: new Set() };
      sessions.set(composer, session);
    }
    return session;
  };

  function TranslateAction() {
    const composer = useComposer();
    return <Button data-bb-plugin="translate" type="button" variant="ghost" size="icon" className="bb-translate-composer-action"
      aria-label="Translate draft" disabled={!canTranslate(composer)}
      onClick={() => composer.experimental_openPopup(POPUP_ID)}>
      <Icon name="translate/translate" aria-hidden="true" className="size-4" />
    </Button>;
  }

  function UndoBanner() {
    const composer = useComposer();
    const session = getSession(composer);
    const key = identity(composer);
    const undo = useSyncExternalStore((listener) => {
      session.listeners.add(listener);
      return () => { session.listeners.delete(listener); };
    }, () => session.undo, () => null);
    const [error, setError] = useState(false);
    useEffect(() => {
      const unsubscribe = composer.onSubmitted(() => {
        session.epoch++;
        setUndo(session, null);
      });
      return () => {
        unsubscribe();
        session.epoch++;
        setUndo(session, null);
      };
    }, [composer, session, key]);
    useLayoutEffect(() => {
      if (session.undo && !sameDraft(composer.draft, session.undo.applied)) setUndo(session, null);
    }, [composer.draft, session]);
    if (!undo || !sameDraft(composer.draft, undo.applied)) return null;
    return <div data-bb-plugin="translate" className="bb-translate-undo text-sm">
      <span role="status">Translation applied</span>
      <Button type="button" variant="ghost" size="sm" disabled={composer.isSubmitting} onClick={() => {
        if (composer.isSubmitting || identity(composer) !== key || session.undo !== undo) return;
        let restored = false;
        try {
          composer.replace((latest) => {
            if (composer.isSubmitting || identity(composer) !== key || session.undo !== undo || !sameDraft(latest, undo.applied)) return latest;
            restored = true;
            return { text: undo.original.text, mentions: undo.original.mentions };
          });
        } catch {
          setError(true);
          return;
        }
        setUndo(session, null);
        if (restored) composer.focus();
      }}>Undo translation</Button>
      {error && <p role="alert">Couldn't undo the translation. Try again while this composer is available.</p>}
    </div>;
  }

  function PreviewPopup() {
    const composer = useComposer();
    return <DraftPreview key={identity(composer)} session={getSession(composer)} preferences={preferences} />;
  }

  app.composer.customize({
    id: "draft-translation",
    actions: [{ id: "translate-draft", component: TranslateAction }],
    plusMenu: [{
      id: "translate-draft", label: "Translate draft", icon: "translate/translate",
      description: "Preview a translation before applying it to your draft",
      disabled: (composer) => !canTranslate(composer),
      run: ({ composer }) => { if (canTranslate(composer)) composer.experimental_openPopup(POPUP_ID); },
    }],
    banners: [{ id: "undo-translation", chrome: "bare", component: UndoBanner }],
    experimental_popups: [{ id: POPUP_ID, label: "Translate draft", component: PreviewPopup }],
  });
}
