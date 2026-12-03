---
name: functional-thinking
description: >-
  Apply functional programming principles when writing or reviewing code.
  Use for functional refactoring, purity, side effects, immutable data, higher-order functions, asynchronous coordination, and layered architecture.
  Covers actions, calculations, data, collection transformations, timeline analysis, and reactive architecture.
  These principles apply across languages.
metadata:
  author: madPO <social@madpo.me>
  version: '1.0'
  sources: 'Distilled from Eric Normand, "Grokking Simplicity"'
---

# Functional Thinking

Use these principles to reason about code, not to enforce a particular syntax.
Apply them in Go, C#, TypeScript, Python, Rust, or another language.

## Core Mental Model

Classify code as actions, calculations, or data before writing or reviewing it.

### Actions: time-dependent operations

An action depends on when or how often it runs.
An operation that changes something outside its scope is also an action.

Actions include:

- Reading or writing a database, file, or network connection.
- Reading the clock or a random source.
- Mutating shared state.
- Sending email, writing logs, or rendering a UI.

Keep actions explicit and contained.
Push actions toward system boundaries.

### Calculations: pure transformations

A calculation maps inputs to outputs without observable effects outside its scope.
The same inputs produce the same outputs.

Calculations:

- Read no changing external state.
- Leave caller-owned and shared state unchanged.
- Allow repeated calls without changing the outside world.
- Support direct input-output tests without external services.

Examples include computing totals, validating formats, filtering collections, sorting copies, and parsing values.

Prefer calculations for business rules.

### Data: passive values

Data represents facts without executing behavior.
Examples include records, lists, maps, and primitive values.
Data makes facts available for inspection, comparison, storage, and transfer.

Prefer data over calculations, and calculations over actions, when each option satisfies the requirement.

## Principle 1: Separate Actions from Calculations

Extract pure logic when a function mixes computation with external reads or writes.
Keep the remaining action responsible for effects.

```
// Before: action + calculation mixed
function applyDiscount() {
    var price = cart.total          // implicit input (action)
    cart.total = price * 0.9        // implicit output (action)
}

// After: calculation is pure, action is thin
function discountedPrice(price) {   // calculation: input → output
    return price * 0.9
}

function applyDiscount() {           // action: thin wrapper
    cart.total = discountedPrice(cart.total)
}
```

To extract a calculation:

1. Identify reads from outside the function's arguments.
2. Pass those values as explicit parameters.
3. Identify external writes and mutations.
4. Return calculated values instead of applying those effects.
5. Leave external reads and writes in the action.

## Principle 2: Make Inputs and Outputs Explicit

Implicit inputs and outputs couple a function to its surroundings.
That coupling limits where and when the function can run.

An **implicit input** is an external value the function reads without receiving it as an argument.
Examples include globals, captured mutable state, mutable instance state, the clock, and database contents.

An **implicit output** is an observable effect beyond the return value.
Examples include mutating an argument, changing a global, or performing I/O.

```
// Implicit input: reads global `taxRate`
function calcTax(price) {
    return price * taxRate
}

// Explicit: testable anywhere, reusable
function calcTax(price, taxRate) {
    return price * taxRate
}
```

Pass changing values explicitly and return results where practical.
Keep unavoidable effects visible in actions.
Passing a database or clock as an argument does not make its use pure.
A calculation still requires deterministic results and no observable external effects.

## Principle 3: Preserve Data with Copy-on-Write

When callers need the original value unchanged, return an updated copy.

To apply copy-on-write:

1. Copy the data structure.
2. Modify the copy.
3. Return the copy.

```
// Mutable (action — mutates input)
function addItem(cart, item) {
    cart.push(item)          // modifies original
    return cart
}

// Copy-on-write (calculation — returns new value)
function addItem(cart, item) {
    var newCart = cart.slice()  // 1. copy
    newCart.push(item)          // 2. modify copy
    return newCart              // 3. return copy
}
```

