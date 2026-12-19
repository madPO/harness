## Keep planning decisions with you

Move from a feature idea to a specification, repository investigation, architecture, and executable task plan.
The origin BB thread presents complete drafts and asks for your decisions before advancing.
Explicit approval binds each stage to its current revision, full content, and destination.
Revisions can rewind earlier stages without retaining stale downstream approvals.

## How it works

Request `/plan-feature` with your feature description and ask for the complete four-stage workflow.
Each invocation launches one schema-backed, read-only worker using your origin model and provider.
Workers return evidence and separate questions; the main thread handles conversation and approvals.
Only the main thread saves the exact approved specification in your project's `specs/` directory.
Other planning artifacts stay conversational unless you request saving them.
Planning completion never starts implementation.

The plugin bundles the coordinator, workflow, four planning methodologies, and specification template as ordinary files.
No separate skill installation or source checkout is needed.
It adds no interface panel, agent tools, HTTP routes, or plugin CLI command.

## Requirements and limits

Requires BB 0.52 or newer, Plugin SDK 0.6.255 or newer, and the enabled `workflows` plugin.
Use a project thread with a usable environment path and an execution host.
Hostless and server-placed threads cannot run this workflow.
Your configured BB model/provider handles workers, so normal provider usage costs apply.
Native sandbox access must permit reading the bundle on the execution host.
Worker restrictions are behavioral instructions, not operating-system enforcement.
Installation does not grant sandbox access or repair provider bridge permissions.
