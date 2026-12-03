---
name: git-commit
description: "Generate well-structured git commit messages following the Conventional Commits specification. Use when users request commit messages, formatting, change descriptions as commits, or git commits. Always append the Assisted-by: AI-agent footer trailer. Supported types: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert."
metadata:
  author: madPO <social@madpo.me>
  version: '1.0'
  sources: Conventional Commits specification
---

# Git Commit Skill

## When to Use This Skill

Use this skill when the user:

- Asks to write or generate a commit message
- Provides a diff, code change description, or list of changes and wants a commit
- Asks to format or improve an existing commit message
- Uses phrases like "write a commit", "commit message for", "commit this", "format my commit"

## Conventional Commits Format

```
<type>(<scope>): <short summary>

[optional body]

[optional footers]
Assisted-by: AI-agent
```

### Rules

- **Header line**: Use at most 72 characters.
- **Type**: Use lowercase and choose one of the allowed types below.
- **Scope**: Optionally, use a lowercase noun in parentheses for the affected module/package/area (e.g. `auth`, `api`, `db`, `ci`).
- **Summary**: Use imperative mood and lowercase. Do not end with a period ("add feature" not "added feature" or "adds feature"). Compact size 2 or 3 bullets.
- **Body**: Optionally, use a **maximum of 3 lines**, wrapped at 72 characters. State only the main points. Explain *what* and *why*, not *how*. Separate the body from the header with a blank line.
- **Footers**: Separate key-value trailers from the body with a blank line. Include `BREAKING CHANGE:` for breaking changes.
- **`Assisted-by: AI-agent`**: ALWAYS use it as the last line of the commit message, no exceptions.

### Allowed Types

| Type       | When to use                                                    |
|------------|----------------------------------------------------------------|
| `feat`     | A new feature (triggers MINOR in semver)                       |
| `fix`      | A bug fix (triggers PATCH in semver)                           |
| `docs`     | Documentation-only changes                                     |
| `style`    | Formatting, whitespace, missing semicolons — no logic changes  |
| `refactor` | Code change that is neither a fix nor a feature                |
| `perf`     | Code change that improves performance                          |
| `test`     | Adding or correcting tests                                     |
| `build`    | Build system or external dependency changes (npm, nuget, etc.) |
| `ci`       | CI/CD configuration changes                                    |
| `chore`    | Maintenance tasks that don't modify src or test files          |
| `revert`   | Reverts a previous commit                                      |

### Breaking Changes

If the change is breaking, add `!` after type/scope. Include a `BREAKING CHANGE:` footer:

```
feat(api)!: remove deprecated /v1/users endpoint

BREAKING CHANGE: /v1/users has been removed. Use /v2/users instead.
Assisted-by: AI-agent
```

## Instructions

1. **Analyze the input**: Read the diff, change description, or user's explanation. Identify what changed and why.

2. **Choose the type**: Pick the single most appropriate type from the table above. When choosing between `feat` and `refactor`, ask whether the change adds user-visible behavior. If yes, choose `feat`.

3. **Determine the scope** (optional but recommended): Identify the primary affected area. Use the module name, package name, or a short noun. Skip scope only if the change is truly global or cross-cutting.

4. **Write the summary**: Use one line, imperative mood, lowercase, and no trailing period. Be specific. Avoid vague summaries like "update stuff" or "fix bug".

5. **Write the body** if the change is non-trivial: Use **maximum 3 lines**. Write only the main points: the core motivation or key decisions. Do not repeat what the diff already shows. If you cannot summarize in 3 lines, you are being too detailed.

6. **Add footers**: Include relevant trailers such as `Fixes #123`, `Closes #456`, `Co-authored-by:`, and `BREAKING CHANGE:`. Always add `Assisted-by: AI-agent` as the final line.

7. **Output the commit message** in a fenced code block for easy copying:

```
git commit -m "..."
```
Or as a multi-line message:
````
```
feat(auth): add OAuth2 PKCE flow for SPA clients

Replace implicit flow with PKCE to improve security for browser-based
apps. Authorization code is now exchanged with a code verifier,
eliminating the risk of token interception.

Closes #87
Assisted-by: AI-agent
```
````

## Examples

### Minimal (no body needed)

```
fix(parser): handle null token in expression evaluator

Assisted-by: AI-agent
```

### With body

```
refactor(queue): replace RabbitMQ client with NATS JetStream

RabbitMQ required a separate broker with no built-in persistence.
NATS JetStream provides at-least-once delivery and embeds directly
in our Docker Compose stack.

Assisted-by: AI-agent
```

### Breaking change

```
feat(api)!: rename CreateUser response fields to camelCase

All response fields are now camelCase to match the rest of the API.
Clients relying on snake_case fields must update their deserializers.

BREAKING CHANGE: response field names changed from snake_case to camelCase.
Closes #210
Assisted-by: AI-agent
```

### CI/build

```
ci(github-actions): add dotnet format check to PR workflow

Assisted-by: AI-agent
```

### Revert

```
revert: feat(cache): add Redis layer for session storage

Reverts commit a3f9c21. Redis introduces an additional infrastructure
dependency that was not approved for this environment.

Assisted-by: AI-agent
```

## Quality Checklist

Before outputting the commit message, verify:

- [ ] Header is ≤ 72 characters
- [ ] Type is from the allowed list and lowercase
- [ ] Summary is imperative mood, lowercase, no trailing period
- [ ] Body (if present) is **max 3 lines**, covering only the main points
- [ ] Body (if present) is separated from header by a blank line
- [ ] Footers (if present) are separated from body by a blank line
- [ ] `Assisted-by: AI-agent` is the absolute last line
- [ ] No "." at the end of the summary line
- [ ] No emoji unless the user explicitly requested them
