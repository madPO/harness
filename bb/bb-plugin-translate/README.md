# BB Translate

Translate selected text beside BB's **Add to chat** action in agent dialogs and the sidebar.
Preview outgoing draft translations in BB's native composer before applying them.
Reading defaults to **Detect language → Russian**.
Outgoing translation defaults to **Detect language → English**.
The plugin remembers both language pairs independently across reopening and BB restarts.

## Install

Requires BB 0.51.0 or later and Plugin SDK 0.6.216 or later.
From the repository root:

```sh
cd bb/bb-plugin-translate
npm install --ignore-scripts
npm run typecheck
npm test
npm run build
cd ../..
bb plugin install ./bb/bb-plugin-translate
```

After source changes, rebuild and run `bb plugin reload translate`.
Installation and reload require access to a running BB server.

## Translate selected text

1. Select text in an agent dialog or sidebar.
2. Click **Translate** beside **Add to chat**.
3. Read the translation in the nearby popup.
4. Choose source and target languages as needed.
5. Use the popup's translation action to submit changed language choices.

## Translate an outgoing draft

1. Write a draft in BB's composer.
2. Open **Translate draft**.
3. Choose the outgoing source and target languages.
4. Translate and review the preview.
5. Click **Apply translation** to replace the draft text.
6. Review the applied draft, then use BB's normal **Send** action manually.
7. Use **Undo translation** before editing or sending to restore the original text.

The plugin never sends a message or replaces BB's composer.
Apply checks the latest draft text and all mention metadata before replacing anything.
Edits during translation or after preview make the preview stale; translate the current draft again.
Undo only restores an unchanged applied draft and becomes unavailable after later edits or successful manual send.
Apply and Undo preserve the latest attachments, including attachment changes made while reviewing a preview.
Mention text and metadata stay intact; mention ranges adjust to the translated text.
The plugin translates only prose between mentions, retaining whitespace around each translated span.
Mention text and placeholder tokens are never sent for outgoing translation.

## Language preferences

The plugin stores only reading and outgoing language preferences in BB plugin settings.
Preferences are shared by clients connected to the same BB installation.
You can also configure languages under **Settings → Installed plugins → Translate**.
The source supports automatic detection; the target requires a specific supported language.

## Privacy and limits

Selection translation sends the exact selected text and language codes to Google over HTTPS.
Outgoing translation sends only non-mention prose spans, in sequence, with the outgoing language codes.
Only explicit translation actions send text; selecting text or writing a draft alone does not.
Do not translate confidential text unless you accept sending that text to Google.
Google's service policies apply.

This plugin uses the unofficial keyless Google Translate `gtx` endpoint:
`https://translate.googleapis.com/translate_a/single`.
No account or API key is required.
This is not the supported Google Cloud Translation API.
Google may throttle, block, or change the endpoint without notice.
There are no automatic retries, caches, or fallback providers.

Selections and complete outgoing drafts must fit within 5,000 UTF-16 code units.
Translation requires non-whitespace prose; outgoing mention-only drafts have nothing to translate.
Selection whitespace and Unicode are submitted unchanged.
Outgoing translation preserves whitespace surrounding prose spans and exact mention substrings.
Each request times out after 15 seconds.
The plugin allows four concurrent translations per loaded backend instance.
Closing or replacing a request cancels work when the caller's cancellation reaches the backend.
Reloading or disabling the plugin also cancels backend requests.
The plugin does not log or persist selected text, draft text, or translations.
Upstream services and host infrastructure may have their own retention policies.

## Compatibility and verification

The selection-toolbar integration uses a small, isolated DOM adapter for BB 0.51.0.
The SDK's message-selection surface does not cover sidebar text.
The adapter is version-sensitive and may require updates after BB UI changes.
The plugin adds its own action without replacing **Add to chat**.
Outgoing translation uses the native BB composer SDK, not DOM textarea edits or a replacement composer.

Live BB verification has not been performed.
The current environment cannot connect to the running BB server (`connect EACCES`).
Installation and runtime verification remain blocked in that environment.
Offline builds and browser fixture tests do not prove compatibility with a live BB window.

## Development

```sh
npm run typecheck
npm test
npm run build
```

Tests replace network calls and never need Google credentials.
React and host-shim dependencies remain development dependencies to avoid bundling duplicate host runtimes.
The bundled `skills/translate/SKILL.md` describes usage and operating limits.
The plugin adds no translation CLI command or agent tool.
