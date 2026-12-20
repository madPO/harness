# OMP subscription usage: architecture decisions

## Status and scope

The composer popup replaces the previously selected thread side panel.

The user confirmed these interaction decisions:

- Show a usage button beneath the text editor, beside Translate.
- Open results in a composer popup, like Translate.
- Offer the action only on OMP threads.
- Collect when the popup opens and when the user presses Refresh.
- Do not poll periodically.

The user selected standalone execution with the environment limitation described below.

[The specification](./specs.md) describes the composer popup and the accepted environment limitation.

The user authorized implementation. Installation and account collection require separate authorization.

## Composer integration

### Decision: reuse the existing Translate integration pattern

Register a composer action and popup through `app.composer.customize` and `experimental_popups`.

Use the label **Show usage** for the action and **OMP usage** for the popup.

Do not register a composer `+` menu item.

The public SDK cannot hide those items by provider or distinguish sent-message editors through their thread scope.

The user chose omission to preserve OMP-only visibility and exclude message editors. Compact layouts without action rows have no usage action.

Do not register a thread side-panel tab, global overlay, or New thread action.

Do not inject DOM elements into the editor.

Evidence: [registerComposerTranslation](../../bb/bb-plugin-translate/composer.tsx), including `TranslateAction`, `PreviewPopup`, and the final composer registration.

### Decision: scope the action to the owning OMP thread

Use the composer’s thread identity, not the current route or BB’s default provider.

Resolve the thread’s actual configured provider. Custom provider IDs must map to their ACP entries and OMP dialect.

Hide the action outside existing OMP thread composers, including New thread and message-editing contexts.

Revalidate eligibility server-side before collection. Frontend visibility is not an execution guard.

An empty draft must not disable usage. Collection must not read, replace, submit, or lock draft content.

### Decision: keep collection explicitly user-triggered

Opening the popup initiates collection. Refresh initiates another collection after the current request settles.

Disable Refresh while collection runs. Do not refresh because the user types, the window gains focus, or realtime reconnects.

Cancel outstanding work when the popup closes or changes thread identity. Ignore late responses belonging to an earlier popup lifecycle.

Reopening the popup initiates another collection. Do not add a persistent plugin cache or polling service.

## Component responsibilities

### Frontend

The composer registration owns action visibility and popup activation.

The popup owns loading, results, Refresh, failure presentation, and cancellation.

Send only the thread ID to the server. Never accept executable details or environment values from frontend input.

Use a cancellable public SDK RPC call. Plain `useRpc().call` does not expose a cancellation parameter in the inspected declarations.

Use BB’s vendored controls, semantic theme tokens, and icon wrapper. Do not add another icon library.

Provide keyboard navigation, visible focus, accessible action labels, and text explanations for failures.

Show loading immediately. Preserve previous results during refresh, clearly labelled with their observation time.

### Server coordinator

Expose schema-validated availability and collection operations.

Availability reads metadata only. It must not launch OMP or fetch quotas.

Collection resolves the authoritative thread, environment, owning host, and current ACP launcher.

Read `provider-acp` settings through `bb.sdk.plugins.getSettings`. Select the entry matching the thread’s provider ID.

Keep launcher configuration and environment values out of frontend responses and logs.

Evidence: `PluginsArea.getSettings` and `PluginSettingsResponse.values` in the [public SDK declarations](../../bb/bb-plugin-thread-status/node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts).

Reuse the lookup boundary demonstrated by [Hand Review’s resolveEnvironment](../../bb/bb-plugin-hand-review/server.ts).

### Pure launcher transformation

Keep provider selection and supported argument transformation independent of I/O.

Support the supplied explicit nono launcher structure. Preserve the executable, wrapper arguments, and argument order.

For that launcher, replace the identified OMP `acp` subcommand with `usage --json`.

Add nono's output-only `--silent` option before its command delimiter unless `--silent` or `-s` already applies.

The resulting command is `nono run --profile madpo --allow-cwd --silent -- omp usage --json`.

nono v0.74.0 writes tracing diagnostics to stdout by default. Its silent mode disables tracing without changing sandbox permissions.

Keep strict JSON parsing. Do not recover a JSON-looking substring from mixed output.

