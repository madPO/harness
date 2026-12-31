---
name: csharp-best-practices
description: >-
  Apply these practices when working with C# or .NET (dotnet), including design, implementation, refactoring, debugging, testing, and code review.
  Covers types, method signatures, architecture, asynchronous programming, memory management, and object mapping.
metadata:
  author: madPO <social@madpo.me>
  version: '1.0'
  sources: 'Adapted from https://github.com/Aaronontheweb/dotnet-skills/blob/master/skills/csharp-coding-standards/SKILL.md'
---

# C# and .NET Best Practices

## When to Use This Skill

Use this skill for C# and .NET design, implementation, refactoring, debugging, testing, and code review.
For diagnosis and review, use the rules to evaluate the code without assuming permission to change it.

## How to Apply These Practices

- Apply every rule relevant to the task. Do not refactor, reformat, or reorder unrelated code.
- Preserve existing behavior and public contracts unless the task explicitly requires a change.
- Check the project's C# language version, target framework, and available APIs.
- Follow project-specific requirements where they conflict with this skill. Keep all unaffected rules in force.
- Distinguish the design goal from the implementation rule. For example, immutability is a goal; `init` controls when callers can assign properties.
- Apply each rule under its stated conditions. Do not add exceptions or treat specialized practices as optional.

Read each directive according to its wording:

- **Always** requires the stated behavior. **Do not** prohibits it.
- **Use** and other direct imperatives prescribe what to do when the rule applies.
- **Prefer** identifies the default choice. **Avoid** directs you away from a choice unless there is a specific reason.
- **Consider** calls for evaluating an option, not adopting it automatically.

## Core Practices

### Data Immutability

- Prefer immutable data by default.
- Use `record` for DTOs, messages, events, and domain entities.
- Initialize required state through constructors.
- Avoid public setters unless mutation is part of the object's intended behavior.
- Prefer `init` over `set` whenever possible.
- Use `with` expressions to create modified copies.
- Do not return mutable collections from public APIs.

### Type Safety

- Use `readonly record struct` for value objects.
- Enforce invariants during object construction.
- Prefer explicit type conversions over implicit ones.
- Enable nullable reference types.
- Do not ignore warnings about possible `null` values.

### Modern C# Syntax

- Use switch expressions.
- Use pattern matching instead of complex conditionals.
- Use property, relational, and list patterns.
- Handle every state in a closed set explicitly.
- Do not hide unhandled states behind a catch-all `_` arm.

### Architecture and Design Principles

#### Simplicity and Extensibility

- Prefer the simplest solution that accommodates foreseeable changes.
- Avoid speculative abstractions and premature generalization.
- Design recurring changes as data or configuration when appropriate.

#### Pragmatic Design

- Treat SOLID principles as guidelines, not rigid rules.
- Apply design patterns only when they solve a concrete problem.
- Prefer composition over inheritance.
- Avoid abstract base classes.
- Avoid deep inheritance hierarchies.
- Introduce interfaces at external system boundaries or when they clarify complex contracts.
- Do not create an interface for every class.
- Extract shared stateless logic into static methods.
- Prefer constructors for straightforward object creation.
- Use factory methods when construction requires additional logic or meaningful naming.

#### Single Responsibility

- Define responsibilities by abstraction boundaries, not by code size.
- Keep related behavior within the same abstraction.
- Separate concerns that change for different reasons.
- Do not split classes or methods solely to reduce line count.

### Designing Classes and Method Signatures

- Return a concrete type that reflects the guarantees the method makes about its result.
- Accept `IEnumerable<T>` when the method only needs to enumerate the items.
- Use `IReadOnlyList<T>` when the method needs indexed access.
- Prevent callers from modifying internal collections.

## Specialized Practices

### Asynchronous Programming

- Use `async/await` for I/O operations.
- Keep the entire call chain asynchronous.
- Do not use `.Result` or `.Wait()`.
- Accept a `CancellationToken` and pass it through the call chain.
- Use `ValueTask<T>` for frequently called operations that usually complete synchronously.
- Use `IAsyncEnumerable<T>` to stream results.
- Use linked `CancellationTokenSource` instances for timeouts.

