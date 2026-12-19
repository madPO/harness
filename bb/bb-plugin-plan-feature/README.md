# Feature Planning for BB

Turn a feature request into an agreed specification, repository investigation, architecture, and executable task plan.
Human approval gates keep decisions in the origin thread. Planning never starts implementation automatically.

## Requirements

- BB 0.52 or newer, with Plugin SDK 0.6.255 or newer.
- Node.js 22 or newer for local development.
- The BB `workflows` plugin enabled.
- A project thread with an execution environment, a usable project path, and an execution host.
- Native sandbox access to the bundled resources on that execution host.
- A configured BB model/provider for planning workers. Normal provider usage costs apply.

The plugin exposes `/plan-feature` only when the thread has an execution host and a nonblank environment path.
Server-placed and hostless threads cannot currently validate or run this workflow.
Installation does not grant filesystem access or repair provider bridge permissions.

## Install

Install from this repository's root after installing development dependencies:

```sh
cd bb/bb-plugin-plan-feature
npm install --include=dev
npm run build
bb plugin install .
bb plugin enable workflows
```

Alternatively, install the package from its Git subdirectory once the source is available remotely:

```sh
bb plugin install git:https://github.com/madPO/harness.git --subdirectory bb/bb-plugin-plan-feature
```

The npm package name is `bb-plugin-plan-feature`. After a version is published, install that version with:

```sh
bb plugin install npm:bb-plugin-plan-feature@0.1.0
```

These instructions do not claim that an npm release or marketplace listing exists.
Review the resolved source before accepting BB's installation prompt.
The plugin has no frontend, host entry, settings, HTTP routes, agent tools, or plugin CLI command.

## Reinstall or update

For a path installation, keep the same package directory registered:

1. Install dependencies after pulling source changes: `npm install --include=dev`.
2. Rebuild with `npm run build`.
3. Reload with `bb plugin reload plan-feature`.
4. Start a fresh supported thread when the existing session retains an older skill catalog.

For managed Git or npm installations, use `bb plugin outdated` and `bb plugin update plan-feature`.
Do not reinstall an already-installed managed source as an update.
If the plugin was removed, run the matching `bb plugin install` command again.

A previous standalone skill can mask the plugin skill.
After plugin installation succeeds, inspect and back up existing user or project `plan-feature` skills outside skill discovery.
Preserve customizations and unrelated skills. The plugin never removes those files automatically.

## Use

Request `/plan-feature` with the feature description in the origin/main BB project thread.
Explicitly request the complete describe → grill → architecture → tasks workflow.
Ordinary implementation requests and independent methodology requests do not start this workflow.

Each invocation launches one schema-backed, read-only worker using the origin model and provider.
The main thread presents the full draft, evidence, destination, and separate unresolved questions.
Answers and revisions produce a new invocation carrying the complete returned State.
Approvals bind the exact stage, revision, full content, destination, and actual user quote.
Only the main thread saves the exact approved specification in the origin project's `specs/` directory.
Other planning documents remain conversational unless saving is requested.
Revisions can rewind earlier stages and invalidate downstream artifacts and approvals.
Ready tasks complete planning only.

Worker restrictions are behavioral boundaries, not operating-system enforcement.
Workers cannot approve, save documents, contact the user, launch nested workers, or implement the plan under this protocol.

## Self-contained resources

The package includes ordinary files for the coordinator, workflow, four methodology snapshots, and specification template.
The coordinator reads the exact workflow relative to its actual injected skill directory on the execution host.
Every gate validates and runs the same complete inline JavaScript source with an absolute bundled skill root.
Missing resources block progress. No source-checkout, project named-workflow, or global skill fallback exists.
The workflow runtime retains its original API and legacy default root for compatibility.
The coordinator always supplies the absolute bundled root instead.

The snapshots come from this repository's `describe-feature`, `grill`, `make-architect`, and `decompose-task` skills.
Their method content and source attributions remain intact.
No install-time or build-time resource generation, symlinks, or sibling checkout is required.

## Development

```sh
npm install --include=dev
npm run typecheck
npm run build
npm test
```

The SDK import is type-only. There are no runtime dependencies.
Development dependencies provide SDK declarations, TypeScript, Vitest, and the SDK backend test harness's optional peers.
Builds use the installed BB CLI.
Build before running package tests; they require the backend bundle and metadata.
Build before packing an npm artifact so the declared backend bundle and metadata exist.
Publishing, release tags, and marketplace changes are separate, explicitly authorized actions.