A shallow copy is sufficient when nested values remain unchanged.
For nested updates, copy each level along the changed path.
Mutation of a private copy does not make the calculation impure.

### Defensive copying

Protect immutable data when crossing a boundary into code that may mutate or retain references.
Copy outgoing values when the recipient could modify shared data.
Copy incoming values when the source could modify them later.
Use deep copies when nested mutable values require isolation.
Do not copy values already protected by ownership or immutability guarantees.

## Principle 4: Use Functions as Values

Pass, return, or store functions when behavior needs to vary.
Use higher-order functions to share structure without duplicating behavior.

### Replace values embedded in function names

When functions differ only by a named value, consider making that value an argument.

```
// Smell: three nearly identical functions
function setPriceByName(cart, name, price) { ... }
function setQuantityByName(cart, name, qty) { ... }
function setShippingByName(cart, name, ship) { ... }

// Refactor: extract the varying part
function setFieldByName(cart, name, field, value) { ... }
```

Keep separate functions when their rules or contracts differ.

### Replace varying behavior with a callback

When code shares structure but differs in behavior, extract the structure.
Pass the behavior as a function.
Reuse an existing collection operation when one fits.

```
// Before: duplicated loop structure
function processOrders(orders) {
    for (var i = 0; i < orders.length; i++) {
        doSomethingSpecific(orders[i])
    }
}

// After: structure extracted, behavior injected
function forEach(array, fn) {
    for (var i = 0; i < array.length; i++) {
        fn(array[i])
    }
}
forEach(orders, doSomethingSpecific)
```

### Return specialized functions

Use closures to capture configuration and produce specialized functions.
Captured mutable state can make the resulting function an action.

```
function makeMultiplier(factor) {
    return function(x) { return x * factor }
}
var double = makeMultiplier(2)
var triple = makeMultiplier(3)
```

## Principle 5: Transform Collections Clearly

Use collection operations when they express the transformation more clearly than a loop.

| Operation | Purpose | Result |
|-----------|---------|--------|
| `map` | Transform each element | One output element per input element |
| `filter` | Keep elements that satisfy a predicate | Matching elements |
| `reduce` / `fold` | Combine elements with an accumulator | One accumulated value |

To keep transformations readable:

1. Name intermediate results when a chain becomes difficult to follow.
2. Name callbacks when their logic needs explanation.
3. Separate collection processing from individual element rules.
4. Prefer simple transformations over dense callbacks.

Use `reduce` for accumulation, such as sums, maps, or trees.
Prefer `map` or `filter` when those operations express the intent directly.
Keep loops when they improve clarity or avoid unnecessary allocation and repeated traversal.

## Principle 6: Design Layers with Clear Dependencies

Layered design, also called stratified design, separates levels of abstraction.
Higher layers depend on lower layers, not the reverse.
Functions call within their layer or below it.

```mermaid
flowchart TD
    Rules[Business rules] --> Domain[Domain model]
    Domain --> Structures[Data structure utilities]
    Structures --> Primitives[Language primitives]
```

Use these patterns:

- **Single abstraction level:** keep each function focused on one level.
  Extract low-level manipulation when it obscures domain rules.
- **Abstraction barrier:** hide a data structure's representation behind a small interface.
  Keep callers dependent on that interface, not the representation.
- **Minimal interface:** expose only operations that callers need.
  Add specialized behavior above the shared layer when possible.
- **Convenience layer:** wrap lower-level operations when the wrapper makes a use case clearer.

Lower layers often have more callers, so changes can have wider effects.
Higher layers often contain specialized business rules.
Test shared lower-level contracts directly.
Use integration or acceptance tests for behavior that crosses layers.
Choose test depth by risk, not layer position alone.

## Principle 7: Analyze Concurrent Timelines

Concurrent actions can race when they access shared mutable resources.
Those resources include memory, files, databases, and external services.

To analyze timelines:

