# Personal AI agent toolkit

Personal extensions, skills, and configuration for [Oh My Pi](https://github.com/can1357/oh-my-pi), BB plugins, a [nono](https://nono.sh/docs) sandbox profile, and a Herdr layout.

## Layout

| Path | Contents |
| --- | --- |
| `bb/` | BB plugins, including Translate, Hand Review, and Feature Planning, each with its own package and development commands. |
| `omp/extensions/` | English reviewer extension. |
| `omp/skills/` | Code review, CloudEvents, engineering reflection, EventStorming, functional thinking, Git commits, SBI specifications, project grilling, architecture design, task decomposition, and UI design skills. |
| `omp/commands/` | User-invoked engineering reflection commands. |
| `omp/agent/` | Specialist task agents, model/tool settings, skill routing, personality, LSP, and MCP configuration. |
| `nono/profiles/madpo.json` | Sandbox profile for Go, JavaScript, Rust, .NET, and browser tooling. |
| `herdr/` | Herdr Madpo layouts, Review Assistant, Git mods, key bindings, and upstream license. |

## Oh My Pi

Requires **Oh My Pi 18.11.2+**. Extensions run as TypeScript without a build. Run commands from this repository's root.

The baseline above does not establish `/deep-review` compatibility. Its minimum compatible OMP version and runtime behavior remain unverified.

### Configuration and installation

Review provider/model choices, then load the settings for one session:

```sh
omp --config ./omp/agent/config.yml
```

For persistent settings, merge the desired values from `omp/agent/config.yml`, `lsp.json`, and `mcp.json` into their counterparts in your active agent directory. Do not overwrite existing configuration blindly.

Link the always-loaded skill routing and personality, install the skills, task agents, and commands, and register the extension:

```sh
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.omp/agent}"
mkdir -p "$agent_dir/skills" "$agent_dir/agents" "$agent_dir/commands"
ln -s "$PWD/omp/agent/RULES.md" "$agent_dir/RULES.md"
ln -s "$PWD/omp/agent/PERSONALITY.md" "$agent_dir/PERSONALITY.md"
for skill in code-review cloudevents engineering-reflection event-storming functional-thinking git-commit describe-feature grill make-architect decompose-task ui-component-design; do
  ln -s "$PWD/omp/skills/$skill" "$agent_dir/skills/$skill"
done
for agent in "$PWD"/omp/agent/agents/*.md; do
  ln -s "$agent" "$agent_dir/agents/"
done
for command in "$PWD"/omp/commands/*.md; do
  ln -s "$command" "$agent_dir/commands/"
done
omp plugin link .
```

These links do not overwrite existing files. Merge existing rules, personality instructions, or agent definitions as needed. For named profiles or XDG layouts, set `agent_dir` to the active agent directory. Root plugin linking does **not** discover the nested skills, agents, or commands, so keep the explicit links.

Restart Oh My Pi after installation. The reflection commands are `/task-start`, `/daily-review`, `/weekly-review`, and `/experiment`. Resolve any command-name collisions before use.

### SBI specifications

Ask OMP to use `describe-feature` to turn a change description into an agreed Situation–Behavior–Impact specification.
The skill supports multiple use cases, scenarios, and impacts.
It resolves questions and requests approval before saving `./specs/<feature-name>/specs.md`.
It does not start project investigation, planning, or implementation.

The [skill instructions](omp/skills/describe-feature/SKILL.md) include a [bundled template](omp/skills/describe-feature/templates/spec-template.md).

### Project grilling

Ask OMP to use `grill` with a problem description, question, or optional reference to a specification.
The [skill](omp/skills/grill/SKILL.md) investigates relevant code before asking about consequential choices.
It presents viable alternatives and evidence-backed recommendations without deciding for the user.
It works independently of the feature workflow and keeps findings in the conversation.
It does not create or edit specifications, save findings, or automatically start planning or implementation.

### Implementation architecture

Ask OMP to use `make-architect` with the task you want to implement.
The [skill](omp/skills/make-architect/SKILL.md) proposes architecture grounded in existing project code and conventions.
It researches missing capabilities only when necessary and explains meaningful alternatives and tradeoffs.
It does not require a specification or grilling, implement code, or automatically decompose the design into tasks.
The plan stays in the conversation unless you request a saved document.

### Implementation planning

Ask OMP to use `decompose-task` with an architectural plan from your prompt, conversation, or referenced documents.
The [skill](omp/skills/decompose-task/SKILL.md) creates task contracts, dependencies, file ownership, and explicit parallel groups.
It preserves architectural decisions and identifies integration and verification work.
It does not start implementation or save a document unless requested.


### Upgrade an existing agent installation

The catalog now contains 29 roles. Existing installation loops only add links; they do not remove retired definitions.
Old installed definitions can remain discoverable even after their repository files disappear.

1. Set `agent_dir` to the active agent directory and run from this repository's root.
2. Inspect and back up existing installed definitions, including customized files.
3. Remove only retired symlinks whose targets exactly match this checkout:

   ```sh
   retired_agents='executor sisyphus-lite team-executor build-fixer code-simplifier
   explore-harness dependency-expert prometheus-strict-metis prometheus-strict-momus
   prometheus-strict-oracle quality-strategist scholastic reviewer review-integrator
   code-reviewer quality-reviewer style-reviewer api-reviewer security-reviewer
   performance-reviewer deep-reviewer'
   for name in $retired_agents; do
     installed="$agent_dir/agents/$name.md"
     expected="$PWD/omp/agent/agents/$name.md"
     if [ -L "$installed" ] && [ "$(readlink "$installed")" = "$expected" ]; then
       unlink "$installed"
     elif [ -e "$installed" ] || [ -L "$installed" ]; then
       printf 'Inspect manually; left unchanged: %s\n' "$installed"
     fi
   done
   ```

4. Reconcile other symlinks and regular files manually. Never delete customized or unrelated files based on names alone.
5. Replace obsolete active routes with the retained roles described below, then rerun the installation steps.
6. Reconcile and refresh the copied `/deep-review` command directory separately. Restart OMP to reload the installed catalog.

The cleanup handles dangling links from this checkout but leaves relative links and links to other checkouts unchanged.
No cleanup occurs automatically when this repository changes.


### Deep review

`/deep-review` is the primary and sole code-review orchestration, including ordinary review requests and re-reviews.
The code-review skill maps intent to this command and consumes its generated jobs, manifests, and protocols.
Git must be available on `PATH`.
The command runs Git through OMP's injected `api.exec`, using argument arrays.
Repository discovery starts from the active session's working directory. It never falls back to this toolkit's repository.

Install a self-contained copy, including in devcontainers:

1. Set `agent_dir` to the active agent directory, as shown above.
2. Inspect `$agent_dir/commands/deep-review` first. Reconcile any existing installation before copying.
3. Copy the entire command directory from this repository's root:

   ```sh
   mkdir -p "$agent_dir/commands"
   cp -R omp/agent/commands/deep-review "$agent_dir/commands/"
   ```

4. Install all nine `deep-review-*` task agents. The task-agent installation loop above includes those definitions.
5. Restart the OMP session.

The command needs no build or dependency installation. In a devcontainer, ensure both the copied command and task agents are accessible. Plugin linking alone does not install them.

| Usage | Behavior |
| --- | --- |
| `/deep-review pr <base-ref> [review focus]` | Review committed changes against a base reference. |
| `/deep-review uncommitted [review focus]` | Review staged, unstaged, and untracked changes. |
| `/deep-review commit <commit-ref> [review focus]` | Review a specific commit without checking it out. |
| `/deep-review mode` | Show the repository's persistent review mode. |
| `/deep-review mode auto` | Use classification and adaptive specialist coverage; this is the default. |
| `/deep-review mode quick` | Use one reduced-depth reviewer, plus security review when explicitly requested. |
| `/deep-review mode full` | Run all seven specialists, including security. |

Mode selection persists in `.omp/deep-review-settings.json` within the reviewed repository.
In `auto`, security runs only when explicitly requested.
In `quick`, security also runs only when explicitly requested.
Classifier recommendations do not authorize security review.
The selected mode governs orchestration and coordinator synthesis.
The coordinator reports Conventional Comments, actual coverage, and unresolved limitations.
Committed reviews inspect recorded revisions; uncommitted reviews disclose live working-tree and index limitations.
Workers inspect tests but never run them. Assign requested executable proof separately to `verifier`.

Ordinary requests require a supported runtime interface to invoke the command.
An existing generated plan takes precedence and needs no re-invocation.
If invocation or required agents are unavailable, the skill reports the exact command and missing prerequisites.
It does not invent a manual substitute review.
`pr` takes a Git base reference, not a PR number or URL.
Uncommitted review includes staged, unstaged, and untracked changes; staged-only review is not supported.


### Private engineering reflection

Configure the private `obsidian-vault` MCP connection described below. Keep credentials outside this repository.

The commands preview notes and request approval before writing by default. They do not create a vault or run on a schedule. If MCP is unavailable, provide access to an existing private vault.

### Task agents

The definitions in `omp/agent/agents/` must be installed in the active agent directory. Load or merge the relevant `modelRoles` from `omp/agent/config.yml`. Agent prompts and tool allowlists do not replace an operating-system sandbox.

The [routing policy](omp/agent/RULES.md) describes agent selection, implementation handoffs, and review workflows. The [personality](omp/agent/PERSONALITY.md) applies to the main agent, not task subagents.
The catalog retains 29 roles:

| Group | Roles |
| --- | --- |
| Execution and evidence | `coder`, `explore`, `researcher`, `debugger`, `designer`, `test-engineer`, `qa-tester`, `verifier` |
| Delivery and coordination | `writer`, `git-master`, `vision`, `team-orchestrator` |
| Planning and independent critique | `analyst`, `architect`, `planner`, `critic` |
| Optional domain specialists | `product-manager`, `product-analyst`, `information-architect`, `ux-researcher` |
| Deep-review triage and quick review | `deep-review-classifier`, `deep-review-quick` |
| Deep-review specialists | `deep-review-logic`, `deep-review-correctness`, `deep-review-tests`, `deep-review-design`, `deep-review-contracts`, `deep-review-architecture`, `deep-review-security` |

All nine deep-review identities remain because the command selects these distinct perspectives by name.
`coder` handles fixed-contract implementation, concurrent owned lanes, build repairs, and simplification.
The main agent retains architecture and integration ownership.
`researcher` handles evidence gathering and dependency comparisons.
Strict planning includes independent `critic` review followed by `planner` revision.
`planner` owns release-quality planning: risk ranking, release gates, minimum proof, and residual risks.
`critic` may challenge readiness; evidence roles run only when assigned.
Conceptual reasoning uses `critic` to challenge assumptions, not an automatic research-and-writing pipeline.
Domain specialists remain optional; select them for concrete product, information, or UX questions.


### English reviewer

A separate, tool-free model reviews your English alongside the coding task and displays feedback after the response. It provides a correction, up to three explanations in Russian, and a natural developer-style version. Correct English gets “Looks good.”; submissions without meaningful English prose get no panel.

| Command | Behavior |
| --- | --- |
| `/english` or `/english status` | Show mode and model. |
| `/english async` or `/english on` | Review in parallel (default). |
| `/english off` | Disable review and discard pending feedback. |
| `/english strict` | Display feedback before coding; the original request still proceeds unchanged. |
| `/english model <selector>` | Select a configured model or role alias. |

The default model is **`@smol`**, using your configured provider credentials. Each reviewed submission costs an extra model request; provider failures warn without blocking coding. Changes last for the running extension instance, not in configuration files.

Try the extension without installing it, optionally overriding startup settings:

```sh
omp --no-extensions --extension ./omp/extensions/english-reviewer/index.ts \
  --english-mode async --english-model @smol
```

**Privacy:** The reviewer sends submission text, including embedded code and logs, to the configured model. It does not send images, files, history, or coding responses. Commands, subagent prompts, and headless sessions are skipped.

### Development

Requires Bun. Checks need no provider credentials or paid model calls.

```sh
bun install
bun run typecheck
bun test
```

## BB planning workflow

[Feature Planning](bb/bb-plugin-plan-feature/README.md) is a self-contained, public-distributable BB plugin.
Explicitly request the complete describe → grill → architecture → tasks workflow in the origin/main BB thread.
Ordinary code changes and independent skill requests do not start this workflow.
The [coordinator skill](bb/bb-plugin-plan-feature/skills/plan-feature/SKILL.md) keeps questions, approvals, and authorized saves in that thread.

### Install the plugin

Install from this repository's root:

```sh
cd bb/bb-plugin-plan-feature
npm install --include=dev
npm run build
bb plugin install .
bb plugin enable workflows
```

The package also supports Git subdirectory installation once the source is available remotely:

```sh
bb plugin install git:https://github.com/madPO/harness.git --subdirectory bb/bb-plugin-plan-feature
```

After an npm release is published, the package can be installed with:

```sh
bb plugin install npm:bb-plugin-plan-feature@0.1.0
```

These commands do not claim that an npm release or marketplace listing exists.
Review the resolved source before accepting BB's installation prompt.
No standalone installer or per-project workflow copy is required.

### Refresh an existing installation

For a local path installation, update the registered package directory:

1. Run `npm install --include=dev` after pulling changes.
2. Run `npm run build`.
3. Run `bb plugin reload plan-feature`.
4. Start a fresh supported thread when an existing session retains an older skill catalog.

For managed Git or npm sources, use `bb plugin outdated` and `bb plugin update plan-feature`.
If the plugin was removed, install the same source again.
Do not reinstall an already-installed managed plugin as an update.

A previous standalone user or project `plan-feature` skill can mask the plugin skill.
After plugin installation succeeds, inspect and back up those skills outside skill discovery.
Preserve customizations and unrelated skills. The plugin does not remove existing skills automatically.

### Planning behavior and limits

Invoke `/plan-feature` in a BB project with an execution environment and the workflows plugin enabled.
The backend selects the skill only when the thread has an execution host and a nonblank environment path.
Hostless and server-placed threads cannot currently validate or run workflows.
Native sandbox access must permit reading the bundle on the execution host.
Installation does not repair bridge permission failures or grant sandbox access.

The package ships the coordinator, workflow, four methodology snapshots, and describe template as ordinary files.
The coordinator resolves resources relative to its actual injected skill directory, including materialized execution-host copies.
Every invocation validates and runs the complete inline workflow source with an absolute bundled skill root.
Missing resources block progress; no project named-workflow, standalone skill, or source-checkout fallback exists.
Project investigation and approved specification saves remain in the origin project.

Each invocation runs one schema-backed, read-only worker inheriting the origin model and provider.
Workers cannot approve, save documents, contact the user, launch nested workers, or implement the plan under this protocol.
These are behavioral instructions, not OS enforcement.
The main thread presents full drafts and records actual approvals bound to stage, revision, content, and destination.
It saves exactly the approved specification before advancing to grill.
Other planning artifacts remain conversational unless saving is requested.
Continue through new invocations carrying the complete State and exact inline source, not BB `--resume` cache replay.
Revisions invalidate downstream artifacts and approvals.
Ready tasks complete planning only; no application edits, builds, tests, services, migrations, or commits follow automatically.

## nono

The profile extends **`nolabs-ai/omp`**. Install that parent pack, runtime CLIs, language servers, and Google Chrome separately. From an ordinary host shell, install the pack and create cache/configuration roots before launching. nono skips grants for missing paths:

```sh
nono pull nolabs-ai/omp
mkdir -p "$HOME/.bun" "$HOME/.npm" "$HOME/go" \
  "$HOME/.cargo" "$HOME/.rustup" \
  "$HOME/.dotnet" "$HOME/.nuget" "$HOME/.templateengine" \
  "${XDG_CACHE_HOME:-$HOME/.cache}" \
  "${XDG_CONFIG_HOME:-$HOME/.config}/git" \
  "${XDG_DATA_HOME:-$HOME/.local/share}/NuGet"
export PATH="$HOME/.cargo/bin:$HOME/.bun/bin:$HOME/go/bin:$HOME/.dotnet/tools:$HOME/.local/bin:$PATH"
nono profile validate ./nono/profiles/madpo.json
nono run --profile ./nono/profiles/madpo.json -- omp
```

Initialize your Node version manager first if needed; the sandbox inherits `PATH`. Review the profile's broad filesystem grants, deployment-specific `/base` and `/ralplan` paths, and any custom tool/cache locations. Git identity access does not imply credential access.

For Rust, install a toolchain, native linker, `rust-analyzer`, `rustfmt`, and `clippy` on the host. Add custom Cargo, Rustup, or build directories outside the profile's grants with `--allow`.

The `developer` network policy covers common registries, Git hosts, documentation, and AI providers, with additions for Go, NuGet, Bun, Rust/crates.io (including the sparse index, crate downloads, and rustup distribution servers), and Penpot. Local server ports are **3000, 5000, 5001, 5173, 8000, 8080, and 8765**; add others with `--open-port <port>`. The BB ACP bridge range **44620–48715** (inclusive) follows this host's ephemeral range and permits TCP connections and listening. Enumerated `192.168.1.*` addresses affect proxy routing, not TCP permissions.

For MCP, merge `omp/agent/mcp.json` into your active configuration. Set `PENPOT_TOKEN` outside the repository and connect the Penpot MCP plugin in the design file. Playwright runs headless Chrome with `--no-sandbox` (disabling Chrome's sandbox, not nono's). Remote browsing through nono's proxy requires explicit Playwright `browser.launchOptions.proxy` settings with the current server and separate username/password; Chrome does not automatically use `HTTPS_PROXY`. Keep destination domains allowed rather than weakening network isolation.

For Obsidian, install and enable the [Vault as MCP plugin](https://github.com/ebullient/obsidian-vault-mcp), then start its server. The default endpoint is `http://localhost:8765/mcp`. If plugin authentication is enabled, configure a Bearer `Authorization` header outside the repository. Ensure `localhost` reaches Obsidian; WSL networking may require a reachable host address instead.

## Herdr

`herdr/` contains Herdr Madpo, a local project derived from [Herdr T3](https://github.com/JinJieBeWater/herdr-t3/tree/9a9fd18c88d3312577382944b42593c7d27e98fb). It includes [Git Graph](https://github.com/rabeeh-ta/herdr-git-graph/tree/0da886243b2e27a6068d6adb7c5c26f349cdc04e) and local Changes and Branches mods. Herdr App and Git are required. Optional upstream T3 themes and Review are not included.

Native Changes and Branches rendering has not been verified in Herdr App. Git Graph reports testing on macOS with Herdr 0.1.9–0.1.12; Linux and Windows are untested.

Install from this repository's root:

1. Back up `~/.config/herdr-app/`, including existing `layouts/`, `mods/`, and `keys.json`.
2. Create `~/.config/herdr-app/layouts/` and `~/.config/herdr-app/mods/` if needed. Inspect destinations before copying; reconcile existing customizations rather than overwriting them blindly.
3. Copy `herdr/layouts/herdr-madpo.json` and `herdr/layouts/herdr-madpo.svg` into the app's `layouts/` directory, or merge the Changes block into a customized layout. Preserve its `changes` block ID and set its content mod to `madpo-changes`. Replacing a layout can discard its theme, focus ring, sidebar state, or added blocks.
4. Copy each directory in `herdr/mods/madpo-*`, `herdr/mods/git-graph`, and `herdr/mods/review-assistant` into the app's `mods/` directory. Include `madpo-changes`, `madpo-files`, `git-graph`, and `madpo-chrome`. Copy every file in `madpo-changes`, including `tree-row.js`, `file-icons.js`, and `file-icons-data.js`. Changes uses its local tree renderer and icon resolver. The installed Madpo Files mod supplies icon assets; Git Graph supplies the refresh icon. Changes does not import JavaScript from sibling mods. Reconcile any existing mod customizations first. Use real copies, not symlinks: upstream says mod SVGs do not load through symlinks.
5. Merge `herdr/keys.json` into `~/.config/herdr-app/keys.json`. If no file exists, copy it there. Otherwise, merge each section and key, retaining unrelated sections and bindings. Choose explicitly between conflicting bindings. The file includes the original global and terminal bindings alongside Madpo layout and mod bindings. Layout-scoped shortcuts may override global shortcuts.
6. Select `herdr-madpo` in Herdr's layout picker. See the [upstream T3 guide](https://github.com/JinJieBeWater/herdr-t3/blob/9a9fd18c88d3312577382944b42593c7d27e98fb/docs/user/guide.md) for inherited usage and key commands. Local mod and layout names now use Madpo.

**Upgrade:** Copy the renamed mods and layout, then select `herdr-madpo`; existing installations don't update automatically. Existing per-mod `localStorage` preferences may need reconfiguration because mod identities change. Existing shared `t3.*` preferences remain.

For a customized layout, merge the `branches` block and update `madpo-chrome` to expose its tab. Preserve the block ID and `madpo-branches` content mod.

The Madpo bindings retain upstream's macOS defaults. On Linux and Windows, rebind keys as described in the [upstream key guide](https://github.com/JinJieBeWater/herdr-t3/blob/9a9fd18c88d3312577382944b42593c7d27e98fb/docs/user/guide.md#keys).

### Review Assistant

[Install and use Review Assistant](herdr/review-assistant.md) from the right panel in `herdr-madpo`.
It groups Git changes by purpose and highlights related unchanged code for human review.
Run each review in a fresh OMP worker on the selected Linux workspace machine. Review Assistant displays the sandbox launcher before you compare.
Review Assistant is separate from the optional upstream T3 Review mod.

### Git panels

- **Files** follows the focused terminal's directory.
- **Git** shows repository history, diffs, and Git actions. Its Manygit view needs `find` and `env` and does not work on Windows.
- **Branches** lists local and remote branches and supports pins, checkout, merge, rebase, tags, and deletion. Mutations other than local checkout require confirmation. Refresh does not fetch.
- **Changes** selects files for commits, stash, or rollback. Click a file to preview it; use its checkbox to include it. A visible vertical scrollbar supports track clicks and thumb dragging through the changed-files tree. Expand or maximize the panel for a side-by-side, read-only diff. The old version appears left; the new version appears right. Stronger linked change highlights use blue for modifications, green for additions, and red for removals. Added files leave the old side blank; deleted files leave the new side blank. The wheel scrolls both panes vertically; drag horizontal scrollbars to read long lines. Previews may be truncated; use a terminal for complete diffs.

Copy complete mod directories when updating. Changes depends on icon assets from Madpo Files and Git Graph.

Use **Refresh** to reload external edits. Use **Stash selected** to stash checked files, including checked untracked files. Use **Rollback selected** to discard checked changes after confirmation. Rollback restores tracked files to HEAD and removes selected new files. Unchecked files remain untouched. Resolve conflicts outside Changes before using these actions.

Enter a multiline **Commit message** in the large bottom editor. **Commit** records the checked files' complete working-tree versions, including both staged and unstaged changes. Unchecked staged files stay outside the commit. New files may acquire intent-to-add entries before Git runs commit hooks. A failed commit can leave those entries behind. The message reaches Git unchanged through one `--cleanup=verbatim -m` argument. Whitespace, blank lines, and comments remain intact.

**Commit and push** commits first, then runs a normal push. If push fails, the local commit remains successful. Fix the remote or tracking configuration, then push through Git Graph or your terminal. Do not commit again merely to retry the push. Changes never force-pushes, including after amend.

**Amend** rewrites HEAD. Existing commit contents remain the baseline; checked files add working-tree changes. Message-only amendments are supported.

Files start unchecked. Refresh preserves selections for files still listed. Failed commits retain the draft. Changes does not poll Git for external edits.

### Permissions and effects

Review imported mod code before use. Madpo mods run Git, shell, and `hc` commands and can read or change files and repositories. See upstream [What it runs](https://github.com/JinJieBeWater/herdr-t3/blob/9a9fd18c88d3312577382944b42593c7d27e98fb/README.md#what-it-runs).

Git operations can run configured filters, hooks, and signing programs. Rollback discards selected changes; amend rewrites history. Fetch, pull, push, and remote branch deletion access the network. Force push can discard remote commits. Avoid concurrent Git operations in the same checkout.

Git Graph checks GitHub's public releases API at most once a day. Choose **Stop checking** in its update window or set `CHECK = false` in the installed `git-graph/update.js`. Replacing the mod can restore that setting.

Herdr Madpo derives from Apache-2.0-licensed Herdr T3; see [`herdr/LICENSE`](herdr/LICENSE). Git Graph is MIT; see [`herdr/mods/git-graph/LICENSE`](herdr/mods/git-graph/LICENSE). Its copied graph icon is also used in Madpo chrome; see Git Graph's [Lucide notice](herdr/mods/git-graph/icons/LICENSE-lucide.txt). The imported mod notices and bundled licenses retain third-party attribution. T3 upstream credits Herdr App, Lucide, Catppuccin icons, and uFuzzy; see its [credits](https://github.com/JinJieBeWater/herdr-t3/blob/9a9fd18c88d3312577382944b42593c7d27e98fb/README.md#credits-and-license).

## Conventions

Group reusable content by tool, use descriptive kebab-case names, and document dependencies and permissions.
Keep credentials, transcripts, and machine-specific configuration out of the repository.
The root npm package remains private to prevent accidental publication.
The nested Feature Planning package is public-distributable; publication requires separate authorization.

See the [Oh My Pi documentation](https://github.com/can1357/oh-my-pi/tree/main/docs) and [extension authoring guide](https://github.com/can1357/oh-my-pi/blob/main/docs/skills/authoring-extensions.md).
