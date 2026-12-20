# Display OMP subscription usage in BB

## Situation

The user wants to inspect OMP subscription limits without leaving an OMP conversation in BB.

OMP provides `usage --json` to retrieve provider usage limits. The user launches OMP through a custom ACP provider configured as BB’s default.

That provider uses `nono` as its executable. Its arguments are `run --profile madpo --allow-cwd -- omp acp`.

The `madpo` profile belongs to nono, not OMP. Usage collection must retain the configured sandbox, host, and working directory.

The user accepted standalone execution using host-worker inheritance and the configured ACP launcher environment.

BB's public plugin execution API omits project variables and provider-plugin environment contributions. Collection does not preserve those contributions.

BB’s public plugin settings API exposes the ACP custom-agent configuration. The ordinary provider listing does not expose launcher arguments.

The inspected ACP bridge lacks an OMP usage collector. Setting `providerUsage: true` advertises usage support but does not implement collection.

The plugin must derive its command from the configured ACP launcher, rather than maintain another launcher configuration.

## Behavior

A BB plugin provides a **Show usage** button beneath the text editor, beside Translate.

The button opens a composer popup, like Translate. This replaces the previously selected thread side panel.

The action is available only on existing OMP thread composers and remains available when the draft is empty.

Message editors do not offer the action. The plugin does not add a composer `+` menu item.

Collection runs when the user opens the popup or presses Refresh. The plugin does not poll periodically.

### Use case: Inspect and refresh subscription limits

**Actor:** A BB user viewing an OMP thread.

**Goal:** Read current OMP subscription usage without leaving the conversation.

**Trigger:** The user selects Show usage or presses Refresh inside the popup.

**Preconditions:** The thread has an execution environment. Its configured OMP launcher can access authenticated accounts.

**Main scenario:**

The user selects Show usage beneath the text editor.

The plugin opens the usage popup and obtains that thread’s configured OMP provider description.

It derives a usage invocation without changing the saved provider configuration.

For the supplied launcher, the invocation becomes `nono run --profile madpo --allow-cwd -- omp usage --json`.

The plugin preserves the thread’s host, relevant working directory, and sandbox arguments.

Collection uses host-worker inheritance and the configured ACP launcher environment, without project or provider-plugin environment contributions.

The popup displays the usage information returned by OMP.

The user can press Refresh to request another collection. Leaving the popup open does not trigger periodic collection.

Opening or using the popup does not change or submit the draft.

**Alternative outcomes:**

- Non-OMP threads do not offer Show usage.
- A missing execution environment or inaccessible launcher produces an explicit unavailable state.
- An unsupported launcher produces an explanation without guessing another command.
- A command failure or unusable response produces an explicit failure state, not zero usage.
- The plugin never falls back to running OMP outside nono.

**Acceptance scenarios:**

- **Given** an OMP thread, **When** its composer appears, **Then** Show usage appears beneath the editor, beside Translate.
- **Given** an empty draft, **When** the user selects Show usage, **Then** the usage popup opens and collection begins.
- **Given** the supplied launcher, **When** collection runs, **Then** the invocation preserves nono and substitutes `omp usage --json`.
- **Given** a successful response, **When** collection finishes, **Then** the popup displays the reported subscription usage.
- **Given** an open popup, **When** the user presses Refresh, **Then** another collection is requested.
- **Given** an open popup without user interaction, **When** time passes, **Then** no periodic collection occurs.
- **Given** a non-OMP thread, **When** its composer appears, **Then** Show usage is absent.
- **Given** collection cannot run or fails, **When** the outcome appears, **Then** the popup reports the problem rather than zero usage.
- **Given** any collection outcome, **When** collection ends, **Then** the saved ACP launch configuration remains unchanged.
- **Given** an existing draft, **When** the user opens or refreshes usage, **Then** the draft remains unchanged and is not submitted.

### Use case: Keep usage collection aligned with the provider

**Actor:** A BB user maintaining the custom OMP launcher.

**Goal:** Avoid maintaining duplicate launch settings.

**Trigger:** The user requests usage after changing the thread’s configured OMP provider.

**Main scenario:**

The plugin derives the usage invocation from the current provider description. The user does not update separate launcher settings.

**Alternative outcome:**

An unsupported configuration produces an explicit explanation without weakening sandbox restrictions.

**Acceptance scenarios:**

- **Given** a changed nono profile in a supported launcher, **When** usage is requested, **Then** collection uses that profile.
- **Given** different configured OMP launchers, **When** usage is requested from a thread, **Then** collection uses that thread’s launcher.
- **Given** an unsupported launcher, **When** usage is requested, **Then** the plugin reports the limitation without bypassing nono.

## Impact

### Usage access beside Translate

**Affected person, system, or capability:** The BB user and composer.

**Expected change:** The user opens subscription usage from the composer without opening a terminal or thread side panel.

### Explicit collection timing

**Affected person, system, or capability:** The user and sandboxed OMP processes.

**Expected change:** Opening the popup or pressing Refresh initiates collection. No recurring background polling occurs.

### Consistent launch configuration

**Affected person, system, or capability:** The custom ACP provider and usage plugin.

**Expected change:** Collection follows the thread’s provider configuration without duplicating launcher settings or copying credentials into BB.

### Standalone execution environment

**Affected person, system, or capability:** Accounts and custom launchers that depend on environment variables.

**Expected change:** Collection inherits the host-worker environment and applies the configured ACP launcher environment.

Project variables and provider-plugin environment contributions are unavailable. Launchers depending on those contributions can fail or access different accounts.

### Preserved sandbox restrictions

**Affected person, system, or capability:** OMP execution through nono.

**Expected change:** Collection retains the configured sandbox. Restrictions can prevent collection and remain visible as failures.