Source: [nono tracing configuration](https://github.com/nolabs-ai/nono/blob/v0.74.0/crates/nono-cli/src/cli_bootstrap.rs#L153-L217).

The `madpo` profile belongs to nono. Do not reinterpret it as an OMP profile.

Reject ambiguous structures, shell scripts, and unsupported nested wrappers. Never guess a replacement command or bypass nono.

Preserve an explicit absolute launcher working directory. Otherwise, use the thread environment directory.

Reject relative custom working directories until their ACP resolution base is established.

Do not mutate the stored ACP configuration.

### Host collector

Run collection on the owning host, never implicitly on the BB server.

Execute the configured executable and argument array without shell interpolation.

Own the complete collection process tree. Cancel and clean up descendants on timeout, cancellation, output overflow, and disposal.

Do not stop processes by repository directory. That could terminate unrelated user work.

Proposed bounds are 20 seconds, 1 MiB stdout, and 64 KiB stderr.

Treat these bounds as architecture proposals, not measured requirements.

Parse stdout as one complete JSON document. Unexpected output is a failure; do not extract a JSON-looking substring.

Do not automatically retry collection. OMP can refresh credentials, update caches, and record usage history.

Evidence: [Hand Review’s host entry](../../bb/bb-plugin-hand-review/host.ts) demonstrates typed host execution and lifecycle cancellation. Its direct-child termination is insufficient for this wrapper process tree.

## Usage data and presentation

### Decision: normalize the version-grounded OMP JSON contract

The inspected OMP v19.5.1 source defines a single JSON document with:

- `generatedAt` and `reports`.
- `accountsWithoutUsage` and `disabledCredentials`.
- Provider capacity summaries.
- Optional organization-policy rejection rows.

Normalize display fields rather than forwarding arbitrary provider metadata.

Preserve provider and account scope, limit labels, units, reset timestamps, report timestamps, and relevant notes.

Do not merge accounts solely by provider name. Do not invent account identities when OMP omits them.

Missing amounts mean unknown, not zero. Preserve overage values even when a progress bar visually stops at 100%.

Display reported missing usage, disabled credentials, and policy rejections without presenting them as successful quota measurements.

Sources: [runUsageCommand](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/cli/usage-cli.ts#L1815-L1900) and [usage types](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/usage.ts#L1-L203).

### Decision: distinguish collection time from upstream freshness

Refresh reruns the command. It does not guarantee a fresh upstream measurement.

OMP can return cached reports or retain previous reports after transient failures.

Display each report’s `fetchedAt`. Do not describe the command’s `generatedAt` as proof of upstream freshness.

Exit zero does not establish complete account coverage. Individual fetch failures can be omitted from successful JSON output.

Do not claim every account succeeded or fabricate missing failure diagnostics.

Preserve normal extension discovery. Silently adding `--no-extensions` could remove custom usage providers.

If extensions contaminate stdout, report invalid output rather than silently changing the launcher’s behavior.

Source: [OMP usage caching](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/auth/usage.ts#L522-L616).

## Standalone execution-context boundary

### Finding

The inspected BB agent-start path resolves project variables and provider-plugin environment contributions.

Plugin host RPC resolves global machine contributions but omits those additional contributions.

Public environment APIs redact values. The plugin cannot reconstruct missing values through those APIs.

Thread-scoped terminals preserve project contributions but still omit provider-plugin contributions. They are not equivalent to ACP execution.

An independent host worker with copied launcher `env` therefore cannot guarantee the complete thread launch context.

Evidence from the installed BB distribution:

- `start-server.js`: `callPluginHostRpc`, `resolveHostEnvironment`, and the agent-start `resolvePluginProviderEnv` call.
- `start-server.js`: `createTerminalForTarget`.
- Public SDK: `machineEnvironmentListSchema` and `projectMachineEnvironmentListSchema` return redacted values.

### Decision: keep the plugin standalone with an explicit reduced guarantee

The user accepted host-worker inheritance and the configured ACP launcher environment.

Apply configured launcher environment values over host-worker inheritance. Never send environment values to the frontend.

Do not claim equivalence with the ACP thread's full environment.

Project variables and provider-plugin environment contributions remain unavailable. Missing contributions can change authentication or prevent collection.

Preserve the configured nono wrapper, owning host, and working directory. Do not retry outside the sandbox.

Full environment equivalence would require a BB-side capability outside this repository. That work is excluded.

## Proposed file ownership

All plugin implementation belongs in a new `bb/bb-plugin-omp-usage/` package.

- `package.json`, `tsconfig.json`, and `vitest.config.ts`: package, compatibility, and focused checks.
- `contract.ts`: frontend and host RPC schemas, display types, and typed failures.
- `launcher.ts`: pure provider selection and supported launcher transformation.
- `usage.ts`: OMP response validation and display normalization.
- `server.ts`: authoritative context resolution and host routing.
- `host.ts`: bounded subprocess execution and process-tree cleanup.
- `app.tsx`: composer registration and OMP-only availability.
- `components/UsagePopup.tsx` and `app.css`: popup state, results, Refresh, and accessible presentation.
- Package-local vendored UI components: only the controls used by this feature.
- Colocated tests: launcher, parser, server, process lifecycle, and popup coverage.
- `README.md`: supported launchers, operation, and OMP caching limitations.

No changes to Translate or Hand Review are required. Reuse their patterns, not their package-local modules.

No database, persistent usage cache, provider replacement, or credential store is needed.

## Verification contract

Run package-local type checking, focused tests, and the plugin build after implementation finishes.

Cover launcher preservation, changed nono profiles, distinct OMP launchers, explicit working directories, and unsupported argument structures.

Cover multiple accounts, unknown amounts, overage, millisecond reset timestamps, empty reports, partial results, and malformed output.

Prove process-tree cleanup after timeout, cancellation, output overflow, and plugin disposal.

Prove composer action visibility, empty-draft availability, popup opening, manual Refresh, and no polling.

Prove no usage action appears in New thread or message editors. No compact-menu entry is registered.

Prove closing or changing the owning thread prevents late responses from updating the popup.

Exercise the actual BB composer popup with the nono launcher. Harness tests cannot establish visual behavior or sandbox interoperability.

No verification commands or live account collection ran during this architecture work. Evidence is static inspection and version-pinned upstream source.
