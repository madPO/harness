Read translations beside selected text and preview outgoing draft translations before sending.

## What you get

- **Translate** beside **Add to chat** for selections in agent dialogs and the sidebar.
- A nearby popup showing the translation.
- **Translate draft** in BB's native composer, with a preview before **Apply translation**.
- **Undo translation** restores the original text while the applied draft remains unchanged.
- Manual sending through BB's normal **Send** action; the plugin never sends messages.
- Independent language preferences remembered across reopening and BB restarts.
- Reading defaults to automatic source detection and Russian.
- Outgoing translation defaults to automatic source detection and English.

## Draft safety

Write a draft, translate it, review the preview, and choose **Apply translation**.
Review the applied draft before sending manually.
Apply refuses stale previews when draft text or mention metadata changes.
Undo becomes unavailable after later edits or successful manual send.
Apply and Undo preserve the latest attachments.
Mention text and metadata stay intact, with ranges adjusted to the translated prose.
The plugin translates prose spans sequentially and preserves their surrounding whitespace.
Outgoing translation never sends mention text or placeholder tokens to Google.

## Privacy

Explicit selection translation sends the exact selected text to Google over HTTPS.
Outgoing translation sends only prose between mentions and the chosen language codes.
Selecting text or writing a draft alone does not send a request.
The plugin stores language preferences, not selected text, drafts, or translations.
Do not submit confidential content unless you accept sending that content to Google.

## Service limits

No API key or account is required.
The plugin uses Google's unofficial keyless Translate endpoint, not the Google Cloud Translation API.
Google may throttle, block, or change the service without notice.
Selections and complete drafts are limited to 5,000 UTF-16 code units.
Each translation request times out after 15 seconds.
There are no automatic retries, caches, or fallback providers.

## Compatibility

The selection-toolbar adapter targets BB 0.51.0 and depends on host UI structure.
BB updates may require adapter updates.
Outgoing translation uses the native composer SDK without replacing BB's composer.
Live BB verification has not been performed in the current environment.
