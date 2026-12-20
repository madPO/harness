# OMP usage

Show subscription usage for the owning OMP thread without leaving the composer.

## Use the popup

1. Open an existing OMP thread's normal composer.
2. Select **Show usage** beneath the text editor.
3. Read the 5h and 7d percentages, horizontal usage bars, and reset times when reported.
4. Select **Refresh** to collect again after the current request finishes.
5. Close the popup to cancel an outstanding collection.

The action doesn't require draft text and doesn't read or change the draft.
The action isn't available in New thread, queued-message composers, or message editors.
The plugin doesn't add a composer `+` menu item because this SDK can't conditionally hide menu rows.

The summary keeps each reported account and scope separate.
Unreported limits show **Not reported**, not zero.
Expand **Details** for other limits, timestamps, account scope, and coverage diagnostics.
Reset information is read-only; the popup doesn't spend reset credits.

Collection runs only when the popup opens or Refresh is selected.
The plugin doesn't poll, retry failed collection, or persist reports.

## Supported execution

The plugin resolves the thread's actual `providerId` and current `provider-acp` settings.
Custom providers must match `acp-<id>` exactly and use the `omp` dialect.
An `omp` override inherits the built-in OMP dialect unless configured otherwise.

The supported launcher has this explicit structure:

```text
nono run --profile madpo --allow-cwd -- omp acp
```

For collection, the plugin changes the OMP subcommand and silences nono's own output:

```text
nono run --profile madpo --allow-cwd --silent -- omp usage --json
```

The plugin adds `--silent` immediately before nono's `--` delimiter unless `--silent` or `-s` already exists.
This suppresses nono's diagnostics, which can otherwise contaminate JSON stdout.
It doesn't suppress OMP output, alter sandbox grants, or disable OMP extensions.
The saved ACP launcher configuration remains unchanged.

The nono profile belongs to nono, not OMP.
Changed nono profiles and absolute paths to `nono` and `omp` are supported.
The plugin preserves the configured executable, wrapper argument order, environment, and absolute working directory.
Without an explicit working directory, collection uses the owning thread environment's directory.

Supported wrapper options include profiles, explicit filesystem grants, network grants, credentials, and selected sandbox options.
Use separate option arguments, not `--option=value` syntax.
Unknown options, duplicate selectors, detached execution, and ambiguous command layouts are rejected.
Shell scripts, nested wrappers, direct OMP launchers, and relative custom working directories are unsupported.
Extra OMP arguments are unsupported because their meaning for `usage` isn't established.
An unsupported OMP launcher remains eligible, so the popup can explain the execution failure.

The plugin never removes nono, substitutes another launcher, or writes ACP configuration.
Collection targets the owning host, not an implicit server-local process.
The thread, project, environment, host readiness, and launcher are validated for each collection.

### Standalone environment contract

Collection inherits the plugin host worker's environment and overlays the configured ACP launcher's `env` values.
Configured ACP values take precedence.
This standalone execution intentionally omits BB project variables and provider-plugin environment contributions.
Collection doesn't reconstruct those values from redacted APIs or silently fall back to another environment.
Environment values and launcher details never appear in frontend responses or plugin logs.

### Process ownership and limits

The collector uses detached POSIX process groups and terminates the group on every completion path.
Cleanup includes descendants that outlive a normally exiting wrapper.
Timeout, cancellation, output overflow, and host disposal also terminate the group.
Collection doesn't terminate processes by repository directory.
Windows and other unsupported hosts fail before starting a command.

Collection is bounded to 20 seconds, 1 MiB stdout, and 64 KiB stderr.
The command executes without shell interpolation.
Stdout must contain exactly one complete UTF-8 JSON document.
Extension banners or other mixed output cause an explicit failure.
The plugin doesn't disable extension discovery or forward stderr to the frontend.

## Reading the results

Normalization follows the OMP v19.5.1 usage contract.
Reports preserve provider and account scope, units, unknown amounts, overage, reset labels, and millisecond reset timestamps.
Missing measurements remain unknown rather than becoming zero.
Different accounts remain separate even when they share a provider.
Provider capacity rows preserve separate meters within a window.
Policy diagnostics and banked-reset information appear as display notes when reported.
Arbitrary provider metadata and raw responses aren't forwarded.

**Collected** describes when this plugin received the command result.
**Generated** describes when OMP generated the document.
Each report's **Fetched** timestamp describes the upstream observation OMP returned.
Rerunning collection doesn't guarantee a fresh upstream measurement.
OMP may return cached reports or previous reports after transient failures.

Missing usage, disabled credentials, and policy rejections are coverage notices, not successful quota measurements.
A valid document can contain no reports.
A successful command doesn't prove complete account coverage because OMP can omit individual fetch failures.
The plugin doesn't invent those missing diagnostics.

OMP collection can refresh credentials, update caches, and record usage history.
The plugin therefore doesn't automatically retry collection.

Pinned upstream references:

- [Usage JSON command](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/coding-agent/src/cli/usage-cli.ts#L1815-L1900)
- [Usage types](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/usage.ts#L1-L203)
- [Usage caching](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/auth/usage.ts#L522-L616)

## Package checks

Run these commands from this package after all implementation edits finish:

```sh
npm run typecheck
npm test
npm run build
```

Tests use synthetic usage documents and local Node subprocesses, not live account collection.
The tests cover launcher rejection, normalization, authoritative host routing, cancellation, and process-group cleanup.
Frontend harness tests cover composer eligibility and popup lifecycle behavior.
A live BB popup check remains necessary for visual layout, host integration, and actual nono interoperability.
