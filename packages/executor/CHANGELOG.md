# @graphql-tools/executor

## 4.2.0

### Minor Changes

- [#8723](https://github.com/ardatan/graphql-tools/pull/8723) [`d09c4d6`](https://github.com/ardatan/graphql-tools/commit/d09c4d6c369003b206433cecb63b426dae260ca8) Thanks [@m-sanders](https://github.com/m-sanders)! - Support `@experimental_disableErrorPropagation`, as in graphql-js 17. When an operation carries the directive, a field error nulls only its own position, also on a non-null field. The schema must define the directive.

## 4.1.10

### Patch Changes

- [#8717](https://github.com/ardatan/graphql-tools/pull/8717) [`c807995`](https://github.com/ardatan/graphql-tools/commit/c80799523e49dcc2e95b3ed637bdf371e57d6a38) Thanks [@ardatan](https://github.com/ardatan)! - Keep deferred fragments on repeated list items as one pending ID per item when nested fields resolve asynchronously. Shared AST field nodes no longer overwrite defer usage across items.

## 4.1.9

### Patch Changes

- [#8673](https://github.com/ardatan/graphql-tools/pull/8673) [`9a3f94f`](https://github.com/ardatan/graphql-tools/commit/9a3f94fa82c3a4cfddc4f7506bd5af6e3249670e) Thanks [@dependabot](https://github.com/apps/dependabot)! - dependencies updates:
    - Updated dependency [`@whatwg-node/promise-helpers@^2.0.2` ↗︎](https://www.npmjs.com/package/@whatwg-node/promise-helpers/v/2.0.2) (from `^2.0.1`, in `dependencies`)

- [#8681](https://github.com/ardatan/graphql-tools/pull/8681) [`d16f7db`](https://github.com/ardatan/graphql-tools/commit/d16f7db8b2f0d2f4b3d113115e1aa905159e04b0) Thanks [@ardatan](https://github.com/ardatan)! - When variable `@skip` / `@include` appear only on Field nodes, compile a selection program once and filter with cheap predicates instead of re-collecting on every execution. Fragment-level skip/include and `@defer` / `@stream` keep the classic collect path.
- Updated dependencies [[`9a3f94f`](https://github.com/ardatan/graphql-tools/commit/9a3f94fa82c3a4cfddc4f7506bd5af6e3249670e)]:
  - @graphql-tools/utils@13.2.3

## 4.1.8

### Patch Changes

- [#8648](https://github.com/ardatan/graphql-tools/pull/8648) [`d88dcc7`](https://github.com/ardatan/graphql-tools/commit/d88dcc7499e84e72985ef38ce65c786ebfdf8ddb) Thanks [@seckardt](https://github.com/seckardt)! - Ignore synchronous throws and asynchronous rejections from iterator cleanup during abort so all
  registered list and subscription sources can be closed without unhandled cleanup errors.

- [#8655](https://github.com/ardatan/graphql-tools/pull/8655) [`91245b2`](https://github.com/ardatan/graphql-tools/commit/91245b289550a09892cb78b82870eb8497354806) Thanks [@ardatan](https://github.com/ardatan)! - Fields that rely on GraphQL's default field resolver no longer build argument maps or `GraphQLResolveInfo` when the source value is a plain leaf property (not a method). Leaf shape is memoized per field, the property is serialized directly (including non-null checks), and method-valued leaves are invoked once without a second property read. `schemaCoordinateInErrors` uses a slim `{ fieldName, parentType }` on that error path. Custom field resolvers and a custom `fieldResolver` override are unchanged.

- [#8653](https://github.com/ardatan/graphql-tools/pull/8653) [`8e8e032`](https://github.com/ardatan/graphql-tools/commit/8e8e032556c33dedcdd3a70708942235ab941a02) Thanks [@ardatan](https://github.com/ardatan)! - When a `@stream` list item fails with a non-null error (for example `initialCount: 0` over `[String!]` where index 1 is null), the executor used to cancel earlier stream records under the list path, leave later indexes running when `nulledPaths` was uninitialized on stream-only operations, and prune an enclosing `@defer` payload's empty list placeholder (`{ field: [] }`) once that list path was recorded as nulled. Align stream null-bubble delivery with graphql-js: keep already-resolved earlier items, stop subsequent indexes, and still publish the deferred empty-list payload before the stream error payload.
- Updated dependencies [[`77d599f`](https://github.com/ardatan/graphql-tools/commit/77d599f3f9aea7de2f52eb574c6267d405dcfc24)]:
  - @graphql-tools/utils@13.2.2

## 4.1.7

### Patch Changes

- [#8626](https://github.com/ardatan/graphql-tools/pull/8626) [`cc144f6`](https://github.com/ardatan/graphql-tools/commit/cc144f65952233e0e1a5fc8fba56fb79d585bc1d) Thanks [@dependabot](https://github.com/apps/dependabot)! - dependencies updates:
    - Updated dependency [`@whatwg-node/promise-helpers@^2.0.1` ↗︎](https://www.npmjs.com/package/@whatwg-node/promise-helpers/v/2.0.1) (from `^2.0.0`, in `dependencies`)

- [#8618](https://github.com/ardatan/graphql-tools/pull/8618) [`9f95ac4`](https://github.com/ardatan/graphql-tools/commit/9f95ac4d8a0fd2cc34793e1ce8ec76a0ebde9479) Thanks [@jhonDoe15](https://github.com/jhonDoe15)! - Avoid allocating indexed paths for successful synchronous scalar and enum list items while retaining scalar serialization, error locations, asynchronous completion and incremental delivery behavior.

- [#8628](https://github.com/ardatan/graphql-tools/pull/8628) [`03f8963`](https://github.com/ardatan/graphql-tools/commit/03f8963fe2e0db3c75c679c8cf75686577fce05e) Thanks [@ardatan](https://github.com/ardatan)! - Cache `collectFields` / `collectSubfields` across executions when the document has no variable-conditional `@skip`, `@include`, or `@defer`, so `variableValues` are omitted from the cache key for those documents.
- Updated dependencies [[`cc144f6`](https://github.com/ardatan/graphql-tools/commit/cc144f65952233e0e1a5fc8fba56fb79d585bc1d), [`03f8963`](https://github.com/ardatan/graphql-tools/commit/03f8963fe2e0db3c75c679c8cf75686577fce05e)]:
  - @graphql-tools/utils@13.2.1

## 4.1.6

### Patch Changes

- [#8610](https://github.com/ardatan/graphql-tools/pull/8610) [`7832344`](https://github.com/ardatan/graphql-tools/commit/78323442a11bf391030ec8f998ab2c7e270ba802) Thanks [@ardatan](https://github.com/ardatan)! - Use compact null-prototype maps for per-field execution results.
  
  `executeFields` and `promiseForObject` now allocate result objects with a shared empty constructor then `Object.setPrototypeOf(..., null)`, instead of `Object.create(null)`. Dense responses create many of these maps; the named constructor gives V8 a reusable shape while keeping the same null-prototype semantics.
- Updated dependencies [[`6da2904`](https://github.com/ardatan/graphql-tools/commit/6da2904047c9f50309f3c76ce1f5a93f7c846fd3), [`7770067`](https://github.com/ardatan/graphql-tools/commit/7770067cde22f437bf5d4f30f8cf88060a45efda), [`f956bfe`](https://github.com/ardatan/graphql-tools/commit/f956bfee7871fe0ae10b95cb5ca4132739dc08de)]:
  - @graphql-tools/utils@13.2.0

## 4.1.5

### Patch Changes

- [#8586](https://github.com/ardatan/graphql-tools/pull/8586) [`0554a7f`](https://github.com/ardatan/graphql-tools/commit/0554a7f293bcc52e8ab0b7c28fc3b8ae8962a0d0) Thanks [@ardatan](https://github.com/ardatan)! - Use `fakePromise` / `fakeRejectPromise` for iterator `return` / `throw` / `asyncDispose` instead of unnecessary `async`

## 4.1.4

### Patch Changes

- [#8576](https://github.com/ardatan/graphql-tools/pull/8576) [`e0115d8`](https://github.com/ardatan/graphql-tools/commit/e0115d8ae8fb62e1dd43ee9691ed16b7951ab01d) Thanks [@ardatan](https://github.com/ardatan)! - Abort listeners on a request `AbortSignal` are removed when query/mutation execution finishes, not only when the signal aborts.
  
  `addEventListener('abort', listener, { once: true })` drops the listener only when abort fires. A successful request never aborts, so the function stayed on the signal. A new `AbortController` per request hid this. Reusing one signal (Yoga `useExecutionCancellation()` plus a stitched `buildHTTPExecutor({ fetch: yoga.fetch })` path) left one listener per finished query. Heap snapshots then grew with request count.
  
  ```ts
  const signal = controller.signal;
  
  await execute({ schema, document, signal });
  await execute({ schema, document, signal });
  // the first request's abort listener is now removed
  ```
  
  Subscriptions still keep the listener until abort, so cancel can close the stream.
- Updated dependencies [[`7fbc6e7`](https://github.com/ardatan/graphql-tools/commit/7fbc6e7fc4640985e97be21d17c1f6e025e7021f), [`5ceed9d`](https://github.com/ardatan/graphql-tools/commit/5ceed9d16fc776fb5a8ec7b5cf2d585f3a0b082e)]:
  - @graphql-tools/utils@13.1.3

## 4.1.3

### Patch Changes

- Updated dependencies [[`501109b`](https://github.com/ardatan/graphql-tools/commit/501109b28b5b679a2f3d28a50cdaecc41624bee7)]:
  - @graphql-tools/utils@13.1.2

## 4.1.2

### Patch Changes

- [#6790](https://github.com/ardatan/graphql-tools/pull/6790) [`d54bc77`](https://github.com/ardatan/graphql-tools/commit/d54bc777af18052c63c3674571a84a0eed1d682a) Thanks [@n1ru4l](https://github.com/n1ru4l)! - Executor now collects `@defer` fields the way graphql-js 17 `IncrementalExecutor` does: overlapping fields execute once in the parent group instead of again in the deferred patch. Subsequent payloads only contain fields that were not already delivered. When a field is nulled by error bubbling, deferred and streamed work at or under that path is cancelled (and ancestor patches that would write into the nulled subtree are dropped), matching graphql-js 17 `hasNulledPosition`. Default / non-incremental execution still uses the previous collect path.

## 4.1.1

### Patch Changes

- Updated dependencies [[`f87bdf4`](https://github.com/ardatan/graphql-tools/commit/f87bdf4545ad2ce7e59f5e18a852069c804e18b6)]:
  - @graphql-tools/utils@13.1.1

## 4.1.0

### Minor Changes

- [#8550](https://github.com/ardatan/graphql-tools/pull/8550) [`4db5750`](https://github.com/ardatan/graphql-tools/commit/4db575007172f9295e82c6d233ebd9c5dae9d6b4) Thanks [@ardatan](https://github.com/ardatan)! - `@graphql-tools/executor` can publish both incremental delivery payload formats from one execution kernel. Pass `incrementalSpec: 'v0.1' | 'v0.2'` on `execute` / `subscribe` / `normalizedExecutor` (also on `ExecutionRequest` for `executorFromSchema`). `'v0.1'` remains the default and keeps the existing `path` / `label` patches used with `multipart/mixed;deferSpec=20220824`. `'v0.2'` emits Apollo incremental v0.2 payloads (`pending` with `id` and `path`, `incremental` with `id` and optional `subPath`, `completed`) used with `multipart/mixed;incrementalSpec=v0.2`.
  
  Field execution, `@defer` / `@stream` scheduling, and `AbortSignal` cancellation are shared. Spec-specific JSON is built by a publisher: v0.1 still yields `{ incremental, hasNext }`; v0.2 assigns ids when a pending group is first announced, groups streamed items under one pending path, and reports completion separately. Nested `@defer` patches are collected as children of the parent patch so v0.2 can announce the inner fragment only after the parent is pending, without making the nested fragment wait on the parent's promise (v0.1 sibling completion is unchanged aside from incremental array order).
  
  Publisher state (`Map` / `Set` of ids) is allocated only for `'v0.2'`. `StreamGroup` is created only for v0.2 and only when items are actually streamed. v0.2 stream completion uses an open-count on the group instead of scanning `subsequentPayloads`.
  
  `mergeIncrementalResult` still merges v0.1 `path` / `items` patches. For v0.2 it records `pending` ids on the execution result, writes deferred `data` at `pending.path + subPath`, appends streamed `items` onto the list at `pending.path`, and folds `completed.errors` into `errors`. `visitResult` flattens nested deferred patches so result visiting still sees fields that live under a child `@defer`.

### Patch Changes

- Updated dependencies [[`4db5750`](https://github.com/ardatan/graphql-tools/commit/4db575007172f9295e82c6d233ebd9c5dae9d6b4)]:
  - @graphql-tools/utils@13.1.0

## 4.0.2

### Patch Changes

- Updated dependencies [[`34b740b`](https://github.com/ardatan/graphql-tools/commit/34b740ba11ef58458fd077b12953d9de81221b11)]:
  - @graphql-tools/utils@13.0.2

## 4.0.1

### Patch Changes

- Updated dependencies [[`15efe55`](https://github.com/ardatan/graphql-tools/commit/15efe550f6b8d5c2073dc4ef812031397ddf3506)]:
  - @graphql-tools/utils@13.0.1

## 4.0.0

### Major Changes

- [#8536](https://github.com/ardatan/graphql-tools/pull/8536) [`875d060`](https://github.com/ardatan/graphql-tools/commit/875d0601036cf12b28caa879620372467fceb0b4) Thanks [@ardatan](https://github.com/ardatan)! - BREAKING: stop exporting `getVariableValues` from `@graphql-tools/executor`. Use `graphql`'s `getVariableValues` instead.
  
  Execution now calls graphql-js directly for variable coercion (including GraphQL 17 SDL input-field defaults on omitted variables). The maintained fork and helpers (`values.ts`, `validateInputValue`, etc.) were removed.

## 3.0.0

### Major Changes

- [#8515](https://github.com/ardatan/graphql-tools/pull/8515) [`1d70c62`](https://github.com/ardatan/graphql-tools/commit/1d70c6262952b14d774b3871eee91c450baf89a8) Thanks [@ardatan](https://github.com/ardatan)! - Drop GraphQL v14/v15 support and require Node.js >= 22.18.
  
  - `graphql` peer range is now `^16.0.0 || ^17.0.0`.
  - `engines.node` is now `>=22.18.0` (Node `fs.glob` + Babel 8).
  - Dev tooling and `@graphql-tools/graphql-tag-pluck` move to Babel 8 (`@babel/core` / parser / traverse / types).
  - The standalone `cross-inspect` package is discontinued. Use `inspect` from `@graphql-tools/utils` instead (Node `util.inspect` via `process.getBuiltinModule`, with a small `JSON.stringify` / `String` fallback).
  
  ### Removed `@graphql-tools/utils` exports
  
  | Removed | Use instead |
  | --- | --- |
  | `getArgumentValues` | `import { getArgumentValues } from 'graphql'` |
  | `coerceInputs` / `graphqlJSCompat` | graphql@16+ APIs (`getArgumentValues`, etc.) |
  | `createDeferred` / `createDeferredPromise` | `const { promise, resolve, reject } = Promise.withResolvers()` |
  | `createGraphQLError` | `new GraphQLError(message, options)` from `graphql` |
  | `mapMaybePromise` | `handleMaybePromise` from `@whatwg-node/promise-helpers` |
  | `isPromise` / `fakePromise` / `mapAsyncIterator` / `MaybePromise` | `@whatwg-node/promise-helpers` |
  | `registerAbortSignalListener` / `getAbortPromise` | `AbortSignal` APIs (`throwIfAborted`, `addEventListener('abort', …, { once: true })`, `AbortSignal.any`, …) |
  | `withCancel` / `getAsyncIterableWithCancel` / `getAsyncIteratorWithCancel` | Handle cancellation on the async iterator’s `return()` (or your transport abort path) |
  | `debugTimerStart` / `debugTimerEnd` | Your own timing / `console.time` if needed |
  | `PromiseWithResolvers` (type) | Built-in `PromiseWithResolvers<T>` / return type of `Promise.withResolvers()` |
  
  `inspect` and the WeakMap `memoize1`…`memoize2of5` helpers remain on `@graphql-tools/utils` (inspect is no longer re-exported from `cross-inspect`).
  
  ### File matching (`globby` → `fs.glob`)
  
  Loaders and `@graphql-tools/load-files` now use Node’s `fs.glob` through:
  
  ```ts
  import { matchFiles, matchFilesSync } from '@graphql-tools/load-files';
  ```
  
  Directory symlinks are followed for recursive (`**`) patterns:
  
  - On Node.js ≥26.1 (and ≥24.16 where backported), `fs.glob` `followSymlinks` is used.
  - On older engines, symlink directories are discovered only under each pattern’s literal prefix (not the whole `cwd`) and patterns are re-rooted.
  - Non-recursive / literal patterns skip the symlink walk entirely.
  
  `@graphql-tools/executor` hot-path caches (`collectSubfields`, argument coercion, `@stream` detection) use `memoize2` / `memoize3` from utils. `collectSubFields` in utils stays unmemoized so the executor can own a single memoize3 layer.
  
  ### Errors and other cleanup
  
  - Prefer `new GraphQLError(message, options)` from `graphql`. Experimental schema `coordinate` support remains on `locatedError` / `relocatedError` / `getSchemaCoordinate`.
  - Removed GraphQL versions older than 16 compatibility branches (error construction, validation rule name suffixes, `URL.canParse` fallback).
  - Promise helpers should be imported from `@whatwg-node/promise-helpers` (`handleMaybePromise`, `isPromise`, `fakePromise`, `mapAsyncIterator`, `MaybePromise`) rather than re-exported from utils.

### Patch Changes

- [#8515](https://github.com/ardatan/graphql-tools/pull/8515) [`1d70c62`](https://github.com/ardatan/graphql-tools/commit/1d70c6262952b14d774b3871eee91c450baf89a8) Thanks [@ardatan](https://github.com/ardatan)! - dependencies updates:
    - Updated dependency [`graphql@^16.0.0 || ^17.0.0` ↗︎](https://www.npmjs.com/package/graphql/v/16.0.0) (from `^14.0.0 || ^15.0.0 || ^16.0.0 || ^17.0.0`, in `peerDependencies`)
- Updated dependencies [[`1d70c62`](https://github.com/ardatan/graphql-tools/commit/1d70c6262952b14d774b3871eee91c450baf89a8), [`1d70c62`](https://github.com/ardatan/graphql-tools/commit/1d70c6262952b14d774b3871eee91c450baf89a8)]:
  - @graphql-tools/utils@13.0.0

## 2.1.0

### Minor Changes

- [#8522](https://github.com/ardatan/graphql-tools/pull/8522) [`7e33c9e`](https://github.com/ardatan/graphql-tools/commit/7e33c9eda3404e7d9536d577e24ee91533152775) Thanks [@ardatan](https://github.com/ardatan)! - Support `hideSuggestions` on `ExecutionArgs` and pass it through variable coercion so "Did you mean" suggestions can be omitted from invalid variable errors, matching `graphql@17`.

## 2.0.5

### Patch Changes

- [#8445](https://github.com/ardatan/graphql-tools/pull/8445) [`82457d1`](https://github.com/ardatan/graphql-tools/commit/82457d1f5ba4b4fa7ec475e9cc3713a0b2b139e8) Thanks [@ardatan](https://github.com/ardatan)! - dependencies updates:
    - Updated dependency [`@graphql-tools/utils@^12.0.4` ↗︎](https://www.npmjs.com/package/@graphql-tools/utils/v/12.0.4) (from `^12.0.3`, in `dependencies`)

- [#8471](https://github.com/ardatan/graphql-tools/pull/8471) [`7c71575`](https://github.com/ardatan/graphql-tools/commit/7c7157556fa4f7d2f1471b09584af631f5289154) Thanks [@kruckenberg](https://github.com/kruckenberg)! - Preserve response field order when asynchronous resolvers complete, including in deferred data and streamed items.

- [#8513](https://github.com/ardatan/graphql-tools/pull/8513) [`98673c3`](https://github.com/ardatan/graphql-tools/commit/98673c3531ce0a1b5f5f89e99b3554da5581418d) Thanks [@ardatan](https://github.com/ardatan)! - fix(utils): coerce GraphQL 17 argument defaults in getArgumentValues via local input coercion (defaults, missing variables, nested sources)
- Updated dependencies [[`98673c3`](https://github.com/ardatan/graphql-tools/commit/98673c3531ce0a1b5f5f89e99b3554da5581418d), [`a75d725`](https://github.com/ardatan/graphql-tools/commit/a75d72530f07f6162b45a5627964188cac4cea8b), [`82457d1`](https://github.com/ardatan/graphql-tools/commit/82457d1f5ba4b4fa7ec475e9cc3713a0b2b139e8)]:
  - @graphql-tools/utils@12.1.0

## 2.0.4

### Patch Changes

- Updated dependencies [[`fd95dc9`](https://github.com/ardatan/graphql-tools/commit/fd95dc9c2211ab91d142d58044a80b5f40835b70)]:
  - @graphql-tools/utils@12.0.4

## 2.0.3

### Patch Changes

- Updated dependencies [[`19f5b33`](https://github.com/ardatan/graphql-tools/commit/19f5b3373fd7ace0688d19950fc529ce8347952a)]:
  - @graphql-tools/utils@12.0.3

## 2.0.2

### Patch Changes

- [#8455](https://github.com/ardatan/graphql-tools/pull/8455) [`e0cce45`](https://github.com/ardatan/graphql-tools/commit/e0cce45f04fcc7c3995b9c5f595c85f3a9ff66d7) Thanks [@renovate](https://github.com/apps/renovate)! - dependencies updates:
    - Updated dependency [`@whatwg-node/disposablestack@^0.1.0` ↗︎](https://www.npmjs.com/package/@whatwg-node/disposablestack/v/0.1.0) (from `^0.0.6`, in `dependencies`)

- [#8456](https://github.com/ardatan/graphql-tools/pull/8456) [`b1fbba2`](https://github.com/ardatan/graphql-tools/commit/b1fbba2c52ce6b6d6f0aa92b927654d3eeaa0a8d) Thanks [@renovate](https://github.com/apps/renovate)! - dependencies updates:
    - Updated dependency [`@whatwg-node/promise-helpers@^2.0.0` ↗︎](https://www.npmjs.com/package/@whatwg-node/promise-helpers/v/2.0.0) (from `^1.0.0`, in `dependencies`)
- Updated dependencies [[`b1fbba2`](https://github.com/ardatan/graphql-tools/commit/b1fbba2c52ce6b6d6f0aa92b927654d3eeaa0a8d), [`20d36a5`](https://github.com/ardatan/graphql-tools/commit/20d36a5c6eb8fd5524420988e01a48618c450d70)]:
  - @graphql-tools/utils@12.0.2

## 2.0.1

### Patch Changes

- Updated dependencies [[`60db079`](https://github.com/ardatan/graphql-tools/commit/60db079ef847a3a6cfad6053fee2c8f4021b43aa), [`57e316d`](https://github.com/ardatan/graphql-tools/commit/57e316d1ee21668761d6b8ad7692e494db8ffab4), [`1c1c5a0`](https://github.com/ardatan/graphql-tools/commit/1c1c5a02931d3e444401beef6d6765054d29369d), [`1c1c5a0`](https://github.com/ardatan/graphql-tools/commit/1c1c5a02931d3e444401beef6d6765054d29369d), [`0b9529f`](https://github.com/ardatan/graphql-tools/commit/0b9529f1988fd36186a7c106a6efe0356f1b7f2e)]:
  - @graphql-tools/utils@12.0.1

## 2.0.0

### Major Changes

- [#8346](https://github.com/ardatan/graphql-tools/pull/8346)
  [`2273c21`](https://github.com/ardatan/graphql-tools/commit/2273c21960fa12b59f7793c01ee024b1cef002e6)
  Thanks [@ardatan](https://github.com/ardatan)! - This release adds GraphQL v17 support and aligns
  the existing executor implementation with the latest GraphQL v17 API changes. The following
  changes are included:

  - `getAsyncHelpers` is now available on `GraphQLResolveInfo`. Its `track` method is used whenever
    `waitUntil` is available, as in Yoga's
    [Explicit Resource Management](https://the-guild.dev/graphql/yoga-server/docs/features/explicit-resource-management)
  - `getAbortSignal` is now available on `GraphQLResolveInfo`, matching behavior that was already
    available in this executor implementation, as in Yoga's
    [Execution Cancellation](https://the-guild.dev/graphql/yoga-server/docs/features/execution-cancellation)
  - `GraphQLResolveInfo` automatically aligns `variableValues` according to the GraphQL version for
    better compatibility. In GraphQL v17 and above, `variableValues` follows the wrapped shape
    (`{ coerced, sources }`) expected by GraphQL APIs. In GraphQL v16 and below, `variableValues`
    remains a flat map as in previous versions.
  - If your custom scalar resolvers define `__serialize` and `__parseValue`, they are automatically
    mapped to `coerceOutputValue` and `coerceInputValue` in GraphQL v17.
  - **BREAKING**: `@graphql-tools/executor`'s `getVariableValues` now returns `{ variableValues }`
    on success, where `variableValues` is a `VariableValues` object (`{ coerced, sources }`). On
    failure, it returns `{ errors }`.
  - **BREAKING**: `collectFields`, `shouldIncludeNode`, `getDeferValues`, and `collectSubFields` now
    need a `VariableValues` object instead of `Record<string, any>` for the `variableValues`
    argument.
  - `visitResult` now internally normalizes `ExecutionRequest.variables` into a
    `VariableValues`-compatible shape (`{ coerced, sources }`) before traversing selections.

### Patch Changes

- Updated dependencies
  [[`2273c21`](https://github.com/ardatan/graphql-tools/commit/2273c21960fa12b59f7793c01ee024b1cef002e6)]:
  - @graphql-tools/utils@12.0.0

## 1.5.7

### Patch Changes

- Updated dependencies
  [[`e90719b`](https://github.com/ardatan/graphql-tools/commit/e90719baf08bf1aa7b372759dd197ac27e71dc64)]:
  - @graphql-tools/utils@11.2.2

## 1.5.6

### Patch Changes

- [#8272](https://github.com/ardatan/graphql-tools/pull/8272)
  [`16096f7`](https://github.com/ardatan/graphql-tools/commit/16096f7e566fc6dda420067be218019f2aea271f)
  Thanks [@dependabot](https://github.com/apps/dependabot)! - dependencies updates:
  - Updated dependency
    [`@repeaterjs/repeater@^3.1.0` ↗︎](https://www.npmjs.com/package/@repeaterjs/repeater/v/3.1.0)
    (from `^3.0.4`, in `dependencies`)
- Updated dependencies
  [[`615c1a2`](https://github.com/ardatan/graphql-tools/commit/615c1a27f2a379eac74127815effc8e062bdc47c)]:
  - @graphql-tools/utils@11.2.1

## 1.5.5

### Patch Changes

- Updated dependencies
  [[`2609c94`](https://github.com/ardatan/graphql-tools/commit/2609c94954bff598f0d38aac629a2ec955adbc44)]:
  - @graphql-tools/utils@11.2.0

## 1.5.4

### Patch Changes

- Updated dependencies
  [[`981d461`](https://github.com/ardatan/graphql-tools/commit/981d4618e16c2697a19c96b55d5f84186079f63d)]:
  - @graphql-tools/utils@11.1.1

## 1.5.3

### Patch Changes

- Updated dependencies
  [[`a4b7dce`](https://github.com/ardatan/graphql-tools/commit/a4b7dceaeec9561bf77b8a0804774b604b97b060)]:
  - @graphql-tools/utils@11.1.0

## 1.5.2

### Patch Changes

- Updated dependencies
  [[`ae36a0e`](https://github.com/ardatan/graphql-tools/commit/ae36a0ebc2464665d5be13d167485bf173d96313)]:
  - @graphql-tools/utils@11.0.1

## 1.5.1

### Patch Changes

- Updated dependencies
  [[`6f3776c`](https://github.com/ardatan/graphql-tools/commit/6f3776c06e80aa6b793be9742e9b2453f8746276)]:
  - @graphql-tools/utils@11.0.0

## 1.5.0

### Minor Changes

- [#7588](https://github.com/ardatan/graphql-tools/pull/7588)
  [`2118a80`](https://github.com/ardatan/graphql-tools/commit/2118a80e2658076745ef314fc10e2030d7148394)
  Thanks [@EmrysMyrddin](https://github.com/EmrysMyrddin)! - Add optional schema coordinate in error
  extensions. This extension allows to precisely identify the source of the error by automated tools
  like tracing or monitoring.

  This new feature is opt-in, you have to enable it using `schemaCoordinateInErrors` executor
  option.

  **Caution:** This feature, when enabled, will expose information about your schema. If you need to
  keep your schema private and secret, you should strip this attribute at serialization time before
  sending errors to the client.

  ```ts
  import { parse } from 'graphql'
  import { normalizedExecutor } from '@graphql-tools/executor'
  import { getSchemaCoordinate } from '@graphql-tools/utils'
  import schema from './schema'

  const result = await normalizedExecutor({
    schema,
    document: parse(`...`),
    schemaCoordinateInErrors: true // enable adding schema coordinate to graphql errors
  })

  if (result.errors) {
    for (const error of result.errors) {
      console.log('Error in resolver ', error.coordinate, ':', error.message)
      // or with `getSchemaCoordinate` util, to workaround types if needed
      console.log('Error in resolver', getSchemaCoordinate(error), ':', error.message)
    }
  }
  ```

### Patch Changes

- Updated dependencies
  [[`2118a80`](https://github.com/ardatan/graphql-tools/commit/2118a80e2658076745ef314fc10e2030d7148394)]:
  - @graphql-tools/utils@10.11.0

## 1.4.13

### Patch Changes

- Updated dependencies
  [[`2fe123a`](https://github.com/ardatan/graphql-tools/commit/2fe123aedaa9f996cd30bbffa43dcba864c13bc9)]:
  - @graphql-tools/utils@10.10.3

## 1.4.12

### Patch Changes

- Updated dependencies
  [[`dddc5f6`](https://github.com/ardatan/graphql-tools/commit/dddc5f6cc5fa3208dc14a850e25a183b797a5f71)]:
  - @graphql-tools/utils@10.10.2

## 1.4.11

### Patch Changes

- Updated dependencies
  [[`fbb58b5`](https://github.com/ardatan/graphql-tools/commit/fbb58b51c4993ba9680ce6c2ef7203ab3a142713)]:
  - @graphql-tools/utils@10.10.1

## 1.4.10

### Patch Changes

- Updated dependencies
  [[`fd105f4`](https://github.com/ardatan/graphql-tools/commit/fd105f4e3a81a32050b5a104d1040ffbb86c6ff5),
  [`fded91e`](https://github.com/ardatan/graphql-tools/commit/fded91e34c19cabdcca1bc49146fda1b8fd5661c),
  [`3b99a9b`](https://github.com/ardatan/graphql-tools/commit/3b99a9b6c6f190b2108dc6571bb64a7c3319edd6)]:
  - @graphql-tools/utils@10.10.0

## 1.4.9

### Patch Changes

- Updated dependencies
  [[`32d0457`](https://github.com/ardatan/graphql-tools/commit/32d0457f3fae53b408bd8de459bf4541fcc14a23)]:
  - @graphql-tools/utils@10.9.1

## 1.4.8

### Patch Changes

- Updated dependencies
  [[`22af985`](https://github.com/ardatan/graphql-tools/commit/22af98581e983079ec7e53677b905d3d03117524),
  [`53db005`](https://github.com/ardatan/graphql-tools/commit/53db00540c2549748afdeeb65bb45a6c45ce57d3)]:
  - @graphql-tools/utils@10.9.0

## 1.4.7

### Patch Changes

- [`cb864ad`](https://github.com/ardatan/graphql-tools/commit/cb864adc8f936c92a11e1e948d123f984e3b97fb)
  Thanks [@ardatan](https://github.com/ardatan)! - Fix handling of AggregateError

## 1.4.6

### Patch Changes

- Updated dependencies
  [[`d123e26`](https://github.com/ardatan/graphql-tools/commit/d123e26b30b4febbbe1780bd32773b60e614dbf0)]:
  - @graphql-tools/utils@10.8.6

## 1.4.5

### Patch Changes

- [#6977](https://github.com/ardatan/graphql-tools/pull/6977)
  [`90a717e`](https://github.com/ardatan/graphql-tools/commit/90a717e35a7e4e51da4fe747cb73544f24698fb7)
  Thanks [@ardatan](https://github.com/ardatan)! - In executor, do not use leaking
  `registerAbortSignalListener`, and handle listeners inside the execution context
- Updated dependencies
  [[`90a717e`](https://github.com/ardatan/graphql-tools/commit/90a717e35a7e4e51da4fe747cb73544f24698fb7),
  [`26518de`](https://github.com/ardatan/graphql-tools/commit/26518debfcb668e8feb5fb146271a13da92b778a)]:
  - @graphql-tools/utils@10.8.5

## 1.4.4

### Patch Changes

- [#7001](https://github.com/ardatan/graphql-tools/pull/7001)
  [`746358f`](https://github.com/ardatan/graphql-tools/commit/746358f68e81c9a3cf1ccf4b1a599ae6eae404ca)
  Thanks [@renovate](https://github.com/apps/renovate)! - Improve promise helpers usage

## 1.4.3

### Patch Changes

- Updated dependencies
  [[`155944b`](https://github.com/ardatan/graphql-tools/commit/155944b11e7ff1d8816ba3e9a4e4aa035c81f645)]:
  - @graphql-tools/utils@10.8.4

## 1.4.2

### Patch Changes

- [#6971](https://github.com/ardatan/graphql-tools/pull/6971)
  [`4a2eb14`](https://github.com/ardatan/graphql-tools/commit/4a2eb14d0e3394d3dfbb3d83856500c5fb548285)
  Thanks [@ardatan](https://github.com/ardatan)! - dependencies updates:
  - Added dependency
    [`@whatwg-node/promise-helpers@^1.0.0` ↗︎](https://www.npmjs.com/package/@whatwg-node/promise-helpers/v/1.0.0)
    (to `dependencies`)
  - Removed dependency
    [`value-or-promise@^1.0.12` ↗︎](https://www.npmjs.com/package/value-or-promise/v/1.0.12) (from
    `dependencies`)

- [#6972](https://github.com/ardatan/graphql-tools/pull/6972)
  [`68effb5`](https://github.com/ardatan/graphql-tools/commit/68effb5793299d25dde1d8644092d36bc8d391ef)
  Thanks [@renovate](https://github.com/apps/renovate)! - dependencies updates:
  - Updated dependency
    [`@whatwg-node/disposablestack@^0.0.6` ↗︎](https://www.npmjs.com/package/@whatwg-node/disposablestack/v/0.0.6)
    (from `^0.0.5`, in `dependencies`)
- Updated dependencies
  [[`4a2eb14`](https://github.com/ardatan/graphql-tools/commit/4a2eb14d0e3394d3dfbb3d83856500c5fb548285)]:
  - @graphql-tools/utils@10.8.3

## 1.4.1

### Patch Changes

- Updated dependencies
  [[`3547bba`](https://github.com/ardatan/graphql-tools/commit/3547bbadd3ad4fa01a950fd685345f7c9c934e2f)]:
  - @graphql-tools/utils@10.8.2

## 1.4.0

### Minor Changes

- [#6868](https://github.com/ardatan/graphql-tools/pull/6868)
  [`b53941c`](https://github.com/ardatan/graphql-tools/commit/b53941cb16065dec2e721ebbad3247eea9dcfce4)
  Thanks [@ardatan](https://github.com/ardatan)! - Use `extensions.code` to specify errors

## 1.3.14

### Patch Changes

- Updated dependencies
  [[`651a5dc`](https://github.com/ardatan/graphql-tools/commit/651a5dccb466b04f7fd16561cd264acd306e0711)]:
  - @graphql-tools/utils@10.8.1

## 1.3.13

### Patch Changes

- Updated dependencies
  [[`0a3e193`](https://github.com/ardatan/graphql-tools/commit/0a3e193e1ed70bd744375bfb4a10e515ecf59019),
  [`357b2ee`](https://github.com/ardatan/graphql-tools/commit/357b2ee6eef5e1f3b2b067728e9b167b1c2f82e5)]:
  - @graphql-tools/utils@10.8.0

## 1.3.12

### Patch Changes

- Updated dependencies
  [[`53bb601`](https://github.com/ardatan/graphql-tools/commit/53bb60104782738f51a2c2de42d6da7aba191537),
  [`53bb601`](https://github.com/ardatan/graphql-tools/commit/53bb60104782738f51a2c2de42d6da7aba191537)]:
  - @graphql-tools/utils@10.7.2

## 1.3.11

### Patch Changes

- Updated dependencies
  [[`4912f19`](https://github.com/ardatan/graphql-tools/commit/4912f19b290a06c603b00e268d49abebddc3fd6d)]:
  - @graphql-tools/utils@10.7.1

## 1.3.10

### Patch Changes

- [#6789](https://github.com/ardatan/graphql-tools/pull/6789)
  [`2c70d27`](https://github.com/ardatan/graphql-tools/commit/2c70d276c510be18f7ce9e966c4653ff3c9b2641)
  Thanks [@n1ru4l](https://github.com/n1ru4l)! - Surpress the "possible EventEmitter memory leak
  detected." warning occuring on Node.js when passing a `AbortSignal` to `execute`.

  Each execution will now only set up a single listener on the supplied `AbortSignal`. While the
  warning is harmless it can be misleading, which is the main motivation of this change.

- Updated dependencies
  [[`2c70d27`](https://github.com/ardatan/graphql-tools/commit/2c70d276c510be18f7ce9e966c4653ff3c9b2641)]:
  - @graphql-tools/utils@10.7.0

## 1.3.9

### Patch Changes

- Updated dependencies
  [[`6a8123b`](https://github.com/ardatan/graphql-tools/commit/6a8123be34d3270e4e6a628c7b4ef35fa66f52a1)]:
  - @graphql-tools/utils@10.6.4

## 1.3.8

### Patch Changes

- [`020b9e4`](https://github.com/ardatan/graphql-tools/commit/020b9e47b51f9847bf915de5faefe09dc04d9612)
  Thanks [@ardatan](https://github.com/ardatan)! - \`AbortSignal\` in \`GraphQLResolveInfo\`, and
  \`AbortSignal\` in \`ExecutionRequest\`

- Updated dependencies
  [[`020b9e4`](https://github.com/ardatan/graphql-tools/commit/020b9e47b51f9847bf915de5faefe09dc04d9612)]:
  - @graphql-tools/utils@10.6.3

## 1.3.7

### Patch Changes

- [#6750](https://github.com/ardatan/graphql-tools/pull/6750)
  [`000a320`](https://github.com/ardatan/graphql-tools/commit/000a320052111e653c74438eb4f1a07e922c64af)
  Thanks [@ardatan](https://github.com/ardatan)! - dependencies updates:
  - Updated dependency
    [`@graphql-typed-document-node/core@^3.2.0` ↗︎](https://www.npmjs.com/package/@graphql-typed-document-node/core/v/3.2.0)
    (from `3.2.0`, in `dependencies`)
  - Added dependency
    [`@whatwg-node/disposablestack@^0.0.5` ↗︎](https://www.npmjs.com/package/@whatwg-node/disposablestack/v/0.0.5)
    (to `dependencies`)

## 1.3.6

### Patch Changes

- [#6662](https://github.com/ardatan/graphql-tools/pull/6662)
  [`696a0d5`](https://github.com/ardatan/graphql-tools/commit/696a0d5ac9232baebe730226fe9ea9d6e3b98679)
  Thanks [@renovate](https://github.com/apps/renovate)! - dependencies updates:
  - Updated dependency
    [`@graphql-tools/utils@^10.6.1` ↗︎](https://www.npmjs.com/package/@graphql-tools/utils/v/10.6.1)
    (from `^10.6.0`, in `dependencies`)
- Updated dependencies
  [[`1b24656`](https://github.com/ardatan/graphql-tools/commit/1b24656d3d13274820e52bede56991b0c54e8060)]:
  - @graphql-tools/utils@10.6.2

## 1.3.5

### Patch Changes

- Updated dependencies
  [[`1e02935`](https://github.com/ardatan/graphql-tools/commit/1e0293562961fb12b267235e5aa6d0e83d0e7d0f)]:
  - @graphql-tools/utils@10.6.1

## 1.3.4

### Patch Changes

- Updated dependencies
  [[`414e404`](https://github.com/ardatan/graphql-tools/commit/414e404a06478ea8ddd1065bd765de14af0f6c43)]:
  - @graphql-tools/utils@10.6.0

## 1.3.3

### Patch Changes

- Updated dependencies
  [[`dc5043b`](https://github.com/ardatan/graphql-tools/commit/dc5043bb7c9afaca907c242eb6bf65e8019d79c4)]:
  - @graphql-tools/utils@10.5.6

## 1.3.2

### Patch Changes

- Updated dependencies
  [[`cf2ce5e`](https://github.com/ardatan/graphql-tools/commit/cf2ce5ed4773087cc324599f2812f4fb91398b21)]:
  - @graphql-tools/utils@10.5.5

## 1.3.1

### Patch Changes

- [#6420](https://github.com/ardatan/graphql-tools/pull/6420)
  [`a867bbc`](https://github.com/ardatan/graphql-tools/commit/a867bbc9b5b91e89a09447797b4c02e22e47ddb4)
  Thanks [@ardatan](https://github.com/ardatan)! - `mapAsyncIterator` now accepts `AsyncIterable`

- Updated dependencies
  [[`a867bbc`](https://github.com/ardatan/graphql-tools/commit/a867bbc9b5b91e89a09447797b4c02e22e47ddb4)]:
  - @graphql-tools/utils@10.3.4

## 1.3.0

### Minor Changes

- [`33e8146`](https://github.com/ardatan/graphql-tools/commit/33e8146e33aa17790ee76d14e52f62c684ee1b16)
  Thanks [@ardatan](https://github.com/ardatan)! - Ability to create critical errors that prevents
  to return a partial results

  ```ts
  import { CRITICAL_ERROR } from '@graphql-tools/executor'

  const schema = makeExecutableSchema({
    typeDefs: `
      type Query {
        hello: String
      }
    `,
    resolvers: {
      Query: {
        hello: () =>
          new GraphQLError('Critical error', {
            extensions: {
              [CRITICAL_ERROR]: true
            }
          })
      }
    }
  })
  ```

  This will prevent to return a partial results and will return an error instead.

  ```ts
  const result = await execute({
    schema,
    document: parse(`{ hello }`)
  })

  expect(result).toEqual({
    errors: [
      {
        message: 'Critical error'
      }
    ],
    data: null // Instead of { hello: null }
  })
  ```

## 1.2.8

### Patch Changes

- [#6306](https://github.com/ardatan/graphql-tools/pull/6306)
  [`74f995f`](https://github.com/ardatan/graphql-tools/commit/74f995f17dfea6385e08bcdd662e7ad6fcfb5dfa)
  Thanks [@n1ru4l](https://github.com/n1ru4l)! - Properly propagate the original error in custom
  scalars.

  Errors thrown in the `parseValue` function for custom scalars were not propagated correctly using
  the `originalError` property of the `GraphQLError` on invalid input. As a result, error codes from
  the `extensions.code` were not propagated correctly.

- Updated dependencies
  [[`66c99d9`](https://github.com/ardatan/graphql-tools/commit/66c99d9c9e480cc4e1569b032952caea0ff69c0c)]:
  - @graphql-tools/utils@10.2.3

## 1.2.7

### Patch Changes

- [#6280](https://github.com/ardatan/graphql-tools/pull/6280)
  [`7dcd0af`](https://github.com/ardatan/graphql-tools/commit/7dcd0affcae14d8798426f3e2556b91a19df5986)
  Thanks [@ardatan](https://github.com/ardatan)! - Since the executor is version agnostic, it should
  respect the schemas created with older versions.

  So if a type resolver returns a type instead of type name which is required since `graphql@16`,
  the executor should handle it correctly.

  See the following example:

  ```ts
  // Assume that the following code is executed with `graphql@15`
  import { execute } from '@graphql-tools/executor'

  const BarType = new GraphQLObjectType({
    name: 'Bar',
    fields: {
      bar: {
        type: GraphQLString,
        resolve: () => 'bar'
      }
    }
  })
  const BazType = new GraphQLObjectType({
    name: 'Baz',
    fields: {
      baz: {
        type: GraphQLString,
        resolve: () => 'baz'
      }
    }
  })
  const BarBazType = new GraphQLUnionType({
    name: 'BarBaz',
    types: [BarType, BazType],
    // This is the resolver that returns the type instead of type name
    resolveType(obj) {
      if ('bar' in obj) {
        return BarType
      }
      if ('baz' in obj) {
        return BazType
      }
    }
  })
  const QueryType = new GraphQLObjectType({
    name: 'Query',
    fields: {
      barBaz: {
        type: BarBazType,
        resolve: () => ({ bar: 'bar' })
      }
    }
  })
  const schema = new GraphQLSchema({
    query: QueryType
  })

  const result = await execute({
    schema,
    document: parse(/* GraphQL */ `
      query {
        barBaz {
          ... on Bar {
            bar
          }
          ... on Baz {
            baz
          }
        }
      }
    `)
  })

  expect(result).toEqual({
    data: {
      barBaz: {
        bar: 'bar'
      }
    }
  })
  ```

## 1.2.6

### Patch Changes

- [#6038](https://github.com/ardatan/graphql-tools/pull/6038)
  [`02dd9ac`](https://github.com/ardatan/graphql-tools/commit/02dd9ac2ee92f6e390098a91753c1bcf5ef71cbc)
  Thanks [@ardatan](https://github.com/ardatan)! - Some libraries like `undici` throw objects that
  are not `Error` instances when the response is tried to parse as JSON but failed. In that case,
  executor prints an error like below;

  ```
  NonErrorThrown: Unexpected error value: {...}
  at toError (/usr/src/app/node_modules/graphql/jsutils/toError.js:16:7)
  at locatedError (/usr/src/app/node_modules/graphql/error/locatedError.js:20:46)
  at /usr/src/app/node_modules/@graphql-tools/executor/cjs/execution/execute.js:330:58
  at processTicksAndRejections (node:internal/process/task_queues:95:5)
  at async /usr/src/app/node_modules/@graphql-tools/executor/cjs/execution/promiseForObject.js:18:35
  at async Promise.all (index 0)
  ```

  But actually the shape of the object matches the `Error` interface. In that case, the executor now
  coerces the object to an `Error` instance by taking `message`, `stack`, `name` and `cause`
  properties. So the user will get the error correctly.

## 1.2.5

### Patch Changes

- [#6020](https://github.com/ardatan/graphql-tools/pull/6020)
  [`b07be2b`](https://github.com/ardatan/graphql-tools/commit/b07be2b2f588345f85167776e8d31e976b110e1f)
  Thanks [@n1ru4l](https://github.com/n1ru4l)! - Correctly raise `AbortError` for defer payloads

## 1.2.4

### Patch Changes

- [#6009](https://github.com/ardatan/graphql-tools/pull/6009)
  [`14a001e`](https://github.com/ardatan/graphql-tools/commit/14a001e7b82aa30371bb97c33cf0b5c145270ddf)
  Thanks [@n1ru4l](https://github.com/n1ru4l)! - correctly raise abort exception for Promise and
  sync execution

## 1.2.3

### Patch Changes

- [#6006](https://github.com/ardatan/graphql-tools/pull/6006)
  [`a5364eb`](https://github.com/ardatan/graphql-tools/commit/a5364eb0723376ad67492369415e17c7d4568d77)
  Thanks [@n1ru4l](https://github.com/n1ru4l)! - fix rejecting when canceling async iterable
  returned from normalized executor

## 1.2.2

### Patch Changes

- [#5965](https://github.com/ardatan/graphql-tools/pull/5965)
  [`3e10da6`](https://github.com/ardatan/graphql-tools/commit/3e10da6b2bf97bdf40317a6d88a0cc6412fd0974)
  Thanks [@n1ru4l](https://github.com/n1ru4l)! - revert subscription event source error handling to
  graphql-js behaviour

- Updated dependencies
  [[`baf3c28`](https://github.com/ardatan/graphql-tools/commit/baf3c28f43dcfafffd15386daeb153bc2895c1b3)]:
  - @graphql-tools/utils@10.1.1

## 1.2.1

### Patch Changes

- [#5913](https://github.com/ardatan/graphql-tools/pull/5913)
  [`83c0af0`](https://github.com/ardatan/graphql-tools/commit/83c0af0713ff2ce55ccfb97a1810ecfecfeab703)
  Thanks [@enisdenjo](https://github.com/enisdenjo)! - dependencies updates:
  - Updated dependency
    [`@graphql-tools/utils@^10.0.13` ↗︎](https://www.npmjs.com/package/@graphql-tools/utils/v/10.0.13)
    (from `^10.0.8`, in `dependencies`)

## 1.2.0

### Minor Changes

- [#5291](https://github.com/ardatan/graphql-tools/pull/5291)
  [`ae20c707`](https://github.com/ardatan/graphql-tools/commit/ae20c707b2edcfc0ee6112236bbd22de5fbd0c78)
  Thanks [@ardatan](https://github.com/ardatan)! - Accept `AbortSignal` in ExecutionArgs

## 1.1.0

### Minor Changes

- [#5295](https://github.com/ardatan/graphql-tools/pull/5295)
  [`b255b62c`](https://github.com/ardatan/graphql-tools/commit/b255b62c9e79076648b4d3a710584a237dead529)
  Thanks [@n1ru4l](https://github.com/n1ru4l)! - Ensure errors thrown within scalars serialize
  function are mapped to `Error`.

## 1.0.0

### Major Changes

- [#5274](https://github.com/ardatan/graphql-tools/pull/5274)
  [`944a68e8`](https://github.com/ardatan/graphql-tools/commit/944a68e8becf9c86b4c97fd17c372d98a285b955)
  Thanks [@ardatan](https://github.com/ardatan)! - Drop Node 14 support. Require Node.js `>= 16`

### Patch Changes

- Updated dependencies
  [[`944a68e8`](https://github.com/ardatan/graphql-tools/commit/944a68e8becf9c86b4c97fd17c372d98a285b955),
  [`944a68e8`](https://github.com/ardatan/graphql-tools/commit/944a68e8becf9c86b4c97fd17c372d98a285b955)]:
  - @graphql-tools/utils@10.0.0

## 0.0.20

### Patch Changes

- [#5215](https://github.com/ardatan/graphql-tools/pull/5215)
  [`88244048`](https://github.com/ardatan/graphql-tools/commit/882440487551abcb5bdd4f626f3b56ac2e886f11)
  Thanks [@ardatan](https://github.com/ardatan)! - Improve `promiseForObject`

- [#5220](https://github.com/ardatan/graphql-tools/pull/5220)
  [`8e80b689`](https://github.com/ardatan/graphql-tools/commit/8e80b6893d2342353731610d5da9db633d806083)
  Thanks [@ardatan](https://github.com/ardatan)! - Performance improvements

## 0.0.19

### Patch Changes

- [#5202](https://github.com/ardatan/graphql-tools/pull/5202)
  [`05c97eb8`](https://github.com/ardatan/graphql-tools/commit/05c97eb888cd4b1ffbd9adb32722cd5b609292a0)
  Thanks [@ardatan](https://github.com/ardatan)! - dependencies updates:
  - Updated dependency
    [`@repeaterjs/repeater@^3.0.4` ↗︎](https://www.npmjs.com/package/@repeaterjs/repeater/v/3.0.4)
    (from `3.0.4`, in `dependencies`)
  - Updated dependency
    [`value-or-promise@^1.0.12` ↗︎](https://www.npmjs.com/package/value-or-promise/v/1.0.12) (from
    `1.0.12`, in `dependencies`)

## 0.0.18

### Patch Changes

- [#5187](https://github.com/ardatan/graphql-tools/pull/5187)
  [`91a895be`](https://github.com/ardatan/graphql-tools/commit/91a895bea32dc4226da08e8981ded3f55f4c53f3)
  Thanks [@ardatan](https://github.com/ardatan)! - Handle errors thrown from the field subscriber

## 0.0.17

### Patch Changes

- [`1c95368a`](https://github.com/ardatan/graphql-tools/commit/1c95368aea868be537d956ba5e994cde58dfee41)
  Thanks [@ardatan](https://github.com/ardatan)! - Use ranged versions for dependencies

## 0.0.16

### Patch Changes

- [#5112](https://github.com/ardatan/graphql-tools/pull/5112)
  [`828fbf93`](https://github.com/ardatan/graphql-tools/commit/828fbf93ff317d00577c9a94402736bac5f4be39)
  Thanks [@renovate](https://github.com/apps/renovate)! - dependencies updates:
  - Updated dependency
    [`@graphql-typed-document-node/core@3.2.0` ↗︎](https://www.npmjs.com/package/@graphql-typed-document-node/core/v/3.2.0)
    (from `3.1.2`, in `dependencies`)

## 0.0.15

### Patch Changes

- [#5065](https://github.com/ardatan/graphql-tools/pull/5065)
  [`77c1002e`](https://github.com/ardatan/graphql-tools/commit/77c1002e2165a913508fb505513f9289db4f8cd3)
  Thanks [@renovate](https://github.com/apps/renovate)! - dependencies updates:
  - Updated dependency
    [`@graphql-typed-document-node/core@3.1.2` ↗︎](https://www.npmjs.com/package/@graphql-typed-document-node/core/v/3.1.2)
    (from `3.1.1`, in `dependencies`)

## 0.0.14

### Patch Changes

- Updated dependencies
  [[`b5c8f640`](https://github.com/ardatan/graphql-tools/commit/b5c8f6407b74466ed0d2989000458cb59239e9af)]:
  - @graphql-tools/utils@9.2.1

## 0.0.13

### Patch Changes

- Updated dependencies
  [[`a94217e9`](https://github.com/ardatan/graphql-tools/commit/a94217e920c5d6237471ab6ad4d96cf230984177),
  [`62d074be`](https://github.com/ardatan/graphql-tools/commit/62d074be48779b1e096e056ca1233822c421dc99)]:
  - @graphql-tools/utils@9.2.0

## 0.0.12

### Patch Changes

- [#4943](https://github.com/ardatan/graphql-tools/pull/4943)
  [`a4d36fcc`](https://github.com/ardatan/graphql-tools/commit/a4d36fccce6113843a55b77c96328727f4c748bc)
  Thanks [@renovate](https://github.com/apps/renovate)! - dependencies updates:
  - Updated dependency
    [`value-or-promise@1.0.12` ↗︎](https://www.npmjs.com/package/value-or-promise/v/1.0.12) (from
    `1.0.11`, in `dependencies`)
- Updated dependencies
  [[`e3ec35ed`](https://github.com/ardatan/graphql-tools/commit/e3ec35ed27d4a329739c8da6be06ce74c8f25591)]:
  - @graphql-tools/utils@9.1.4

## 0.0.11

### Patch Changes

- Updated dependencies
  [[`904fe770`](https://github.com/ardatan/graphql-tools/commit/904fe770a355ee3d79464c3bbf0375d2dcd64759)]:
  - @graphql-tools/utils@9.1.3

## 0.0.10

### Patch Changes

- Updated dependencies
  [[`13c24883`](https://github.com/ardatan/graphql-tools/commit/13c24883004d5330f7402cb20566e37535c5729b)]:
  - @graphql-tools/utils@9.1.2

## 0.0.9

### Patch Changes

- Updated dependencies
  [[`7411a5e7`](https://github.com/ardatan/graphql-tools/commit/7411a5e71a8138d9ccfe907b1fb01e62fcbb0cdb)]:
  - @graphql-tools/utils@9.1.1

## 0.0.8

### Patch Changes

- [#4837](https://github.com/ardatan/graphql-tools/pull/4837)
  [`1d3856dc`](https://github.com/ardatan/graphql-tools/commit/1d3856dccaaafe2da96c91dd38dcce356bc734a3)
  Thanks [@ardatan](https://github.com/ardatan)! - Fix backpressure logic in normalizedExecutor

## 0.0.7

### Patch Changes

- Updated dependencies
  [[`c0639dd0`](https://github.com/ardatan/graphql-tools/commit/c0639dd0065db1b5bcedaabf58b11945714bab8d)]:
  - @graphql-tools/utils@9.1.0

## 0.0.6

### Patch Changes

- Updated dependencies
  [[`d83b1960`](https://github.com/ardatan/graphql-tools/commit/d83b19605be71481ccf8effd80d5254423ea811a)]:
  - @graphql-tools/utils@9.0.1

## 0.0.5

### Patch Changes

- [#4814](https://github.com/ardatan/graphql-tools/pull/4814)
  [`79e5554b`](https://github.com/ardatan/graphql-tools/commit/79e5554b524d1404f70c932cb43bdd55869ddfff)
  Thanks [@renovate](https://github.com/apps/renovate)! - dependencies updates:
  - Updated dependency
    [`value-or-promise@1.0.11` ↗︎](https://www.npmjs.com/package/value-or-promise/v/1.0.11) (from
    `1.0.1`, in `dependencies`)

- [#4811](https://github.com/ardatan/graphql-tools/pull/4811)
  [`185f1e97`](https://github.com/ardatan/graphql-tools/commit/185f1e9738fbd53a894948d769e827a6e9e0ff60)
  Thanks [@owenallenaz](https://github.com/owenallenaz)! - add `tslib` as a dependency

## 0.0.4

### Patch Changes

- [`f47f3559`](https://github.com/ardatan/graphql-tools/commit/f47f35593d4e5b785359f4d5dbdb2981156fecba)
  Thanks [@ardatan](https://github.com/ardatan)! - Do not push the following result until the latest
  one consumed

## 0.0.3

### Patch Changes

- [#4796](https://github.com/ardatan/graphql-tools/pull/4796)
  [`80836fa7`](https://github.com/ardatan/graphql-tools/commit/80836fa78af3c6e61c61fe4d3bc52831b2c58931)
  Thanks [@saihaj](https://github.com/saihaj)! - dependencies updates:
  - Added dependency
    [`@repeaterjs/repeater@3.0.4` ↗︎](https://www.npmjs.com/package/@repeaterjs/repeater/v/3.0.4) (to
    `dependencies`)
  - Added dependency
    [`value-or-promise@1.0.1` ↗︎](https://www.npmjs.com/package/value-or-promise/v/1.0.1) (to
    `dependencies`)

- [#4796](https://github.com/ardatan/graphql-tools/pull/4796)
  [`80836fa7`](https://github.com/ardatan/graphql-tools/commit/80836fa78af3c6e61c61fe4d3bc52831b2c58931)
  Thanks [@saihaj](https://github.com/saihaj)! - get defer stream from graphql-js

- Updated dependencies
  [[`80836fa7`](https://github.com/ardatan/graphql-tools/commit/80836fa78af3c6e61c61fe4d3bc52831b2c58931),
  [`8f6d3efc`](https://github.com/ardatan/graphql-tools/commit/8f6d3efc92b25236f5a3a761ea7ba2f0a7c7f550),
  [`80836fa7`](https://github.com/ardatan/graphql-tools/commit/80836fa78af3c6e61c61fe4d3bc52831b2c58931),
  [`80836fa7`](https://github.com/ardatan/graphql-tools/commit/80836fa78af3c6e61c61fe4d3bc52831b2c58931),
  [`80836fa7`](https://github.com/ardatan/graphql-tools/commit/80836fa78af3c6e61c61fe4d3bc52831b2c58931)]:
  - @graphql-tools/utils@9.0.0

## 0.0.2

### Patch Changes

- Updated dependencies
  [[`f7daf777`](https://github.com/ardatan/graphql-tools/commit/f7daf7777cc214801886e4a45c0389bc5837d175)]:
  - @graphql-tools/utils@8.13.1

## 0.0.1

### Patch Changes

- [#4778](https://github.com/ardatan/graphql-tools/pull/4778)
  [`df5848b8`](https://github.com/ardatan/graphql-tools/commit/df5848b85102827f004f23aded7cf802cdcde00f)
  Thanks [@saihaj](https://github.com/saihaj)! - initial release

- Updated dependencies
  [[`df5848b8`](https://github.com/ardatan/graphql-tools/commit/df5848b85102827f004f23aded7cf802cdcde00f),
  [`df5848b8`](https://github.com/ardatan/graphql-tools/commit/df5848b85102827f004f23aded7cf802cdcde00f),
  [`df5848b8`](https://github.com/ardatan/graphql-tools/commit/df5848b85102827f004f23aded7cf802cdcde00f)]:
  - @graphql-tools/utils@8.13.0