1. Draw sequential steps in one column, from top to bottom.
2. Draw each independently scheduled task in a separate column.
3. Mark shared resources and required ordering.
4. Consider every interleaving allowed by synchronization.

Reduce coordination risks:

- **Use fewer timelines.** Avoid concurrency that provides no useful benefit.
- **Shorten timelines.** Reduce steps that can interleave around shared resources.
- **Remove shared mutation.** Give each timeline independent data or clear ownership.

Choose coordination by the required guarantee:

| Mechanism | Guarantee | Use |
|-----------|-----------|-----|
| Queue with one consumer | Serial processing of queued updates | Coordinate writes to shared state |
| Barrier or join | Wait for required tasks to finish | Combine parallel results before continuing |
| Once primitive | At most one execution within the primitive's scope | Prevent duplicate initialization or triggering |

Check the mechanism's scope.
A process-local once primitive does not prevent duplicates across processes or restarts.

Make asynchronous results explicit through promises, futures, callbacks, or continuations.
Distinguish starting an operation from receiving its completed result.

## Principle 8: Keep Reactive Effects and Architecture Explicit

### Reactive architecture

Reactive architecture separates state changes from subscribed effects.
Producers update observable state.
Subscribers react to those updates.

```
// Imperative: cause directly triggers all effects
function updateCart(item) {
    cart.add(item)
    renderCart()
    updateShippingEstimate()
    logAnalytics()
}

// Reactive: cause updates state; effects subscribe
cart.onChange(renderCart)
cart.onChange(updateShippingEstimate)
cart.onChange(logAnalytics)

function updateCart(item) {
    cart.add(item)   // triggers all subscribers automatically
}
```

Subscriptions let consumers change without changing the producer.
The indirect flow can hide execution order.
Use reactive architecture when independent subscribers justify that indirection.
Prefer direct calls for simple one-to-one relationships.

### Derived reactive values

A `FormulaCell` is a derived value that recomputes when its dependencies change, like a spreadsheet formula.
Keep the derivation pure.
Treat subscription management and update scheduling as actions.

### Functional architecture

Keep domain rules independent of I/O.
Let entry points and orchestration coordinate actions around calculations.

```mermaid
flowchart TD
    Entry[Entry points: handlers and scheduled jobs] --> Service[Service layer: orchestration]
    Service --> Domain[Domain layer: pure rules and transformations]
    Domain --> Data[Data layer: definitions and immutable values]
    Service --> Effects[Actions: external reads and writes]
```

Actions wrap calculations.
This boundary lets domain rules run without external services and keeps effects visible.

## Decision Checklist

Use this checklist when writing or reviewing code:

1. **Classify the code.** Identify actions, calculations, and data.
2. **Extract calculations.** Separate pure rules from external reads and writes.
3. **Expose dependencies.** Replace hidden changing inputs with parameters where practical.
4. **Preserve caller data.** Use copy-on-write when callers require unchanged inputs.
5. **Share real structure.** Parameterize repeated values or behavior without merging different contracts.
6. **Check abstraction levels.** Separate domain rules from distracting low-level operations.
7. **Check timelines.** Identify shared resources and enforce required ordering.
8. **Check reactive effects.** Keep subscriptions and execution order understandable.

## Code Smell Reference

| Symptom | Possible cause | Response |
|---------|----------------|----------|
| Similar functions differ only by a value in their names | Hidden parameter | Pass the value explicitly |
| Function reads changing global or captured state | Implicit input | Pass a snapshot as an argument |
| Function mutates an argument or global | Implicit output | Return an updated value when callers need isolation |
| Action mixes I/O with business rules | Mixed responsibilities | Extract the calculation |
| Repeated loops differ only in behavior | Duplicated structure | Reuse a collection operation or pass a callback |
| Transformation chain obscures intent | Unnamed intermediate steps | Name results or callbacks |
| Concurrent actions race on shared state | Missing ownership or ordering | Remove sharing or coordinate access |