### Performance and Memory Management

- Use `Span<T>` for synchronous buffer processing.
- Use `Memory<T>` when working with buffers in asynchronous code.
- Use `ArrayPool<T>` for large temporary buffers.
- Do not use `byte[]` when `Span<byte>` suffices.
- Prefer `Array.Empty<T>()` or `[]` over `new T[0]` for empty arrays.

### Reflection and Object Mapping

- Avoid reflection-based metaprogramming.
- Do not use AutoMapper, Mapster, or ExpressMapper.
- Write explicit, strongly typed mapping methods.
- Use extension methods to convert objects between types.
- Use `UnsafeAccessorAttribute` only when access to private members is justified.

## Code Style and Readability

### Code Style and Formatting

#### General Conventions

- Respect existing project-level formatting conventions and `.editorconfig` settings.
- Prefer readability over strict line-length limits.

#### Line Breaking

- Keep short, readable expressions on one line.
- Place each constructor dependency on a separate line when there is more than one.
- Place each argument on a separate line in multiline method calls.
- Format multiline method chains with one call per line, starting with a dot.
- Place `&&`, `||`, `?`, and `:` at the beginning of continuation lines.

### Naming and Readability

#### Naming

- Choose names that communicate intent and minimize cognitive effort.
- Match name length and specificity to the variable's scope and context.
- Prefer concise names in small, unambiguous scopes.
- Use short names such as `i` and `j` for conventional loop indices.
- Allow short lambda parameter names when their meaning is obvious.
- Use descriptive names to distinguish similar variables within the same scope.
- Avoid obscure abbreviations and unnecessarily verbose names.

#### Expressions

- Return expressions directly when intermediate variables add no meaning.
- Keep intermediate variables when they clarify intent or domain concepts.

### Member Ordering

In both patterns, place all private methods after all public methods, regardless of whether they are static or instance methods.
This rule takes precedence over method grouping and relative order within groups.

#### General Types

Declare members in the following order:

1. Public delegates.
2. Public enums.
3. Constants.
4. Static fields.
5. Instance fields.
6. Properties and indexers.
7. Static constructors.
8. Instance constructors.
9. Other members, including methods, events, and operators.
10. Nested types.

#### NUnit Test Fixtures

Declare members in the following order:

1. Public delegates.
2. Public enums.
3. Constants.
4. Static fields.
5. Instance fields.
6. Properties and indexers.
7. Static constructors.
8. Instance constructors.
9. Setup and teardown methods.
10. Test methods.
11. Other members, including helper methods.
12. Nested types.

#### Semantic Grouping

- Apply semantic grouping within the same member category and access level.
- Group methods by purpose and responsibility, not by name prefix.
- Keep semantically related methods adjacent to each other.
- Keep method overloads and complementary operations together.
- In tests, keep mock setup helpers together, data creation helpers together, and assertion helpers together.
- Avoid interleaving unrelated methods within a logical group.
- Prefer semantic grouping over alphabetical ordering.
- Follow existing grouping conventions when adding new methods.
- Preserve the relative order of unrelated members unless semantic grouping requires reordering.

#### Exceptions

- Preserve member order in structs, COM interfaces, and types marked with `[NoReorder]`.
- Do not use regions in NUnit test fixtures.

## Decision Checklist

Before completing an implementation or review, check the questions relevant to the task:

- Does the solution preserve domain invariants, existing behavior, and public contracts except for requested changes?
- Does it follow project conventions and support the target C# and .NET versions?
- Is it the simplest solution that meets the requirements?
- Does each new abstraction solve a concrete problem?
- Do the chosen types and collection contracts support the required operations?
- What justifies each optimization?
- Does the asynchronous call chain preserve cancellation?
- Are related members grouped without violating ordering rules or exceptions?
- Are the changes limited to the requested scope?
