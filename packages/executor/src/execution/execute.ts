import {
  assertValidSchema,
  defaultFieldResolver,
  defaultTypeResolver,
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  getArgumentValues,
  getVariableValues,
  GraphQLAbstractType,
  GraphQLError,
  GraphQLField,
  GraphQLFieldResolver,
  GraphQLLeafType,
  GraphQLList,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLSchema,
  GraphQLString,
  isAbstractType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  Kind,
  OperationDefinitionNode,
  SchemaMetaFieldDef,
  SelectionSetNode,
  TypeMetaFieldDef,
  TypeNameMetaFieldDef,
} from 'graphql';
import {
  collectFields as _collectFields,
  collectSubFields as _collectSubfields,
  addPath,
  collectFieldsDependsOnVariables,
  getDefinedRootType,
  getDirectiveValues,
  GraphQLResolveInfo,
  GraphQLStreamDirective,
  inspect,
  isAsyncIterable,
  isIterableObject,
  isObjectLike,
  locatedError,
  Maybe,
  memoize2,
  memoize3,
  memoize4,
  Path,
  pathToArray,
  promiseReduce,
  VariableValues,
  type FieldsAndPatches,
} from '@graphql-tools/utils';
import { TypedDocumentNode } from '@graphql-typed-document-node/core';
import { handleMaybePromise, isPromise, type MaybePromise } from '@whatwg-node/promise-helpers';
import { coerceError } from './coerceError.js';
import { CompactExecutionResultMap } from './compactExecutionResultMap.js';
import { completeLeafValue, locateListItemError } from './completeShared.js';
import {
  compileConditionalSelectionSet,
  type ConditionalCollectProgram,
  type ConditionalFieldEntry,
} from './conditionalCollect.js';
import type {
  ExecuteArgs,
  ExecutionArgsShared,
  ExecutionContext,
  ExecutionPlan,
  IncrementalExecutionResults,
  InitialIncrementalExecutionResult,
  SingularExecutionResult,
} from './executeTypes.js';
import {
  cancelAsyncPayload,
  collectInitialPending,
  createIncrementalPublisherState,
  createStreamGroupIfV02,
  DeferredFragmentRecord,
  isAtOrUnderNulledPath,
  pathStartsWith,
  StreamRecord,
  yieldSubsequentPayloads,
  type AsyncPayloadRecord,
  type StreamGroup,
} from './incremental.js';
import {
  buildExecutionPlan,
  collectIncrementalFields,
  collectIncrementalSubfields,
  groupedFieldSetToFieldMap,
  rootDeferUsage,
  type DeferUsage,
  type DeferUsageSet,
  type GroupedFieldSet,
} from './incrementalCollect.js';
import { invariant } from './invariant.js';
import {
  asInternalExecutionPlan,
  compileExecutionPlan as compileInternalExecutionPlan,
  filterPlannedExecutions,
  getPlannedFieldPlan,
  getPlannedSubfieldExecutions,
  getPlannedSubfields,
  isExecutionPlan as isCompiledExecutionPlan,
  isExecutionPlanningEnabled,
  resolvePlanForExecute,
  type ArgumentReader,
  type CompileExecutionPlanArgs,
  type FieldPlan,
  type InternalExecutionPlan,
  type LeafListFieldPlan,
  type ListFieldPlan,
  type ObjectFieldPlan,
  type PlannedFieldExecution,
  type StampedPlannedExecutions,
} from './plan.js';
import { PlannedWorkRunner } from './plannedWorkRunner.js';
import { EMPTY_ARGS, EMPTY_VARIABLE_VALUES, isGraphQL17 } from './planShared.js';
import { promiseForObject } from './promiseForObject.js';
import { ALWAYS_INCLUDE } from './skipIncludePredicates.js';

export { defaultFieldResolver, defaultTypeResolver };

/**
 * Mark a field-local thenable's rejection as observed without consuming it for
 * the normal join. Needed when a root runner can throw / settle before
 * `promiseForObject` attaches handlers.
 */
function observeFieldLocalPromise(promise: PromiseLike<unknown>): void {
  Promise.resolve(promise).then(
    () => undefined,
    () => undefined,
  );
}

/** Observe a derived pendingFieldWork promise so sibling NonNull throws that
 * skip finishThinObjectPartial's Promise.all join cannot leave it unhandled. */
function observePendingFieldWork(promise: Promise<void>): Promise<void> {
  observeFieldLocalPromise(promise);
  return promise;
}

/**
 * Join a thenable with identity/coerce handlers. If `.then` completes inline
 * with a non-thenable value *and* does not return another thenable, return
 * sync — do not wrap in `Promise.resolve` (that breaks `executeSync`).
 * When `.then` returns a thenable after an inline callback (e.g. rejected
 * native Promise), still join that return value — classic does not abandon it.
 */
function joinRetainedChain(
  thenable: PromiseLike<unknown>,
):
  | { kind: 'sync'; value: unknown }
  | { kind: 'sync-reject'; reason: unknown }
  | { kind: 'async'; promise: Promise<unknown> } {
  let sawSync = false;
  let syncValue: unknown;
  let syncReject: unknown;
  let rejectedSync = false;
  let joined: unknown;
  try {
    joined = thenable.then(
      value => {
        if (!sawSync) {
          sawSync = true;
          syncValue = value;
        }
        return value;
      },
      (reason: unknown) => {
        if (!sawSync) {
          sawSync = true;
          rejectedSync = true;
          syncReject = reason;
        }
        throw reason instanceof Error ? reason : coerceError(reason);
      },
    );
  } catch (rawError) {
    return { kind: 'sync-reject', reason: rawError };
  }
  // Prefer a returned thenable over an inline sync value — a chain may call
  // onFulfilled sync and still return a pending/rejected Promise.
  let joinedIsPromise = false;
  try {
    joinedIsPromise = joined != null && isPromise(joined);
  } catch (rawError) {
    return { kind: 'sync-reject', reason: rawError };
  }
  if (joinedIsPromise) {
    // Promise.resolve(actualPromise) returns the same promise (no extra probe
    // of .catch/.finally that could throw outside the field boundary).
    return { kind: 'async', promise: Promise.resolve(joined as PromiseLike<unknown>) };
  }
  if (sawSync) {
    if (rejectedSync) {
      return { kind: 'sync-reject', reason: syncReject };
    }
    let valueIsPromise = false;
    try {
      valueIsPromise = isPromise(syncValue);
    } catch (rawError) {
      return { kind: 'sync-reject', reason: rawError };
    }
    if (!valueIsPromise) {
      return { kind: 'sync', value: syncValue };
    }
    return { kind: 'async', promise: Promise.resolve(syncValue as PromiseLike<unknown>) };
  }
  return { kind: 'sync', value: joined };
}

/**
 * Attach completion to a retained thenable via `.then` directly so an
 * inline-fulfilling thenable stays synchronous (classic executeField).
 * `Promise.resolve(thenable)` would defer to a microtask and reorder siblings.
 * When `.then` returns another thenable (e.g. fulfill inline then reject),
 * join that chain — do not abandon it after a sync fulfillment value.
 * If the returned chain also completes inline, stay sync (executeSync parity).
 */
function completeRetainedThenable(
  thenable: PromiseLike<unknown>,
  onFulfilled: (value: unknown) => MaybePromise<unknown>,
):
  | { kind: 'sync'; value: unknown }
  | { kind: 'sync-reject'; reason: unknown }
  | { kind: 'async'; promise: Promise<unknown> } {
  let sawSync = false;
  let syncValue: unknown;
  let syncReject: unknown;
  let rejectedSync = false;
  let chain: unknown;
  try {
    chain = thenable.then(
      value => {
        try {
          const completed = onFulfilled(value);
          if (!sawSync) {
            sawSync = true;
            syncValue = completed;
          }
          return completed;
        } catch (rawError) {
          if (!sawSync) {
            sawSync = true;
            rejectedSync = true;
            syncReject = rawError;
          }
          throw rawError;
        }
      },
      (reason: unknown) => {
        if (!sawSync) {
          sawSync = true;
          rejectedSync = true;
          syncReject = reason;
        }
        throw reason instanceof Error ? reason : coerceError(reason);
      },
    );
  } catch (rawError) {
    // Sync throw from then() / inline onFulfilled when the thenable rethrows.
    return { kind: 'sync-reject', reason: rawError };
  }
  // Returned chain may still reject after an inline fulfillment — join it.
  // Attach inside this boundary (do not Promise.resolve first): sync then()
  // throws and then-getter probes must stay on this field, before siblings.
  let chainIsPromise = false;
  try {
    chainIsPromise = chain != null && isPromise(chain);
  } catch (rawError) {
    return { kind: 'sync-reject', reason: rawError };
  }
  if (chainIsPromise) {
    return joinRetainedChain(chain as PromiseLike<unknown>);
  }
  if (sawSync) {
    if (rejectedSync) {
      return { kind: 'sync-reject', reason: syncReject };
    }
    let valueIsPromise = false;
    try {
      valueIsPromise = isPromise(syncValue);
    } catch (rawError) {
      return { kind: 'sync-reject', reason: rawError };
    }
    if (!valueIsPromise) {
      return { kind: 'sync', value: syncValue };
    }
    return joinRetainedChain(syncValue as PromiseLike<unknown>);
  }
  // then() returned a non-thenable without invoking callbacks (e.g. null).
  // Do not call .then on it — classic treats the return as the field value.
  return { kind: 'sync', value: chain };
}

/**
 * Rejection handler for a retained object-field thenable: locate at childPath,
 * unwrap AggregateError CRITICAL, and honor NonNull by throwing a located error
 * (preserve a deeper GraphQLError path when present).
 */
function handleRetainedObjectThenableRejection(
  exeContext: ExecutionContext,
  fieldPlan: ObjectFieldPlan,
  fieldNodes: Array<FieldNode>,
  childPath: Path,
  parentType: GraphQLObjectType,
  bubbled: unknown,
  write: (value: unknown) => void,
): void {
  exeContext.signal?.throwIfAborted();
  const locate = (rawError: unknown): GraphQLError =>
    locatedError(
      coerceError(rawError),
      fieldNodes,
      pathToArray(childPath),
      exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
    );
  // With propagation disabled, NonNull still nulls only this field (classic
  // handleFieldError). CRITICAL_ERROR still escapes via the aggregate-aware
  // handler below.
  if (fieldPlan.nonNull && exeContext.errorPropagation) {
    // Unwrap AggregateError before locate — CRITICAL_ERROR lives on constituents
    // (classic executeField unwraps; wrapper itself is not critical).
    if (bubbled instanceof AggregateError && bubbled.errors.length > 0) {
      bubbled = bubbled.errors[0];
    }
    if (
      bubbled instanceof GraphQLError &&
      Array.isArray(bubbled.path) &&
      bubbled.path.length > pathToArray(childPath).length
    ) {
      throw bubbled;
    }
    throw locate(bubbled);
  }
  write(
    handleThinObjectListResolverError(
      bubbled,
      locate,
      fieldPlan.returnType,
      exeContext.errors,
      exeContext.errorPropagation,
    ),
  );
}

/**
 * Resolve the operation the request would select, or null when ambiguous /
 * missing. Used to validate explicit knownPlan overrides against the request.
 */
function selectedOperationNode(
  document: DocumentNode,
  operationName: string | null | undefined,
): OperationDefinitionNode | null {
  let operation: OperationDefinitionNode | undefined;
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION) {
      continue;
    }
    if (operationName == null) {
      if (operation !== undefined) {
        return null;
      }
      operation = definition;
    } else if (definition.name?.value === operationName) {
      operation = definition;
    }
  }
  return operation ?? null;
}

/** Drop cached plans for a document (schema mutation / tests / benches). */
export {
  clearExecutionPlanCache,
  isExecutionPlanningEnabled,
  setExecutionPlanningEnabled,
} from './plan.js';

/**
 * Built-in GraphQLString.serialize captured at module load. The String leaf
 * fast-path must compare against this identity so a replaced
 * `GraphQLString.serialize` (or any other scalar) does not skip real coerce.
 */
const GRAPHQL_STRING_SERIALIZE = GraphQLString.serialize;

export type { CompletedResult, PendingResult } from './incremental.js';

export type {
  ExecuteArgs,
  ExecutionArgs,
  ExecutionArgsShared,
  ExecutionArgsWithDocument,
  ExecutionArgsWithPlan,
  ExecutionContext,
  ExecutionPlan,
  FormattedExecutionResult,
  FormattedIncrementalDeferResult,
  FormattedIncrementalResult,
  FormattedIncrementalStreamResult,
  FormattedInitialIncrementalExecutionResult,
  FormattedSubsequentIncrementalExecutionResult,
  IncrementalDeferResult,
  IncrementalExecutionResults,
  IncrementalResult,
  IncrementalStreamResult,
  InitialIncrementalExecutionResult,
  SingularExecutionResult,
  SubsequentIncrementalExecutionResult,
} from './executeTypes.js';

export { flattenIncrementalResults, isIncrementalResults, subscribe } from './executeSubscribe.js';

/**
 * Compile a cacheable {@link ExecutionPlan}.
 *
 * Variable `@skip` / `@include` use union collection + FieldNode keys.
 * `@defer` / `@stream` set `hasIncremental`; runtime keeps the incremental
 * interpreter while still using per-field plan facts. Pass the result to
 * `execute({ plan })` for warm reuse.
 */
export function compileExecutionPlan(
  args: CompileExecutionPlanArgs,
): ExecutionPlan | ReadonlyArray<GraphQLError> | undefined {
  return compileInternalExecutionPlan(args);
}

/** True when `compileExecutionPlan` returned a usable plan. */
export function isExecutionPlan(
  value: ExecutionPlan | ReadonlyArray<GraphQLError> | undefined | null,
): value is ExecutionPlan {
  return isCompiledExecutionPlan(value);
}

function formatContextBuildErrors(errors: ReadonlyArray<GraphQLError>): SingularExecutionResult {
  return {
    errors: errors.map(e => {
      Object.defineProperty(e, 'extensions', {
        value: {
          ...e.extensions,
          http: {
            ...(e.extensions?.['http'] || {}),
            status: 400,
          },
        },
      });
      return e;
    }),
  };
}

/**
 * Cross-execution collectFields cache for documents whose `@skip` /
 * `@include` / `@defer` args that affect collection are not variables.
 * Keyed by schema, document fragments, runtime type and selection set —
 * not variableValues.
 */
const collectFieldsStable = memoize4(function collectFieldsStable(
  schema: GraphQLSchema,
  fragments: Record<string, FragmentDefinitionNode>,
  runtimeType: GraphQLObjectType,
  selectionSet: SelectionSetNode,
): FieldsAndPatches {
  return _collectFields(schema, fragments, EMPTY_VARIABLE_VALUES, runtimeType, selectionSet);
});

/**
 * Cross-execution collectSubfields cache for the same class of documents.
 * Reuses results across requests when the document AST (and thus fieldNodes
 * arrays from a cached root collect) is shared.
 */
const collectSubfieldsStable = memoize4(function collectSubfieldsStable(
  schema: GraphQLSchema,
  fragments: Record<string, FragmentDefinitionNode>,
  returnType: GraphQLObjectType,
  fieldNodes: Array<FieldNode>,
): FieldsAndPatches {
  return _collectSubfields(schema, fragments, EMPTY_VARIABLE_VALUES, returnType, fieldNodes);
});

/**
 * Per-execution collectSubfields when collected fields can change with
 * variableValues (`@skip` / `@include` / `@defer` with variable `if`/`label`).
 */
const collectSubfieldsWithVariables = memoize3(function collectSubfieldsWithVariables(
  exeContext: ExecutionContext,
  returnType: GraphQLObjectType,
  fieldNodes: Array<FieldNode>,
): FieldsAndPatches {
  return _collectSubfields(
    exeContext.schema,
    exeContext.fragments,
    exeContext.variableValues,
    returnType,
    fieldNodes,
  );
});

/**
 * Root/selection-set field collection with optional cross-execution memoization
 * when the document has no variable-conditional `@skip` / `@include` / `@defer`.
 *
 * When collection *does* depend on variables, try a compiled predicate program
 * (field + fragment `@skip`/`@include`): walk the AST once, then filter with
 * cheap closures instead of re-collecting. `@defer`/`@stream` → classic collect.
 *
 * @internal
 */
export function collectFieldsFromContext(
  exeContext: ExecutionContext,
  runtimeType: GraphQLObjectType,
  selectionSet: SelectionSetNode,
): FieldsAndPatches {
  if (exeContext.collectFieldsDependsOnVariables) {
    // Incremental docs: predicate programs omit @defer/@stream patches — use
    // classic collect (#7). Non-incremental keeps path-aware skip/include.
    if (exeContext.skipIncludeFieldPredicates && !exeContext.plan?.hasIncremental) {
      const filtered = filterConditionalCollect(
        getConditionalCollectProgram(
          exeContext.schema,
          exeContext.fragments,
          runtimeType,
          selectionSet,
        ),
        exeContext.variableValues as VariableValues,
      );
      if (filtered != null) {
        return filtered;
      }
    }
    return _collectFields(
      exeContext.schema,
      exeContext.fragments,
      exeContext.variableValues,
      runtimeType,
      selectionSet,
    );
  }
  return collectFieldsStable(exeContext.schema, exeContext.fragments, runtimeType, selectionSet);
}

/**
 * A memoized collection of relevant subfields with regard to the return
 * type. Memoizing ensures the subfields are not repeatedly calculated, which
 * saves overhead when resolving lists of values.
 *
 * When the document has no variable-conditional `@skip` / `@include` /
 * `@defer`, results are shared across executions for the same document AST.
 *
 * @internal
 */
export function collectSubfieldsFromContext(
  exeContext: ExecutionContext,
  returnType: GraphQLObjectType,
  fieldNodes: Array<FieldNode>,
): FieldsAndPatches {
  if (exeContext.collectFieldsDependsOnVariables) {
    if (exeContext.skipIncludeFieldPredicates && !exeContext.plan?.hasIncremental) {
      return collectSubfieldsWithPredicates(exeContext, returnType, fieldNodes);
    }
    return collectSubfieldsWithVariables(exeContext, returnType, fieldNodes);
  }
  return collectSubfieldsStable(exeContext.schema, exeContext.fragments, returnType, fieldNodes);
}

/**
 * Per-execution memo of predicate-filtered subfields so list items reuse the
 * same Map (classic collectSubfieldsWithVariables identity) instead of
 * rebuilding on every item.
 */
const collectSubfieldsWithPredicates = memoize3(function collectSubfieldsWithPredicates(
  exeContext: ExecutionContext,
  returnType: GraphQLObjectType,
  fieldNodes: Array<FieldNode>,
): FieldsAndPatches {
  const filtered = filterConditionalCollect(
    getConditionalSubfieldProgram(exeContext.schema, exeContext.fragments, returnType, fieldNodes),
    exeContext.variableValues as VariableValues,
  );
  if (filtered != null) {
    return filtered;
  }
  return _collectSubfields(
    exeContext.schema,
    exeContext.fragments,
    exeContext.variableValues,
    returnType,
    fieldNodes,
  );
});

/**
 * Compile a selection set into field entries with path-aware `@skip`/`@include`
 * predicates (field + enclosing fragment directives). Returns `null` when the
 * shape needs classic collect (`@defer` / `@stream`).
 */
const getConditionalCollectProgram = memoize4(function getConditionalCollectProgram(
  schema: GraphQLSchema,
  fragments: Record<string, FragmentDefinitionNode>,
  runtimeType: GraphQLObjectType,
  selectionSet: SelectionSetNode,
): ConditionalCollectProgram {
  const entries: ConditionalFieldEntry[] = [];
  const visitedFragmentNames = new Set<string>();
  if (
    !compileConditionalSelectionSet(
      schema,
      fragments,
      runtimeType,
      selectionSet,
      entries,
      visitedFragmentNames,
    )
  ) {
    return null;
  }
  return entries;
});

const getConditionalSubfieldProgram = memoize4(function getConditionalSubfieldProgram(
  schema: GraphQLSchema,
  fragments: Record<string, FragmentDefinitionNode>,
  returnType: GraphQLObjectType,
  fieldNodes: Array<FieldNode>,
): ConditionalCollectProgram {
  const entries: ConditionalFieldEntry[] = [];
  const visitedFragmentNames = new Set<string>();
  // Shared across merged field nodes so a conditional then unconditional
  // spread of the same fragment bails to classic collect (spec merge).
  const conditionalVisits = new Set<string>();
  for (const fieldNode of fieldNodes) {
    if (fieldNode.selectionSet == null) {
      continue;
    }
    if (
      !compileConditionalSelectionSet(
        schema,
        fragments,
        returnType,
        fieldNode.selectionSet,
        entries,
        visitedFragmentNames,
        ALWAYS_INCLUDE,
        conditionalVisits,
      )
    ) {
      return null;
    }
  }
  return entries;
});

function filterConditionalCollect(
  program: ConditionalCollectProgram,
  variableValues: VariableValues,
): FieldsAndPatches | null {
  if (program == null) {
    return null;
  }
  const fields = new Map<string, Array<FieldNode>>();
  for (const entry of program) {
    // directiveOnly: evaluate include for classic fragment-directive errors
    // (type condition miss); never collect a field from the placeholder entry.
    if (!entry.include(variableValues)) {
      continue;
    }
    if (entry.directiveOnly) {
      continue;
    }
    const existing = fields.get(entry.responseName);
    if (existing != null) {
      existing.push(entry.fieldNode);
    } else {
      fields.set(entry.responseName, [entry.fieldNode]);
    }
  }
  return { fields, patches: [] };
}

/**
 * Memoize argument coercion across list items that share the same field AST
 * and variable values (same identity within one execution).
 */
const getArgumentValuesMemo = memoize3(function getArgumentValuesMemo(
  fieldDef: GraphQLField<unknown, unknown>,
  fieldNode: FieldNode,
  variableValues: object,
) {
  return getArgumentValues(fieldDef, fieldNode, variableValues as any);
});

export function getFieldArgumentValues(
  fieldDef: GraphQLField<unknown, unknown>,
  fieldNode: FieldNode,
  variableValues: VariableValues,
  argumentReader?: ArgumentReader,
  readArguments?: (variableValues: VariableValues) => { [argument: string]: unknown },
): { [argument: string]: unknown } {
  if (readArguments !== undefined) {
    return readArguments(variableValues);
  }
  if (argumentReader !== undefined) {
    switch (argumentReader.kind) {
      case 'empty':
        return EMPTY_ARGS;
      case 'static':
        return argumentReader.args;
      case 'coercer':
        return argumentReader.read(variableValues);
    }
  }
  if (fieldDef.args.length === 0) {
    return EMPTY_ARGS;
  }
  // graphql@17 expects VariableValues; graphql@16 expects the flat coerced map.
  const valuesForArgs = isGraphQL17 ? variableValues : variableValues.coerced;
  return getArgumentValuesMemo(fieldDef, fieldNode, valuesForArgs as object);
}

/**
 * Memoize `@stream` directive parsing for repeated list completions.
 */
const getStreamUsageMemo = memoize2(function getStreamUsageMemo(
  fieldNode: FieldNode,
  variableValues: VariableValues,
):
  | undefined
  | {
      initialCount: number | undefined;
      label: string | undefined;
    } {
  const stream = getDirectiveValues(GraphQLStreamDirective, fieldNode, variableValues) as
    | {
        initialCount: number;
        label: string;
        if?: boolean;
      }
    | undefined;

  if (!stream || stream.if === false) {
    return;
  }

  invariant(typeof stream['initialCount'] === 'number', 'initialCount must be a number');
  invariant(stream['initialCount'] >= 0, 'initialCount must be a positive integer');

  return {
    initialCount: stream['initialCount'],
    label: typeof stream['label'] === 'string' ? stream['label'] : undefined,
  };
});

// This file contains a lot of such errors but we plan to refactor it anyway
// so just disable it for entire file.

/**
 * Terminology
 *
 * "Definitions" are the generic name for top-level statements in the document.
 * Examples of this include:
 * 1) Operations (such as a query)
 * 2) Fragments
 *
 * "Operations" are a generic name for requests in the document.
 * Examples of this include:
 * 1) query,
 * 2) mutation
 *
 * "Selections" are the definitions that can appear legally and at
 * single level of the query. These include:
 * 1) field references e.g `a`
 * 2) fragment "spreads" e.g. `...c`
 * 3) inline fragment "spreads" e.g. `...on Type { a }`
 */

/**
 * Data that must be available at all points during query execution.
 *
 * Namely, schema of the type system that is currently executing,
 * and the fragments defined in the query document
 */
/**
 * Implements the "Executing requests" section of the GraphQL specification,
 * including `@defer` and `@stream` as proposed in
 * https://github.com/graphql/graphql-spec/pull/742
 *
 * This function returns a Promise of an IncrementalExecutionResults
 * object. This object either consists of a single ExecutionResult, or an
 * object containing an `initialResult` and a stream of `subsequentResults`.
 *
 * If the arguments to this function do not result in a legal execution context,
 * a GraphQLError will be thrown immediately explaining the invalid input.
 *
 * Eligible documents use `args.plan` when provided, otherwise get-or-compile a
 * plan from the WeakMap cache. When compile is unavailable, falls back to the
 * classic interpreter path.
 */
export function execute<TData = any, TVariables = any, TContext = any>(
  args: ExecuteArgs<TData, TVariables, TContext>,
): MaybePromise<SingularExecutionResult<TData> | IncrementalExecutionResults<TData>> {
  // Honor abort before cold plan compile (custom scalar literal work).
  args.signal?.throwIfAborted();

  const exeContext = buildExecutionContext(args);
  if (!('schema' in exeContext)) {
    return formatContextBuildErrors(exeContext);
  }
  return executeImpl(exeContext);
}

type ResolvedExecutionRequest<TVariables = any, TContext = any> = ExecutionArgsShared<
  any,
  TVariables,
  TContext
> & {
  schema: GraphQLSchema;
  document: DocumentNode;
  operationName?: string | null;
  knownPlan: InternalExecutionPlan | undefined;
};

function resolveExecutionRequest<TData = any, TVariables = any, TContext = any>(
  args: ExecuteArgs<TData, TVariables, TContext>,
  options?: { skipPlan?: boolean },
): ResolvedExecutionRequest<TVariables, TContext> {
  const {
    rootValue,
    contextValue,
    variableValues,
    fieldResolver,
    typeResolver,
    subscribeFieldResolver,
    signal,
    schemaCoordinateInErrors,
    hideSuggestions,
    incrementalSpec,
  } = args;

  const shared = {
    rootValue,
    contextValue,
    variableValues,
    fieldResolver,
    typeResolver,
    subscribeFieldResolver,
    signal,
    schemaCoordinateInErrors,
    hideSuggestions,
    incrementalSpec,
  } satisfies ExecutionArgsShared<TData, TVariables, TContext>;

  if ('plan' in args && args.plan != null) {
    // Opaque public handle → runtime shape (schema/document/operation).
    const plan = asInternalExecutionPlan(args.plan);
    // Validate before trusting a caller-supplied plan's schema identity.
    assertValidSchema(plan.schema);
    return {
      ...shared,
      schema: plan.schema,
      document: plan.document,
      operationName: plan.operationName ?? null,
      knownPlan: plan,
    };
  }

  const { schema, document, operationName } = args;
  // Validate before cold plan compile so custom scalar parseLiteral (and
  // similar) never runs against an invalid schema.
  assertValidSchema(schema);
  // Classic differential helpers pass knownPlan=null: skip compile/cache so
  // parseLiteral (and friends) only run once during classic coercion.
  if (options?.skipPlan) {
    return {
      ...shared,
      schema,
      document,
      operationName,
      knownPlan: undefined,
    };
  }
  const knownPlan =
    resolvePlanForExecute({
      schema,
      document,
      operationName,
    }) ?? undefined;

  return {
    ...shared,
    schema,
    document,
    operationName,
    knownPlan,
  };
}

export function executeImpl<TData = any, TVariables = any, TContext = any>(
  exeContext: ExecutionContext<TVariables, TContext>,
): MaybePromise<SingularExecutionResult<TData> | IncrementalExecutionResults<TData>> {
  exeContext.signal?.throwIfAborted();

  // Return a Promise that will eventually resolve to the data described by
  // The "Response" section of the GraphQL specification.
  //
  // If errors are encountered while executing a GraphQL field, only that
  // field and its descendants will be omitted, and sibling fields will still
  // be executed. An execution which encounters errors will still result in a
  // resolved Promise.
  //
  // Errors from sub-fields of a NonNull type may propagate to the top level,
  // at which point we still log the error and null the parent field, which
  // in this case is the entire response.
  return handleMaybePromise(
    () => executeOperation<TData, TVariables, TContext>(exeContext),
    data => {
      const initialResult = buildResponse(data, exeContext.errors);
      if (exeContext.subsequentPayloads.size > 0) {
        const incrementalInitial: InitialIncrementalExecutionResult<TData> = {
          ...initialResult,
          hasNext: true,
        };
        if (exeContext.incrementalSpec === 'v0.2') {
          incrementalInitial.pending = collectInitialPending(exeContext);
        }
        return {
          initialResult: incrementalInitial,
          subsequentResults: yieldSubsequentPayloads(exeContext),
        };
      }

      exeContext.detachSignalListener?.();
      return initialResult;
    },
    (error: any) => {
      exeContext.signal?.throwIfAborted();
      // A non-null bubble through the root returns `{ data: null }` and
      // never yields subsequent payloads. Cancel root defers/streams
      // (path `[]`) so their resolvers and iterators do not keep running.
      // Stream-only operations never call ensureIncrementalCollectState
      // (`@stream` is not a collect patch). Record the root so a stream
      // that starts after this error still hits the nulled-path guard.
      exeContext.nulledPaths ??= [];
      filterSubsequentPayloads(exeContext, undefined, undefined);

      if (error.errors) {
        exeContext.errors.push(...error.errors);
      } else {
        exeContext.errors.push(error);
      }
      exeContext.detachSignalListener?.();
      return buildResponse<TData>(null, exeContext.errors);
    },
  );
}

/**
 * Also implements the "Executing requests" section of the GraphQL specification.
 * However, it guarantees to complete synchronously (or throw an error) assuming
 * that all field resolvers are also synchronous.
 */
export function executeSync(args: ExecuteArgs): SingularExecutionResult {
  const result = execute(args);

  // Assert that the execution was synchronous.
  if (isPromise(result) || 'initialResult' in result) {
    throw new Error('GraphQL execution failed to complete synchronously.');
  }

  return result;
}

/**
 * Given a completed execution context and data, build the `{ errors, data }`
 * response defined by the "Response" section of the GraphQL specification.
 */
function buildResponse<TData>(
  data: TData | null,
  errors: ReadonlyArray<GraphQLError>,
): SingularExecutionResult<TData> {
  return errors.length === 0 ? { data } : { errors, data };
}

/**
 * Essential assertions before executing to provide developer feedback for
 * improper use of the GraphQL library.
 *
 * @internal
 */
export function assertValidExecutionArguments<TVariables>(
  schema: GraphQLSchema,
  document: TypedDocumentNode<any, TVariables>,
  rawVariableValues: Maybe<TVariables>,
): void {
  console.assert(!!document, 'Must provide document.');

  // If the schema used for execution is invalid, throw an error.
  assertValidSchema(schema);

  // Variables, if provided, must be an object.
  console.assert(
    rawVariableValues == null || isObjectLike(rawVariableValues),
    'Variables must be provided as an Object where each property is a variable value. Perhaps look to see if an unparsed JSON string was provided.',
  );
}

const fragmentsFromDocumentCache = new WeakMap<
  DocumentNode,
  Record<string, FragmentDefinitionNode>
>();

const collectFieldsDependsOnVariablesCache = new WeakMap<DocumentNode, boolean>();

export function getFragmentsFromDocument(
  document: DocumentNode,
): Record<string, FragmentDefinitionNode> {
  let fragments = fragmentsFromDocumentCache.get(document);
  if (fragments === undefined) {
    fragments = Object.create(null) as Record<string, FragmentDefinitionNode>;
    for (const definition of document.definitions) {
      if (definition.kind === Kind.FRAGMENT_DEFINITION) {
        fragments[definition.name.value] = definition;
      }
    }
    fragmentsFromDocumentCache.set(document, fragments);
  }
  return fragments;
}

function getCollectFieldsDependsOnVariables(document: DocumentNode): boolean {
  let depends = collectFieldsDependsOnVariablesCache.get(document);
  if (depends === undefined) {
    depends = collectFieldsDependsOnVariables(document);
    collectFieldsDependsOnVariablesCache.set(document, depends);
  }
  return depends;
}

/**
 * Constructs a ExecutionContext object from the arguments passed to
 * execute, which we will pass throughout the other execution methods.
 *
 * Throws a GraphQLError if a valid execution context cannot be created.
 *
 * TODO: consider no longer exporting this function
 * @internal
 */
/**
 * @param knownPlan When passed, overrides {@link resolveExecutionRequest}'s plan.
 *   Pass `null` to skip plan attachment (classic fallback).
 */
export function buildExecutionContext<TData = any, TVariables = any, TContext = any>(
  args: ExecuteArgs<TData, TVariables, TContext>,
  knownPlan?: ExecutionPlan | null,
): ReadonlyArray<GraphQLError> | ExecutionContext {
  // Thin classic path when planning is off / explicitly skipped and the caller
  // did not pass `{ plan }`. Avoids resolveExecutionRequest allocation + plan
  // lookup that cost ~10% vs master on high-hz classic (mixedSync).
  const argsHasPlan = 'plan' in args && args.plan != null;
  const useClassicThinPath =
    !argsHasPlan &&
    (knownPlan === null || (knownPlan === undefined && !isExecutionPlanningEnabled()));

  let schema: GraphQLSchema;
  let document: DocumentNode;
  let operationName: string | null | undefined;
  let rootValue: unknown;
  let contextValue: unknown;
  let rawVariableValues: TVariables | null | undefined;
  let fieldResolver: ExecutionContext['fieldResolver'] | null | undefined;
  let typeResolver: ExecutionContext['typeResolver'] | null | undefined;
  let subscribeFieldResolver: ExecutionContext['subscribeFieldResolver'] | null | undefined;
  let signal: AbortSignal | null | undefined;
  let schemaCoordinateInErrors: boolean | null | undefined;
  let hideSuggestions: boolean | null | undefined;
  let incrementalSpec: 'v0.1' | 'v0.2';
  let trustedPlan: InternalExecutionPlan | undefined;

  // Subscribe/build go through here without execute()'s early abort — honor
  // an already-aborted signal before schema validation / plan lookup.
  args.signal?.throwIfAborted();

  if (useClassicThinPath) {
    schema = args.schema as GraphQLSchema;
    document = args.document as DocumentNode;
    operationName = args.operationName;
    rootValue = args.rootValue;
    contextValue = args.contextValue;
    rawVariableValues = args.variableValues;
    fieldResolver = args.fieldResolver;
    typeResolver = args.typeResolver;
    subscribeFieldResolver = args.subscribeFieldResolver;
    signal = args.signal;
    schemaCoordinateInErrors = args.schemaCoordinateInErrors;
    hideSuggestions = args.hideSuggestions;
    incrementalSpec = args.incrementalSpec ?? 'v0.1';
    trustedPlan = undefined;
  } else {
    // Honor explicit null before automatic lookup so classic helpers never
    // compile/cache a plan (and never double-run custom scalar parseLiteral).
    const resolved = resolveExecutionRequest(args, {
      skipPlan: knownPlan === null || !isExecutionPlanningEnabled(),
    });
    schema = resolved.schema;
    document = resolved.document;
    operationName = resolved.operationName;
    rootValue = resolved.rootValue;
    contextValue = resolved.contextValue;
    rawVariableValues = resolved.variableValues;
    fieldResolver = resolved.fieldResolver;
    typeResolver = resolved.typeResolver;
    subscribeFieldResolver = resolved.subscribeFieldResolver;
    signal = resolved.signal;
    schemaCoordinateInErrors = resolved.schemaCoordinateInErrors;
    hideSuggestions = resolved.hideSuggestions;
    incrementalSpec = resolved.incrementalSpec ?? 'v0.1';
    if (knownPlan === undefined) {
      trustedPlan = resolved.knownPlan;
    } else if (knownPlan === null) {
      // Classic-mode sentinel: never compile/cache a plan for this context.
      trustedPlan = undefined;
    } else {
      // Explicit override: only trust when schema/document/operation match the
      // resolved request (mismatched overrides would run foreign coercers /
      // root executions against the wrong schema identity).
      const override = asInternalExecutionPlan(knownPlan);
      // Accept only when schema/document match and the request selects the same
      // operation AST node the plan was compiled for (rejects ambiguous /
      // unknown operationName overrides that would skip resolution errors).
      const selected = selectedOperationNode(document, resolved.operationName);
      trustedPlan =
        override.schema === schema &&
        override.document === document &&
        selected != null &&
        selected === override.operation
          ? override
          : resolved.knownPlan;
    }
  }

  const plan = trustedPlan;

  signal?.throwIfAborted();

  // Single assertValidSchema (master parity). Cached/idempotent on the schema.
  assertValidSchema(schema);

  let operation: OperationDefinitionNode;
  let fragments: Record<string, FragmentDefinitionNode>;

  if (trustedPlan != null) {
    operation = trustedPlan.operation;
    fragments = trustedPlan.fragments;
  } else {
    fragments = getFragmentsFromDocument(document);

    let resolvedOperation: OperationDefinitionNode | undefined;
    for (const definition of document.definitions) {
      switch (definition.kind) {
        case Kind.OPERATION_DEFINITION:
          if (operationName == null) {
            if (resolvedOperation !== undefined) {
              return [
                new GraphQLError(
                  'Must provide operation name if query contains multiple operations.',
                  {
                    extensions: {
                      code: 'OPERATION_RESOLUTION_FAILURE',
                    },
                  },
                ),
              ];
            }
            resolvedOperation = definition;
          } else if (definition.name?.value === operationName) {
            resolvedOperation = definition;
          }
          break;
        default:
        // ignore non-executable definitions
      }
    }

    if (resolvedOperation == null) {
      if (operationName != null) {
        return [
          new GraphQLError(`Unknown operation named "${operationName}".`, {
            extensions: {
              code: 'OPERATION_RESOLUTION_FAILURE',
            },
          }),
        ];
      }
      return [
        new GraphQLError('Must provide an operation.', {
          extensions: {
            code: 'OPERATION_RESOLUTION_FAILURE',
          },
        }),
      ];
    }
    operation = resolvedOperation;
  }

  // FIXME: https://github.com/graphql/graphql-js/issues/2203
  /* c8 ignore next */
  const variableDefinitions = operation.variableDefinitions ?? [];

  let variableValues: VariableValues;
  if (plan != null) {
    const coerced = plan.coerceVariables(rawVariableValues as { readonly [key: string]: unknown }, {
      hideSuggestions,
    });
    if ('errors' in coerced) {
      return coerced.errors;
    }
    variableValues = coerced.variableValues;
  } else {
    const coercedVariableValues = getVariableValues(
      schema,
      variableDefinitions,
      rawVariableValues ?? {},
      {
        maxErrors: 50,
        hideSuggestions: hideSuggestions ?? undefined,
      } as { maxErrors?: number },
    );

    if (coercedVariableValues.errors) {
      return coercedVariableValues.errors;
    }

    // GraphQL 17 returns { variableValues }; GraphQL 16 returns { coerced }.
    variableValues = isGraphQL17
      ? (coercedVariableValues as unknown as { variableValues: VariableValues }).variableValues
      : {
          coerced: (coercedVariableValues as unknown as { coerced: Record<string, unknown> })
            .coerced,
          sources: Object.create(null),
        };
  }

  signal?.throwIfAborted();

  const resolveInfoVariableValues = (
    isGraphQL17 ? variableValues : variableValues.coerced
  ) as GraphQLResolveInfo['variableValues'];

  let asyncHelpers:
    | {
        promiseAll: typeof Promise.all;
        track: (maybePromises: ReadonlyArray<unknown>) => void;
      }
    | undefined;
  const getAbortSignal = () => signal;
  const getAsyncHelpers = () =>
    (asyncHelpers ??= {
      promiseAll: Promise.all.bind(Promise),
      track: maybePromises => {
        const waitUntil = (contextValue as { waitUntil?: (p: PromiseLike<unknown>) => void } | null)
          ?.waitUntil;
        if (typeof waitUntil !== 'function') {
          return;
        }
        for (const value of maybePromises) {
          if (isPromise(value)) {
            waitUntil(value);
          }
        }
      },
    });

  // Lazily wire AbortSignal → Promise.withResolvers only when something races
  // against abort (async fields / streams), not for fully sync executions.
  let onSignalAbort: ExecutionContext['onSignalAbort'];
  let signalPromise: Promise<never> | undefined;
  let ensureSignalPlumbing: (() => void) | undefined;
  let detachSignalListener: (() => void) | undefined;

  if (signal) {
    let listeners: Set<() => void> | undefined;
    let sharedListener: (() => void) | undefined;
    const removeAbortListener = () => {
      if (sharedListener) {
        signal.removeEventListener('abort', sharedListener);
        sharedListener = undefined;
      }
    };
    ensureSignalPlumbing = () => {
      if (listeners) {
        return;
      }
      listeners = new Set();
      const signalDeferred = Promise.withResolvers<never>();
      signalPromise = signalDeferred.promise;
      // Attach cleanup before any possible immediate reject so already-aborted
      // signals still drain registered handlers.
      signalPromise.catch(() => {
        for (const listener of listeners!) {
          listener();
        }
        listeners!.clear();
      });
      if (signal.aborted) {
        signalDeferred.reject(signal.reason);
        return;
      }
      sharedListener = () => {
        signalDeferred.reject(signal.reason);
        removeAbortListener();
      };
      signal.addEventListener('abort', sharedListener, { once: true });
    };
    onSignalAbort = handler => {
      ensureSignalPlumbing!();
      if (signal.aborted) {
        handler();
      } else {
        listeners!.add(handler);
      }
    };
    detachSignalListener = removeAbortListener;
  }

  const collectDepends =
    trustedPlan?.collectionDependsOnVariables ?? getCollectFieldsDependsOnVariables(document);
  const resolvedFieldResolver = fieldResolver ?? defaultFieldResolver;
  const exeContext: ExecutionContext = {
    schema,
    fragments,
    rootValue,
    contextValue,
    operation,
    variableValues,
    collectFieldsDependsOnVariables: collectDepends,
    // Try predicate collect whenever vars affect collection; program is null
    // on @defer/@stream and falls back to classic collect.
    skipIncludeFieldPredicates: collectDepends,
    resolveInfoVariableValues,
    fieldResolver: resolvedFieldResolver,
    typeResolver: typeResolver ?? defaultTypeResolver,
    subscribeFieldResolver: subscribeFieldResolver ?? defaultFieldResolver,
    subsequentPayloads: new Set(),
    incrementalSpec,
    publisher: incrementalSpec === 'v0.2' ? createIncrementalPublisherState() : undefined,
    errors: [],
    errorPropagation: !operation.directives?.some(
      directive => directive.name.value === 'experimental_disableErrorPropagation',
    ),
    signal,
    getAbortSignal,
    getAsyncHelpers,
    onSignalAbort,
    detachSignalListener,
    schemaCoordinateInErrors,
    plan,
    // Context-start snapshot only (diagnostics / future invalidation). Dispatch
    // always rechecks live `fieldDef.resolve` via isLiveDefaultPropertyResolve.
    defaultPropertyResolvesPristine: areDefaultPropertyResolvesPristine(
      plan,
      resolvedFieldResolver,
    ),
  };

  if (ensureSignalPlumbing) {
    Object.defineProperty(exeContext, 'signalPromise', {
      configurable: true,
      enumerable: true,
      get() {
        ensureSignalPlumbing!();
        return signalPromise;
      },
    });
  }

  return exeContext;
}

export function buildPerEventExecutionContext(
  exeContext: ExecutionContext,
  payload: unknown,
): ExecutionContext {
  // Avoid object spread: it would invoke a lazy `signalPromise` getter and
  // eagerly install AbortSignal listeners for sync subscription events.
  const perEvent: ExecutionContext = {
    schema: exeContext.schema,
    fragments: exeContext.fragments,
    rootValue: payload,
    contextValue: exeContext.contextValue,
    operation: exeContext.operation,
    variableValues: exeContext.variableValues,
    collectFieldsDependsOnVariables: exeContext.collectFieldsDependsOnVariables,
    skipIncludeFieldPredicates: exeContext.skipIncludeFieldPredicates,
    resolveInfoVariableValues: exeContext.resolveInfoVariableValues,
    fieldResolver: exeContext.fieldResolver,
    typeResolver: exeContext.typeResolver,
    subscribeFieldResolver: exeContext.subscribeFieldResolver,
    subsequentPayloads: new Set(),
    incrementalSpec: exeContext.incrementalSpec,
    publisher:
      exeContext.incrementalSpec === 'v0.2' ? createIncrementalPublisherState() : undefined,
    errors: [],
    errorPropagation: exeContext.errorPropagation,
    signal: exeContext.signal,
    getAbortSignal: exeContext.getAbortSignal,
    getAsyncHelpers: exeContext.getAsyncHelpers,
    onSignalAbort: exeContext.onSignalAbort,
    schemaCoordinateInErrors: exeContext.schemaCoordinateInErrors,
    plan: exeContext.plan,
    // Recompute per payload — live fieldDef.resolve may change mid-subscription.
    defaultPropertyResolvesPristine: areDefaultPropertyResolvesPristine(
      exeContext.plan,
      exeContext.fieldResolver,
    ),
  };
  const parentDescriptor = Object.getOwnPropertyDescriptor(exeContext, 'signalPromise');
  if (parentDescriptor?.get) {
    Object.defineProperty(perEvent, 'signalPromise', parentDescriptor);
  } else if (parentDescriptor && 'value' in parentDescriptor) {
    perEvent.signalPromise = parentDescriptor.value;
  }
  return perEvent;
}

/**
 * Implements the "Executing operations" section of the spec.
 */
function executeOperation<TData = any, TVariables = any, TContext = any>(
  exeContext: ExecutionContext<TVariables, TContext>,
): MaybePromise<TData> {
  const { operation, schema, fragments, variableValues, rootValue, plan } = exeContext;
  const rootType = plan?.rootType ?? getDefinedRootType(schema, operation.operation, [operation]);
  if (rootType == null) {
    throw new GraphQLError(
      `Schema is not configured to execute ${operation.operation} operation.`,
      {
        nodes: operation,
      },
    );
  }

  // Warm plan path: reuse pre-collected root fields when bound executions exist.
  // Incremental plans leave `rootExecutions` unset (classic collect + patches);
  // avoid a `hasIncremental` read on the stable/skip warm path.
  if (
    plan &&
    plan.operation === operation &&
    plan.rootType === rootType &&
    plan.rootExecutions != null
  ) {
    if (!plan.collectionDependsOnVariables) {
      const path = undefined;
      if (operation.operation === 'mutation') {
        return executeFieldsSerially(
          exeContext,
          rootType,
          rootValue,
          path,
          plan.rootFields,
          plan.rootExecutions,
        );
      }
      return executeFields(
        exeContext,
        rootType,
        rootValue,
        path,
        plan.rootFields,
        undefined,
        plan.rootExecutions,
      ) as TData;
    }
    if (plan.skipIncludePredicates) {
      const path = undefined;
      const filtered = filterPlannedExecutions(
        plan.rootExecutions,
        variableValues as VariableValues,
      );
      if (operation.operation === 'mutation') {
        // Serial path: thin field map from filtered + bound executions.
        const fields = new Map<string, Array<FieldNode>>();
        for (const execution of filtered) {
          fields.set(execution.responseName, execution.fieldNodes);
        }
        return executeFieldsSerially(exeContext, rootType, rootValue, path, fields, filtered);
      }
      return executeFields(
        exeContext,
        rootType,
        rootValue,
        path,
        plan.rootFields,
        undefined,
        filtered,
      ) as TData;
    }
  }

  const { fields: rootFields, patches } = collectFieldsFromContext(
    exeContext,
    rootType,
    operation.selectionSet,
  );
  const path = undefined;
  let result: MaybePromise<TData>;

  if (patches.length === 0) {
    if (operation.operation === 'mutation') {
      result = executeFieldsSerially(exeContext, rootType, rootValue, path, rootFields);
    } else {
      result = executeFields(exeContext, rootType, rootValue, path, rootFields) as TData;
    }
    return result;
  }

  ensureIncrementalCollectState(exeContext);

  const { groupedFieldSet } = collectIncrementalFields(
    schema,
    fragments,
    variableValues,
    rootType,
    operation.selectionSet,
  );
  const { groupedFieldSet: initialFields, newGroupedFieldSets } =
    buildExecutionPlan(groupedFieldSet);
  const plannedRootFields = groupedFieldSetToFieldMap(
    initialFields,
    exeContext.fieldDetailsByFieldNodes,
  );

  if (operation.operation === 'mutation') {
    result = executeFieldsSerially(exeContext, rootType, rootValue, path, plannedRootFields);
  } else {
    result = executeFields(exeContext, rootType, rootValue, path, plannedRootFields) as TData;
  }

  executeDeferredGroups(exeContext, rootType, rootValue, path, newGroupedFieldSets, undefined);

  return result;
}

function executeDeferredGroups(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path | undefined,
  newGroupedFieldSets: Map<DeferUsageSet, GroupedFieldSet>,
  parentContext: AsyncPayloadRecord | undefined,
): void {
  if (isAtOrUnderNulledPath(pathToArray(path), exeContext.nulledPaths)) {
    return;
  }
  const records = new Map<DeferUsage, DeferredFragmentRecord>();
  const remainingGroups = new Map<DeferUsage, number>();
  const parts = new Map<DeferUsage, Array<MaybePromise<Record<string, unknown> | null>>>();
  const groups = [...newGroupedFieldSets.entries()].sort(
    ([a], [b]) => deferUsageDepth(rootDeferUsage(a)) - deferUsageDepth(rootDeferUsage(b)),
  );
  for (const [deferUsageSet] of groups) {
    for (const usage of deferUsageSet) {
      remainingGroups.set(usage, (remainingGroups.get(usage) ?? 0) + 1);
    }
  }
  const usages = [...remainingGroups.keys()].sort(
    (a, b) => deferUsageDepth(a) - deferUsageDepth(b),
  );
  for (const usage of usages) {
    const deliveryParent =
      (usage.parentDeferUsage && records.get(usage.parentDeferUsage)) ?? parentContext;
    records.set(
      usage,
      new DeferredFragmentRecord({
        label: usage.label,
        path,
        parentContext,
        deliveryParent,
        exeContext,
        deferUsage: usage,
      }),
    );
  }
  for (const [deferUsageSet, groupedFieldSet] of groups) {
    const fields = groupedFieldSetToFieldMap(groupedFieldSet, exeContext.fieldDetailsByFieldNodes);
    const fieldUsageStore = (exeContext.deferUsagesForFieldNodes ??= new WeakMap());
    for (const fieldNodes of fields.values()) {
      fieldUsageStore.set(fieldNodes, deferUsageSet);
    }
    const primaryUsage = rootDeferUsage(deferUsageSet);
    const primaryRecord = primaryUsage ? records.get(primaryUsage) : undefined;
    const data = executeDeferredGroupedFields(
      exeContext,
      parentType,
      sourceValue,
      path,
      fields,
      primaryRecord,
      [...deferUsageSet].map(usage => records.get(usage)).filter(record => record != null),
    );
    for (const usage of deferUsageSet) {
      const list = parts.get(usage) ?? [];
      list.push(data);
      parts.set(usage, list);
      const left = (remainingGroups.get(usage) ?? 1) - 1;
      remainingGroups.set(usage, left);
      if (left === 0) {
        records.get(usage)?.addData(mergeDeferredParts(list));
      }
    }
  }
}

function executeDeferredGroupedFields(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path | undefined,
  fields: Map<string, Array<FieldNode>>,
  primaryRecord: DeferredFragmentRecord | undefined,
  records: Array<DeferredFragmentRecord>,
): MaybePromise<Record<string, unknown> | null> {
  try {
    const data = executeFields(exeContext, parentType, sourceValue, path, fields, primaryRecord);
    if (isPromise(data)) {
      return data.then(null, e => {
        for (const record of records) {
          record.errors.push(e);
        }
        return null;
      });
    }
    return data;
  } catch (e) {
    for (const record of records) {
      record.errors.push(e as GraphQLError);
    }
    return null;
  }
}

function mergeDeferredParts(
  parts: Array<MaybePromise<Record<string, unknown> | null>>,
): MaybePromise<Record<string, unknown> | null> {
  if (parts.some(isPromise)) {
    return Promise.all(parts).then(mergeDeferredObjects);
  }
  return mergeDeferredObjects(parts as Array<Record<string, unknown> | null>);
}

function mergeDeferredObjects(
  parts: ReadonlyArray<Record<string, unknown> | null>,
): Record<string, unknown> | null {
  const result: Record<string, unknown> = Object.create(null);
  let sawObject = false;
  for (const part of parts) {
    if (part == null) {
      continue;
    }
    sawObject = true;
    Object.assign(result, part);
  }
  return sawObject ? result : null;
}

function ensureIncrementalCollectState(exeContext: ExecutionContext): void {
  exeContext.nulledPaths ??= [];
  exeContext.fieldDetailsByFieldNodes ??= new WeakMap();
}

function deferUsageDepth(usage: DeferUsage | undefined): number {
  let depth = 0;
  let current = usage;
  while (current?.parentDeferUsage) {
    depth++;
    current = current.parentDeferUsage;
  }
  return depth;
}

/**
 * Implements the "Executing selection sets" section of the spec
 * for fields that must be executed serially.
 */
function executeFieldsSerially<TData>(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path | undefined,
  fields: Map<string, Array<FieldNode>>,
  plannedExecutions?: ReadonlyArray<PlannedFieldExecution>,
): MaybePromise<TData> {
  if (plannedExecutions != null) {
    // Bound execution list: same order as parallel warm path; serial reduce.
    return promiseReduce(
      plannedExecutions,
      (results, { responseName, fieldNodes, fieldPlan }) => {
        const fieldPath = addPath(path, responseName, parentType.name);
        exeContext.signal?.throwIfAborted();

        return handleMaybePromise(
          () =>
            executeField(
              exeContext,
              parentType,
              sourceValue,
              fieldNodes,
              fieldPath,
              undefined,
              fieldPlan,
            ),
          result => {
            if (result === undefined) {
              return results;
            }

            results[responseName] = result;

            return results;
          },
        );
      },
      Object.create(null),
    );
  }

  return promiseReduce(
    fields,
    (results, [responseName, fieldNodes]) => {
      const fieldPath = addPath(path, responseName, parentType.name);
      exeContext.signal?.throwIfAborted();

      return handleMaybePromise(
        () => executeField(exeContext, parentType, sourceValue, fieldNodes, fieldPath),
        result => {
          if (result === undefined) {
            return results;
          }

          results[responseName] = result;

          return results;
        },
      );
    },
    Object.create(null),
  );
}

/**
 * Classic interpreter field loop (no plan). Kept separate so planning-disabled
 * and fallback execution do not allocate planned root runners or walk planned
 * execution lists — restores pre-plan monomorphism on wide selections.
 */
function executeFieldsClassic(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path | undefined,
  fields: Map<string, Array<FieldNode>>,
  asyncPayloadRecord?: AsyncPayloadRecord,
): MaybePromise<Record<string, unknown>> {
  const results = Object.setPrototypeOf(new CompactExecutionResultMap(), null);
  let containsPromise = false;
  try {
    for (const [responseName, fieldNodes] of fields) {
      exeContext.signal?.throwIfAborted();
      const fieldPath = addPath(path, responseName, parentType.name);
      // Call classic directly — avoid executeField's plan-null redirect hop
      // on every field (nestedDefault pays hundreds of extra frames).
      const result = executeFieldClassic(
        exeContext,
        parentType,
        sourceValue,
        fieldNodes,
        fieldPath,
        asyncPayloadRecord,
      );
      if (result !== undefined) {
        results[responseName] = result;
        if (isPromise(result)) {
          containsPromise = true;
          // Hot path: do not observe every async field (asyncRoot KS tax).
          // Abort + pending promises are handled in the catch below.
        }
      }
    }
  } catch (error) {
    if (containsPromise) {
      if (error !== exeContext.signal?.reason) {
        return handleMaybePromise(
          () => promiseForObject(results, exeContext.signal),
          () => {
            throw error;
          },
          () => {
            throw error;
          },
        );
      }
      // Abort skips the normal promise join (signal.reason path). Still observe
      // nested field-local thenables so a late list rejection is not UHR —
      // without paying observe on the non-abort asyncRoot hot path.
      for (const key of Object.keys(results)) {
        const value = results[key];
        if (isPromise(value)) {
          observeFieldLocalPromise(value);
        }
      }
    }
    throw error;
  }
  if (!containsPromise) {
    return results;
  }
  return promiseForObject(results, exeContext.signal, exeContext.signalPromise);
}

/**
 * Implements the "Executing selection sets" section of the spec
 * for fields that may be executed in parallel.
 */
function executeFields(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path | undefined,
  fields: Map<string, Array<FieldNode>>,
  asyncPayloadRecord?: AsyncPayloadRecord,
  plannedExecutions?: ReadonlyArray<PlannedFieldExecution>,
): MaybePromise<Record<string, unknown>> {
  // Classic-only: keep the pre-plan bound loop (no rootAsync/rootRunner setup).
  // Planning-disabled and fallback paths must not pay planned-interpreter taxes.
  if (exeContext.plan == null && plannedExecutions == null) {
    return executeFieldsClassic(
      exeContext,
      parentType,
      sourceValue,
      path,
      fields,
      asyncPayloadRecord,
    );
  }
  // Nested / dense-skip stay on classic bound loop + promiseForObject.
  // Root only: lazily attach a PlannedWorkRunner when a field returns a
  // thenable (asyncRoot) — sync roots (denseSkip) never allocate a runner.
  const results = Object.setPrototypeOf(new CompactExecutionResultMap(), null);
  let containsPromise = false;
  const rootAsync =
    path === undefined &&
    asyncPayloadRecord == null &&
    exeContext.plan != null &&
    !exeContext.plan.hasIncremental;
  let rootRunner: PlannedWorkRunner | undefined;
  try {
    if (plannedExecutions != null) {
      for (const execution of plannedExecutions) {
        exeContext.signal?.throwIfAborted();
        const { responseName, fieldNodes, fieldPlan } = execution;
        const fieldPath = addPath(path, responseName, parentType.name);
        // Leaf-list: thin completer + field-local runner.
        // Object-list (skipIsTypeOf items): thin nested walk (nested bench).
        if (
          exeContext.plan != null &&
          !exeContext.plan.hasIncremental &&
          asyncPayloadRecord == null
        ) {
          if (fieldPlan.kind === 'leafList') {
            const leafResult = executeLeafListFieldWithLocalRunner(
              exeContext,
              parentType,
              sourceValue,
              fieldNodes,
              fieldPath,
              fieldPlan,
              results,
              responseName,
            );
            if (leafResult !== undefined) {
              // Field-local settle already produced the field Promise in results;
              // promiseForObject awaits it. Avoid a second root-runner hop.
              if (isPromise(leafResult)) {
                containsPromise = true;
                observeFieldLocalPromise(leafResult);
              }
              continue;
            }
          } else if (fieldPlan.kind === 'list' && fieldPlan.objectType != null) {
            const objectListResult = executeObjectListFieldThin(
              exeContext,
              parentType,
              sourceValue,
              fieldNodes,
              fieldPath,
              fieldPlan,
            );
            if (objectListResult !== undefined) {
              results[responseName] = objectListResult;
              if (isPromise(objectListResult)) {
                if (rootAsync) {
                  rootRunner ??= new PlannedWorkRunner();
                  const slot = responseName;
                  // Placeholder before awaitValue: inline-fulfilled thenables
                  // write the slot inside registration; a trailing undefined
                  // would clobber that value.
                  results[slot] = undefined;
                  rootRunner.awaitValue(
                    objectListResult,
                    value => {
                      results[slot] = value;
                    },
                    reason => {
                      throw coerceError(reason);
                    },
                  );
                } else {
                  containsPromise = true;
                  observeFieldLocalPromise(objectListResult);
                }
              }
              continue;
            }
          }
        }
        // Root leaf default-property: one property read, sync serialize or
        // awaitValue — avoids executeField frame (asyncRoot + property-bag).
        // Only when the effective resolver is defaultFieldResolver (custom
        // fieldResolver must win — see execution-plan-edges-test).
        let rootLeafHandled = false;
        if (
          rootAsync &&
          isLiveDefaultPropertyResolve(fieldPlan, exeContext) &&
          fieldPlan.kind === 'leaf' &&
          fieldPlan.leafType != null &&
          !fieldPlan.hasArgs &&
          (isObjectLike(sourceValue) || typeof sourceValue === 'function')
        ) {
          let property: unknown;
          try {
            property = (sourceValue as Record<string, unknown>)[fieldPlan.fieldDef.name];
          } catch (rawError) {
            // Abort wins over the getter throw when the getter aborted first
            // (classic propagates the abort reason; no later field/runner check).
            exeContext.signal?.throwIfAborted();
            const error = locatedError(
              coerceError(rawError),
              fieldNodes,
              pathToArray(fieldPath),
              exeContext.schemaCoordinateInErrors &&
                schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
            );
            results[responseName] = handleFieldError(
              error,
              fieldPlan.returnType,
              exeContext.errors,
              exeContext.errorPropagation,
            );
            rootLeafHandled = true;
            continue;
          }
          const leafType = fieldPlan.leafType;
          const completeRootLeafValue = (value: unknown, slot: string): void => {
            const locateRootLeafError = (rawError: unknown): GraphQLError =>
              locatedError(
                coerceError(rawError),
                fieldNodes,
                pathToArray(fieldPath),
                exeContext.schemaCoordinateInErrors &&
                  schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
              );
            // Resolver-/property-returned Errors keep identity (incl. CRITICAL_ERROR).
            // Guard instanceof — proxy getPrototypeOf can throw (keep at this leaf).
            let valueIsError = false;
            try {
              valueIsError = value instanceof Error;
            } catch (rawError) {
              // Abort wins when the prototype trap aborted first.
              exeContext.signal?.throwIfAborted();
              results[slot] = handleThinObjectListResolverError(
                rawError,
                locateRootLeafError,
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
              return;
            }
            if (valueIsError) {
              results[slot] = handleFieldError(
                locateRootLeafError(value),
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
              return;
            }
            if (value == null) {
              if (fieldPlan.nonNull) {
                results[slot] = handleFieldError(
                  locateRootLeafError(
                    new Error(
                      `Cannot return null for non-nullable field ${parentType.name}.${fieldPlan.fieldDef.name}.`,
                    ),
                  ),
                  fieldPlan.returnType,
                  exeContext.errors,
                  exeContext.errorPropagation,
                );
                return;
              }
              results[slot] = null;
              return;
            }
            let serialized: unknown;
            try {
              serialized = leafType.serialize(value);
            } catch (rawError) {
              // Sync serialize throw: match completeLeafValue (drop CRITICAL_ERROR).
              const err = rawError instanceof GraphQLError ? new Error(rawError.message) : rawError;
              results[slot] = handleFieldError(
                locateRootLeafError(err),
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
              return;
            }
            let serializedIsPromise = false;
            try {
              serializedIsPromise = isPromise(serialized);
            } catch (rawError) {
              // Throwing `then` getter: keep at this field (classic leaf boundary).
              results[slot] = handleFieldError(
                locateRootLeafError(rawError),
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
              return;
            }
            if (serializedIsPromise) {
              rootRunner ??= new PlannedWorkRunner();
              results[slot] = undefined;
              rootRunner.awaitValue(
                serialized as PromiseLike<unknown>,
                resolved => {
                  results[slot] = resolved;
                },
                reason => {
                  // Async serialize reject: classic preserves GraphQLError / CRITICAL_ERROR.
                  results[slot] = handleFieldError(
                    locateRootLeafError(reason),
                    fieldPlan.returnType,
                    exeContext.errors,
                    exeContext.errorPropagation,
                  );
                },
              );
              return;
            }
            if (serialized == null) {
              results[slot] = handleFieldError(
                locateRootLeafError(
                  new Error(
                    `Expected \`${inspect(leafType)}.serialize(${inspect(value)})\` to ` +
                      `return non-nullable value, returned: ${inspect(serialized)}`,
                  ),
                ),
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
              return;
            }
            results[slot] = serialized;
          };
          if (typeof property === 'function') {
            let raw: unknown;
            try {
              // Always pass the resolver signature — `Function.length === 0`
              // includes rest-parameter methods that still read `arguments`.
              const info = buildPlannedResolveInfo(exeContext, fieldPlan, fieldPath, fieldNodes);
              raw = (
                property as (
                  this: unknown,
                  fieldArgs: typeof EMPTY_ARGS,
                  contextValue: unknown,
                  resolveInfo: GraphQLResolveInfo,
                ) => unknown
              ).call(sourceValue, EMPTY_ARGS, exeContext.contextValue, info);
            } catch (rawError) {
              // Abort wins when the method aborted first (classic propagates).
              exeContext.signal?.throwIfAborted();
              const error = locatedError(
                coerceError(rawError),
                fieldNodes,
                pathToArray(fieldPath),
                exeContext.schemaCoordinateInErrors &&
                  schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
              );
              results[responseName] = handleFieldError(
                error,
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
              rootLeafHandled = true;
              raw = undefined;
            }
            if (!rootLeafHandled) {
              let rawIsPromise = false;
              try {
                rawIsPromise = isPromise(raw);
              } catch (rawError) {
                const error = locatedError(
                  coerceError(rawError),
                  fieldNodes,
                  pathToArray(fieldPath),
                  exeContext.schemaCoordinateInErrors &&
                    schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
                );
                results[responseName] = handleFieldError(
                  error,
                  fieldPlan.returnType,
                  exeContext.errors,
                  exeContext.errorPropagation,
                );
                rootLeafHandled = true;
              }
              if (!rootLeafHandled) {
                if (rawIsPromise) {
                  rootRunner ??= new PlannedWorkRunner();
                  const slot = responseName;
                  results[slot] = undefined;
                  rootRunner.awaitValue(
                    raw as PromiseLike<unknown>,
                    value => {
                      completeRootLeafValue(value, slot);
                    },
                    reason => {
                      const error = locatedError(
                        coerceError(reason),
                        fieldNodes,
                        pathToArray(fieldPath),
                        exeContext.schemaCoordinateInErrors &&
                          schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
                      );
                      results[slot] = handleFieldError(
                        error,
                        fieldPlan.returnType,
                        exeContext.errors,
                        exeContext.errorPropagation,
                      );
                    },
                  );
                  rootLeafHandled = true;
                } else {
                  completeRootLeafValue(raw, responseName);
                  rootLeafHandled = true;
                }
              }
            }
          } else {
            let propertyIsPromise = false;
            try {
              propertyIsPromise = isPromise(property);
            } catch (rawError) {
              const error = locatedError(
                coerceError(rawError),
                fieldNodes,
                pathToArray(fieldPath),
                exeContext.schemaCoordinateInErrors &&
                  schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
              );
              results[responseName] = handleFieldError(
                error,
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
              rootLeafHandled = true;
            }
            if (!rootLeafHandled) {
              if (propertyIsPromise) {
                rootRunner ??= new PlannedWorkRunner();
                const slot = responseName;
                results[slot] = undefined;
                rootRunner.awaitValue(
                  property as PromiseLike<unknown>,
                  value => {
                    completeRootLeafValue(value, slot);
                  },
                  reason => {
                    const error = locatedError(
                      coerceError(reason),
                      fieldNodes,
                      pathToArray(fieldPath),
                      exeContext.schemaCoordinateInErrors &&
                        schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
                    );
                    results[slot] = handleFieldError(
                      error,
                      fieldPlan.returnType,
                      exeContext.errors,
                      exeContext.errorPropagation,
                    );
                  },
                );
                rootLeafHandled = true;
              } else {
                completeRootLeafValue(property, responseName);
                rootLeafHandled = true;
              }
            }
          }
        }
        if (rootLeafHandled) {
          continue;
        }
        const result = executeField(
          exeContext,
          parentType,
          sourceValue,
          fieldNodes,
          fieldPath,
          asyncPayloadRecord,
          fieldPlan,
        );
        if (result !== undefined) {
          if (rootAsync && isPromise(result)) {
            rootRunner ??= new PlannedWorkRunner();
            const slot = responseName;
            results[slot] = undefined;
            rootRunner.awaitValue(
              result,
              value => {
                results[slot] = value;
              },
              reason => {
                throw coerceError(reason);
              },
            );
          } else {
            results[responseName] = result;
            if (isPromise(result)) {
              containsPromise = true;
              observeFieldLocalPromise(result);
            }
          }
        }
      }
    } else {
      for (const [responseName, fieldNodes] of fields) {
        exeContext.signal?.throwIfAborted();
        const fieldPath = addPath(path, responseName, parentType.name);
        const result = executeField(
          exeContext,
          parentType,
          sourceValue,
          fieldNodes,
          fieldPath,
          asyncPayloadRecord,
        );
        if (result !== undefined) {
          results[responseName] = result;
          if (isPromise(result)) {
            containsPromise = true;
            observeFieldLocalPromise(result);
          }
        }
      }
    }
  } catch (error) {
    if (error !== exeContext.signal?.reason && (containsPromise || rootRunner != null)) {
      // Ensure that any promises returned by other fields are handled, as they may also reject.
      if (rootRunner != null) {
        const settled = rootRunner.runUntilSettled();
        const fieldLocal = containsPromise
          ? promiseForObject(results, exeContext.signal)
          : undefined;
        const waits: Array<PromiseLike<unknown>> = [];
        if (isPromise(settled)) {
          waits.push(settled);
        }
        if (fieldLocal != null && isPromise(fieldLocal)) {
          waits.push(fieldLocal);
        }
        if (waits.length > 0) {
          return Promise.all(waits).then(
            () => {
              throw error;
            },
            () => {
              throw error;
            },
          );
        }
        throw error;
      }
      return handleMaybePromise(
        () => promiseForObject(results, exeContext.signal),
        () => {
          throw error;
        },
        () => {
          throw error;
        },
      );
    }
    throw error;
  }
  if (rootRunner != null) {
    // Keys that were field-local thenables at join time — do not let the
    // promiseForObject snapshot overwrite root-runner writes.
    const fieldLocalKeys: Array<string> | undefined = containsPromise
      ? Object.keys(results).filter(key => isPromise(results[key]))
      : undefined;
    const settled = rootRunner.runUntilSettled();
    if (isPromise(settled)) {
      // Observe field-local promises immediately (not after the root runner),
      // so a rejecting leaf list cannot hang / go unhandled while a root field
      // is still pending.
      const fieldLocal = containsPromise ? promiseForObject(results, exeContext.signal) : undefined;
      const done =
        fieldLocal != null && isPromise(fieldLocal)
          ? Promise.all([settled, fieldLocal]).then(([, fields]) => {
              const fieldMap = fields as Record<string, unknown>;
              if (fieldLocalKeys != null) {
                for (const key of fieldLocalKeys) {
                  if (isPromise(results[key])) {
                    results[key] = fieldMap[key];
                  }
                }
              }
              return results;
            })
          : settled.then(() => results);
      if (exeContext.signalPromise) {
        return Promise.race([exeContext.signalPromise, done]);
      }
      return done;
    }
    exeContext.signal?.throwIfAborted();
    if (containsPromise) {
      return promiseForObject(results, exeContext.signal, exeContext.signalPromise);
    }
    return results;
  }
  // If there are no promises, we can just return the object
  if (!containsPromise) {
    return results;
  }
  // Otherwise, results is a map from field name to the result of resolving that
  // field, which is possibly a promise. Return a promise that will return this
  // same map, but with any promises replaced with the values they resolved to.
  return promiseForObject(results, exeContext.signal, exeContext.signalPromise);
}
/**
 * Thin list-of-object field: resolve once, then per-item sync object walk via
 * bound subfield executions (nested default-resolver). Declines when resolve
 * or items need the classic path.
 */

function executeObjectListFieldThin(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  source: unknown,
  fieldNodes: Array<FieldNode>,
  path: Path,
  fieldPlan: ListFieldPlan,
): MaybePromise<ReadonlyArray<unknown> | null> | undefined {
  const objectType = fieldPlan.objectType;
  // Live default-property check: a resolver installed after plan compile must
  // still be invoked. Unchanged default-resolved fields (nestedDefault) keep
  // the direct property path via isLiveDefaultPropertyResolve.
  if (objectType == null || !isLiveDefaultPropertyResolve(fieldPlan, exeContext)) {
    return undefined;
  }
  const plan = exeContext.plan;
  if (plan == null) {
    return undefined;
  }
  // Pass raw subfield executions; skip/include filtering happens after the list
  // value is known (empty/null lists must not evaluate child predicates — classic).
  const rawSubExecutions = getPlannedSubfieldExecutions(plan, fieldNodes, objectType);
  if (rawSubExecutions == null || rawSubExecutions.length === 0) {
    return undefined;
  }

  const locate = (rawError: unknown): GraphQLError =>
    locatedError(
      coerceError(rawError),
      fieldNodes,
      pathToArray(path),
      exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
    );

  let result: unknown;
  try {
    exeContext.signal?.throwIfAborted();
    if (!(isObjectLike(source) || typeof source === 'function')) {
      return undefined;
    }
    let args: { [argument: string]: unknown } | undefined;
    if (fieldPlan.hasArgs) {
      // Read before property access so invalid args never run the getter.
      // Reuse below for method call (do not coerce twice).
      args = getFieldArgumentValues(
        fieldPlan.fieldDef,
        fieldNodes[0],
        exeContext.variableValues,
        fieldPlan.argumentReader,
        fieldPlan.readArguments,
      );
    }
    const property = (source as Record<string, unknown>)[fieldPlan.fieldDef.name];
    if (typeof property === 'function') {
      // Always pass args/context/info — `Function.length === 0` includes
      // rest-parameter methods that still read `arguments` (classic parity).
      const info = buildPlannedResolveInfo(exeContext, fieldPlan, path, fieldNodes);
      const methodArgs =
        args ??
        getFieldArgumentValues(
          fieldPlan.fieldDef,
          fieldNodes[0],
          exeContext.variableValues,
          fieldPlan.argumentReader,
          fieldPlan.readArguments,
        );
      result = (
        property as (
          this: unknown,
          fieldArgs: typeof methodArgs,
          contextValue: unknown,
          resolveInfo: GraphQLResolveInfo,
        ) => unknown
      ).call(source, methodArgs, exeContext.contextValue, info);
    } else {
      // Thenable before Error: an Error with callable `then` must be awaited
      // (classic completeValue), not thrown as a field error.
      let propertyIsPromise = false;
      try {
        propertyIsPromise = property != null && typeof property === 'object' && isPromise(property);
      } catch (rawError) {
        exeContext.signal?.throwIfAborted();
        throw coerceError(rawError);
      }
      if (propertyIsPromise) {
        // Pre-CR declined promised list roots from the thin path; CR completes them.
        // Call `.then` on the property directly — `Promise.resolve(thenable).then`
        // defers the first microtask and can reorder sibling list slots
        // (classic attaches handlers to the property thenable itself).
        return (property as PromiseLike<unknown>).then(
          resolved =>
            completeObjectListThinResolved(
              exeContext,
              fieldPlan,
              fieldNodes,
              path,
              resolved,
              objectType,
              rawSubExecutions,
              locate,
            ),
          rawError => {
            exeContext.signal?.throwIfAborted();
            return handleThinObjectListResolverError(
              rawError,
              locate,
              fieldPlan.returnType,
              exeContext.errors,
              exeContext.errorPropagation,
            );
          },
        ) as Promise<readonly unknown[] | null>;
      }
      // Sync property already classified non-thenable above — do not call
      // `isPromise` again (a second `then` read can throw after the first
      // succeeded and would null a value classic still completes).
      // Also skip a property-side `instanceof Error` here: that probes
      // getPrototypeOf, and `completeObjectListThinResolved` probes again —
      // a proxy that returns Array.prototype once then throws would null a
      // list classic still completes (single prototype check).
      return completeObjectListThinResolved(
        exeContext,
        fieldPlan,
        fieldNodes,
        path,
        property,
        objectType,
        rawSubExecutions,
        locate,
      );
    }
    // Await thenables including callable thenables (typeof === 'function').
    // Object-only guards skip those and feed the function into list completion.
    if (isPromise(result)) {
      return result.then(
        resolved =>
          completeObjectListThinResolved(
            exeContext,
            fieldPlan,
            fieldNodes,
            path,
            resolved,
            objectType,
            rawSubExecutions,
            locate,
          ),
        rawError => {
          exeContext.signal?.throwIfAborted();
          return handleThinObjectListResolverError(
            rawError,
            locate,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
        },
      );
    }
    // Sync hot path: same handoff as promised lists. On thin decline (live
    // isTypeOf, skip/include predicate throw, …) complete the already-resolved
    // value via completeListValue — never return undefined here (that would
    // fall through to executeField and re-invoke a one-shot list getter/method).
    // Skip a method-side `instanceof Error` here — that probes getPrototypeOf,
    // and `completeObjectListThinResolved` probes again. A proxy that returns
    // Array.prototype once then throws would null a list classic still
    // completes (single prototype check); Errors are still thrown there.
    return completeObjectListThinResolved(
      exeContext,
      fieldPlan,
      fieldNodes,
      path,
      result,
      objectType,
      rawSubExecutions,
      locate,
    );
  } catch (rawError) {
    exeContext.signal?.throwIfAborted();
    return handleThinObjectListResolverError(
      rawError,
      locate,
      fieldPlan.returnType,
      exeContext.errors,
      exeContext.errorPropagation,
    );
  }
}

/**
 * Thin object-list resolver error boundary: unwrap nonempty AggregateError so
 * CRITICAL_ERROR constituents propagate (match executeField ~4555).
 */
function handleThinObjectListResolverError(
  rawError: unknown,
  locate: (rawError: unknown) => GraphQLError,
  returnType: GraphQLOutputType,
  errors: Array<GraphQLError>,
  errorPropagation: boolean,
): null {
  if (rawError instanceof AggregateError && rawError.errors.length > 0) {
    let handled: null = null;
    for (const rawErrorItem of rawError.errors) {
      handled = handleFieldError(locate(rawErrorItem), returnType, errors, errorPropagation);
    }
    return handled;
  }
  return handleFieldError(locate(rawError), returnType, errors, errorPropagation);
}

function completeObjectListThinResolved(
  exeContext: ExecutionContext,
  fieldPlan: ListFieldPlan,
  fieldNodes: Array<FieldNode>,
  path: Path,
  resolved: unknown,
  objectType: GraphQLObjectType,
  subExecutions: ReadonlyArray<PlannedFieldExecution>,
  locate: (rawError: unknown) => GraphQLError,
): MaybePromise<ReadonlyArray<unknown> | null> {
  try {
    if (resolved instanceof Error) {
      throw resolved;
    }
    const thin = completePlannedObjectListValue(
      exeContext,
      fieldPlan,
      fieldNodes,
      path,
      resolved,
      objectType,
      fieldPlan.itemNonNull === true,
      subExecutions,
    );
    if (thin !== undefined) {
      if (isPromise(thin)) {
        return thin.then(
          value => value,
          rawError => {
            exeContext.signal?.throwIfAborted();
            return handleThinObjectListResolverError(
              rawError,
              locate,
              fieldPlan.returnType,
              exeContext.errors,
              exeContext.errorPropagation,
            );
          },
        );
      }
      return thin;
    }
    const info = buildPlannedResolveInfo(exeContext, fieldPlan, path, fieldNodes);
    const returnType = fieldPlan.returnType;
    const listType = (
      isNonNullType(returnType) ? returnType.ofType : returnType
    ) as GraphQLList<GraphQLOutputType>;
    const completed = completeListValue(exeContext, listType, fieldNodes, info, path, resolved);
    if (isPromise(completed)) {
      return completed.then(
        value => value,
        rawError => {
          exeContext.signal?.throwIfAborted();
          return handleThinObjectListResolverError(
            rawError,
            locate,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
        },
      );
    }
    return completed;
  } catch (rawError) {
    exeContext.signal?.throwIfAborted();
    return handleThinObjectListResolverError(
      rawError,
      locate,
      fieldPlan.returnType,
      exeContext.errors,
      exeContext.errorPropagation,
    );
  }
}

/**
 * Plain default-property sync object walk (nullable leaves/objects, no args).
 * Happy path stays lean (nestedDefault). On mid-walk decline after completed
 * fields or side effects, returns ThinObjectPartial so callers do not replay.
 */
function executePlannedSyncObjectFieldsPlain(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path,
  plannedExecutions: ReadonlyArray<PlannedFieldExecution>,
): Record<string, unknown> | ThinObjectPartial | undefined {
  if (!isObjectLike(sourceValue) && typeof sourceValue !== 'function') {
    return undefined;
  }
  const source = sourceValue as Record<string, unknown>;
  // nestedDefault: Object.create(null) beats CompactExecutionResultMap+setPrototypeOf
  // (~+22% Nested locally; matches pre-triage3 Plain shape).
  const results: Record<string, unknown> = Object.create(null);
  let pendingLeaves: Map<string, PendingLeafEntry> | undefined;
  const signal = exeContext.signal;
  // Stamp can certify schema-static Plain shape; live resolve is always
  // rechecked so a mid-execution install is not skipped.
  for (const execution of plannedExecutions) {
    if (signal != null) {
      signal.throwIfAborted();
    }
    const { responseName, fieldNodes, fieldPlan } = execution;
    if (!isLiveDefaultPropertyResolve(fieldPlan, exeContext) || fieldPlan.hasArgs) {
      return thinObjectMiss(results, false, pendingLeaves);
    }
    let property: unknown;
    try {
      property = source[fieldPlan.fieldDef.name];
    } catch (rawError) {
      // C3: localize getter throws at the child field (do not bubble to list item).
      const fieldPath = addPath(path, responseName, parentType.name);
      const error = locatedError(
        coerceError(rawError),
        fieldNodes,
        pathToArray(fieldPath),
        exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
      );
      results[responseName] = handleFieldError(
        error,
        fieldPlan.returnType,
        exeContext.errors,
        exeContext.errorPropagation,
      );
      continue;
    }
    if (typeof property === 'function') {
      // One-shot getters may return a method — invoke leaf methods once.
      if (fieldPlan.kind !== 'leaf' || fieldPlan.leafType == null) {
        return thinObjectMiss(results, false, pendingLeaves);
      }
      const fieldPath = addPath(path, responseName, parentType.name);
      try {
        property = (
          property as (
            this: unknown,
            a: Record<string, unknown>,
            c: unknown,
            i: GraphQLResolveInfo,
          ) => unknown
        ).call(
          source,
          Object.create(null),
          exeContext.contextValue,
          buildPlannedResolveInfo(exeContext, fieldPlan, fieldPath, fieldNodes),
        );
      } catch (rawError) {
        const error = locatedError(
          coerceError(rawError),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        continue;
      }
      // Thenable before Error (Error-with-then / callable thenables must await).
      let methodIsPromise = false;
      try {
        methodIsPromise = property != null && isPromise(property);
      } catch (rawError) {
        // Throwing `then` getter: abort wins; else keep error at this leaf.
        exeContext.signal?.throwIfAborted();
        const error = locatedError(
          coerceError(rawError),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        continue;
      }
      if (methodIsPromise) {
        pendingLeaves = registerThinPendingLeaf(
          results,
          pendingLeaves,
          parentType,
          responseName,
          mapThinLeafPromise(
            property as Promise<unknown>,
            fieldPlan.leafType,
            fieldPlan.nonNull === true,
            parentType.name,
            fieldPlan.fieldDef.name,
          ),
          fieldNodes,
          fieldPlan,
        );
        continue;
      }
      // Non-thenable Error: classic completeValue throws before serialize.
      // Guard instanceof — proxy getPrototypeOf can throw (keep at this leaf).
      let methodReturnedError = false;
      try {
        methodReturnedError = property instanceof Error;
      } catch (rawError) {
        exeContext.signal?.throwIfAborted();
        const locateProto = (raw: unknown): GraphQLError =>
          locatedError(
            coerceError(raw),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
        results[responseName] = handleThinObjectListResolverError(
          rawError,
          locateProto,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        continue;
      }
      if (methodReturnedError) {
        const error = locatedError(
          property as Error,
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        continue;
      }
      // Negative thenable classification already done — skip shared re-probe
      // (one-shot `then` getters must not be read again). Fall through to serialize.
    } else if (property instanceof Error) {
      const fieldPath = addPath(path, responseName, parentType.name);
      const error = locatedError(
        property,
        fieldNodes,
        pathToArray(fieldPath),
        exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
      );
      results[responseName] = handleFieldError(
        error,
        fieldPlan.returnType,
        exeContext.errors,
        exeContext.errorPropagation,
      );
      continue;
    } else {
      // Non-method property: classify thenables once at the field boundary.
      let propertyIsPromise = false;
      if (property != null) {
        try {
          propertyIsPromise = isPromise(property);
        } catch (rawError) {
          exeContext.signal?.throwIfAborted();
          const fieldPath = addPath(path, responseName, parentType.name);
          const error = locatedError(
            coerceError(rawError),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          continue;
        }
      }
      if (propertyIsPromise) {
        if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
          pendingLeaves = registerThinPendingLeaf(
            results,
            pendingLeaves,
            parentType,
            responseName,
            mapThinLeafPromise(
              property as Promise<unknown>,
              fieldPlan.leafType,
              fieldPlan.nonNull === true,
              parentType.name,
              fieldPlan.fieldDef.name,
            ),
            fieldNodes,
            fieldPlan,
          );
          continue;
        }
        // Object/list thenable: retain the already-read value (no re-read).
        if (fieldPlan.kind === 'object' && fieldPlan.objectType != null) {
          const childPath = addPath(path, responseName, parentType.name);
          const info = buildPlannedResolveInfo(exeContext, fieldPlan, childPath, fieldNodes);
          // completeValue does not unwrap thenables — await first (classic
          // executeField awaits before completeValue).
          const retained = completeRetainedThenable(property as PromiseLike<unknown>, value =>
            completeValue(exeContext, fieldPlan.returnType, fieldNodes, info, childPath, value),
          );
          if (retained.kind === 'async') {
            results[responseName] = undefined;
            const parentPartial = thinObjectMiss(results, true, pendingLeaves) as ThinObjectPartial;
            return {
              ...parentPartial,
              pendingFieldWork: [
                ...(parentPartial.pendingFieldWork ?? []),
                observePendingFieldWork(
                  retained.promise.then(
                    value => {
                      parentPartial.results[responseName] = value;
                    },
                    (bubbled: unknown) => {
                      handleRetainedObjectThenableRejection(
                        exeContext,
                        fieldPlan,
                        fieldNodes,
                        childPath,
                        parentType,
                        bubbled,
                        value => {
                          parentPartial.results[responseName] = value;
                        },
                      );
                    },
                  ),
                ),
              ],
            };
          }
          if (retained.kind === 'sync-reject') {
            handleRetainedObjectThenableRejection(
              exeContext,
              fieldPlan,
              fieldNodes,
              childPath,
              parentType,
              retained.reason,
              value => {
                results[responseName] = value;
              },
            );
            continue;
          }
          results[responseName] = retained.value;
          continue;
        }
        if (fieldPlan.kind === 'leafList') {
          // Retain via direct then (no Promise.resolve) so inline fulfillment
          // completes before sibling fields — classic executeField order.
          const fieldPath = addPath(path, responseName, parentType.name);
          const locate = (rawError: unknown): GraphQLError =>
            locatedError(
              coerceError(rawError),
              fieldNodes,
              pathToArray(fieldPath),
              exeContext.schemaCoordinateInErrors &&
                schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
            );
          let runner: PlannedWorkRunner | undefined;
          const getRunner = (): PlannedWorkRunner => (runner ??= new PlannedWorkRunner());
          // Live slot separate from the response placeholder: async handoff
          // zeroes results[responseName] while items still mutate this value
          // (same pattern as executeLeafListFieldWithLocalRunner).
          let fieldValue: unknown;
          const writeField = (value: unknown): void => {
            fieldValue = value;
            results[responseName] = value;
          };
          const retained = completeRetainedThenable(property as PromiseLike<unknown>, resolved => {
            try {
              const completedList = completePlannedLeafListValue(
                exeContext,
                fieldPlan,
                fieldNodes,
                fieldPath,
                resolved,
                getRunner,
                writeField,
              );
              // Settle inside this callback (before returning a sparse array up
              // the thenable chain). A deferred outer writeField(array) can
              // otherwise overwrite a NonNull item bubble's writeField(null).
              if (completedList === undefined) {
                return completedList;
              }
              if (runner == null) {
                return completedList;
              }
              writeField(completedList);
              if (fieldValue == null) {
                runner.forceSettle();
                return fieldValue;
              }
              return settleLocalLeafList(runner, () => fieldValue);
            } catch (rawError) {
              return handleThinObjectListResolverError(
                rawError,
                locate,
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
            }
          });
          if (retained.kind === 'sync-reject') {
            exeContext.signal?.throwIfAborted();
            writeField(
              handleThinObjectListResolverError(
                retained.reason,
                locate,
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              ),
            );
            runner?.forceSettle();
            continue;
          }
          if (retained.kind === 'sync') {
            if (retained.value !== undefined) {
              writeField(retained.value);
            }
            continue;
          }
          results[responseName] = undefined;
          const work = retained.promise.then(
            value => {
              if (value !== undefined) {
                writeField(value);
              }
            },
            (rawError: unknown) => {
              exeContext.signal?.throwIfAborted();
              writeField(
                handleThinObjectListResolverError(
                  rawError,
                  locate,
                  fieldPlan.returnType,
                  exeContext.errors,
                  exeContext.errorPropagation,
                ),
              );
              runner?.forceSettle();
            },
          );
          const parentPartial = thinObjectMiss(results, false, pendingLeaves) as ThinObjectPartial;
          return {
            ...parentPartial,
            pendingFieldWork: [
              ...(parentPartial.pendingFieldWork ?? []),
              observePendingFieldWork(work.then(() => undefined)),
            ],
          };
        }
        return thinObjectMiss(results, false, pendingLeaves);
      }
    }
    if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
      if (property == null) {
        if (fieldPlan.nonNull) {
          return thinObjectMiss(results, false, pendingLeaves);
        }
        results[responseName] = null;
        continue;
      }
      try {
        const serialized = fieldPlan.leafType.serialize(property);
        if (serialized == null) {
          // First serialize nullish — complete this field; do not miss/replay.
          const fieldPath = addPath(path, responseName, parentType.name);
          const error = locatedError(
            new Error(
              `Expected \`${inspect(fieldPlan.leafType)}.serialize(${inspect(property)})\` to ` +
                `return non-nullable value, returned: ${inspect(serialized)}`,
            ),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          continue;
        }
        if (typeof serialized === 'object' && isPromise(serialized)) {
          pendingLeaves = registerThinPendingLeaf(
            results,
            pendingLeaves,
            parentType,
            responseName,
            serialized as Promise<unknown>,
            fieldNodes,
            fieldPlan,
          );
          continue;
        }
        results[responseName] = serialized;
      } catch (rawError) {
        // First serialize throw completes this field — do not re-serialize.
        // Match completeLeafValue: GraphQLError → Error (drop CRITICAL_ERROR).
        const err = rawError instanceof GraphQLError ? new Error(rawError.message) : rawError;
        const fieldPath = addPath(path, responseName, parentType.name);
        const error = locatedError(
          coerceError(err),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
      }
      continue;
    }
    if (fieldPlan.kind === 'object' && fieldPlan.skipIsTypeOf && fieldPlan.objectType != null) {
      if (property == null) {
        if (fieldPlan.nonNull) {
          return thinObjectMiss(results, false, pendingLeaves);
        }
        results[responseName] = null;
        continue;
      }
      if (!isObjectLike(property)) {
        return thinObjectMiss(results, false, pendingLeaves);
      }
      const childPath = addPath(path, responseName, parentType.name);
      // Live isTypeOf after compile: classic-complete the already-read value
      // (do not re-read a one-shot parent getter).
      if (fieldPlan.objectType.isTypeOf != null) {
        try {
          const completed = completeAlreadyReadObjectWithLiveIsTypeOf(
            exeContext,
            fieldPlan,
            fieldNodes,
            parentType,
            path,
            responseName,
            property,
          );
          if (isPromise(completed)) {
            results[responseName] = undefined;
            const parentPartial = thinObjectMiss(results, true, pendingLeaves) as ThinObjectPartial;
            return {
              ...parentPartial,
              pendingFieldWork: [
                ...(parentPartial.pendingFieldWork ?? []),
                observePendingFieldWork(
                  completed.then(
                    value => {
                      results[responseName] = value;
                    },
                    (bubbled: unknown) => {
                      handleRetainedObjectThenableRejection(
                        exeContext,
                        fieldPlan,
                        fieldNodes,
                        childPath,
                        parentType,
                        bubbled,
                        value => {
                          results[responseName] = value;
                        },
                      );
                    },
                  ),
                ),
              ],
            };
          }
          results[responseName] = completed;
          continue;
        } catch (bubbled) {
          exeContext.signal?.throwIfAborted();
          if (fieldPlan.nonNull) {
            throw bubbled;
          }
          const error = locatedError(
            coerceError(bubbled),
            fieldNodes,
            pathToArray(childPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          continue;
        }
      }
      const plan = exeContext.plan;
      if (plan == null) {
        return thinObjectMiss(results, false, pendingLeaves);
      }
      const rawSub = getPlannedSubfieldExecutions(plan, fieldNodes, fieldPlan.objectType);
      if (rawSub == null) {
        return thinObjectMiss(results, false, pendingLeaves);
      }
      let nestedSub = rawSub;
      if (plan.skipIncludePredicates === true) {
        try {
          nestedSub = filterPlannedExecutions(rawSub, exeContext.variableValues);
        } catch (bubbled) {
          // Locate at nested field before NonNull bubble (classic path parity).
          const error = locatedError(
            coerceError(bubbled),
            fieldNodes,
            pathToArray(childPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          continue;
        }
      }
      // Nested NonNull boundary catch lives in a cold helper so this Plain
      // function stays try/catch-free on the nestedDefault recurse (V8).
      let nested:
        Record<string, unknown> | ThinObjectPartial | undefined | typeof NESTED_BOUNDARY_NULL;
      if (plannedSubExecutionsMayBubbleNonNull(nestedSub)) {
        nested = completeNestedPlainWithNonNullBoundary(
          exeContext,
          parentType,
          fieldPlan,
          fieldNodes,
          responseName,
          property,
          childPath,
          nestedSub,
          results,
        );
        if (nested === NESTED_BOUNDARY_NULL) {
          continue;
        }
      } else {
        nested = executePlannedSyncObjectFieldsPlain(
          exeContext,
          fieldPlan.objectType!,
          property,
          childPath,
          nestedSub,
        );
      }
      if (nested === undefined) {
        return thinObjectMiss(results, false, pendingLeaves);
      }
      if (isThinObjectPartial(nested)) {
        // Cold helper catches sync finisher throws (CR 8468); Plain stays clean.
        const finished = finishThinNestedPlainWithBoundary(
          exeContext,
          parentType,
          fieldPlan,
          fieldNodes,
          responseName,
          property,
          childPath,
          nestedSub,
          nested,
          results,
        );
        if (finished === NESTED_BOUNDARY_NULL) {
          continue;
        }
        if (isPromise(finished)) {
          results[responseName] = undefined;
          const parentPartial = thinObjectMiss(results, true, pendingLeaves) as ThinObjectPartial;
          return {
            ...parentPartial,
            pendingFieldWork: [
              ...(parentPartial.pendingFieldWork ?? []),
              observePendingFieldWork(
                finished.then(
                  value => {
                    results[responseName] = value;
                  },
                  (bubbled: unknown) => {
                    // Same nested-field boundary as sync throws (nullable profile).
                    exeContext.signal?.throwIfAborted();
                    if (fieldPlan.nonNull) {
                      throw bubbled;
                    }
                    const error = locatedError(
                      coerceError(bubbled),
                      fieldNodes,
                      pathToArray(childPath),
                      exeContext.schemaCoordinateInErrors &&
                        schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
                    );
                    results[responseName] = handleFieldError(
                      error,
                      fieldPlan.returnType,
                      exeContext.errors,
                      exeContext.errorPropagation,
                    );
                  },
                ),
              ),
            ],
          };
        }
        results[responseName] = finished;
        continue;
      }
      results[responseName] = nested;
      continue;
    }
    // List / Abstract / LeafList — decline without replaying completed fields.
    return thinObjectMiss(results, false, pendingLeaves);
  }
  if (pendingLeaves != null) {
    return thinObjectMiss(results, false, pendingLeaves);
  }
  return results;
}

/** Handoff from the plain list fast path into the single-pass remainder path. */
type PlainObjectListHandoff = {
  readonly kind: 'handoff';
  readonly completedResults: Array<unknown>;
  readonly index: number;
  readonly stashedNested:
    Record<string, unknown> | ThinObjectPartial | undefined | typeof STASH_SLIM_DECLINED;
  readonly hasStash: boolean;
  readonly pendingBubbled: unknown;
  readonly stashedItem: unknown;
  readonly hasStashedItem: boolean;
  /** Phase A already ran `isPromise` on the stashed item (reuse in Phase B). */
  readonly stashedItemClassified: boolean;
  readonly stashedItemIsPromise: boolean;
  /** Phase A `instanceof Error` result (reuse — do not re-probe getPrototypeOf). */
  readonly stashedItemIsError: boolean;
};

/**
 * Plain default-property object-list complete. Full success returns the array.
 * On decline after consuming any slot, returns a handoff so the caller continues
 * from that index without re-running the completed prefix (single-pass).
 */
function tryCompletePlannedObjectListPlain(
  exeContext: ExecutionContext,
  _fieldPlan: FieldPlan,
  _fieldNodes: Array<FieldNode>,
  path: Path,
  result: unknown[],
  itemObjectType: GraphQLObjectType,
  itemNonNull: boolean,
  subExecutions: ReadonlyArray<PlannedFieldExecution>,
): ReadonlyArray<unknown> | PlainObjectListHandoff {
  // Live length: a getter may truncate the source array between slots.
  const completedResults: Array<unknown> = new Array(result.length);
  let index = 0;
  for (; index < result.length; index++) {
    const item = result[index];
    if (item == null) {
      if (itemNonNull) {
        return {
          kind: 'handoff',
          completedResults,
          index,
          stashedNested: undefined,
          hasStash: false,
          pendingBubbled: undefined,
          stashedItem: item,
          hasStashedItem: true,
          stashedItemClassified: false,
          stashedItemIsPromise: false,
          stashedItemIsError: false,
        };
      }
      completedResults[index] = null;
      continue;
    }
    // Classify thenables inside an item boundary: a throwing `then` getter
    // must locate at this index (classic completeListItemValue), not null the
    // whole list. Stash the coerced Error for Phase B item handling.
    // After a positive thenable classification, hand off immediately — do not
    // probe `instanceof Error` (proxy getPrototypeOf can throw / unhandled reject).
    let itemIsPromise = false;
    try {
      itemIsPromise = isPromise(item);
    } catch (rawError) {
      // Classification failure is not a retained item — do not stash a coerced
      // Error that may itself be thenable (Phase B would await it).
      return {
        kind: 'handoff',
        completedResults,
        index,
        stashedNested: undefined,
        hasStash: false,
        pendingBubbled: coerceError(rawError),
        stashedItem: undefined,
        hasStashedItem: false,
        stashedItemClassified: false,
        stashedItemIsPromise: false,
        stashedItemIsError: false,
      };
    }
    if (itemIsPromise) {
      return {
        kind: 'handoff',
        completedResults,
        index,
        stashedNested: undefined,
        hasStash: false,
        pendingBubbled: undefined,
        stashedItem: item,
        hasStashedItem: true,
        stashedItemClassified: true,
        stashedItemIsPromise: true,
        stashedItemIsError: false,
      };
    }
    let itemIsError = false;
    try {
      itemIsError = item instanceof Error;
    } catch (rawError) {
      return {
        kind: 'handoff',
        completedResults,
        index,
        stashedNested: undefined,
        hasStash: false,
        pendingBubbled: coerceError(rawError),
        stashedItem: undefined,
        hasStashedItem: false,
        stashedItemClassified: false,
        stashedItemIsPromise: false,
        stashedItemIsError: false,
      };
    }
    if (!isObjectLike(item) || itemIsError) {
      return {
        kind: 'handoff',
        completedResults,
        index,
        stashedNested: undefined,
        hasStash: false,
        pendingBubbled: undefined,
        stashedItem: item,
        hasStashedItem: true,
        stashedItemClassified: true,
        stashedItemIsPromise: false,
        stashedItemIsError: itemIsError,
      };
    }
    // Live isTypeOf may appear mid-list — hand off this already-read item.
    if (itemObjectType.isTypeOf != null) {
      return {
        kind: 'handoff',
        completedResults,
        index,
        stashedNested: undefined,
        hasStash: false,
        pendingBubbled: undefined,
        stashedItem: item,
        hasStashedItem: true,
        stashedItemClassified: true,
        stashedItemIsPromise: false,
        stashedItemIsError: false,
      };
    }
    const nested = executePlannedSyncObjectFieldsPlain(
      exeContext,
      itemObjectType,
      item,
      addPath(path, index, undefined),
      subExecutions,
    );
    if (nested === undefined) {
      return {
        kind: 'handoff',
        completedResults,
        index,
        stashedNested: STASH_SLIM_DECLINED,
        hasStash: true,
        pendingBubbled: undefined,
        stashedItem: item,
        hasStashedItem: true,
        stashedItemClassified: true,
        stashedItemIsPromise: false,
        stashedItemIsError: false,
      };
    }
    if (isThinObjectPartial(nested)) {
      return {
        kind: 'handoff',
        completedResults,
        index,
        stashedNested: nested,
        hasStash: true,
        pendingBubbled: undefined,
        stashedItem: item,
        hasStashedItem: true,
        stashedItemClassified: true,
        stashedItemIsPromise: false,
        stashedItemIsError: false,
      };
    }
    completedResults[index] = nested;
  }
  // Size by visited slots — a getter may truncate the source to 0 after a
  // successful read; classic retains that item (do not use result.length).
  completedResults.length = index;
  return completedResults;
}

function subExecutionsArePlainDefault(
  exeContext: ExecutionContext,
  subExecutions: ReadonlyArray<PlannedFieldExecution>,
): boolean {
  const stamped = subExecutions as StampedPlannedExecutions;
  // Compile-time stamp: schema-static Plain eligibility (nestedDefault).
  if (stamped.plainDefaultSchemaEligible === false) {
    return false;
  }
  if (stamped.plainDefaultSchemaEligible === true) {
    // Always recheck live resolve — do not trust context-start pristine alone.
    for (let i = 0; i < subExecutions.length; i++) {
      if (!isLiveDefaultPropertyResolve(subExecutions[i].fieldPlan, exeContext)) {
        return false;
      }
    }
    return subExecutions.length > 0;
  }
  // Unstamped arrays (tests / ad-hoc): full schema+live scan.
  for (const execution of subExecutions) {
    const { fieldPlan } = execution;
    if (!isLiveDefaultPropertyResolve(fieldPlan, exeContext) || fieldPlan.hasArgs) {
      return false;
    }
    if (fieldPlan.nonNull) {
      return false;
    }
    if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
      continue;
    }
    if (fieldPlan.kind === 'object' && fieldPlan.skipIsTypeOf && fieldPlan.objectType != null) {
      continue;
    }
    return false;
  }
  return subExecutions.length > 0;
}

const STASH_SLIM_DECLINED: unique symbol = Symbol('stashSlimDeclined');

function completePlannedObjectListValue(
  exeContext: ExecutionContext,
  fieldPlan: FieldPlan,
  fieldNodes: Array<FieldNode>,
  path: Path,
  result: unknown,
  itemObjectType: GraphQLObjectType,
  itemNonNull: boolean,
  subExecutions: ReadonlyArray<PlannedFieldExecution>,
): MaybePromise<ReadonlyArray<unknown> | null> | undefined {
  if (result == null) {
    if (fieldPlan.nonNull) {
      throw new Error(
        `Cannot return null for non-nullable field ${fieldPlan.parentType.name}.${fieldPlan.fieldDef.name}.`,
      );
    }
    return null;
  }
  // Arrays dominate nestedDefault — Array.isArray first (d98 shape). Custom
  // iterators / async iterables fall through to classic completion.
  if (!Array.isArray(result) || isAsyncIterable(result)) {
    return undefined;
  }
  if (result[Symbol.iterator] !== Array.prototype[Symbol.iterator]) {
    return undefined;
  }
  // Live isTypeOf installed after compile: decline thin path (generic checks live).
  if (itemObjectType.isTypeOf != null) {
    return undefined;
  }
  // Defer skip/include filtering until the list value is known. Empty lists must
  // not evaluate child predicates (classic never completes items). If predicates
  // throw, decline to ordinary completeListValue on this already-resolved list
  // (no parent resolver replay) — do not synthesize per-item predicate errors
  // (thenables / Error items must settle before child directives run).
  let effectiveSubExecutions = subExecutions;
  const plan = exeContext.plan;
  if (plan?.skipIncludePredicates === true) {
    if (result.length === 0) {
      return [];
    }
    try {
      effectiveSubExecutions = filterPlannedExecutions(subExecutions, exeContext.variableValues);
    } catch {
      return undefined;
    }
    if (effectiveSubExecutions.length === 0) {
      return undefined;
    }
  }
  // Plain default-property fast lane (nestedDefault). Full success returns the
  // array; any decline returns a handoff so the remainder path continues from
  // that index without re-running the completed prefix (single-pass).
  if (subExecutionsArePlainDefault(exeContext, effectiveSubExecutions)) {
    const fast = tryCompletePlannedObjectListPlain(
      exeContext,
      fieldPlan,
      fieldNodes,
      path,
      result,
      itemObjectType,
      itemNonNull,
      effectiveSubExecutions,
    );
    if (
      !Array.isArray(fast) &&
      fast != null &&
      (fast as PlainObjectListHandoff).kind === 'handoff'
    ) {
      const handoff = fast as PlainObjectListHandoff;
      return completePlannedObjectListValuePhaseB(
        exeContext,
        fieldPlan,
        fieldNodes,
        path,
        result,
        itemObjectType,
        itemNonNull,
        effectiveSubExecutions,
        handoff.completedResults,
        handoff.index,
        handoff.stashedNested,
        handoff.hasStash,
        handoff.pendingBubbled,
        handoff.hasStashedItem ? handoff.stashedItem : undefined,
        handoff.hasStashedItem,
        handoff.stashedItemClassified,
        handoff.stashedItemIsPromise,
        handoff.stashedItemIsError,
      );
    }
    return fast as ReadonlyArray<unknown>;
  }

  // Single-pass remainder: read one slot, complete it, then the next — match
  // classic interleaving so a NonNull failure never touches later accessors. No
  // speculative preflight and no Proxy; each slot is observed at most once.
  // Sync object items use a direct assign when the thin walk returns a plain
  // map (nestedDefault); partials/promises still go through finishThin.
  // Prefer slim first for plain bags — allocate ResolveInfo / async helpers
  // only when an item needs them.
  const completedResults: Array<unknown> = new Array(result.length);

  // On decline, keep completed siblings and continue from this index via the
  // remainder path (single-pass). Live length: mutating getters may shrink.
  let index = 0;
  let stashedNested:
    | Record<string, unknown>
    | ThinObjectPartial
    | undefined
    | MaybePromise<Record<string, unknown> | ThinObjectPartial | undefined>
    | typeof STASH_SLIM_DECLINED;
  let hasStash = false;
  let pendingBubbled: unknown;
  let stashedItem: unknown;
  let hasStashedItem = false;
  let stashedItemClassified = false;
  let stashedItemIsPromise = false;
  let stashedItemIsError = false;
  for (; index < result.length; index++) {
    const item = result[index];
    if (item == null) {
      if (itemNonNull) {
        const itemPath = addPath(path, index, undefined);
        throw locatedError(
          new Error(
            `Cannot return null for non-nullable field ${fieldPlan.parentType.name}.${fieldPlan.fieldDef.name}.`,
          ),
          fieldNodes,
          pathToArray(itemPath),
          exeContext.schemaCoordinateInErrors &&
            buildPlannedResolveInfo(exeContext, fieldPlan, path, fieldNodes),
        );
      }
      completedResults[index] = null;
      continue;
    }
    let itemIsPromise = false;
    let itemIsError = false;
    try {
      itemIsPromise = isPromise(item);
    } catch (rawError) {
      // Classification throw → pendingBubbled (not a stashed thenable Error).
      pendingBubbled = coerceError(rawError);
      break;
    }
    // Hand off thenables before probing `instanceof Error` (proxy traps).
    if (itemIsPromise) {
      stashedItem = item;
      hasStashedItem = true;
      stashedItemClassified = true;
      stashedItemIsPromise = true;
      break;
    }
    try {
      itemIsError = item instanceof Error;
    } catch (rawError) {
      pendingBubbled = coerceError(rawError);
      break;
    }
    if (!isObjectLike(item) || itemIsError) {
      stashedItem = item;
      hasStashedItem = true;
      stashedItemClassified = true;
      stashedItemIsPromise = false;
      stashedItemIsError = itemIsError;
      break;
    }
    // Live isTypeOf may appear mid-list — hand off this already-read item.
    if (itemObjectType.isTypeOf != null) {
      stashedItem = item;
      hasStashedItem = true;
      stashedItemClassified = true;
      stashedItemIsPromise = false;
      break;
    }
    let nested: Record<string, unknown> | ThinObjectPartial | undefined;
    try {
      nested = executePlannedSyncObjectFieldsPreCR(
        exeContext,
        itemObjectType,
        item,
        addPath(path, index, undefined),
        effectiveSubExecutions,
      );
    } catch (bubbled) {
      pendingBubbled = bubbled;
      stashedItem = item;
      hasStashedItem = true;
      stashedItemClassified = true;
      stashedItemIsPromise = false;
      break;
    }
    if (nested === undefined) {
      stashedNested = STASH_SLIM_DECLINED;
      hasStash = true;
      stashedItem = item;
      hasStashedItem = true;
      stashedItemClassified = true;
      stashedItemIsPromise = false;
      break;
    }
    if (
      nested != null &&
      typeof nested === 'object' &&
      (nested as ThinObjectPartial)[THIN_OBJECT_PARTIAL] === true
    ) {
      stashedNested = nested as ThinObjectPartial;
      hasStash = true;
      stashedItem = item;
      hasStashedItem = true;
      stashedItemClassified = true;
      stashedItemIsPromise = false;
      break;
    }
    completedResults[index] = nested;
  }
  // A truncating getter can shrink length below the current index while a
  // failure or decline is stashed — always finish via Phase B in that case.
  if (hasStashedItem || pendingBubbled !== undefined || hasStash) {
    return completePlannedObjectListValuePhaseB(
      exeContext,
      fieldPlan,
      fieldNodes,
      path,
      result,
      itemObjectType,
      itemNonNull,
      effectiveSubExecutions,
      completedResults,
      index,
      stashedNested,
      hasStash,
      pendingBubbled,
      hasStashedItem ? stashedItem : undefined,
      hasStashedItem,
      stashedItemClassified,
      stashedItemIsPromise,
      stashedItemIsError,
    );
  }
  // Full success through live length — size by visited slots, not final length.
  completedResults.length = index;
  return completedResults;
}

function completePlannedObjectListValuePhaseB(
  exeContext: ExecutionContext,
  fieldPlan: FieldPlan,
  fieldNodes: Array<FieldNode>,
  path: Path,
  result: unknown[],
  itemObjectType: GraphQLObjectType,
  itemNonNull: boolean,
  subExecutions: ReadonlyArray<PlannedFieldExecution>,
  completedResults: Array<unknown>,
  index: number,
  stashedNested:
    | Record<string, unknown>
    | ThinObjectPartial
    | undefined
    | MaybePromise<Record<string, unknown> | ThinObjectPartial | undefined>
    | typeof STASH_SLIM_DECLINED,
  hasStash: boolean,
  pendingBubbled: unknown,
  stashedItem: unknown,
  hasStashedItem: boolean,
  stashedItemClassified: boolean = false,
  stashedItemIsPromise: boolean = false,
  stashedItemIsError: boolean = false,
): MaybePromise<ReadonlyArray<unknown> | null> {
  // Phase B — remaining items (and stashed Phase A item).
  let visitedCount = index;
  let asyncUpdates: Promise<void>[] | undefined;
  let info: GraphQLResolveInfo | undefined;
  let itemType: GraphQLOutputType | undefined;
  let nullNullableItem: ((bubbled: unknown, itemPath: Path, itemIndex: number) => void) | undefined;
  let trackAsync: ((work: Promise<void>) => void) | undefined;
  let assignObjectItem:
    | ((
        item: Record<string, unknown>,
        itemPath: Path,
        itemIndex: number,
        value: Record<string, unknown> | ThinObjectPartial | undefined,
      ) => MaybePromise<void>)
    | undefined;

  const getInfo = (): GraphQLResolveInfo => {
    if (info == null) {
      info = buildPlannedResolveInfo(exeContext, fieldPlan, path, fieldNodes);
    }
    return info;
  };

  const ensureHeavy = (): {
    nullNullableItem: (bubbled: unknown, itemPath: Path, itemIndex: number) => void;
    trackAsync: (work: Promise<void>) => void;
    assignObjectItem: (
      item: Record<string, unknown>,
      itemPath: Path,
      itemIndex: number,
      value: Record<string, unknown> | ThinObjectPartial | undefined,
    ) => MaybePromise<void>;
    itemType: GraphQLOutputType;
  } => {
    if (itemType == null) {
      const listType = (
        isNonNullType(fieldPlan.returnType) ? fieldPlan.returnType.ofType : fieldPlan.returnType
      ) as GraphQLList<GraphQLOutputType>;
      itemType = listType.ofType;
    }
    if (nullNullableItem == null) {
      nullNullableItem = (bubbled: unknown, itemPath: Path, itemIndex: number): void => {
        exeContext.signal?.throwIfAborted();
        const error = locateListItemError(
          bubbled,
          fieldNodes,
          itemPath,
          exeContext.schemaCoordinateInErrors && getInfo(),
        );
        completedResults[itemIndex] = handleFieldError(
          error,
          itemType!,
          exeContext.errors,
          exeContext.errorPropagation,
        );
      };
    }
    if (trackAsync == null) {
      trackAsync = (work: Promise<void>): void => {
        work.then(undefined, () => undefined);
        (asyncUpdates ??= []).push(work);
      };
    }
    if (assignObjectItem == null) {
      assignObjectItem = (
        item: Record<string, unknown>,
        itemPath: Path,
        itemIndex: number,
        value: Record<string, unknown> | ThinObjectPartial | undefined,
      ): MaybePromise<void> => {
        if (isThinObjectPartial(value)) {
          const finished = finishThinObjectPartial(
            exeContext,
            itemObjectType,
            item,
            itemPath,
            subExecutions,
            value,
          );
          if (isPromise(finished)) {
            return finished.then(v => {
              completedResults[itemIndex] = v;
            });
          }
          completedResults[itemIndex] = finished;
          return;
        }
        if (value === undefined) {
          const finished = executeObjectItemViaFields(
            exeContext,
            itemObjectType,
            item,
            itemPath,
            subExecutions,
          );
          if (isPromise(finished)) {
            return finished.then(v => {
              completedResults[itemIndex] = v;
            });
          }
          completedResults[itemIndex] = finished;
          return;
        }
        completedResults[itemIndex] = value;
      };
    }
    return {
      nullNullableItem: nullNullableItem!,
      trackAsync: trackAsync!,
      assignObjectItem: assignObjectItem!,
      itemType: itemType!,
    };
  };

  // Process a Phase A / plain-lane stashed failure even if a getter truncated
  // the source array to length 0 before we enter the tail loop.
  const processStashedOrNext = (): boolean => {
    if (hasStashedItem || pendingBubbled !== undefined) {
      return true;
    }
    return index < result.length;
  };
  for (; processStashedOrNext(); index++) {
    visitedCount = index + 1;
    let item: unknown;
    // Phase A may already have classified this slot. Reuse that result so a
    // second `then` read (e.g. installing live isTypeOf) cannot diverge.
    const phaseAObjectStarted = hasStash;
    let alreadyClassified = false;
    let itemIsPromise = false;
    let itemIsErrorFromPhaseA = false;
    // Only reuse Phase A's Error result when Phase A actually classified.
    // `alreadyClassified` alone is also set after Phase B's own isPromise probe
    // (then-throw handoffs stash a coerced Error with classified=false).
    let phaseAProvidedErrorClass = false;
    if (hasStashedItem) {
      item = stashedItem;
      hasStashedItem = false;
      stashedItem = undefined;
      if (stashedItemClassified) {
        itemIsPromise = stashedItemIsPromise;
        alreadyClassified = true;
        itemIsErrorFromPhaseA = stashedItemIsError;
        phaseAProvidedErrorClass = true;
      }
      stashedItemClassified = false;
      stashedItemIsPromise = false;
      stashedItemIsError = false;
    } else if (pendingBubbled !== undefined) {
      // Failure at this index with no retained item (e.g. truncated list).
      item = undefined;
    } else {
      try {
        item = result[index];
      } catch (rawError) {
        exeContext.signal?.throwIfAborted();
        throw coerceError(rawError);
      }
    }
    const itemPath = addPath(path, index, undefined);
    if (pendingBubbled !== undefined) {
      const bubbled = pendingBubbled;
      pendingBubbled = undefined;
      ensureHeavy().nullNullableItem(bubbled, itemPath, index);
      continue;
    }
    if (item == null) {
      if (itemNonNull) {
        throw locatedError(
          new Error(
            `Cannot return null for non-nullable field ${fieldPlan.parentType.name}.${fieldPlan.fieldDef.name}.`,
          ),
          fieldNodes,
          pathToArray(itemPath),
          exeContext.schemaCoordinateInErrors && getInfo(),
        );
      }
      completedResults[index] = null;
      continue;
    }
    // Keep Error / thenable classification inside the item boundary.
    // Classic completeListItemValue classifies thenables before Error; a
    // thenable Error must be awaited. Phase A may hand off a classified Error
    // with alreadyClassified=true — still route it through handleFieldError.
    if (!alreadyClassified && !phaseAObjectStarted) {
      try {
        itemIsPromise = isPromise(item);
        // Preserve this slot's first classification for completeListItemValue
        // (a mid-classify `then` getter may install live isTypeOf).
        alreadyClassified = true;
      } catch (rawError) {
        exeContext.signal?.throwIfAborted();
        const heavy = ensureHeavy();
        try {
          completedResults[index] = handleFieldError(
            locatedError(
              coerceError(rawError),
              fieldNodes,
              pathToArray(itemPath),
              exeContext.schemaCoordinateInErrors && getInfo(),
            ),
            heavy.itemType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
        } catch (bubbled) {
          heavy.nullNullableItem(bubbled, itemPath, index);
        }
        continue;
      }
    }
    // Skip Error reclassification when Phase A already started this item's
    // subfields (`hasStash`): a pending-leaf object may later set its prototype
    // to Error.prototype without being an item-level Error handoff.
    // When Phase A already classified Error, reuse that result — a second
    // getPrototypeOf can throw after a mid-classify isTypeOf install.
    if (!itemIsPromise && !phaseAObjectStarted) {
      let itemIsError = false;
      if (phaseAProvidedErrorClass) {
        itemIsError = itemIsErrorFromPhaseA;
      } else {
        try {
          itemIsError = item instanceof Error;
        } catch (rawError) {
          exeContext.signal?.throwIfAborted();
          const heavy = ensureHeavy();
          try {
            completedResults[index] = handleFieldError(
              locatedError(
                coerceError(rawError),
                fieldNodes,
                pathToArray(itemPath),
                exeContext.schemaCoordinateInErrors && getInfo(),
              ),
              heavy.itemType,
              exeContext.errors,
              exeContext.errorPropagation,
            );
          } catch (bubbled) {
            heavy.nullNullableItem(bubbled, itemPath, index);
          }
          continue;
        }
      }
      if (itemIsError) {
        const heavy = ensureHeavy();
        try {
          completedResults[index] = handleFieldError(
            locatedError(
              item,
              fieldNodes,
              pathToArray(itemPath),
              exeContext.schemaCoordinateInErrors && getInfo(),
            ),
            heavy.itemType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
        } catch (bubbled) {
          heavy.nullNullableItem(bubbled, itemPath, index);
        }
        continue;
      }
    }
    if (itemIsPromise) {
      const heavy = ensureHeavy();
      const itemIndex = index;
      // Match classic completeListItemValue: call `then` directly so a
      // sync-fulfilling thenable completes before the next list item.
      // Wrapping non-native thenables in `new Promise` would defer completion
      // to a microtask even when `then` settles inline.
      const finishResolved = (resolved: unknown): MaybePromise<void> => {
        if (resolved instanceof Error) {
          throw resolved;
        }
        if (resolved == null) {
          if (itemNonNull) {
            throw locatedError(
              new Error(
                `Cannot return null for non-nullable field ${fieldPlan.parentType.name}.${fieldPlan.fieldDef.name}.`,
              ),
              fieldNodes,
              pathToArray(itemPath),
              exeContext.schemaCoordinateInErrors && getInfo(),
            );
          }
          completedResults[itemIndex] = null;
          return;
        }
        // Live isTypeOf may appear after the item was pending — use generic
        // object completion so a false predicate nulls the item (classic).
        if (!isObjectLike(resolved) || itemObjectType.isTypeOf != null) {
          const one: Array<unknown> = [];
          // Reuse the Error probe above — a second getPrototypeOf can throw
          // after a mid-probe isTypeOf install (classic completes the item).
          // knownIsPromise: false — `resolved` is the thenable fulfillment
          // value; re-probing `isPromise(resolved)` can throw on a `then`
          // getter and null an item classic still completes (F3520).
          const asyncItem = completeListItemValue(
            resolved,
            one,
            exeContext.errors,
            exeContext,
            heavy.itemType,
            fieldNodes,
            getInfo(),
            itemPath,
            undefined,
            undefined,
            undefined,
            false,
            false,
          );
          if (asyncItem) {
            return Promise.resolve(one[0]).then(value => {
              completedResults[itemIndex] = value;
            });
          }
          completedResults[itemIndex] = one[0];
          return;
        }
        const nested = executePlannedSyncObjectFields(
          exeContext,
          itemObjectType,
          resolved,
          itemPath,
          subExecutions,
        );
        if (isPromise(nested)) {
          return nested
            .then(value =>
              heavy.assignObjectItem(
                resolved as Record<string, unknown>,
                itemPath,
                itemIndex,
                value as Record<string, unknown> | ThinObjectPartial | undefined,
              ),
            )
            .then(
              () => undefined,
              (bubbled: unknown) => {
                heavy.nullNullableItem(bubbled, itemPath, itemIndex);
              },
            );
        }
        const assigned = heavy.assignObjectItem(
          resolved as Record<string, unknown>,
          itemPath,
          itemIndex,
          nested,
        );
        if (isPromise(assigned)) {
          return assigned.then(
            () => undefined,
            (bubbled: unknown) => {
              heavy.nullNullableItem(bubbled, itemPath, itemIndex);
            },
          );
        }
      };
      try {
        // Keep return-value thenable inspection inside this item boundary so a
        // throwing `then` getter on the return value nulls this slot only.
        const completedOrPromise = (item as PromiseLike<unknown>).then(
          finishResolved,
          (rawError: unknown) => {
            throw rawError;
          },
        ) as MaybePromise<void>;
        if (isPromise(completedOrPromise)) {
          // Attach rejection handlers directly — `Promise.resolve(x).then`
          // schedules a new microtask and can let a later sibling's sync
          // `then` throw land in `errors` before this item's rejection
          // (classic keeps per-item order via the item thenable itself).
          // The chain's `then` may call onFulfilled sync and return a
          // non-thenable (e.g. undefined); only trackAsync when the
          // attachment itself is thenable — casting a sync return as
          // Promise makes trackAsync call `.then` on undefined.
          const tracked = (completedOrPromise as PromiseLike<void>).then(
            () => undefined,
            (bubbled: unknown) => {
              heavy.nullNullableItem(bubbled, itemPath, itemIndex);
            },
          );
          if (isPromise(tracked)) {
            heavy.trackAsync(tracked as Promise<void>);
          }
        }
      } catch (bubbled) {
        heavy.nullNullableItem(bubbled, itemPath, itemIndex);
      }
      continue;
    }
    if (!isObjectLike(item)) {
      const heavy = ensureHeavy();
      try {
        const one: Array<unknown> = [];
        const asyncItem = completeListItemValue(
          item,
          one,
          exeContext.errors,
          exeContext,
          heavy.itemType,
          fieldNodes,
          getInfo(),
          itemPath,
          undefined,
          undefined,
          undefined,
          alreadyClassified ? itemIsPromise : undefined,
          alreadyClassified ? itemIsErrorFromPhaseA : undefined,
        );
        if (asyncItem) {
          const itemIndex = index;
          const slot = one[0];
          heavy.trackAsync(
            Promise.resolve(slot).then(
              value => {
                completedResults[itemIndex] = value;
              },
              (bubbled: unknown) => {
                heavy.nullNullableItem(bubbled, itemPath, itemIndex);
              },
            ),
          );
        } else {
          completedResults[index] = one[0];
        }
      } catch (bubbled) {
        heavy.nullNullableItem(bubbled, itemPath, index);
      }
      continue;
    }

    // Sync object — hot path: slim/tryFast plain Record assign (nestedDefault).
    const syncItem = item as Record<string, unknown>;
    // Phase A already started this item (pending-leaf partial OR slim decline
    // after reading a field, e.g. method). Classic checks isTypeOf before
    // subfields, so a predicate installed mid-item must not invalidate it —
    // finish the stash / classic-complete without re-running the predicate.
    // Apply live isTypeOf only when completion has not started.
    if (itemObjectType.isTypeOf != null && !hasStash) {
      const heavy = ensureHeavy();
      const one: Array<unknown> = [];
      try {
        const asyncItem = completeListItemValue(
          syncItem,
          one,
          exeContext.errors,
          exeContext,
          heavy.itemType,
          fieldNodes,
          getInfo(),
          itemPath,
          undefined,
          undefined,
          undefined,
          alreadyClassified ? itemIsPromise : undefined,
          alreadyClassified ? itemIsErrorFromPhaseA : undefined,
        );
        if (asyncItem) {
          const itemIndex = index;
          heavy.trackAsync(
            Promise.resolve(one[0]).then(
              value => {
                completedResults[itemIndex] = value;
              },
              (bubbled: unknown) => {
                heavy.nullNullableItem(bubbled, itemPath, itemIndex);
              },
            ),
          );
        } else {
          completedResults[index] = one[0];
        }
      } catch (bubbled) {
        heavy.nullNullableItem(bubbled, itemPath, index);
      }
      continue;
    }
    try {
      let nested: MaybePromise<Record<string, unknown> | ThinObjectPartial | undefined>;
      if (hasStash) {
        hasStash = false;
        if (stashedNested === STASH_SLIM_DECLINED) {
          nested = executePlannedSyncObjectFields(
            exeContext,
            itemObjectType,
            syncItem,
            itemPath,
            subExecutions,
          );
        } else {
          nested = stashedNested as typeof nested;
        }
        stashedNested = undefined;
      } else {
        nested = executePlannedSyncObjectFields(
          exeContext,
          itemObjectType,
          syncItem,
          itemPath,
          subExecutions,
        );
      }
      if (nested !== undefined && !isPromise(nested) && !isThinObjectPartial(nested)) {
        completedResults[index] = nested;
        continue;
      }
      const heavy = ensureHeavy();
      const itemIndex = index;
      const assigned = isPromise(nested)
        ? nested.then(value =>
            heavy.assignObjectItem(
              syncItem,
              itemPath,
              itemIndex,
              value as Record<string, unknown> | ThinObjectPartial | undefined,
            ),
          )
        : heavy.assignObjectItem(syncItem, itemPath, itemIndex, nested);
      if (isPromise(assigned)) {
        heavy.trackAsync(
          assigned.then(
            () => {
              // NonNull leaf reject inside finishThin can resolve the assign
              // chain without writing when the bubble is swallowed by an
              // intermediate handler — ensure the slot is never left as a hole.
              if (completedResults[itemIndex] === undefined) {
                completedResults[itemIndex] = null;
              }
            },
            (bubbled: unknown) => {
              heavy.nullNullableItem(bubbled, itemPath, itemIndex);
            },
          ),
        );
      } else if (completedResults[itemIndex] === undefined) {
        completedResults[itemIndex] = null;
      }
    } catch (bubbled) {
      ensureHeavy().nullNullableItem(bubbled, itemPath, index);
    }
  }

  const trimVisited = (): Array<unknown> => {
    // Length from visited slots only — a pending child must not truncate
    // already-written later indices if the source array shrinks mid-join.
    completedResults.length = visitedCount;
    return completedResults;
  };
  if (asyncUpdates != null && asyncUpdates.length > 0) {
    return Promise.all(asyncUpdates).then(trimVisited);
  }
  return trimVisited();
}

/**
 * Field-local leaf-list path: PlannedWorkRunner only for this field's items.
 * Returns a Promise when the field (or its items) are async; `undefined` to
 * decline and fall through to `executeField`.
 */

function executeLeafListFieldWithLocalRunner(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  fieldNodes: Array<FieldNode>,
  fieldPath: Path,
  fieldPlan: LeafListFieldPlan,
  results: Record<string, unknown>,
  responseName: string,
): MaybePromise<unknown> | undefined {
  // Lazy: sync lists never allocate a PlannedWorkRunner.
  let runner: PlannedWorkRunner | undefined;
  const getRunner = (): PlannedWorkRunner => {
    if (runner == null) {
      runner = new PlannedWorkRunner();
    }
    return runner;
  };
  // Live slot: async NonNull item bubbles call writeField(null) during settle;
  // finish must re-read this, not a stale array captured before awaitValue.
  let fieldValue: unknown;
  const writeField = (value: unknown): void => {
    fieldValue = value;
    results[responseName] = value;
  };
  try {
    const completed = executePlannedLeafListField(
      exeContext,
      parentType,
      sourceValue,
      fieldNodes,
      fieldPath,
      fieldPlan,
      getRunner,
      writeField,
    );
    if (completed === undefined) {
      return undefined;
    }
    if (isPromise(completed)) {
      // Store the field Promise so promiseForObject awaits it (writeField alone
      // inside `.then` leaves a sync `undefined` slot and races the settle).
      // Reject path must null the field (not the whole response). Read `runner`
      // live inside `.then` — Promise<Array<Promise>> only allocates it while
      // completing the resolved array (after this wrapper is created).
      const fieldPromise = completed.then(
        value => {
          // Already-resolved item promises may microtask-bubble writeField(null)
          // before this continuation; do not clobber with the sparse array.
          if (fieldValue === undefined) {
            writeField(value);
          }
          if (runner == null) {
            return fieldValue;
          }
          // Iterator throw / field error can return null after registering item
          // thenables. Do not wait on those items (match sync path below).
          if (fieldValue == null) {
            runner.forceSettle();
            return fieldValue;
          }
          return settleLocalLeafList(runner, () => fieldValue);
        },
        rawError => {
          const error = locatedError(
            coerceError(rawError),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          writeField(
            handleFieldError(
              error,
              fieldPlan.returnType,
              exeContext.errors,
              exeContext.errorPropagation,
            ),
          );
          filterSubsequentPayloads(exeContext, fieldPath, undefined);
          runner?.forceSettle();
          return fieldValue;
        },
      );
      results[responseName] = fieldPromise;
      return fieldPromise;
    }
    // Sync completion may already have bubbled null via writeField.
    if (fieldValue === undefined) {
      writeField(completed);
    }
    if (runner == null) {
      return fieldValue;
    }
    // Iterator throw / field error can return null after registering item
    // thenables. Do not wait on those items (they may never settle).
    if (fieldValue == null) {
      runner.forceSettle();
      return fieldValue;
    }
    const settled = settleLocalLeafList(runner, () => fieldValue);
    if (isPromise(settled)) {
      results[responseName] = settled;
    }
    return settled;
  } catch (rawError) {
    runner?.forceSettle();
    throw rawError;
  }
}

function settleLocalLeafList(
  runner: PlannedWorkRunner,
  readField: () => unknown,
): MaybePromise<unknown> {
  const settled = runner.runUntilSettled();
  if (isPromise(settled)) {
    return settled.then(
      () => readField(),
      error => {
        throw error;
      },
    );
  }
  return readField();
}
/**
 * Resolve a planned leaf-list field and complete items with the shared runner.
 * Returns `undefined` to signal fall-through to generic `executeField`.
 */

function executePlannedLeafListField(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  source: unknown,
  fieldNodes: Array<FieldNode>,
  path: Path,
  fieldPlan: LeafListFieldPlan,
  getRunner: () => PlannedWorkRunner,
  writeField: (value: unknown) => void,
): MaybePromise<ReadonlyArray<unknown> | null> | undefined {
  const errors = exeContext.errors;
  const locate = (rawError: unknown): GraphQLError =>
    locatedError(
      coerceError(rawError),
      fieldNodes,
      pathToArray(path),
      exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
    );
  let result: unknown;
  // When set, the method-result thenable check already ran — skip the shared
  // isPromise(result) below (one-shot `then` getters).
  let methodThenableClassified = false;
  try {
    exeContext.signal?.throwIfAborted();
    if (
      isLiveDefaultPropertyResolve(fieldPlan, exeContext) &&
      (isObjectLike(source) || typeof source === 'function')
    ) {
      let args: { [argument: string]: unknown } | undefined;
      if (fieldPlan.hasArgs) {
        args = getFieldArgumentValues(
          fieldPlan.fieldDef,
          fieldNodes[0],
          exeContext.variableValues,
          fieldPlan.argumentReader,
          fieldPlan.readArguments,
        );
      }
      const property = (source as Record<string, unknown>)[fieldPlan.fieldDef.name];
      if (typeof property === 'function') {
        const info = buildPlannedResolveInfo(exeContext, fieldPlan, path, fieldNodes);
        const methodArgs =
          args ??
          getFieldArgumentValues(
            fieldPlan.fieldDef,
            fieldNodes[0],
            exeContext.variableValues,
            fieldPlan.argumentReader,
            fieldPlan.readArguments,
          );
        result = (
          property as (
            this: unknown,
            fieldArgs: typeof methodArgs,
            contextValue: unknown,
            resolveInfo: GraphQLResolveInfo,
          ) => unknown
        ).call(source, methodArgs, exeContext.contextValue, info);
        // Classify once — do not re-read one-shot `then` getters below.
        let methodIsPromise = false;
        try {
          methodIsPromise = result != null && isPromise(result);
        } catch (rawError) {
          throw coerceError(rawError);
        }
        methodThenableClassified = true;
        // Do not probe `instanceof Error` here — completePlannedLeafListValue
        // checks once (one-shot getPrototypeOf proxies must not be probed twice).
        if (methodIsPromise) {
          return (result as Promise<unknown>).then(
            resolved => {
              try {
                return completePlannedLeafListValue(
                  exeContext,
                  fieldPlan,
                  fieldNodes,
                  path,
                  resolved,
                  getRunner,
                  writeField,
                );
              } catch (rawError) {
                return handleThinObjectListResolverError(
                  rawError,
                  locate,
                  fieldPlan.returnType,
                  errors,
                  exeContext.errorPropagation,
                );
              }
            },
            rawError =>
              handleThinObjectListResolverError(
                rawError,
                locate,
                fieldPlan.returnType,
                errors,
                exeContext.errorPropagation,
              ),
          );
        }
      } else if (property == null) {
        if (fieldPlan.nonNull) {
          throw new Error(
            `Cannot return null for non-nullable field ${parentType.name}.${fieldPlan.fieldDef.name}.`,
          );
        }
        return null;
      } else {
        // Thenable before Error (Error-with-then awaits like classic).
        // Classify once — negative or positive — so shared isPromise below
        // does not re-read one-shot `then` getters. Do not probe Error here;
        // completePlannedLeafListValue checks once.
        result = property;
        let propertyIsPromise = false;
        try {
          propertyIsPromise = result != null && isPromise(result);
        } catch (rawError) {
          throw coerceError(rawError);
        }
        methodThenableClassified = true;
        if (propertyIsPromise) {
          return (result as Promise<unknown>).then(
            resolved => {
              try {
                return completePlannedLeafListValue(
                  exeContext,
                  fieldPlan,
                  fieldNodes,
                  path,
                  resolved,
                  getRunner,
                  writeField,
                );
              } catch (rawError) {
                return handleThinObjectListResolverError(
                  rawError,
                  locate,
                  fieldPlan.returnType,
                  errors,
                  exeContext.errorPropagation,
                );
              }
            },
            rawError =>
              handleThinObjectListResolverError(
                rawError,
                locate,
                fieldPlan.returnType,
                errors,
                exeContext.errorPropagation,
              ),
          );
        }
      }
    } else {
      const info = buildPlannedResolveInfo(exeContext, fieldPlan, path, fieldNodes);
      const args = getFieldArgumentValues(
        fieldPlan.fieldDef,
        fieldNodes[0],
        exeContext.variableValues,
        fieldPlan.argumentReader,
        fieldPlan.readArguments,
      );
      const resolveFn = fieldPlan.fieldDef.resolve ?? exeContext.fieldResolver;
      result = resolveFn(source, args, exeContext.contextValue, info);
    }
    // Skip when the method branch already classified (negative or positive).
    if (!methodThenableClassified && isPromise(result)) {
      return result.then(
        resolved => {
          try {
            return completePlannedLeafListValue(
              exeContext,
              fieldPlan,
              fieldNodes,
              path,
              resolved,
              getRunner,
              writeField,
            );
          } catch (rawError) {
            // Fulfillment can throw AggregateError CRITICAL (fulfilled value).
            return handleThinObjectListResolverError(
              rawError,
              locate,
              fieldPlan.returnType,
              errors,
              exeContext.errorPropagation,
            );
          }
        },
        rawError =>
          handleThinObjectListResolverError(
            rawError,
            locate,
            fieldPlan.returnType,
            errors,
            exeContext.errorPropagation,
          ),
      );
    }
    return completePlannedLeafListValue(
      exeContext,
      fieldPlan,
      fieldNodes,
      path,
      result,
      getRunner,
      writeField,
    );
  } catch (rawError) {
    // Non-null list-item failures throw out of completion; handle against the
    // field's return type so nullable lists become null (same as executeField).
    // Unwrap nonempty AggregateError so CRITICAL_ERROR constituents propagate
    // (match executeField / thin object-list).
    return handleThinObjectListResolverError(
      rawError,
      locate,
      fieldPlan.returnType,
      errors,
      exeContext.errorPropagation,
    );
  }
}
/**
 * Thin leaf-list completion: indexed serialize loop + runner.awaitValue for
 * thenable items (no Promise.all, no per-item completeValue / plan lookup).
 */

function completePlannedLeafListValue(
  exeContext: ExecutionContext,
  fieldPlan: LeafListFieldPlan,
  fieldNodes: Array<FieldNode>,
  path: Path,
  result: unknown,
  getRunner: () => PlannedWorkRunner,
  writeField: (value: unknown) => void,
): MaybePromise<ReadonlyArray<unknown> | null> {
  const errors = exeContext.errors;
  const returnType = fieldPlan.returnType;
  const listType = (
    isNonNullType(returnType) ? returnType.ofType : returnType
  ) as GraphQLList<GraphQLOutputType>;
  const itemType = listType.ofType;
  if (result == null) {
    if (fieldPlan.nonNull) {
      throw new Error(
        `Cannot return null for non-nullable field ${fieldPlan.parentType.name}.${fieldPlan.fieldDef.name}.`,
      );
    }
    return null;
  }
  if (result instanceof Error) {
    throw result;
  }
  if (isAsyncIterable(result)) {
    // Async iterables keep the classic path (stream / incremental aware).
    const info = buildPlannedResolveInfo(exeContext, fieldPlan, path, fieldNodes);
    return completeListValue(exeContext, listType, fieldNodes, info, path, result);
  }
  if (!isIterableObject(result)) {
    const info = buildPlannedResolveInfo(exeContext, fieldPlan, path, fieldNodes);
    throw new GraphQLError(
      `Expected Iterable, but did not find one for field "${info.parentType.name}.${info.fieldName}".`,
    );
  }
  const leafType = fieldPlan.leafType;
  const itemNonNull = fieldPlan.itemNonNull;
  const parentFieldName = fieldPlan.fieldDef.name;
  const parentTypeName = fieldPlan.parentType.name;
  const coordinateInfo =
    exeContext.schemaCoordinateInErrors &&
    schemaCoordinateInfo(fieldPlan.fieldDef, fieldPlan.parentType);
  // Capture before any serialize — a serialize that installs a custom iterator
  // must not flip an in-flight indexed walk to for-of from index 0.
  const indexedTraversal = usesDefaultArrayIterator(result);
  // Built-in GraphQLString serializer only (module-load identity). A replaced
  // GraphQLString.serialize or any other scalar must take the normal leaf path.
  const stringLeafFast = leafType.serialize === GRAPHQL_STRING_SERIALIZE;
  const stringFastAllowsBigint = isGraphQL17;
  // Fast sync array of primitives: serialize in place, no runner, no isPromise
  // reads (thenable getters must stay on the general path's 2-read contract).
  // Seed for a mid-list thenable serialize so the general path does not
  // re-invoke the serializer on that index.
  let pendingSerialize:
    | {
        index: number;
        promise: PromiseLike<unknown>;
        completedResults: Array<unknown>;
      }
    | undefined;
  // When String fast-path fails mid-list, resume general completion from that
  // index with the already-read value (do not re-hit earlier accessors).
  let retainedResume:
    { index: number; item: unknown; completedResults: Array<unknown> } | undefined;
  if (indexedTraversal) {
    // Hot path: GraphQLString + primitives in one pass (single slot read, no
    // intermediate items[]). On mid-list unsupported value, keep the prefix
    // and resume below with the already-read failing slot.
    if (stringLeafFast) {
      const completedResults: Array<unknown> = new Array(result.length);
      let fastOk = true;
      let failIndex = -1;
      let failItem: unknown;
      let visited = 0;
      for (let i = 0; i < result.length; i++) {
        const v = result[i];
        // Count after the read so a truncating getter cannot drop a returned value.
        visited = i + 1;
        // Index getter may replace GraphQLString.serialize mid-list — recheck.
        if (leafType.serialize !== GRAPHQL_STRING_SERIALIZE) {
          fastOk = false;
          failIndex = i;
          failItem = v;
          break;
        }
        const t = typeof v;
        if (v == null || (t !== 'number' && t !== 'string' && t !== 'boolean' && t !== 'bigint')) {
          fastOk = false;
          failIndex = i;
          failItem = v;
          break;
        }
        if (t === 'bigint' && !stringFastAllowsBigint) {
          fastOk = false;
          failIndex = i;
          failItem = v;
          break;
        }
        if (t === 'number') {
          if (!Number.isFinite(v as number)) {
            fastOk = false;
            failIndex = i;
            failItem = v;
            break;
          }
          completedResults[i] = String(v);
        } else if (t === 'string') {
          completedResults[i] = v;
        } else if (t === 'boolean') {
          completedResults[i] = v ? 'true' : 'false';
        } else {
          // bigint on GraphQL 17
          completedResults[i] = String(v);
        }
      }
      if (fastOk) {
        if (visited < completedResults.length) {
          completedResults.length = visited;
        }
        return completedResults;
      }
      retainedResume = {
        index: failIndex,
        item: failItem,
        completedResults,
      };
    }

    // Custom / non-String leaf lists: read + complete one slot at a time.
    // Do not pre-read later accessors — a sync NonNull failure must leave them
    // unread (classic), and a later getter that returns a rejected promise must
    // not be created before an earlier slot's completion can observe it.
    // Skip when String fast already retained a prefix (same resume contract).
    if (retainedResume == null) {
      const completedResults: Array<unknown> = new Array(result.length);
      let ok = true;
      let visited = 0;
      for (let i = 0; i < result.length; i++) {
        const item = result[i];
        visited = i + 1;
        const t = typeof item;
        if (
          item == null ||
          (t !== 'number' && t !== 'string' && t !== 'boolean' && t !== 'bigint')
        ) {
          // Non-primitive: resume general path with this already-read slot.
          retainedResume = {
            index: i,
            item,
            completedResults,
          };
          ok = false;
          break;
        }
        try {
          // completeLeafValue: one serialize, strips GraphQLError extensions (classic).
          const serialized = completeLeafValue(leafType, item);
          if (isPromise(serialized)) {
            // Keep the first thenable; general path settles it (no re-serialize).
            // Later unread slots are read from `result` after this index — so a
            // serializer that mutates subsequent slots matches classic.
            pendingSerialize = {
              index: i,
              promise: serialized,
              completedResults,
            };
            ok = false;
            break;
          }
          completedResults[i] = serialized;
        } catch (rawError) {
          // Nullable list: null the slot and keep going; NonNull: bubble field.
          // Do not read subsequent slots on bubble (avoids orphaned rejections).
          const itemPath = addPath(path, i, undefined);
          const error = locatedError(
            coerceError(rawError),
            fieldNodes,
            pathToArray(itemPath),
            coordinateInfo,
          );
          filterSubsequentPayloads(exeContext, itemPath, undefined);
          try {
            completedResults[i] = handleFieldError(
              error,
              itemType,
              errors,
              exeContext.errorPropagation,
            );
          } catch (bubble) {
            writeField(
              handleFieldError(
                bubble as GraphQLError,
                returnType,
                errors,
                exeContext.errorPropagation,
              ),
            );
            return null;
          }
        }
      }
      if (ok) {
        // Serializer may truncate the input mid-walk; do not keep unread holes.
        if (visited < completedResults.length) {
          completedResults.length = visited;
        }
        return completedResults;
      }
      // Thenable serialize or non-primitive mid-list — continue below.
    }
  }

  const completedResults: Array<unknown> = pendingSerialize
    ? pendingSerialize.completedResults
    : retainedResume
      ? retainedResume.completedResults
      : indexedTraversal
        ? new Array(result.length)
        : [];
  let listBubbled: unknown;
  // Track the field-local runner actually allocated for item thenables so a
  // NonNull bubble can forceSettle without waiting on never-settling siblings.
  let listRunner: PlannedWorkRunner | undefined;
  const getListRunner = (): PlannedWorkRunner => {
    listRunner = getRunner();
    return listRunner;
  };
  const bubbleListField = (rawError: unknown, index: number): void => {
    if (listBubbled !== undefined) {
      return;
    }
    const itemPath = addPath(path, index, undefined);
    const error = locatedError(
      coerceError(rawError),
      fieldNodes,
      pathToArray(itemPath),
      coordinateInfo,
    );
    filterSubsequentPayloads(exeContext, itemPath, undefined);
    // Non-null item failure nulls the whole list field (field return type).
    listBubbled = handleFieldError(error, returnType, errors, exeContext.errorPropagation);
    writeField(listBubbled);
    // Fail-fast: remaining item promises must not keep the field-local runner
    // busy (classic Promise.all rejects the aggregate and does not wait).
    listRunner?.forceSettle();
  };
  const writeItem = (index: number, item: unknown): void => {
    if (listBubbled !== undefined) {
      return;
    }
    try {
      const completed = completePlannedLeafListItemAtIndex(
        item,
        leafType,
        itemNonNull,
        itemType,
        fieldNodes,
        path,
        index,
        errors,
        exeContext,
        parentFieldName,
        parentTypeName,
        coordinateInfo,
      );
      // serialize() may return a thenable (async scalars).
      if (isPromise(completed)) {
        getListRunner().awaitValue(
          completed,
          resolved => {
            if (listBubbled === undefined) {
              completedResults[index] = resolved;
            }
          },
          rawError => {
            try {
              completedResults[index] = handlePlannedLeafListItemError(
                rawError,
                itemType,
                fieldNodes,
                path,
                index,
                errors,
                exeContext,
                coordinateInfo,
              );
            } catch (bubble) {
              bubbleListField(bubble, index);
            }
          },
        );
      } else {
        completedResults[index] = completed;
      }
    } catch (rawError) {
      bubbleListField(rawError, index);
    }
  };
  const settleSerializedPromise = (index: number, serialized: PromiseLike<unknown>): void => {
    getListRunner().awaitValue(
      serialized,
      resolved => {
        if (listBubbled !== undefined) {
          return;
        }
        // Classic stores a fulfilled serializer null without inventing an
        // error here (async nullish passthrough) — do not depend on input shape.
        completedResults[index] = resolved;
      },
      rawError => {
        try {
          completedResults[index] = handlePlannedLeafListItemError(
            rawError,
            itemType,
            fieldNodes,
            path,
            index,
            errors,
            exeContext,
            coordinateInfo,
          );
        } catch (bubble) {
          bubbleListField(bubble, index);
        }
      },
    );
  };
  const consumeItem = (index: number, item: unknown): boolean => {
    if (listBubbled !== undefined) {
      return false;
    }
    // Classify thenables inside an item boundary (parity with object-list).
    let itemIsPromise = false;
    try {
      itemIsPromise = isPromise(item);
    } catch (rawError) {
      try {
        completedResults[index] = handlePlannedLeafListItemError(
          rawError,
          itemType,
          fieldNodes,
          path,
          index,
          errors,
          exeContext,
          coordinateInfo,
        );
      } catch (bubble) {
        bubbleListField(bubble, index);
      }
      return listBubbled === undefined;
    }
    if (itemIsPromise) {
      // Hot async-list path: serialize in the then-callback (skip writeItem frame).
      getListRunner().awaitValue(
        item as PromiseLike<unknown>,
        resolved => {
          if (listBubbled !== undefined) {
            return;
          }
          if (resolved != null && !(resolved instanceof Error)) {
            const rt = typeof resolved;
            if (rt !== 'object' && rt !== 'function') {
              try {
                const canStringFast =
                  stringLeafFast &&
                  leafType.serialize === GRAPHQL_STRING_SERIALIZE &&
                  (rt === 'string' ||
                    rt === 'boolean' ||
                    (rt === 'number' && Number.isFinite(resolved as number)) ||
                    (rt === 'bigint' && stringFastAllowsBigint));
                if (canStringFast) {
                  completedResults[index] =
                    rt === 'string'
                      ? resolved
                      : rt === 'boolean'
                        ? resolved
                          ? 'true'
                          : 'false'
                        : String(resolved);
                  return;
                }
                // completeLeafValue: sync serialize GraphQLError → Error (drop
                // CRITICAL_ERROR); thenable serialize still settles via reject path.
                const serialized = completeLeafValue(leafType, resolved);
                if (isPromise(serialized)) {
                  settleSerializedPromise(index, serialized);
                  return;
                }
                completedResults[index] = serialized;
                return;
              } catch (rawError) {
                try {
                  completedResults[index] = handlePlannedLeafListItemError(
                    rawError,
                    itemType,
                    fieldNodes,
                    path,
                    index,
                    errors,
                    exeContext,
                    coordinateInfo,
                  );
                } catch (bubble) {
                  bubbleListField(bubble, index);
                }
                return;
              }
            }
          }
          writeItem(index, resolved);
        },
        rawError => {
          try {
            completedResults[index] = handlePlannedLeafListItemError(
              rawError,
              itemType,
              fieldNodes,
              path,
              index,
              errors,
              exeContext,
              coordinateInfo,
            );
          } catch (bubble) {
            bubbleListField(bubble, index);
          }
        },
      );
      return true;
    }
    writeItem(index, item);
    return listBubbled === undefined;
  };
  // Prefer indexed arrays with the default iterator; custom iterators and other
  // iterables use for-of so yielded values win and NonNull bubbles can stop
  // without eagerly consuming the rest (generators' `finally`).
  if (pendingSerialize) {
    settleSerializedPromise(pendingSerialize.index, pendingSerialize.promise);
  }
  if (indexedTraversal) {
    let startIndex = 0;
    if (pendingSerialize) {
      // First thenable serialize is settled above; unread later slots are read
      // here from `result` so intervening serializer mutations are visible.
      startIndex = pendingSerialize.index + 1;
    } else if (retainedResume) {
      // Reuse the already-read failing slot; do not re-index accessors 0..n-1.
      if (!consumeItem(retainedResume.index, retainedResume.item)) {
        startIndex = result.length;
      } else {
        startIndex = retainedResume.index + 1;
      }
    }
    let visitedIndex = startIndex;
    for (let index = startIndex; index < result.length; index++) {
      // After an earlier NonNull bubble, do not touch later accessors (classic).
      if (listBubbled !== undefined) {
        break;
      }
      if (!consumeItem(index, result[index])) {
        visitedIndex = index + 1;
        break;
      }
      visitedIndex = index + 1;
    }
    // Serializer may truncate the input; trim unread preallocated holes.
    if (listBubbled === undefined && visitedIndex < completedResults.length) {
      completedResults.length = visitedIndex;
    }
  } else {
    let index = 0;
    for (const item of result as Iterable<unknown>) {
      if (listBubbled !== undefined) {
        break;
      }
      if (!consumeItem(index, item)) {
        break;
      }
      index++;
    }
  }
  if (listBubbled !== undefined) {
    return listBubbled as null;
  }
  return completedResults;
}

function completePlannedLeafListItemAtIndex(
  result: unknown,
  leafType: GraphQLLeafType,
  itemNonNull: boolean,
  itemType: GraphQLOutputType,
  fieldNodes: Array<FieldNode>,
  path: Path,
  index: number,
  errors: Array<GraphQLError>,
  exeContext: ExecutionContext,
  parentFieldName: string,
  parentTypeName: string,
  coordinateInfo?: { fieldName: string; parentType: GraphQLObjectType } | false | null,
): unknown {
  try {
    if (result instanceof Error) {
      throw result;
    }
    if (result == null) {
      if (itemNonNull) {
        throw new Error(
          `Cannot return null for non-nullable field ${parentTypeName}.${parentFieldName}.`,
        );
      }
      return null;
    }
    return completeLeafValue(leafType, result);
  } catch (rawError) {
    return handlePlannedLeafListItemError(
      rawError,
      itemType,
      fieldNodes,
      path,
      index,
      errors,
      exeContext,
      coordinateInfo,
    );
  }
}

function handlePlannedLeafListItemError(
  rawError: unknown,
  itemType: GraphQLOutputType,
  fieldNodes: Array<FieldNode>,
  path: Path,
  index: number,
  errors: Array<GraphQLError>,
  exeContext: ExecutionContext,
  coordinateInfo?: { fieldName: string; parentType: GraphQLObjectType } | false | null,
): unknown {
  const itemPath = addPath(path, index, undefined);
  const error = locatedError(
    coerceError(rawError),
    fieldNodes,
    pathToArray(itemPath),
    coordinateInfo,
  );
  // NonNull item types throw here — caller catches and nulls the list field.
  const handled = handleFieldError(error, itemType, errors, exeContext.errorPropagation);
  filterSubsequentPayloads(exeContext, itemPath, undefined);
  return handled;
}

/**
 * Memoized per-fieldDef leaf shape so executeField does not repeat
 * isNonNullType / isLeafType / args.length on every execution.
 * `null` means "not eligible for the default-resolver leaf fast path".
 *
 * Eligibility also requires the effective resolver to be defaultFieldResolver:
 * that check is done by the caller because when `fieldDef.resolve` is unset the
 * effective resolver is `exeContext.fieldResolver` (per-execution, not
 * memoizable on fieldDef). Explicit `resolve: defaultFieldResolver` is allowed.
 */
type LeafFieldMemo = {
  leafType: GraphQLLeafType;
  nonNull: boolean;
  hasArgs: boolean;
  name: string;
};

const LEAF_FIELD_MEMO = Symbol.for('@graphql-tools/executor.leafFieldMemo');

function getLeafFieldMemo(fieldDef: GraphQLField<unknown, unknown>): LeafFieldMemo | null {
  const cached = (fieldDef as { [LEAF_FIELD_MEMO]?: LeafFieldMemo | null })[LEAF_FIELD_MEMO];
  if (cached !== undefined) {
    return cached;
  }
  const fieldResolve = fieldDef.resolve;
  // Custom resolve ⇒ never take the default-property leaf path.
  // Explicit `resolve: defaultFieldResolver` is still eligible.
  if (fieldResolve != null && fieldResolve !== defaultFieldResolver) {
    (fieldDef as { [LEAF_FIELD_MEMO]?: LeafFieldMemo | null })[LEAF_FIELD_MEMO] = null;
    return null;
  }
  let type: GraphQLOutputType = fieldDef.type;
  let nonNull = false;
  if (isNonNullType(type)) {
    nonNull = true;
    type = type.ofType;
  }
  if (!isLeafType(type)) {
    (fieldDef as { [LEAF_FIELD_MEMO]?: LeafFieldMemo | null })[LEAF_FIELD_MEMO] = null;
    return null;
  }
  const memo: LeafFieldMemo = {
    leafType: type,
    nonNull,
    hasArgs: fieldDef.args.length > 0,
    name: fieldDef.name,
  };
  (fieldDef as { [LEAF_FIELD_MEMO]?: LeafFieldMemo | null })[LEAF_FIELD_MEMO] = memo;
  return memo;
}

/** `locatedError` only needs fieldName + parentType.name for schema coordinates. */
function schemaCoordinateInfo(
  fieldDef: GraphQLField<unknown, unknown>,
  parentType: GraphQLObjectType,
): { fieldName: string; parentType: GraphQLObjectType } {
  return { fieldName: fieldDef.name, parentType };
}

/**
 * Once per execute: every compiled defaultProperty field still has a default
 * live resolve, and the execution uses defaultFieldResolver. When true, thin
 * hot paths trust `resolveKind` without re-reading `fieldDef.resolve` per field
 * (nestedDefault). Monkey-patches after this check still need a re-execute.
 */
function areDefaultPropertyResolvesPristine(
  plan: InternalExecutionPlan | undefined,
  fieldResolver: GraphQLFieldResolver<unknown, unknown>,
): boolean {
  if (plan == null || fieldResolver !== defaultFieldResolver) {
    return false;
  }
  const plans = plan.defaultPropertyFieldPlans;
  for (let i = 0; i < plans.length; i++) {
    const live = plans[i].fieldDef.resolve;
    if (live != null && live !== defaultFieldResolver) {
      return false;
    }
  }
  return true;
}

/**
 * True when the compiled plan still expects default-property resolve and the
 * live `fieldDef.resolve` / `fieldResolver` remain the default.
 *
 * Always recheck `fieldDef.resolve`: a sibling (or prior event) may install a
 * custom resolver after the context-start `defaultPropertyResolvesPristine`
 * snapshot. Trusting that snapshot alone returns property values and skips the
 * installed resolver (classic always reads the live resolve).
 */
function isLiveDefaultPropertyResolve(
  fieldPlan: { resolveKind: string; fieldDef: GraphQLField<unknown, unknown> },
  exeContext: ExecutionContext,
): boolean {
  if (fieldPlan.resolveKind !== 'defaultProperty') {
    return false;
  }
  if (exeContext.fieldResolver !== defaultFieldResolver) {
    return false;
  }
  const live = fieldPlan.fieldDef.resolve;
  return live == null || live === defaultFieldResolver;
}

/**
 * True when a nested thin walk can throw past the child (NonNull bubble).
 * When false, callers skip try/catch around nested recursion (nestedDefault).
 * Prefer compile stamp on the execution list; WeakMap fallback for unstamped.
 */
const plannedSubExecutionsMayBubbleNonNullCache = new WeakMap<
  ReadonlyArray<PlannedFieldExecution>,
  boolean
>();

function plannedSubExecutionsMayBubbleNonNull(
  executions: ReadonlyArray<PlannedFieldExecution>,
): boolean {
  const stamped = executions as StampedPlannedExecutions;
  if (typeof stamped.mayBubbleNonNull === 'boolean') {
    return stamped.mayBubbleNonNull;
  }
  const cached = plannedSubExecutionsMayBubbleNonNullCache.get(executions);
  if (cached !== undefined) {
    return cached;
  }
  let mayBubble = false;
  for (let i = 0; i < executions.length; i++) {
    if (executions[i].fieldPlan.nonNull) {
      mayBubble = true;
      break;
    }
  }
  plannedSubExecutionsMayBubbleNonNullCache.set(executions, mayBubble);
  return mayBubble;
}

/** Sentinel: nested NonNull bubble was nulled at this field; parent loop continues. */
const NESTED_BOUNDARY_NULL: unique symbol = Symbol('NESTED_BOUNDARY_NULL');

/**
 * Cold path: recurse Plain with try/catch so NonNull children stop at this
 * nullable nested object. Kept out of the nestedDefault Plain hot function.
 */
function completeNestedPlainWithNonNullBoundary(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  fieldPlan: ObjectFieldPlan,
  fieldNodes: ReadonlyArray<FieldNode>,
  responseName: string,
  property: unknown,
  childPath: Path,
  nestedSub: ReadonlyArray<PlannedFieldExecution>,
  results: Record<string, unknown>,
): Record<string, unknown> | ThinObjectPartial | undefined | typeof NESTED_BOUNDARY_NULL {
  try {
    return executePlannedSyncObjectFieldsPlain(
      exeContext,
      fieldPlan.objectType,
      property,
      childPath,
      nestedSub,
    );
  } catch (bubbled) {
    exeContext.signal?.throwIfAborted();
    if (fieldPlan.nonNull) {
      throw bubbled;
    }
    const error = locatedError(
      coerceError(bubbled),
      fieldNodes,
      pathToArray(childPath),
      exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
    );
    results[responseName] = handleFieldError(
      error,
      fieldPlan.returnType,
      exeContext.errors,
      exeContext.errorPropagation,
    );
    return NESTED_BOUNDARY_NULL;
  }
}

/**
 * Cold finishThin at nested field (CR 8468) — keeps Plain try/catch-free.
 */
function finishThinNestedPlainWithBoundary(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  fieldPlan: ObjectFieldPlan,
  fieldNodes: ReadonlyArray<FieldNode>,
  responseName: string,
  property: unknown,
  childPath: Path,
  nestedSub: ReadonlyArray<PlannedFieldExecution>,
  nested: ThinObjectPartial,
  results: Record<string, unknown>,
): Record<string, unknown> | typeof NESTED_BOUNDARY_NULL | Promise<Record<string, unknown>> {
  try {
    return finishThinObjectPartial(
      exeContext,
      fieldPlan.objectType,
      property,
      childPath,
      nestedSub,
      nested,
    );
  } catch (bubbled) {
    exeContext.signal?.throwIfAborted();
    if (fieldPlan.nonNull) {
      throw bubbled;
    }
    const error = locatedError(
      coerceError(bubbled),
      fieldNodes,
      pathToArray(childPath),
      exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
    );
    results[responseName] = handleFieldError(
      error,
      fieldPlan.returnType,
      exeContext.errors,
      exeContext.errorPropagation,
    );
    return NESTED_BOUNDARY_NULL;
  }
}

/**
 * Indexed array completion is only valid for the default array iterator.
 * Custom `Symbol.iterator` on an array must use for-of (yielded values).
 */
function usesDefaultArrayIterator(value: unknown): value is unknown[] {
  return Array.isArray(value) && value[Symbol.iterator] === Array.prototype[Symbol.iterator];
}

/**
 * Implements the "Executing fields" section of the spec
 * In particular, this function figures out the value that the field returns by
 * calling its resolve function, then calls completeValue to complete promises,
 * serialize scalars, or execute the sub-selection-set for objects.
 */
/**
 * Classic no-plan field execution. Mirrors the pre-plan hot path so planning
 * taxes (fieldPlan lookup, live-default checks, planned resolveInfo) do not
 * deopt wide classic selections.
 */
function executeFieldClassic(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  source: unknown,
  fieldNodes: Array<FieldNode>,
  path: Path,
  asyncPayloadRecord?: AsyncPayloadRecord,
): MaybePromise<unknown> {
  const errors = asyncPayloadRecord?.errors ?? exeContext.errors;
  const fieldDef = getFieldDef(exeContext.schema, parentType, fieldNodes[0]);
  if (!fieldDef) {
    return;
  }

  const returnType = fieldDef.type;
  const resolveFn = fieldDef.resolve ?? exeContext.fieldResolver;

  let info: GraphQLResolveInfo | undefined;

  try {
    exeContext.signal?.throwIfAborted();

    let result: unknown;
    let resolvedViaDefaultProperty = false;
    let resultAlreadySerialized = false;

    if (
      resolveFn === defaultFieldResolver &&
      (isObjectLike(source) || typeof source === 'function')
    ) {
      const leafMemo = getLeafFieldMemo(fieldDef);
      if (leafMemo !== null) {
        if (leafMemo.hasArgs) {
          getFieldArgumentValues(fieldDef, fieldNodes[0], exeContext.variableValues);
        }
        const property = (source as Record<string, unknown>)[leafMemo.name];
        if (typeof property === 'function') {
          info = buildResolveInfo(exeContext, fieldDef, fieldNodes, parentType, path);
          const args = getFieldArgumentValues(fieldDef, fieldNodes[0], exeContext.variableValues);
          result = (
            property as (
              this: unknown,
              fieldArgs: typeof args,
              contextValue: unknown,
              resolveInfo: GraphQLResolveInfo,
            ) => unknown
          ).call(source, args, exeContext.contextValue, info);
          resolvedViaDefaultProperty = true;
        } else if (property instanceof Error) {
          throw property;
        } else if (isPromise(property)) {
          info = buildResolveInfo(exeContext, fieldDef, fieldNodes, parentType, path);
          result = property;
          resolvedViaDefaultProperty = true;
        } else {
          if (property == null) {
            if (leafMemo.nonNull) {
              throw new Error(
                `Cannot return null for non-nullable field ${parentType.name}.${leafMemo.name}.`,
              );
            }
            return null;
          }
          let serialized: unknown;
          try {
            serialized = leafMemo.leafType.serialize(property);
          } catch (err) {
            if (err instanceof GraphQLError) {
              throw new Error(err.message);
            }
            throw err;
          }
          if (isPromise(serialized)) {
            info = buildResolveInfo(exeContext, fieldDef, fieldNodes, parentType, path);
            result = serialized;
            resolvedViaDefaultProperty = true;
            resultAlreadySerialized = true;
          } else if (serialized == null) {
            throw new Error(
              `Expected \`${inspect(leafMemo.leafType)}.serialize(${inspect(property)})\` to ` +
                `return non-nullable value, returned: ${inspect(serialized)}`,
            );
          } else {
            return serialized;
          }
        }
      }
    }

    if (!resolvedViaDefaultProperty) {
      info = buildResolveInfo(exeContext, fieldDef, fieldNodes, parentType, path);
      const args = getFieldArgumentValues(fieldDef, fieldNodes[0], exeContext.variableValues);
      result = resolveFn(source, args, exeContext.contextValue, info);
    }

    let completed;
    if (resultAlreadySerialized) {
      completed = result;
    } else if (isPromise(result)) {
      completed = result.then(resolved =>
        completeValue(
          exeContext,
          returnType,
          fieldNodes,
          info!,
          path,
          resolved,
          asyncPayloadRecord,
        ),
      );
    } else {
      completed = completeValue(
        exeContext,
        returnType,
        fieldNodes,
        info!,
        path,
        result,
        asyncPayloadRecord,
      );
    }

    if (isPromise(completed)) {
      return completed.then(undefined, rawError => {
        if (rawError instanceof AggregateError) {
          let handled: unknown;
          for (let rawErrorItem of rawError.errors) {
            rawErrorItem = coerceError(rawErrorItem);
            const error = locatedError(
              rawErrorItem,
              fieldNodes,
              pathToArray(path),
              exeContext.schemaCoordinateInErrors &&
                (info ?? schemaCoordinateInfo(fieldDef, parentType)),
            );
            handled = handleFieldError(error, returnType, errors, exeContext.errorPropagation);
            filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
          }
          return handled;
        }
        rawError = coerceError(rawError);
        const error = locatedError(
          rawError,
          fieldNodes,
          pathToArray(path),
          exeContext.schemaCoordinateInErrors &&
            (info ?? schemaCoordinateInfo(fieldDef, parentType)),
        );
        const handledError = handleFieldError(
          error,
          returnType,
          errors,
          exeContext.errorPropagation,
        );
        filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
        return handledError;
      });
    }
    return completed;
  } catch (rawError) {
    // Abort must not become a recoverable field error.
    exeContext.signal?.throwIfAborted();
    if (rawError instanceof AggregateError) {
      let handled: unknown;
      for (let rawErrorItem of rawError.errors) {
        rawErrorItem = coerceError(rawErrorItem);
        const error = locatedError(
          rawErrorItem,
          fieldNodes,
          pathToArray(path),
          exeContext.schemaCoordinateInErrors &&
            (info ?? schemaCoordinateInfo(fieldDef, parentType)),
        );
        handled = handleFieldError(error, returnType, errors, exeContext.errorPropagation);
        filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
      }
      return handled;
    }
    const coercedError = coerceError(rawError);
    const error = locatedError(
      coercedError,
      fieldNodes,
      pathToArray(path),
      exeContext.schemaCoordinateInErrors && (info ?? schemaCoordinateInfo(fieldDef, parentType)),
    );
    const handledError = handleFieldError(error, returnType, errors, exeContext.errorPropagation);
    filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
    return handledError;
  }
}

function executeField(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  source: unknown,
  fieldNodes: Array<FieldNode>,
  path: Path,
  asyncPayloadRecord?: AsyncPayloadRecord,
  knownFieldPlan?: FieldPlan,
): MaybePromise<unknown> {
  if (exeContext.plan == null && knownFieldPlan == null) {
    return executeFieldClassic(
      exeContext,
      parentType,
      source,
      fieldNodes,
      path,
      asyncPayloadRecord,
    );
  }

  const errors = asyncPayloadRecord?.errors ?? exeContext.errors;
  const fieldPlan: FieldPlan | undefined =
    knownFieldPlan ??
    (exeContext.plan ? getPlannedFieldPlan(exeContext.plan, fieldNodes, parentType) : undefined);
  const fieldDef = fieldPlan?.fieldDef ?? getFieldDef(exeContext.schema, parentType, fieldNodes[0]);
  if (!fieldDef) {
    return;
  }

  const returnType = fieldPlan?.returnType ?? fieldDef.type;
  const resolveFn = fieldDef.resolve ?? exeContext.fieldResolver;
  const resolveInfoForPath = (fieldPath: Path): GraphQLResolveInfo =>
    fieldPlan != null
      ? buildPlannedResolveInfo(exeContext, fieldPlan, fieldPath, fieldNodes)
      : buildResolveInfo(exeContext, fieldDef, fieldNodes, parentType, fieldPath);

  let info: GraphQLResolveInfo | undefined;

  // Get the resolve function, regardless of if its result is normal or abrupt (error).
  try {
    exeContext.signal?.throwIfAborted();

    // Memoized leaf + default resolver + plain property: skip buildResolveInfo,
    // defaultFieldResolver, and completeValue. completeValue stays monomorphic
    // for all other paths (always receives GraphQLResolveInfo).
    //
    // `resolveFn === defaultFieldResolver` cannot be memoized on fieldDef alone:
    // when fieldDef.resolve is unset, resolveFn is exeContext.fieldResolver
    // (per-execution). Gate it first so custom resolvers skip isObjectLike and
    // the Symbol memo lookup.
    //
    // Method / promise / Error properties must NOT fall through to
    // `resolveFn` after we already read `source[name]` — that double-read
    // regresses the async-object bench (~1000 method fields) by ~15–20%.
    // Instead: plain sync leaves serialize here; methods are invoked once with
    // the already-read function; promises/Errors go straight to completion.
    let result: unknown;
    let resolvedViaDefaultProperty = false;
    // True when `result` is already the leaf serialize output (possibly a
    // Promise). Skipping completeValue avoids a second serialize.
    let resultAlreadySerialized = false;

    // Planned schemaResolve fields skip the default-property leaf/list probes.
    // Live fieldDef.resolve wins over a stale defaultProperty compile kind.
    const mayUseDefaultPropertyPath =
      fieldPlan == null || isLiveDefaultPropertyResolve(fieldPlan, exeContext);
    if (
      mayUseDefaultPropertyPath &&
      resolveFn === defaultFieldResolver &&
      (isObjectLike(source) || typeof source === 'function')
    ) {
      // Prefer compile-time leaf facts from the plan; fall back to per-fieldDef memo.
      const plannedLeaf =
        fieldPlan?.kind === 'leaf'
          ? {
              leafType: fieldPlan.leafType,
              nonNull: fieldPlan.nonNull,
              hasArgs: fieldPlan.hasArgs,
              name: fieldPlan.fieldDef.name,
            }
          : null;
      const leafMemo = plannedLeaf ?? getLeafFieldMemo(fieldDef);
      if (leafMemo !== null) {
        let args: { [argument: string]: unknown } | undefined;
        if (leafMemo.hasArgs) {
          // Coerce before property read (graphql-js order / required-arg errors).
          args = getFieldArgumentValues(
            fieldDef,
            fieldNodes[0],
            exeContext.variableValues,
            fieldPlan?.argumentReader,
            fieldPlan?.readArguments,
          );
        }
        const property = (source as Record<string, unknown>)[leafMemo.name];
        if (typeof property === 'function') {
          // Same calling convention as defaultFieldResolver, with `this` =
          // source. Use .call so we do not re-read source[name].
          info = resolveInfoForPath(path);
          const methodArgs =
            args ??
            getFieldArgumentValues(
              fieldDef,
              fieldNodes[0],
              exeContext.variableValues,
              fieldPlan?.argumentReader,
              fieldPlan?.readArguments,
            );
          result = (
            property as (
              this: unknown,
              fieldArgs: typeof methodArgs,
              contextValue: unknown,
              resolveInfo: GraphQLResolveInfo,
            ) => unknown
          ).call(source, methodArgs, exeContext.contextValue, info);
          resolvedViaDefaultProperty = true;
        } else if (property instanceof Error) {
          throw property;
        } else if (isPromise(property)) {
          info = resolveInfoForPath(path);
          result = property;
          resolvedViaDefaultProperty = true;
        } else {
          if (property == null) {
            if (leafMemo.nonNull) {
              throw new Error(
                `Cannot return null for non-nullable field ${parentType.name}.${leafMemo.name}.`,
              );
            }
            return null;
          }
          let serialized: unknown;
          try {
            serialized = leafMemo.leafType.serialize(property);
          } catch (err) {
            if (err instanceof GraphQLError) {
              throw new Error(err.message);
            }
            throw err;
          }
          if (isPromise(serialized)) {
            // Rare async serialize: same as completeLeafValue — return the
            // serialize promise as the completed value (do not completeValue,
            // which would serialize again on fulfillment).
            info = resolveInfoForPath(path);
            result = serialized;
            resolvedViaDefaultProperty = true;
            resultAlreadySerialized = true;
          } else if (serialized == null) {
            throw new Error(
              `Expected \`${inspect(leafMemo.leafType)}.serialize(${inspect(property)})\` to ` +
                `return non-nullable value, returned: ${inspect(serialized)}`,
            );
          } else {
            return serialized;
          }
        }
      } else if (fieldPlan?.kind === 'leafList') {
        // Planned list-of-leaf: still go through completeValue so thenable
        // detection stays a single isPromise read (see scalar-list-paths tests).
        // completeListValue uses listItemLeaf + an indexed array loop.
        // Coerce args once before the property read (classic parity); reuse for methods.
        let leafListArgs: Record<string, unknown> | undefined;
        if (fieldPlan.hasArgs) {
          leafListArgs = getFieldArgumentValues(
            fieldDef,
            fieldNodes[0],
            exeContext.variableValues,
            fieldPlan.argumentReader,
            fieldPlan.readArguments,
          );
        }
        const property = (source as Record<string, unknown>)[fieldPlan.fieldDef.name];
        if (typeof property === 'function') {
          info = resolveInfoForPath(path);
          const args =
            leafListArgs ??
            getFieldArgumentValues(
              fieldDef,
              fieldNodes[0],
              exeContext.variableValues,
              fieldPlan.argumentReader,
              fieldPlan.readArguments,
            );
          result = (
            property as (
              this: unknown,
              fieldArgs: typeof args,
              contextValue: unknown,
              resolveInfo: GraphQLResolveInfo,
            ) => unknown
          ).call(source, args, exeContext.contextValue, info);
          resolvedViaDefaultProperty = true;
        } else if (property instanceof Error) {
          throw property;
        } else if (isPromise(property)) {
          info = resolveInfoForPath(path);
          result = property;
          resolvedViaDefaultProperty = true;
        } else if (property == null) {
          if (fieldPlan.nonNull) {
            throw new Error(
              `Cannot return null for non-nullable field ${parentType.name}.${fieldPlan.fieldDef.name}.`,
            );
          }
          return null;
        } else {
          info = resolveInfoForPath(path);
          result = property;
          resolvedViaDefaultProperty = true;
        }
      }
    }

    if (!resolvedViaDefaultProperty) {
      info = resolveInfoForPath(path);
      // Build a JS object of arguments from the field.arguments AST, using the
      // variables scope to fulfill any variable references. Empty-arg fields skip
      // coercion; list items reuse a memo keyed by fieldDef/fieldNode/variables.
      // Planned argument coercers skip AST walks on the warm path when safe.
      const args = getFieldArgumentValues(
        fieldDef,
        fieldNodes[0],
        exeContext.variableValues,
        fieldPlan?.argumentReader,
        fieldPlan?.readArguments,
      );

      // The resolve function's optional third argument is a context value that
      // is provided to every resolve function within an execution. It is commonly
      // used to represent an authenticated user, or request-specific caches.
      result = resolveFn(source, args, exeContext.contextValue, info);
    }

    let completed;
    if (resultAlreadySerialized) {
      completed = result;
    } else if (isPromise(result)) {
      completed = result.then(resolved =>
        completeValue(
          exeContext,
          returnType,
          fieldNodes,
          info!,
          path,
          resolved,
          asyncPayloadRecord,
        ),
      );
    } else {
      completed = completeValue(
        exeContext,
        returnType,
        fieldNodes,
        info!,
        path,
        result,
        asyncPayloadRecord,
      );
    }

    if (isPromise(completed)) {
      // Note: we don't rely on a `catch` method, but we do expect "thenable"
      // to take a second callback for the error case.
      return completed.then(undefined, rawError => {
        // Abort must not become a recoverable field error (nullable parents
        // would otherwise return a completed response after cancellation).
        exeContext.signal?.throwIfAborted();
        if (rawError instanceof AggregateError) {
          let result: unknown;
          for (let rawErrorItem of rawError.errors) {
            rawErrorItem = coerceError(rawErrorItem);
            const error = locatedError(
              rawErrorItem,
              fieldNodes,
              pathToArray(path),
              // locatedError only reads fieldName + parentType.name
              exeContext.schemaCoordinateInErrors &&
                (info ?? schemaCoordinateInfo(fieldDef, parentType)),
            );
            result = handleFieldError(error, returnType, errors, exeContext.errorPropagation);
            filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
          }
          return result;
        }
        rawError = coerceError(rawError);
        const error = locatedError(
          rawError,
          fieldNodes,
          pathToArray(path),
          exeContext.schemaCoordinateInErrors &&
            (info ?? schemaCoordinateInfo(fieldDef, parentType)),
        );
        const handledError = handleFieldError(
          error,
          returnType,
          errors,
          exeContext.errorPropagation,
        );
        filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
        return handledError;
      });
    }
    return completed;
  } catch (rawError) {
    // Abort must not become a recoverable field error (nullable parents would
    // otherwise return a completed response after cancellation).
    exeContext.signal?.throwIfAborted();
    if (rawError instanceof AggregateError) {
      let result: unknown;
      for (let rawErrorItem of rawError.errors) {
        rawErrorItem = coerceError(rawErrorItem);
        const error = locatedError(
          rawErrorItem,
          fieldNodes,
          pathToArray(path),
          exeContext.schemaCoordinateInErrors &&
            (info ?? schemaCoordinateInfo(fieldDef, parentType)),
        );
        result = handleFieldError(error, returnType, errors, exeContext.errorPropagation);
        filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
      }
      return result;
    }
    const coercedError = coerceError(rawError);
    const error = locatedError(
      coercedError,
      fieldNodes,
      pathToArray(path),
      exeContext.schemaCoordinateInErrors && (info ?? schemaCoordinateInfo(fieldDef, parentType)),
    );
    const handledError = handleFieldError(error, returnType, errors, exeContext.errorPropagation);
    filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
    return handledError;
  }
}

/**
 * TODO: consider no longer exporting this function
 * @internal
 */
export function buildResolveInfo(
  exeContext: ExecutionContext,
  fieldDef: GraphQLField<unknown, unknown>,
  fieldNodes: Array<FieldNode>,
  parentType: GraphQLObjectType,
  path: Path,
): GraphQLResolveInfo {
  // The resolve function's optional fourth argument is a collection of
  // information about the current execution state.
  // GraphQL.js v17 requires getAbortSignal / getAsyncHelpers on GraphQLResolveInfo —
  // those helpers are shared for the whole execution (not rebuilt per field).
  return {
    fieldName: fieldDef.name,
    fieldNodes,
    returnType: fieldDef.type,
    parentType,
    path,
    schema: exeContext.schema,
    fragments: exeContext.fragments,
    rootValue: exeContext.rootValue,
    operation: exeContext.operation,
    variableValues: exeContext.resolveInfoVariableValues,
    signal: exeContext.signal,
    getAbortSignal: exeContext.getAbortSignal,
    getAsyncHelpers: exeContext.getAsyncHelpers,
  };
}

/**
 * Warm plan path: reuse compiled fieldName / returnType / parentType.
 * Prefer runtime-collected `fieldNodes` when provided so skip/include order
 * matches classic collect (union plan nodes can include skipped occurrences).
 */
function buildPlannedResolveInfo(
  exeContext: ExecutionContext,
  fieldPlan: FieldPlan,
  path: Path,
  fieldNodes?: ReadonlyArray<FieldNode> | Array<FieldNode>,
): GraphQLResolveInfo {
  const staticInfo = fieldPlan.resolveInfoStatic;
  return {
    fieldName: staticInfo.fieldName,
    fieldNodes: fieldNodes ?? staticInfo.fieldNodes,
    returnType: staticInfo.returnType,
    parentType: staticInfo.parentType,
    path,
    schema: exeContext.schema,
    fragments: exeContext.fragments,
    rootValue: exeContext.rootValue,
    operation: exeContext.operation,
    variableValues: exeContext.resolveInfoVariableValues,
    signal: exeContext.signal,
    getAbortSignal: exeContext.getAbortSignal,
    getAsyncHelpers: exeContext.getAsyncHelpers,
  };
}

export const CRITICAL_ERROR = 'CRITICAL_ERROR' as const;

function handleFieldError(
  error: GraphQLError,
  returnType: GraphQLOutputType,
  errors: Array<GraphQLError>,
  errorPropagation: boolean,
): null {
  // If the field type is non-nullable, then it is resolved without any
  // protection from errors, however it still properly locates the error.
  if (errorPropagation && isNonNullType(returnType)) {
    throw error;
  }

  if (error.extensions?.[CRITICAL_ERROR]) {
    throw error;
  }

  // Otherwise, error protection is applied, logging the error and resolving
  // a null value for this field if one is encountered.
  errors.push(error);
  return null;
}

/**
 * Implements the instructions for completeValue as defined in the
 * "Value Completion" section of the spec.
 *
 * If the field type is Non-Null, then this recursively completes the value
 * for the inner type. It throws a field error if that completion returns null,
 * as per the "Nullability" section of the spec.
 *
 * If the field type is a List, then this recursively completes the value
 * for the inner type on each item in the list.
 *
 * If the field type is a Scalar or Enum, ensures the completed value is a legal
 * value of the type by calling the `serialize` method of GraphQL type
 * definition.
 *
 * If the field is an abstract type, determine the runtime type of the value
 * and then complete based on that type
 *
 * Otherwise, the field type expects a sub-selection set, and will complete the
 * value by executing all sub-selections.
 */
function completeValue(
  exeContext: ExecutionContext,
  returnType: GraphQLOutputType,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  path: Path,
  result: unknown,
  asyncPayloadRecord?: AsyncPayloadRecord,
  /**
   * When Phase A already classified Error, reuse that result so a second
   * `instanceof` / getPrototypeOf cannot throw (proxy traps).
   */
  knownIsError?: boolean,
): MaybePromise<unknown> {
  // If result is an Error, throw a located error.
  if (knownIsError === true || (knownIsError !== false && result instanceof Error)) {
    throw result instanceof Error ? result : result;
  }

  // If field type is NonNull, complete for inner type, and throw field error
  // if result is null.
  if (isNonNullType(returnType)) {
    const completed = completeValue(
      exeContext,
      returnType.ofType,
      fieldNodes,
      info,
      path,
      result,
      asyncPayloadRecord,
    );
    if (completed === null) {
      throw new Error(
        `Cannot return null for non-nullable field ${info.parentType.name}.${info.fieldName}.`,
      );
    }
    return completed;
  }

  // If result value is null or undefined then return null.
  if (result == null) {
    return null;
  }

  // Warm plan: dispatch by compiled kind (after NonNull unwrap) so
  // hot paths skip repeated isListType / isLeafType / isAbstractType / isObjectType.
  // Only when `returnType` is this field's planned named type — list-item
  // completion reuses the same fieldNodes but a different item returnType.
  // Skip plan lookup for list items (`path.key` number): the WeakMap get on
  // every promise callback regresses dense async leaf lists.
  const fieldPlan =
    typeof path.key === 'number' || exeContext.plan == null
      ? undefined
      : getPlannedFieldPlan(exeContext.plan, fieldNodes, info.parentType);
  const plannedNamedType =
    fieldPlan != null
      ? isNonNullType(fieldPlan.returnType)
        ? fieldPlan.returnType.ofType
        : fieldPlan.returnType
      : undefined;
  if (fieldPlan != null && returnType === plannedNamedType) {
    switch (fieldPlan.kind) {
      case 'leaf':
        return completeLeafValue(fieldPlan.leafType, result);
      case 'leafList':
      case 'list':
        if (!isListType(returnType)) {
          break;
        }
        return completeListValue(
          exeContext,
          returnType,
          fieldNodes,
          info,
          path,
          result,
          asyncPayloadRecord,
        );
      case 'abstract':
        return completeAbstractValue(
          exeContext,
          returnType as GraphQLAbstractType,
          fieldNodes,
          info,
          path,
          result,
          asyncPayloadRecord,
        );
      case 'object':
        return completeObjectValue(
          exeContext,
          fieldPlan.objectType,
          fieldNodes,
          info,
          path,
          result,
          asyncPayloadRecord,
        );
    }
  }

  // If field type is List, complete each item in the list with the inner type
  if (isListType(returnType)) {
    return completeListValue(
      exeContext,
      returnType,
      fieldNodes,
      info,
      path,
      result,
      asyncPayloadRecord,
    );
  }

  // If field type is a leaf type, Scalar or Enum, serialize to a valid value,
  // returning null if serialization is not possible.
  if (isLeafType(returnType)) {
    return completeLeafValue(returnType, result);
  }

  // If field type is an abstract type, Interface or Union, determine the
  // runtime Object type and complete for that type.
  if (isAbstractType(returnType)) {
    return completeAbstractValue(
      exeContext,
      returnType,
      fieldNodes,
      info,
      path,
      result,
      asyncPayloadRecord,
    );
  }

  // If field type is Object, execute and complete all sub-selections.
  if (isObjectType(returnType)) {
    return completeObjectValue(
      exeContext,
      returnType,
      fieldNodes,
      info,
      path,
      result,
      asyncPayloadRecord,
    );
  }
  /* c8 ignore next 6 */
  // Not reachable, all possible output types have been considered.
  console.assert(false, 'Cannot complete value of unexpected output type: ' + inspect(returnType));
}

/**
 * Returns an object containing the `@stream` arguments if a field should be
 * streamed based on the experimental flag, stream directive present and
 * not disabled by the "if" argument.
 */
function getStreamValues(
  exeContext: ExecutionContext,
  fieldNodes: Array<FieldNode>,
  path: Path,
):
  | undefined
  | {
      initialCount: number | undefined;
      label: string | undefined;
    } {
  // Stage A shape: non-incremental plan attached ⇒ no @stream.
  const plan = exeContext.plan;
  if (plan != null && !plan.hasIncremental) {
    return;
  }

  // do not stream inner lists of multi-dimensional lists
  if (typeof path.key === 'number') {
    return;
  }

  // Incremental plan: use compiled stream facts when present.
  if (plan != null) {
    // Exact fieldNodes identity only (no primary-FieldNode fallback).
    const planned = plan.fieldPlanByNodes.get(fieldNodes);
    const stream = planned?.stream;
    // Only trust an explicit `none`. Missing stream metadata can happen when
    // mixed @skip/@include extremes omitted the field at compile time; fall
    // through to directive parsing so runtime @stream still works.
    if (stream?.kind === 'none') {
      return;
    }
    if (stream != null && stream.kind === 'static') {
      const initialCount = stream.initialCount;
      // Same validation as getStreamUsageMemo (thrown as field errors upstream).
      invariant(typeof initialCount === 'number', 'initialCount must be a number');
      invariant(initialCount >= 0, 'initialCount must be a positive integer');
      return {
        initialCount,
        label: stream.label,
      };
    }
    // dynamic → getDirectiveValues below
  }

  // validation only allows equivalent streams on multiple fields, so it is
  // safe to only check the first fieldNode for the stream directive
  const fieldNode = fieldNodes[0];
  // Fast path: no directives ⇒ cannot be @stream
  if (!fieldNode.directives?.length) {
    return;
  }
  return getStreamUsageMemo(fieldNode, exeContext.variableValues);
}

/**
 * Complete a async iterator value by completing the result and calling
 * recursively until all the results are completed.
 */
async function completeAsyncIteratorValue(
  exeContext: ExecutionContext,
  itemType: GraphQLOutputType,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  path: Path,
  iterator: AsyncIterator<unknown>,
  asyncPayloadRecord?: AsyncPayloadRecord,
): Promise<ReadonlyArray<unknown>> {
  // Register cleanup before throwIfAborted so an already-aborted signal still
  // closes the iterator instead of skipping registration.
  if (iterator.return) {
    exeContext.onSignalAbort?.(() => {
      // Abort cleanup is best-effort: contain synchronous throws and rejected promises
      // without waiting for cleanup or preventing other abort handlers from running.
      handleMaybePromise(
        () => iterator.return?.(),
        () => {},
        () => {},
      );
    });
  }
  exeContext.signal?.throwIfAborted();

  const errors = asyncPayloadRecord?.errors ?? exeContext.errors;
  const stream = getStreamValues(exeContext, fieldNodes, path);
  let containsPromise = false;
  const completedResults: Array<unknown> = [];
  let index = 0;

  while (true) {
    if (stream && typeof stream.initialCount === 'number' && index >= stream.initialCount) {
      executeStreamIterator(
        index,
        iterator,
        exeContext,
        fieldNodes,
        info,
        itemType,
        path,
        stream.label,
        asyncPayloadRecord,
        createStreamGroupIfV02(exeContext, {
          path,
          label: stream.label,
          parentContext: asyncPayloadRecord,
          hasIterator: true,
        }),
      );
      break;
    }

    const itemPath = addPath(path, index, undefined);
    let iteration;
    try {
      iteration = await iterator.next();
      if (iteration.done) {
        break;
      }
    } catch (rawError) {
      const coercedError = coerceError(rawError);
      const error = locatedError(
        coercedError,
        fieldNodes,
        pathToArray(itemPath),
        exeContext.schemaCoordinateInErrors && info,
      );
      completedResults.push(handleFieldError(error, itemType, errors, exeContext.errorPropagation));
      break;
    }

    if (
      completeListItemValue(
        iteration.value,
        completedResults,
        errors,
        exeContext,
        itemType,
        fieldNodes,
        info,
        itemPath,
        asyncPayloadRecord,
      )
    ) {
      containsPromise = true;
    }
    index += 1;
  }
  return containsPromise ? Promise.all(completedResults) : completedResults;
}

/**
 * Complete a list value by completing each item in the list with the
 * inner type
 */
function completeListValue(
  exeContext: ExecutionContext,
  returnType: GraphQLList<GraphQLOutputType>,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  path: Path,
  result: unknown,
  asyncPayloadRecord?: AsyncPayloadRecord,
): MaybePromise<ReadonlyArray<unknown>> {
  const itemType = returnType.ofType;
  const errors = asyncPayloadRecord?.errors ?? exeContext.errors;

  if (isAsyncIterable(result)) {
    const iterator = result[Symbol.asyncIterator]();

    return completeAsyncIteratorValue(
      exeContext,
      itemType,
      fieldNodes,
      info,
      path,
      iterator,
      asyncPayloadRecord,
    );
  }

  if (!isIterableObject(result)) {
    throw new GraphQLError(
      `Expected Iterable, but did not find one for field "${info.parentType.name}.${info.fieldName}".`,
    );
  }

  const stream = getStreamValues(exeContext, fieldNodes, path);
  let streamGroup: StreamGroup | undefined;

  // This is specified as a simple map, however we're optimizing the path
  // where the list contains no Promises by avoiding creating another Promise.
  let containsPromise = false;
  let previousAsyncPayloadRecord = asyncPayloadRecord;
  const completedResults: Array<unknown> = [];
  const nullableItemType = isNonNullType(itemType) ? itemType.ofType : itemType;
  const fieldPlan = exeContext.plan
    ? getPlannedFieldPlan(exeContext.plan, fieldNodes, info.parentType)
    : undefined;
  const plannedLeafList = !stream && fieldPlan?.kind === 'leafList' ? fieldPlan : undefined;
  const leafItemType =
    plannedLeafList?.leafType ??
    (!stream && isLeafType(nullableItemType) ? nullableItemType : undefined);

  // Dense arrays with the default iterator: indexed loop avoids iterator
  // protocol. Custom array iterators must use for-of (yielded values).
  // Planned listItemLeaf skips repeated isLeafType classification.
  if (usesDefaultArrayIterator(result) && !stream) {
    // Record derived item promises from completeListItemValue's boolean — do not
    // re-inspect completedResults on sync abort (thenable getters can throw / flip).
    const pendingItemPromises: Array<PromiseLike<unknown>> = [];
    try {
      for (let index = 0; index < result.length; index++) {
        if (leafItemType) {
          if (
            completeListItemValue(
              result[index],
              completedResults,
              errors,
              exeContext,
              itemType,
              fieldNodes,
              info,
              path,
              asyncPayloadRecord,
              leafItemType,
              index,
            )
          ) {
            containsPromise = true;
            pendingItemPromises.push(
              completedResults[completedResults.length - 1] as PromiseLike<unknown>,
            );
          }
        } else if (
          completeListItemValue(
            result[index],
            completedResults,
            errors,
            exeContext,
            itemType,
            fieldNodes,
            info,
            addPath(path, index, undefined),
            asyncPayloadRecord,
          )
        ) {
          containsPromise = true;
          pendingItemPromises.push(
            completedResults[completedResults.length - 1] as PromiseLike<unknown>,
          );
        }
      }
    } catch (syncAbort) {
      // A later sync failure (accessor throw / NonNull bubble) can exit before
      // Promise.all. Observe only the recorded derived promises so their
      // rejections are not unhandled when settleListResults never runs.
      for (const pending of pendingItemPromises) {
        Promise.resolve(pending).then(undefined, () => undefined);
      }
      throw syncAbort;
    }
    return settleListResults(exeContext, completedResults, containsPromise);
  }

  let index = 0;
  for (const item of result) {
    // No need to modify the info object containing the path,
    // since from here on it is not ever accessed by resolver functions.
    // Leaf completion can defer the indexed path; stream payloads retain it.
    const itemPath = leafItemType ? path : addPath(path, index, undefined);

    if (stream && typeof stream.initialCount === 'number' && index >= stream.initialCount) {
      streamGroup ??= createStreamGroupIfV02(exeContext, {
        path,
        label: stream.label,
        parentContext: asyncPayloadRecord,
      });
      previousAsyncPayloadRecord = executeStreamField(
        path,
        itemPath,
        item,
        exeContext,
        fieldNodes,
        info,
        itemType,
        stream.label,
        previousAsyncPayloadRecord,
        streamGroup,
      );
      index++;
      continue;
    }

    if (
      completeListItemValue(
        item,
        completedResults,
        errors,
        exeContext,
        itemType,
        fieldNodes,
        info,
        itemPath,
        asyncPayloadRecord,
        leafItemType,
        leafItemType ? index : undefined,
      )
    ) {
      containsPromise = true;
    }

    index++;
  }

  return settleListResults(exeContext, completedResults, containsPromise);
}

/**
 * List item completion: always `Promise.all` when any slot is async.
 * Leaf-list fields use a field-local {@link PlannedWorkRunner} instead.
 */
function settleListResults(
  _exeContext: ExecutionContext,
  completedResults: Array<unknown>,
  containsPromise: boolean,
): MaybePromise<ReadonlyArray<unknown>> {
  if (!containsPromise) {
    return completedResults;
  }
  return Promise.all(completedResults);
}

/**
 * Complete a list item value by adding it to the completed results.
 *
 * Returns true if the value is a Promise.
 */
function completeListItemValue(
  item: unknown,
  completedResults: Array<unknown>,
  errors: Array<GraphQLError>,
  exeContext: ExecutionContext,
  itemType: GraphQLOutputType,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  path: Path,
  asyncPayloadRecord?: AsyncPayloadRecord,
  leafItemType?: GraphQLLeafType,
  itemIndex?: number,
  /**
   * When Phase A already classified this item, reuse that result so a second
   * `then` read cannot throw before live `isTypeOf` runs.
   */
  knownIsPromise?: boolean,
  /** Reuse Phase A `instanceof Error` — do not re-probe getPrototypeOf. */
  knownIsError?: boolean,
): boolean {
  // Scalar serialization receives no indexed resolve info. Keep one completion
  // and error pipeline, materializing its path only when the result needs one.
  let itemPath = itemIndex === undefined ? path : undefined;
  try {
    let completedItem;
    const itemIsPromise = knownIsPromise !== undefined ? knownIsPromise : isPromise(item);
    const itemIsError =
      knownIsError !== undefined
        ? knownIsError
        : item != null && !itemIsPromise && item instanceof Error;
    if (leafItemType && item != null && !itemIsError && !itemIsPromise) {
      completedItem = completeLeafValue(leafItemType, item);
    } else if (leafItemType && itemIsPromise) {
      // Promised leaf items: serialize in the then-callback without completeValue
      // (avoids plan/type-dispatch overhead on dense async leaf lists).
      itemPath ??= itemIndex === undefined ? path : addPath(path, itemIndex, undefined);
      const itemNonNull = isNonNullType(itemType);
      const parentFieldName = info.fieldName;
      const parentTypeName = info.parentType.name;
      const promisedItem = item as PromiseLike<unknown>;
      completedItem = promisedItem.then(resolved => {
        if (resolved instanceof Error) {
          throw resolved;
        }
        if (resolved == null) {
          if (itemNonNull) {
            throw new Error(
              `Cannot return null for non-nullable field ${parentTypeName}.${parentFieldName}.`,
            );
          }
          return null;
        }
        return completeLeafValue(leafItemType, resolved);
      });
    } else {
      itemPath ??= itemIndex === undefined ? path : addPath(path, itemIndex, undefined);
      if (itemIsPromise) {
        const resolvedItemPath = itemPath;
        const promisedItem = item as PromiseLike<unknown>;
        completedItem = promisedItem.then(resolved =>
          completeValue(
            exeContext,
            itemType,
            fieldNodes,
            info,
            resolvedItemPath,
            resolved,
            asyncPayloadRecord,
          ),
        );
      } else {
        // Pass the classification from this function (param or local probe) so
        // completeValue does not re-run `instanceof Error` / getPrototypeOf.
        completedItem = completeValue(
          exeContext,
          itemType,
          fieldNodes,
          info,
          itemPath,
          item,
          asyncPayloadRecord,
          itemIsError,
        );
      }
    }

    if (isPromise(completedItem)) {
      itemPath ??= itemIndex === undefined ? path : addPath(path, itemIndex, undefined);
      const completedItemPath = itemPath;
      // Note: we don't rely on a `catch` method, but we do expect "thenable"
      // to take a second callback for the error case.
      // Always push a real Promise so async-iterator paths can `Promise.all`.
      // Sync iterables lift these onto the planned runner in `settleListResults`.
      completedResults.push(
        completedItem.then(undefined, rawError => {
          const error = locateListItemError(
            rawError,
            fieldNodes,
            completedItemPath,
            exeContext.schemaCoordinateInErrors && info,
          );
          const handledError = handleFieldError(
            error,
            itemType,
            errors,
            exeContext.errorPropagation,
          );
          filterSubsequentPayloads(exeContext, completedItemPath, asyncPayloadRecord);
          return handledError;
        }),
      );

      return true;
    }

    completedResults.push(completedItem);
  } catch (rawError) {
    itemPath ??= itemIndex === undefined ? path : addPath(path, itemIndex, undefined);
    const error = locateListItemError(
      rawError,
      fieldNodes,
      itemPath,
      exeContext.schemaCoordinateInErrors && info,
    );
    const handledError = handleFieldError(error, itemType, errors, exeContext.errorPropagation);
    filterSubsequentPayloads(exeContext, itemPath, asyncPayloadRecord);
    completedResults.push(handledError);
  }

  return false;
}

/**
 * Complete a value of an abstract type by determining the runtime object type
 * of that value, then complete the value for that type.
 */
function completeAbstractValue(
  exeContext: ExecutionContext,
  returnType: GraphQLAbstractType,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  path: Path,
  result: unknown,
  asyncPayloadRecord?: AsyncPayloadRecord,
): MaybePromise<Record<string, unknown>> {
  const resolveTypeFn = returnType.resolveType ?? exeContext.typeResolver;
  const contextValue = exeContext.contextValue;
  const runtimeType = resolveTypeFn(result, contextValue, info, returnType);

  if (isPromise(runtimeType)) {
    return runtimeType.then(resolvedRuntimeType =>
      completeObjectValue(
        exeContext,
        ensureValidRuntimeType(
          resolvedRuntimeType,
          exeContext,
          returnType,
          fieldNodes,
          info,
          result,
        ),
        fieldNodes,
        info,
        path,
        result,
        asyncPayloadRecord,
      ),
    );
  }

  return completeObjectValue(
    exeContext,
    ensureValidRuntimeType(runtimeType, exeContext, returnType, fieldNodes, info, result),
    fieldNodes,
    info,
    path,
    result,
    asyncPayloadRecord,
  );
}

function ensureValidRuntimeType(
  runtimeTypeName: unknown,
  exeContext: ExecutionContext,
  returnType: GraphQLAbstractType,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  result: unknown,
): GraphQLObjectType {
  if (runtimeTypeName == null) {
    throw new GraphQLError(
      `Abstract type "${returnType.name}" must resolve to an Object type at runtime for field "${info.parentType.name}.${info.fieldName}". Either the "${returnType.name}" type should provide a "resolveType" function or each possible type should provide an "isTypeOf" function.`,
      { nodes: fieldNodes },
    );
  }

  if (isObjectType(runtimeTypeName)) {
    throw new GraphQLError(
      'Support for returning GraphQLObjectType from resolveType was removed in graphql-js@16.0.0 please return type name instead.',
    );
  }

  if (typeof runtimeTypeName !== 'string') {
    throw new GraphQLError(
      `Abstract type "${returnType.name}" must resolve to an Object type at runtime for field "${info.parentType.name}.${info.fieldName}" with ` +
        `value ${inspect(result)}, received "${inspect(runtimeTypeName)}".`,
    );
  }

  const runtimeType = exeContext.schema.getType(runtimeTypeName);
  if (runtimeType == null) {
    throw new GraphQLError(
      `Abstract type "${returnType.name}" was resolved to a type "${runtimeTypeName}" that does not exist inside the schema.`,
      { nodes: fieldNodes },
    );
  }

  if (!isObjectType(runtimeType)) {
    throw new GraphQLError(
      `Abstract type "${returnType.name}" was resolved to a non-object type "${runtimeTypeName}".`,
      { nodes: fieldNodes },
    );
  }

  if (!exeContext.schema.isSubType(returnType, runtimeType)) {
    throw new GraphQLError(
      `Runtime Object type "${runtimeType.name}" is not a possible type for "${returnType.name}".`,
      { nodes: fieldNodes },
    );
  }

  return runtimeType;
}

/**
 * Complete an Object value by executing all sub-selections.
 */
function completeObjectValue(
  exeContext: ExecutionContext,
  returnType: GraphQLObjectType,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  path: Path,
  result: unknown,
  asyncPayloadRecord?: AsyncPayloadRecord,
): MaybePromise<Record<string, unknown>> {
  // Warm plan path: concrete object fields without isTypeOf skip the predicate.
  const fieldPlan = exeContext.plan
    ? getPlannedFieldPlan(exeContext.plan, fieldNodes, info.parentType)
    : undefined;
  if (
    fieldPlan?.kind === 'object' &&
    fieldPlan.skipIsTypeOf &&
    fieldPlan.objectType === returnType &&
    returnType.isTypeOf == null
  ) {
    return collectAndExecuteSubfields(
      exeContext,
      returnType,
      fieldNodes,
      path,
      result,
      asyncPayloadRecord,
    );
  }

  // If there is an isTypeOf predicate function, call it with the
  // current result. If isTypeOf returns false, then raise an error rather
  // than continuing execution.
  if (returnType.isTypeOf) {
    const isTypeOf = returnType.isTypeOf(result, exeContext.contextValue, info);

    if (isPromise(isTypeOf)) {
      return isTypeOf.then(resolvedIsTypeOf => {
        if (!resolvedIsTypeOf) {
          throw invalidReturnTypeError(returnType, result, fieldNodes);
        }
        return collectAndExecuteSubfields(
          exeContext,
          returnType,
          fieldNodes,
          path,
          result,
          asyncPayloadRecord,
        );
      });
    }

    if (!isTypeOf) {
      throw invalidReturnTypeError(returnType, result, fieldNodes);
    }
  }

  return collectAndExecuteSubfields(
    exeContext,
    returnType,
    fieldNodes,
    path,
    result,
    asyncPayloadRecord,
  );
}

function invalidReturnTypeError(
  returnType: GraphQLObjectType,
  result: unknown,
  fieldNodes: Array<FieldNode>,
): GraphQLError {
  return new GraphQLError(
    `Expected value of type "${returnType.name}" but got: ${inspect(result)}.`,
    {
      nodes: fieldNodes,
    },
  );
}

/**
 * Live `isTypeOf` appeared after compile. Complete the already-read nested
 * property through classic object completion (predicate + subfields) so a
 * one-shot parent getter is not re-read.
 */
function completeAlreadyReadObjectWithLiveIsTypeOf(
  exeContext: ExecutionContext,
  fieldPlan: ObjectFieldPlan,
  fieldNodes: Array<FieldNode>,
  parentType: GraphQLObjectType,
  path: Path,
  responseName: string,
  property: unknown,
): MaybePromise<Record<string, unknown>> {
  const childPath = addPath(path, responseName, parentType.name);
  const info = buildPlannedResolveInfo(exeContext, fieldPlan, childPath, fieldNodes);
  return completeObjectValue(
    exeContext,
    fieldPlan.objectType,
    fieldNodes,
    info,
    childPath,
    property,
  );
}

/**
 * Thin walk finished some children (e.g. getter errors) then must miss; carry them.
 * Tagged with a module-private symbol so ordinary GraphQL response objects
 * (including keys named `partial` / `results`) cannot be mistaken for a miss.
 */
const THIN_OBJECT_PARTIAL: unique symbol = Symbol('thinObjectPartial');

type PendingLeafEntry = {
  promise: Promise<unknown>;
  fieldNodes: ReadonlyArray<FieldNode>;
  returnType: GraphQLOutputType;
  fieldDef: GraphQLField<unknown, unknown>;
  parentType: GraphQLObjectType;
};

type ThinObjectPartial = {
  readonly [THIN_OBJECT_PARTIAL]: true;
  readonly results: Record<string, unknown>;
  readonly completed: ReadonlySet<string>;
  /** Leaf serialize() promises already started; settle instead of re-serializing. */
  readonly pendingLeaves?: ReadonlyMap<string, PendingLeafEntry>;
  /**
   * Nested field work started while continuing siblings — join in
   * `finishThinObjectPartial` after remaining fields are started (not in the
   * thin-walk owner, or argument-bearing siblings never begin).
   */
  readonly pendingFieldWork?: ReadonlyArray<Promise<void>>;
};

function isThinObjectPartial(value: unknown): value is ThinObjectPartial {
  return (
    typeof value === 'object' &&
    value != null &&
    (value as ThinObjectPartial)[THIN_OBJECT_PARTIAL] === true
  );
}

/**
 * Wrap a raw leaf thenable so settlePendingLeaves stores serialized output
 * (not the raw resolver/property value). Shared by plain / PreCR / fast paths.
 */
function mapThinLeafPromise(
  promise: Promise<unknown>,
  leafType: GraphQLLeafType,
  nonNull: boolean,
  parentTypeName: string,
  fieldName: string,
): Promise<unknown> {
  return promise.then((value: unknown) => {
    if (value instanceof Error) {
      throw value;
    }
    if (value == null) {
      if (nonNull) {
        throw new Error(
          `Cannot return null for non-nullable field ${parentTypeName}.${fieldName}.`,
        );
      }
      return null;
    }
    // completeLeafValue strips GraphQLError extensions (CRITICAL_ERROR) like classic.
    return completeLeafValue(leafType, value);
  });
}

function registerThinPendingLeaf(
  results: Record<string, unknown>,
  pendingLeaves: Map<string, PendingLeafEntry> | undefined,
  parentType: GraphQLObjectType,
  responseName: string,
  promise: Promise<unknown>,
  fieldNodes: ReadonlyArray<FieldNode>,
  fieldPlan: FieldPlan,
): Map<string, PendingLeafEntry> {
  if (!Object.prototype.hasOwnProperty.call(results, responseName)) {
    results[responseName] = undefined;
  }
  promise.then(undefined, () => undefined);
  const leaves = pendingLeaves ?? new Map<string, PendingLeafEntry>();
  leaves.set(responseName, {
    promise,
    fieldNodes,
    returnType: fieldPlan.returnType,
    fieldDef: fieldPlan.fieldDef,
    parentType,
  });
  return leaves;
}

function thinObjectMiss(
  results: Record<string, unknown>,
  recordedGetterError: boolean,
  pendingLeaves?: ThinObjectPartial['pendingLeaves'],
): Record<string, unknown> | ThinObjectPartial | undefined {
  const hasPending = pendingLeaves != null && pendingLeaves.size > 0;
  // Preserve already-completed children when declining mid-walk (e.g. a method
  // sibling after a successful getter). Returning undefined here forced a full
  // classic item replay that re-read those getters.
  const hasCompleted = Object.keys(results).length > 0;
  if (!hasCompleted && !recordedGetterError && !hasPending) {
    return undefined;
  }
  const partial: ThinObjectPartial = {
    [THIN_OBJECT_PARTIAL]: true,
    results,
    completed: new Set(Object.keys(results)),
    pendingLeaves,
  };
  return partial;
}

/**
 * Finish a thin-walk partial: start remaining children and settle carried leaf
 * promises together (never wait for leaves before starting siblings — that
 * deadlocks release()-style cross-deps). Preserves every started promise.
 */
function finishThinObjectPartial(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path,
  plannedExecutions: ReadonlyArray<PlannedFieldExecution>,
  partial: ThinObjectPartial,
): MaybePromise<Record<string, unknown>> {
  const pending = partial.pendingLeaves;
  const settlePendingLeaves = (): MaybePromise<void> => {
    if (pending == null || pending.size === 0) {
      return;
    }
    const tasks: Promise<void>[] = [];
    for (const [responseName, leaf] of pending) {
      const fieldPath = addPath(path, responseName, leaf.parentType.name);
      tasks.push(
        leaf.promise.then(
          value => {
            partial.results[responseName] = value;
          },
          rawError => {
            // Unwrap nonempty AggregateError so CRITICAL_ERROR constituents
            // propagate. Empty aggregates keep the aggregate message/path via
            // the single-error handler (and still apply the non-null boundary).
            if (rawError instanceof AggregateError && rawError.errors.length > 0) {
              let handled: unknown;
              for (let rawErrorItem of rawError.errors) {
                rawErrorItem = coerceError(rawErrorItem);
                const error = locatedError(
                  rawErrorItem,
                  leaf.fieldNodes as Array<FieldNode>,
                  pathToArray(fieldPath),
                  exeContext.schemaCoordinateInErrors &&
                    schemaCoordinateInfo(leaf.fieldDef, leaf.parentType),
                );
                handled = handleFieldError(
                  error,
                  leaf.returnType,
                  exeContext.errors,
                  exeContext.errorPropagation,
                );
              }
              partial.results[responseName] = handled;
              return;
            }
            const error = locatedError(
              coerceError(rawError),
              leaf.fieldNodes as Array<FieldNode>,
              pathToArray(fieldPath),
              exeContext.schemaCoordinateInErrors &&
                schemaCoordinateInfo(leaf.fieldDef, leaf.parentType),
            );
            partial.results[responseName] = handleFieldError(
              error,
              leaf.returnType,
              exeContext.errors,
              exeContext.errorPropagation,
            );
          },
        ),
      );
    }
    return Promise.all(tasks).then(() => undefined);
  };

  // Exclude pending-leaf keys (and reserved result slots) from classic finish.
  const stillRemaining = plannedExecutions.filter(e => {
    if (partial.completed.has(e.responseName)) {
      return false;
    }
    if (pending != null && pending.has(e.responseName)) {
      return false;
    }
    return !Object.prototype.hasOwnProperty.call(partial.results, e.responseName);
  });

  // Start remaining fields before awaiting leaves so cross-field release() works.
  let restWork: MaybePromise<Record<string, unknown>> | undefined;
  if (stillRemaining.length > 0) {
    const restFields = new Map<string, Array<FieldNode>>();
    for (const execution of stillRemaining) {
      restFields.set(execution.responseName, execution.fieldNodes as Array<FieldNode>);
    }
    restWork = executeFields(
      exeContext,
      parentType,
      sourceValue,
      path,
      restFields,
      undefined,
      stillRemaining,
    );
  }
  const leafWork = settlePendingLeaves();
  const nestedWork =
    partial.pendingFieldWork != null && partial.pendingFieldWork.length > 0
      ? Promise.all(partial.pendingFieldWork)
      : undefined;

  const join = (rest: Record<string, unknown> | undefined): Record<string, unknown> => {
    if (rest != null) {
      Object.assign(partial.results, rest);
    }
    return partial.results;
  };

  if (isPromise(leafWork) || isPromise(restWork) || nestedWork != null) {
    return Promise.all([
      Promise.resolve(leafWork),
      Promise.resolve(restWork ?? null),
      Promise.resolve(nestedWork ?? null),
    ]).then(([, rest]) => join(rest ?? undefined));
  }
  return join(restWork);
}

function executeObjectItemViaFields(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path,
  plannedExecutions: ReadonlyArray<PlannedFieldExecution>,
): MaybePromise<Record<string, unknown>> {
  const fields = new Map<string, Array<FieldNode>>();
  for (const execution of plannedExecutions) {
    fields.set(execution.responseName, execution.fieldNodes as Array<FieldNode>);
  }
  return executeFields(
    exeContext,
    parentType,
    sourceValue,
    path,
    fields,
    undefined,
    plannedExecutions,
  );
}

/**
 * Fast sync object walk for plain default-property bags (nestedDefault bench).
 * No per-call closures, pendingLeaves, or handleMaybePromise. Returns:
 * - a completed result map on full sync success
 * - `undefined` to decline the whole thin walk (classic)
 * - a ThinObjectPartial when mid-walk must preserve completed keys
 * - `SYNC_OBJECT_NEEDS_HEAVY` when async/method/pending-leaf machinery is required
 *
 * Getter throws are recorded here (one-shot) so we never re-enter the heavy
 * path on the same index. Async and method cases escalate without re-reading
 * completed siblings.
 */

/** Pre-CR walker: d98 happy path; thinObjectMiss / leaf-method on cold declines. */
function executePlannedSyncObjectFieldsPreCR(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path,
  plannedExecutions: ReadonlyArray<PlannedFieldExecution>,
): Record<string, unknown> | ThinObjectPartial | undefined {
  if (!isObjectLike(sourceValue) && typeof sourceValue !== 'function') {
    return undefined;
  }
  const source = sourceValue as Record<string, unknown>;
  // fragmentsAbstract / abstract concrete objects: Object.create(null) matches
  // Plain nestedDefault (Compact+setPrototypeOf was the e240 cliff).
  const results: Record<string, unknown> = Object.create(null);
  let n = 0;
  let recordedGetterError = false;
  // Live resolve always rechecked (context-start pristine is not sufficient).
  for (const execution of plannedExecutions) {
    // Match classic: stop before the next field read once the request aborted.
    exeContext.signal?.throwIfAborted();
    const { responseName, fieldNodes, fieldPlan } = execution;
    if (!isLiveDefaultPropertyResolve(fieldPlan, exeContext) || fieldPlan.hasArgs) {
      return n > 0 || recordedGetterError
        ? thinObjectMiss(results, recordedGetterError, undefined)
        : undefined;
    }
    let property: unknown;
    try {
      property = source[fieldPlan.fieldDef.name];
    } catch (rawError) {
      // Locate at the child field (classic parity) — do not let a raw throw
      // bubble to the list item path alone.
      const fieldPath = addPath(path, responseName, parentType.name);
      const error = locatedError(
        coerceError(rawError),
        fieldNodes,
        pathToArray(fieldPath),
        exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
      );
      results[responseName] = handleFieldError(
        error,
        fieldPlan.returnType,
        exeContext.errors,
        exeContext.errorPropagation,
      );
      recordedGetterError = true;
      n++;
      continue;
    }
    if (typeof property === 'function') {
      if (fieldPlan.kind !== 'leaf' || fieldPlan.leafType == null) {
        return n > 0 || recordedGetterError
          ? thinObjectMiss(results, recordedGetterError, undefined)
          : undefined;
      }
      const fieldPath = addPath(path, responseName, parentType.name);
      try {
        property = (
          property as (
            this: unknown,
            a: Record<string, unknown>,
            c: unknown,
            i: GraphQLResolveInfo,
          ) => unknown
        ).call(
          source,
          Object.create(null),
          exeContext.contextValue,
          buildPlannedResolveInfo(exeContext, fieldPlan, fieldPath, fieldNodes),
        );
      } catch (rawError) {
        const error = locatedError(
          coerceError(rawError),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        n++;
        continue;
      }
      let methodIsPromise = false;
      try {
        methodIsPromise = property != null && isPromise(property);
      } catch (rawError) {
        exeContext.signal?.throwIfAborted();
        const error = locatedError(
          coerceError(rawError),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        n++;
        continue;
      }
      if (methodIsPromise) {
        const pendingLeaves = registerThinPendingLeaf(
          results,
          undefined,
          parentType,
          responseName,
          mapThinLeafPromise(
            property as Promise<unknown>,
            fieldPlan.leafType,
            fieldPlan.nonNull === true,
            parentType.name,
            fieldPlan.fieldDef.name,
          ),
          fieldNodes,
          fieldPlan,
        );
        return thinObjectMiss(results, true, pendingLeaves);
      }
      let methodReturnedError = false;
      try {
        methodReturnedError = property instanceof Error;
      } catch (rawError) {
        exeContext.signal?.throwIfAborted();
        const locateProto = (raw: unknown): GraphQLError =>
          locatedError(
            coerceError(raw),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
        results[responseName] = handleThinObjectListResolverError(
          rawError,
          locateProto,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        n++;
        continue;
      }
      if (methodReturnedError) {
        const error = locatedError(
          property as Error,
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        n++;
        continue;
      }
      // Method returned null for NonNull leaf — handle here (do not decline/re-invoke).
      if (property == null && fieldPlan.nonNull) {
        const error = locatedError(
          new Error(
            `Cannot return null for non-nullable field ${parentType.name}.${fieldPlan.fieldDef.name}.`,
          ),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        n++;
        continue;
      }
      // Method non-promise: skip shared then probe (reuse negative classification).
    } else if (property instanceof Error) {
      const fieldPath = addPath(path, responseName, parentType.name);
      const error = locatedError(
        property,
        fieldNodes,
        pathToArray(fieldPath),
        exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
      );
      results[responseName] = handleFieldError(
        error,
        fieldPlan.returnType,
        exeContext.errors,
        exeContext.errorPropagation,
      );
      recordedGetterError = true;
      n++;
      continue;
    } else {
      let propertyIsPromise = false;
      if (property != null) {
        try {
          propertyIsPromise = isPromise(property);
        } catch (rawError) {
          exeContext.signal?.throwIfAborted();
          const fieldPath = addPath(path, responseName, parentType.name);
          const error = locatedError(
            coerceError(rawError),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          recordedGetterError = true;
          n++;
          continue;
        }
      }
      if (propertyIsPromise) {
        if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
          const pendingLeaves = registerThinPendingLeaf(
            results,
            undefined,
            parentType,
            responseName,
            mapThinLeafPromise(
              property as Promise<unknown>,
              fieldPlan.leafType,
              fieldPlan.nonNull === true,
              parentType.name,
              fieldPlan.fieldDef.name,
            ),
            fieldNodes,
            fieldPlan,
          );
          return thinObjectMiss(results, true, pendingLeaves);
        }
        if (fieldPlan.kind === 'object' && fieldPlan.objectType != null) {
          // Retain already-read object thenable via classic completion (no re-read).
          const childPath = addPath(path, responseName, parentType.name);
          const info = buildPlannedResolveInfo(exeContext, fieldPlan, childPath, fieldNodes);
          // completeValue does not unwrap thenables — await first (classic
          // executeField awaits before completeValue).
          const retained = completeRetainedThenable(property as PromiseLike<unknown>, value =>
            completeValue(exeContext, fieldPlan.returnType, fieldNodes, info, childPath, value),
          );
          if (retained.kind === 'async') {
            results[responseName] = undefined;
            const parentPartial = thinObjectMiss(results, true, undefined) as ThinObjectPartial;
            return {
              ...parentPartial,
              pendingFieldWork: [
                ...(parentPartial.pendingFieldWork ?? []),
                observePendingFieldWork(
                  retained.promise.then(
                    value => {
                      parentPartial.results[responseName] = value;
                    },
                    (bubbled: unknown) => {
                      handleRetainedObjectThenableRejection(
                        exeContext,
                        fieldPlan,
                        fieldNodes,
                        childPath,
                        parentType,
                        bubbled,
                        value => {
                          parentPartial.results[responseName] = value;
                        },
                      );
                    },
                  ),
                ),
              ],
            };
          }
          if (retained.kind === 'sync-reject') {
            handleRetainedObjectThenableRejection(
              exeContext,
              fieldPlan,
              fieldNodes,
              childPath,
              parentType,
              retained.reason,
              value => {
                results[responseName] = value;
              },
            );
            recordedGetterError = true;
            n++;
            continue;
          }
          results[responseName] = retained.value;
          n++;
          continue;
        }
        return n > 0 || recordedGetterError
          ? thinObjectMiss(results, recordedGetterError, undefined)
          : undefined;
      }
    }
    if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
      if (property == null) {
        if (fieldPlan.nonNull) {
          return n > 0 || recordedGetterError
            ? thinObjectMiss(results, recordedGetterError, undefined)
            : undefined;
        }
        results[responseName] = null;
        n++;
        continue;
      }
      try {
        const serialized = fieldPlan.leafType.serialize(property);
        if (serialized == null) {
          // First serialize nullish — complete this field; do not miss/replay.
          const fieldPath = addPath(path, responseName, parentType.name);
          const error = locatedError(
            new Error(
              `Expected \`${inspect(fieldPlan.leafType)}.serialize(${inspect(property)})\` to ` +
                `return non-nullable value, returned: ${inspect(serialized)}`,
            ),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          recordedGetterError = true;
          n++;
          continue;
        }
        if (isPromise(serialized)) {
          // Match classic completeLeafValue: return the serialize promise as-is
          // (do not invent a nullish error when it settles; sync nullish still errors above).
          const pendingLeaves = registerThinPendingLeaf(
            results,
            undefined,
            parentType,
            responseName,
            serialized,
            fieldNodes,
            fieldPlan,
          );
          return thinObjectMiss(results, true, pendingLeaves);
        }
        results[responseName] = serialized;
        n++;
      } catch (rawError) {
        // First serialize throw completes this field — do not re-serialize.
        // Match completeLeafValue: GraphQLError → Error (drop CRITICAL_ERROR).
        const err = rawError instanceof GraphQLError ? new Error(rawError.message) : rawError;
        const fieldPath = addPath(path, responseName, parentType.name);
        const error = locatedError(
          coerceError(err),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        n++;
      }
      continue;
    }
    if (fieldPlan.kind === 'object' && fieldPlan.skipIsTypeOf && fieldPlan.objectType != null) {
      if (property == null) {
        if (fieldPlan.nonNull) {
          return n > 0 || recordedGetterError
            ? thinObjectMiss(results, recordedGetterError, undefined)
            : undefined;
        }
        results[responseName] = null;
        n++;
        continue;
      }
      if (!isObjectLike(property)) {
        return n > 0 || recordedGetterError
          ? thinObjectMiss(results, recordedGetterError, undefined)
          : undefined;
      }
      const childPath = addPath(path, responseName, parentType.name);
      // Live isTypeOf after compile: classic-complete the already-read value
      // (do not re-read a one-shot parent getter).
      if (fieldPlan.objectType.isTypeOf != null) {
        try {
          const completed = completeAlreadyReadObjectWithLiveIsTypeOf(
            exeContext,
            fieldPlan,
            fieldNodes,
            parentType,
            path,
            responseName,
            property,
          );
          if (isPromise(completed)) {
            results[responseName] = undefined;
            const parentPartial = thinObjectMiss(results, true, undefined) as ThinObjectPartial;
            return {
              ...parentPartial,
              pendingFieldWork: [
                observePendingFieldWork(
                  completed.then(
                    value => {
                      parentPartial.results[responseName] = value;
                    },
                    (bubbled: unknown) => {
                      handleRetainedObjectThenableRejection(
                        exeContext,
                        fieldPlan,
                        fieldNodes,
                        childPath,
                        parentType,
                        bubbled,
                        value => {
                          parentPartial.results[responseName] = value;
                        },
                      );
                    },
                  ),
                ),
              ],
            };
          }
          results[responseName] = completed;
          n++;
          continue;
        } catch (bubbled) {
          exeContext.signal?.throwIfAborted();
          if (fieldPlan.nonNull) {
            throw bubbled;
          }
          const error = locatedError(
            coerceError(bubbled),
            fieldNodes,
            pathToArray(childPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          recordedGetterError = true;
          n++;
          continue;
        }
      }
      const plan = exeContext.plan;
      if (plan == null) {
        return n > 0 || recordedGetterError
          ? thinObjectMiss(results, recordedGetterError, undefined)
          : undefined;
      }
      const rawSubExecutions = getPlannedSubfieldExecutions(plan, fieldNodes, fieldPlan.objectType);
      if (rawSubExecutions == null) {
        return n > 0 || recordedGetterError
          ? thinObjectMiss(results, recordedGetterError, undefined)
          : undefined;
      }
      let subExecutions = rawSubExecutions;
      if (plan.skipIncludePredicates === true) {
        try {
          subExecutions = filterPlannedExecutions(rawSubExecutions, exeContext.variableValues);
        } catch (bubbled) {
          // Locate at nested field before NonNull bubble (classic path parity).
          const error = locatedError(
            coerceError(bubbled),
            fieldNodes,
            pathToArray(childPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          n++;
          continue;
        }
      }
      let nested: Record<string, unknown> | ThinObjectPartial | undefined;
      // Skip try/catch when no child can NonNull-bubble (nestedDefault hot path).
      if (plannedSubExecutionsMayBubbleNonNull(subExecutions)) {
        try {
          nested = executePlannedSyncObjectFieldsPreCR(
            exeContext,
            fieldPlan.objectType!,
            property,
            childPath,
            subExecutions,
          );
        } catch (bubbled) {
          // NonNull child bubbled — stop at this nullable nested object field.
          exeContext.signal?.throwIfAborted();
          if (fieldPlan.nonNull) {
            throw bubbled;
          }
          const error = locatedError(
            coerceError(bubbled),
            fieldNodes,
            pathToArray(childPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          recordedGetterError = true;
          n++;
          continue;
        }
      } else {
        nested = executePlannedSyncObjectFieldsPreCR(
          exeContext,
          fieldPlan.objectType!,
          property,
          childPath,
          subExecutions,
        );
      }
      if (nested === undefined) {
        return n > 0 || recordedGetterError ? thinObjectMiss(results, true, undefined) : undefined;
      }
      if (
        typeof nested === 'object' &&
        nested != null &&
        (nested as ThinObjectPartial)[THIN_OBJECT_PARTIAL] === true
      ) {
        const finished = finishThinNestedPlainWithBoundary(
          exeContext,
          parentType,
          fieldPlan,
          fieldNodes,
          responseName,
          property,
          childPath,
          subExecutions,
          nested as ThinObjectPartial,
          results,
        );
        if (finished === NESTED_BOUNDARY_NULL) {
          recordedGetterError = true;
          n++;
          continue;
        }
        if (isPromise(finished)) {
          results[responseName] = undefined;
          const parentPartial = thinObjectMiss(results, true, undefined) as ThinObjectPartial;
          return {
            ...parentPartial,
            pendingFieldWork: [
              observePendingFieldWork(
                finished.then(
                  value => {
                    parentPartial.results[responseName] = value;
                  },
                  (bubbled: unknown) => {
                    exeContext.signal?.throwIfAborted();
                    if (fieldPlan.nonNull) {
                      throw bubbled;
                    }
                    const error = locatedError(
                      coerceError(bubbled),
                      fieldNodes,
                      pathToArray(childPath),
                      exeContext.schemaCoordinateInErrors &&
                        schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
                    );
                    parentPartial.results[responseName] = handleFieldError(
                      error,
                      fieldPlan.returnType,
                      exeContext.errors,
                      exeContext.errorPropagation,
                    );
                  },
                ),
              ),
            ],
          };
        }
        results[responseName] = finished;
        n++;
        continue;
      }
      results[responseName] = nested;
      n++;
      continue;
    }
    return n > 0 || recordedGetterError
      ? thinObjectMiss(results, recordedGetterError, undefined)
      : undefined;
  }
  return results;
}

const SYNC_OBJECT_NEEDS_HEAVY: unique symbol = Symbol('syncObjectNeedsHeavy');

function tryExecutePlannedSyncObjectFieldsFast(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  source: Record<string, unknown>,
  path: Path,
  plannedExecutions: ReadonlyArray<PlannedFieldExecution>,
):
  | MaybePromise<Record<string, unknown> | ThinObjectPartial | undefined>
  | typeof SYNC_OBJECT_NEEDS_HEAVY {
  // fragmentsAbstract: Object.create(null) — same e240 Compact tax as Nested.
  const results: Record<string, unknown> = Object.create(null);
  let recordedGetterError = false;
  let pendingLeaves: Map<string, PendingLeafEntry> | undefined;
  const signal = exeContext.signal;

  for (let index = 0; index < plannedExecutions.length; index++) {
    if (signal != null) {
      signal.throwIfAborted();
    }
    const { responseName, fieldNodes, fieldPlan } = plannedExecutions[index];
    // Live resolve: a resolver installed after compile / mid-execution must
    // decline the thin default-property path (classic parity).
    if (!isLiveDefaultPropertyResolve(fieldPlan, exeContext) || fieldPlan.hasArgs) {
      return thinObjectMiss(results, recordedGetterError, pendingLeaves);
    }

    let property: unknown;
    try {
      property = source[fieldPlan.fieldDef.name];
    } catch (rawError) {
      // One-shot getter throw — record at this child; do not re-read.
      const fieldPath = addPath(path, responseName, parentType.name);
      if (rawError instanceof AggregateError && rawError.errors.length > 0) {
        let handled: unknown;
        for (let rawErrorItem of rawError.errors) {
          rawErrorItem = coerceError(rawErrorItem);
          const error = locatedError(
            rawErrorItem,
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          handled = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
        }
        results[responseName] = handled;
      } else {
        const error = locatedError(
          coerceError(rawError),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
      }
      recordedGetterError = true;
      continue;
    }

    if (property instanceof Error) {
      const fieldPath = addPath(path, responseName, parentType.name);
      const error = locatedError(
        property,
        fieldNodes,
        pathToArray(fieldPath),
        exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
      );
      results[responseName] = handleFieldError(
        error,
        fieldPlan.returnType,
        exeContext.errors,
        exeContext.errorPropagation,
      );
      recordedGetterError = true;
      continue;
    }

    // One-shot getters may return a method once. Invoke leaf methods here so
    // finishThin classic does not re-read the getter. Non-leaf methods miss.
    if (typeof property === 'function') {
      if (fieldPlan.kind !== 'leaf' || fieldPlan.leafType == null) {
        if (recordedGetterError || Object.keys(results).length > 0) {
          return thinObjectMiss(results, true, pendingLeaves);
        }
        return SYNC_OBJECT_NEEDS_HEAVY;
      }
      const fieldPath = addPath(path, responseName, parentType.name);
      try {
        const resolveInfo = buildPlannedResolveInfo(exeContext, fieldPlan, fieldPath, fieldNodes);
        property = (
          property as (
            this: unknown,
            fieldArgs: Record<string, unknown>,
            contextValue: unknown,
            resolveInfo: GraphQLResolveInfo,
          ) => unknown
        ).call(source, Object.create(null), exeContext.contextValue, resolveInfo);
      } catch (rawError) {
        const error = locatedError(
          coerceError(rawError),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        continue;
      }
      if (property == null && fieldPlan.nonNull) {
        const error = locatedError(
          new Error(
            `Cannot return null for non-nullable field ${parentType.name}.${fieldPlan.fieldDef.name}.`,
          ),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        continue;
      }
      let methodIsPromise = false;
      try {
        methodIsPromise = property != null && isPromise(property);
      } catch (rawError) {
        exeContext.signal?.throwIfAborted();
        const error = locatedError(
          coerceError(rawError),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        continue;
      }
      if (methodIsPromise) {
        pendingLeaves = registerThinPendingLeaf(
          results,
          pendingLeaves,
          parentType,
          responseName,
          mapThinLeafPromise(
            property as Promise<unknown>,
            fieldPlan.leafType,
            fieldPlan.nonNull === true,
            parentType.name,
            fieldPlan.fieldDef.name,
          ),
          fieldNodes,
          fieldPlan,
        );
        recordedGetterError = true;
        continue;
      }
      let methodReturnedError = false;
      try {
        methodReturnedError = property instanceof Error;
      } catch (rawError) {
        exeContext.signal?.throwIfAborted();
        const locateProto = (raw: unknown): GraphQLError =>
          locatedError(
            coerceError(raw),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
        results[responseName] = handleThinObjectListResolverError(
          rawError,
          locateProto,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        continue;
      }
      if (methodReturnedError) {
        const error = locatedError(
          property as Error,
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
        continue;
      }
      // Method non-promise: skip shared then probe.
    } else {
      let propertyIsPromise = false;
      if (property != null) {
        try {
          propertyIsPromise = isPromise(property);
        } catch (rawError) {
          exeContext.signal?.throwIfAborted();
          const fieldPath = addPath(path, responseName, parentType.name);
          const error = locatedError(
            coerceError(rawError),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          recordedGetterError = true;
          continue;
        }
      }
      if (propertyIsPromise) {
        if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
          pendingLeaves = registerThinPendingLeaf(
            results,
            pendingLeaves,
            parentType,
            responseName,
            mapThinLeafPromise(
              property as Promise<unknown>,
              fieldPlan.leafType,
              fieldPlan.nonNull === true,
              parentType.name,
              fieldPlan.fieldDef.name,
            ),
            fieldNodes,
            fieldPlan,
          );
          recordedGetterError = true;
          continue;
        }
        if (fieldPlan.kind === 'object' && fieldPlan.objectType != null) {
          const childPath = addPath(path, responseName, parentType.name);
          const info = buildPlannedResolveInfo(exeContext, fieldPlan, childPath, fieldNodes);
          // completeValue does not unwrap thenables — await first (classic
          // executeField awaits before completeValue).
          const retained = completeRetainedThenable(property as PromiseLike<unknown>, value =>
            completeValue(exeContext, fieldPlan.returnType, fieldNodes, info, childPath, value),
          );
          if (retained.kind === 'async') {
            results[responseName] = undefined;
            const parentPartial = thinObjectMiss(results, true, pendingLeaves) as ThinObjectPartial;
            return {
              ...parentPartial,
              pendingFieldWork: [
                ...(parentPartial.pendingFieldWork ?? []),
                observePendingFieldWork(
                  retained.promise.then(
                    value => {
                      parentPartial.results[responseName] = value;
                    },
                    (bubbled: unknown) => {
                      handleRetainedObjectThenableRejection(
                        exeContext,
                        fieldPlan,
                        fieldNodes,
                        childPath,
                        parentType,
                        bubbled,
                        value => {
                          parentPartial.results[responseName] = value;
                        },
                      );
                    },
                  ),
                ),
              ],
            };
          }
          if (retained.kind === 'sync-reject') {
            handleRetainedObjectThenableRejection(
              exeContext,
              fieldPlan,
              fieldNodes,
              childPath,
              parentType,
              retained.reason,
              value => {
                results[responseName] = value;
              },
            );
            recordedGetterError = true;
            continue;
          }
          results[responseName] = retained.value;
          recordedGetterError = true;
          continue;
        }
        if (fieldPlan.kind === 'leafList') {
          // Retain via direct then (no Promise.resolve) so inline fulfillment
          // completes before sibling fields — classic executeField order.
          const fieldPath = addPath(path, responseName, parentType.name);
          const locate = (rawError: unknown): GraphQLError =>
            locatedError(
              coerceError(rawError),
              fieldNodes,
              pathToArray(fieldPath),
              exeContext.schemaCoordinateInErrors &&
                schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
            );
          let runner: PlannedWorkRunner | undefined;
          const getRunner = (): PlannedWorkRunner => (runner ??= new PlannedWorkRunner());
          // Live slot separate from the response placeholder: async handoff
          // zeroes results[responseName] while items still mutate this value
          // (same pattern as executeLeafListFieldWithLocalRunner).
          let fieldValue: unknown;
          const writeField = (value: unknown): void => {
            fieldValue = value;
            results[responseName] = value;
          };
          const retained = completeRetainedThenable(property as PromiseLike<unknown>, resolved => {
            try {
              const completedList = completePlannedLeafListValue(
                exeContext,
                fieldPlan,
                fieldNodes,
                fieldPath,
                resolved,
                getRunner,
                writeField,
              );
              // Settle inside this callback (before returning a sparse array up
              // the thenable chain). A deferred outer writeField(array) can
              // otherwise overwrite a NonNull item bubble's writeField(null).
              if (completedList === undefined) {
                return completedList;
              }
              if (runner == null) {
                return completedList;
              }
              writeField(completedList);
              if (fieldValue == null) {
                runner.forceSettle();
                return fieldValue;
              }
              return settleLocalLeafList(runner, () => fieldValue);
            } catch (rawError) {
              return handleThinObjectListResolverError(
                rawError,
                locate,
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              );
            }
          });
          if (retained.kind === 'sync-reject') {
            exeContext.signal?.throwIfAborted();
            writeField(
              handleThinObjectListResolverError(
                retained.reason,
                locate,
                fieldPlan.returnType,
                exeContext.errors,
                exeContext.errorPropagation,
              ),
            );
            runner?.forceSettle();
            recordedGetterError = true;
            continue;
          }
          if (retained.kind === 'sync') {
            if (retained.value !== undefined) {
              writeField(retained.value);
            }
            recordedGetterError = true;
            continue;
          }
          results[responseName] = undefined;
          const work = retained.promise.then(
            value => {
              if (value !== undefined) {
                writeField(value);
              }
            },
            (rawError: unknown) => {
              exeContext.signal?.throwIfAborted();
              writeField(
                handleThinObjectListResolverError(
                  rawError,
                  locate,
                  fieldPlan.returnType,
                  exeContext.errors,
                  exeContext.errorPropagation,
                ),
              );
              runner?.forceSettle();
            },
          );
          const parentPartial = thinObjectMiss(results, true, pendingLeaves) as ThinObjectPartial;
          return {
            ...parentPartial,
            pendingFieldWork: [
              ...(parentPartial.pendingFieldWork ?? []),
              observePendingFieldWork(work.then(() => undefined)),
            ],
          };
        }
        (property as PromiseLike<unknown>).then(undefined, () => undefined);
        return thinObjectMiss(results, true, pendingLeaves);
      }
    }

    if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
      if (property == null) {
        if (fieldPlan.nonNull) {
          return thinObjectMiss(results, recordedGetterError, pendingLeaves);
        }
        results[responseName] = null;
        continue;
      }
      try {
        const serialized = fieldPlan.leafType.serialize(property);
        if (serialized == null) {
          const fieldPath = addPath(path, responseName, parentType.name);
          const error = locatedError(
            new Error(
              `Expected \`${inspect(fieldPlan.leafType)}.serialize(${inspect(property)})\` to ` +
                `return non-nullable value, returned: ${inspect(serialized)}`,
            ),
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          recordedGetterError = true;
          continue;
        }
        if (isPromise(serialized)) {
          // Match classic: settle the serialize promise as-is (no invented nullish error).
          pendingLeaves = registerThinPendingLeaf(
            results,
            pendingLeaves,
            parentType,
            responseName,
            serialized,
            fieldNodes,
            fieldPlan,
          );
          recordedGetterError = true;
          continue;
        }
        results[responseName] = serialized;
      } catch (rawError) {
        // Match completeLeafValue: GraphQLError → Error (drop CRITICAL_ERROR).
        const err = rawError instanceof GraphQLError ? new Error(rawError.message) : rawError;
        const fieldPath = addPath(path, responseName, parentType.name);
        const error = locatedError(
          coerceError(err),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
        recordedGetterError = true;
      }
      continue;
    }

    if (fieldPlan.kind === 'object' && fieldPlan.skipIsTypeOf && fieldPlan.objectType != null) {
      if (property == null) {
        if (fieldPlan.nonNull) {
          return thinObjectMiss(results, recordedGetterError, pendingLeaves);
        }
        results[responseName] = null;
        continue;
      }
      if (!isObjectLike(property)) {
        return thinObjectMiss(results, recordedGetterError, pendingLeaves);
      }
      const childPath = addPath(path, responseName, parentType.name);
      // Live isTypeOf after compile: classic-complete the already-read value
      // (do not re-read a one-shot parent getter).
      if (fieldPlan.objectType.isTypeOf != null) {
        try {
          const completed = completeAlreadyReadObjectWithLiveIsTypeOf(
            exeContext,
            fieldPlan,
            fieldNodes,
            parentType,
            path,
            responseName,
            property,
          );
          if (isPromise(completed)) {
            results[responseName] = undefined;
            const parentPartial = thinObjectMiss(results, true, pendingLeaves) as ThinObjectPartial;
            return {
              ...parentPartial,
              pendingFieldWork: [
                ...(parentPartial.pendingFieldWork ?? []),
                observePendingFieldWork(
                  completed.then(
                    value => {
                      results[responseName] = value;
                    },
                    (bubbled: unknown) => {
                      handleRetainedObjectThenableRejection(
                        exeContext,
                        fieldPlan,
                        fieldNodes,
                        childPath,
                        parentType,
                        bubbled,
                        value => {
                          results[responseName] = value;
                        },
                      );
                    },
                  ),
                ),
              ],
            };
          }
          results[responseName] = completed;
          continue;
        } catch (bubbled) {
          exeContext.signal?.throwIfAborted();
          if (fieldPlan.nonNull) {
            throw bubbled;
          }
          const error = locatedError(
            coerceError(bubbled),
            fieldNodes,
            pathToArray(childPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          recordedGetterError = true;
          continue;
        }
      }
      const plan = exeContext.plan;
      if (plan == null) {
        return thinObjectMiss(results, recordedGetterError, pendingLeaves);
      }
      const rawSub = getPlannedSubfieldExecutions(plan, fieldNodes, fieldPlan.objectType);
      if (rawSub == null) {
        return thinObjectMiss(results, recordedGetterError, pendingLeaves);
      }
      let nestedSubExecutions = rawSub;
      if (plan.skipIncludePredicates === true) {
        try {
          nestedSubExecutions = filterPlannedExecutions(rawSub, exeContext.variableValues);
        } catch (bubbled) {
          // Locate at nested field before NonNull bubble (classic path parity).
          const error = locatedError(
            coerceError(bubbled),
            fieldNodes,
            pathToArray(childPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          continue;
        }
      }
      let nested: ReturnType<typeof tryExecutePlannedSyncObjectFieldsFast>;
      // Skip try/catch when no child can NonNull-bubble (nestedDefault hot path).
      if (plannedSubExecutionsMayBubbleNonNull(nestedSubExecutions)) {
        try {
          nested = tryExecutePlannedSyncObjectFieldsFast(
            exeContext,
            fieldPlan.objectType!,
            property,
            childPath,
            nestedSubExecutions,
          );
        } catch (bubbled) {
          // NonNull child bubbled — stop at this nullable nested object field.
          exeContext.signal?.throwIfAborted();
          if (fieldPlan.nonNull) {
            throw bubbled;
          }
          const error = locatedError(
            coerceError(bubbled),
            fieldNodes,
            pathToArray(childPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          results[responseName] = handleFieldError(
            error,
            fieldPlan.returnType,
            exeContext.errors,
            exeContext.errorPropagation,
          );
          recordedGetterError = true;
          continue;
        }
      } else {
        nested = tryExecutePlannedSyncObjectFieldsFast(
          exeContext,
          fieldPlan.objectType!,
          property,
          childPath,
          nestedSubExecutions,
        );
      }
      if (nested === SYNC_OBJECT_NEEDS_HEAVY) {
        if (recordedGetterError || Object.keys(results).length > 0 || pendingLeaves != null) {
          // Force partial so parent finishes this field via classic (no key skip).
          return thinObjectMiss(results, true, pendingLeaves);
        }
        return SYNC_OBJECT_NEEDS_HEAVY;
      }
      if (isThinObjectPartial(nested)) {
        // Finish nested partial here so completed children (e.g. one-shot
        // getter errors) are not re-walked by a parent NEED_HEAVY / From.
        const finished = finishThinNestedPlainWithBoundary(
          exeContext,
          parentType,
          fieldPlan,
          fieldNodes,
          responseName,
          property,
          childPath,
          nestedSubExecutions,
          nested,
          results,
        );
        if (finished === NESTED_BOUNDARY_NULL) {
          recordedGetterError = true;
          continue;
        }
        if (isPromise(finished)) {
          // Reserve the response key so finishThin does not classic-replay this
          // nested field (one-shot safe). Always return a partial with
          // pendingFieldWork — even when this is the first parent field — so
          // remaining siblings (e.g. `name` after async `profile`) still start
          // before the nested work is joined. Returning `finished.then(...)`
          // as a complete map would omit those siblings.
          results[responseName] = undefined;
          const parentPartial = thinObjectMiss(results, true, pendingLeaves) as ThinObjectPartial;
          return {
            ...parentPartial,
            pendingFieldWork: [
              observePendingFieldWork(
                finished.then(
                  value => {
                    parentPartial.results[responseName] = value;
                  },
                  (bubbled: unknown) => {
                    exeContext.signal?.throwIfAborted();
                    if (fieldPlan.nonNull) {
                      throw bubbled;
                    }
                    const error = locatedError(
                      coerceError(bubbled),
                      fieldNodes,
                      pathToArray(childPath),
                      exeContext.schemaCoordinateInErrors &&
                        schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
                    );
                    parentPartial.results[responseName] = handleFieldError(
                      error,
                      fieldPlan.returnType,
                      exeContext.errors,
                      exeContext.errorPropagation,
                    );
                  },
                ),
              ),
            ],
          };
        }
        results[responseName] = finished;
        recordedGetterError = true;
        continue;
      }
      if (nested === undefined) {
        return thinObjectMiss(results, true, pendingLeaves);
      }
      if (isPromise(nested)) {
        // Should not happen on the fast path; escalate safely.
        if (recordedGetterError || Object.keys(results).length > 0 || pendingLeaves != null) {
          nested.then(undefined, () => undefined);
          return thinObjectMiss(results, true, pendingLeaves);
        }
        return SYNC_OBJECT_NEEDS_HEAVY;
      }
      results[responseName] = nested;
      continue;
    }

    // List / abstract / leaf-list — miss or decline.
    return thinObjectMiss(results, recordedGetterError, pendingLeaves);
  }

  if (pendingLeaves != null && pendingLeaves.size > 0) {
    return thinObjectMiss(results, recordedGetterError, pendingLeaves);
  }
  return results;
}

function executePlannedSyncObjectFields(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  sourceValue: unknown,
  path: Path,
  plannedExecutions: ReadonlyArray<PlannedFieldExecution>,
): MaybePromise<Record<string, unknown> | ThinObjectPartial | undefined> {
  if (exeContext.fieldResolver !== defaultFieldResolver) {
    return undefined;
  }
  if (!isObjectLike(sourceValue) && typeof sourceValue !== 'function') {
    return undefined;
  }
  const source = sourceValue as Record<string, unknown>;
  // CR thin walk (one-shot throws / pendingLeaves). nestedDefault list Phase A
  // uses executePlannedSyncObjectFieldsPreCR / Phase B instead.
  const fast = tryExecutePlannedSyncObjectFieldsFast(
    exeContext,
    parentType,
    source,
    path,
    plannedExecutions,
  );
  if (fast !== SYNC_OBJECT_NEEDS_HEAVY) {
    // May be a Promise when a nested thin partial finishes async.
    return fast;
  }
  const pendingFieldWork: Promise<void>[] = [];
  return handleMaybePromise(
    () =>
      executePlannedSyncObjectFieldsFrom(
        exeContext,
        parentType,
        source,
        path,
        plannedExecutions,
        0,
        // fragmentsAbstract / heavy From: Object.create(null) vs Compact tax.
        Object.create(null) as Record<string, unknown>,
        false,
        undefined,
        pendingFieldWork,
      ),
    outcome => {
      if (pendingFieldWork.length === 0) {
        return outcome;
      }
      // Do not wait here — argument-bearing siblings start only in
      // finishThinObjectPartial. Attach work so the finisher joins it after
      // starting remaining fields (release()-style cross-deps).
      if (isThinObjectPartial(outcome)) {
        return {
          ...outcome,
          pendingFieldWork,
        };
      }
      // Non-partial outcome with nested work: observe then return.
      return Promise.all(pendingFieldWork).then(() => outcome);
    },
  );
}

function executePlannedSyncObjectFieldsFrom(
  exeContext: ExecutionContext,
  parentType: GraphQLObjectType,
  source: Record<string, unknown>,
  path: Path,
  plannedExecutions: ReadonlyArray<PlannedFieldExecution>,
  startIndex: number,
  results: Record<string, unknown>,
  recordedGetterError: boolean,
  pendingLeaves: Map<string, PendingLeafEntry> | undefined,
  pendingFieldWork: Promise<void>[],
): MaybePromise<Record<string, unknown> | ThinObjectPartial | undefined> {
  const registerPendingLeaf = (
    responseName: string,
    promise: Promise<unknown>,
    fieldNodes: ReadonlyArray<FieldNode>,
    fieldPlan: FieldPlan,
  ): void => {
    // Reserve the key so selection order stays stable when later sync fields finish first.
    if (!Object.prototype.hasOwnProperty.call(results, responseName)) {
      results[responseName] = undefined;
    }
    // Sink so a rejection is not unhandled if finish never runs.
    promise.then(undefined, () => undefined);
    const leaves = pendingLeaves ?? new Map<string, PendingLeafEntry>();
    leaves.set(responseName, {
      promise,
      fieldNodes,
      returnType: fieldPlan.returnType,
      fieldDef: fieldPlan.fieldDef,
      parentType,
    });
    pendingLeaves = leaves;
  };

  const observePendingFieldWork = (work: Promise<void>): void => {
    // Observe immediately so an early thin-walk exit cannot leave an unhandled
    // rejection; keep the same promise in the join for NonNull bubbles.
    work.then(undefined, () => undefined);
    pendingFieldWork.push(work);
  };

  const recordThinFieldError = (
    responseName: string,
    rawError: unknown,
    fieldNodes: ReadonlyArray<FieldNode>,
    fieldPlan: FieldPlan,
    fieldPath: Path,
  ): void => {
    // Empty AggregateError → single-error path (preserve message + NonNull).
    if (rawError instanceof AggregateError && rawError.errors.length > 0) {
      let handled: unknown;
      for (let rawErrorItem of rawError.errors) {
        rawErrorItem = coerceError(rawErrorItem);
        const error = locatedError(
          rawErrorItem,
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        handled = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
      }
      results[responseName] = handled;
      return;
    }
    const error = locatedError(
      rawError instanceof Error ? rawError : coerceError(rawError),
      fieldNodes,
      pathToArray(fieldPath),
      exeContext.schemaCoordinateInErrors && schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
    );
    results[responseName] = handleFieldError(
      error,
      fieldPlan.returnType,
      exeContext.errors,
      exeContext.errorPropagation,
    );
  };

  for (let index = startIndex; index < plannedExecutions.length; index++) {
    // Honor abort before each sibling read (including resume after nested async).
    exeContext.signal?.throwIfAborted();
    const execution = plannedExecutions[index];
    const { responseName, fieldNodes, fieldPlan } = execution;
    if (!isLiveDefaultPropertyResolve(fieldPlan, exeContext) || fieldPlan.hasArgs) {
      return thinObjectMiss(results, recordedGetterError, pendingLeaves);
    }
    let property: unknown;
    try {
      property = source[fieldPlan.fieldDef.name];
    } catch (rawError) {
      // Handle at this child field without retrying the getter (classic
      // executeField would re-read and can lose a one-shot throw).
      const fieldPath = addPath(path, responseName, parentType.name);
      const errors = exeContext.errors;
      // Empty AggregateError → single-error path (preserve message + NonNull).
      if (rawError instanceof AggregateError && rawError.errors.length > 0) {
        let handled: unknown;
        for (let rawErrorItem of rawError.errors) {
          rawErrorItem = coerceError(rawErrorItem);
          const error = locatedError(
            rawErrorItem,
            fieldNodes,
            pathToArray(fieldPath),
            exeContext.schemaCoordinateInErrors &&
              schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
          );
          handled = handleFieldError(
            error,
            fieldPlan.returnType,
            errors,
            exeContext.errorPropagation,
          );
        }
        results[responseName] = handled;
      } else {
        const error = locatedError(
          coerceError(rawError),
          fieldNodes,
          pathToArray(fieldPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          errors,
          exeContext.errorPropagation,
        );
      }
      recordedGetterError = true;
      // Match classic field loops: honor abort before reading the next sibling.
      exeContext.signal?.throwIfAborted();
      continue;
    }
    if (property instanceof Error) {
      // Already read — record as a field error; do not re-read on classic fallback.
      const fieldPath = addPath(path, responseName, parentType.name);
      recordThinFieldError(responseName, property, fieldNodes, fieldPlan, fieldPath);
      recordedGetterError = true;
      exeContext.signal?.throwIfAborted();
      continue;
    }
    if (typeof property === 'function') {
      // One-shot getters may return a method; only invoke for leaves so classic
      // fallback does not re-read the getter. Object/list methods decline so
      // nested completion (and error ordering) stay on the classic path.
      if (fieldPlan.kind !== 'leaf' || fieldPlan.leafType == null) {
        return thinObjectMiss(results, recordedGetterError, pendingLeaves);
      }
      const fieldPath = addPath(path, responseName, parentType.name);
      try {
        const info = buildPlannedResolveInfo(exeContext, fieldPlan, fieldPath, fieldNodes);
        property = (
          property as (
            this: unknown,
            fieldArgs: Record<string, unknown>,
            contextValue: unknown,
            resolveInfo: GraphQLResolveInfo,
          ) => unknown
        ).call(source, Object.create(null), exeContext.contextValue, info);
      } catch (rawError) {
        recordThinFieldError(responseName, rawError, fieldNodes, fieldPlan, fieldPath);
        recordedGetterError = true;
        exeContext.signal?.throwIfAborted();
        continue;
      }
      // First null from a NonNull leaf method — do not decline/re-invoke.
      if (property == null && fieldPlan.nonNull) {
        recordThinFieldError(
          responseName,
          new Error(
            `Cannot return null for non-nullable field ${parentType.name}.${fieldPlan.fieldDef.name}.`,
          ),
          fieldNodes,
          fieldPlan,
          fieldPath,
        );
        recordedGetterError = true;
        exeContext.signal?.throwIfAborted();
        continue;
      }
      let methodIsPromise = false;
      try {
        methodIsPromise = property != null && isPromise(property);
      } catch (rawError) {
        const thenPath = addPath(path, responseName, parentType.name);
        recordThinFieldError(responseName, rawError, fieldNodes, fieldPlan, thenPath);
        recordedGetterError = true;
        exeContext.signal?.throwIfAborted();
        continue;
      }
      if (methodIsPromise) {
        registerPendingLeaf(
          responseName,
          mapThinLeafPromise(
            property as Promise<unknown>,
            fieldPlan.leafType,
            fieldPlan.nonNull === true,
            parentType.name,
            fieldPlan.fieldDef.name,
          ),
          fieldNodes,
          fieldPlan,
        );
        recordedGetterError = true;
        continue;
      }
      // Method returned a non-thenable Error — classic throws before serialize.
      let methodReturnedError = false;
      try {
        methodReturnedError = property instanceof Error;
      } catch (rawError) {
        recordThinFieldError(responseName, rawError, fieldNodes, fieldPlan, fieldPath);
        recordedGetterError = true;
        exeContext.signal?.throwIfAborted();
        continue;
      }
      if (methodReturnedError) {
        recordThinFieldError(responseName, property, fieldNodes, fieldPlan, fieldPath);
        recordedGetterError = true;
        exeContext.signal?.throwIfAborted();
        continue;
      }
      // Method non-promise: skip shared then probe.
    } else {
      // Avoid isPromise on plain data (nested bench); only gate real thenables.
      let propertyIsPromise = false;
      if (property != null) {
        try {
          propertyIsPromise = isPromise(property);
        } catch (rawError) {
          const fieldPath = addPath(path, responseName, parentType.name);
          recordThinFieldError(responseName, rawError, fieldNodes, fieldPlan, fieldPath);
          recordedGetterError = true;
          exeContext.signal?.throwIfAborted();
          continue;
        }
      }
      if (propertyIsPromise) {
        if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
          registerPendingLeaf(
            responseName,
            mapThinLeafPromise(
              property as Promise<unknown>,
              fieldPlan.leafType,
              fieldPlan.nonNull === true,
              parentType.name,
              fieldPlan.fieldDef.name,
            ),
            fieldNodes,
            fieldPlan,
          );
          recordedGetterError = true;
          continue;
        }
        if (fieldPlan.kind === 'object' && fieldPlan.objectType != null) {
          const childPath = addPath(path, responseName, parentType.name);
          const info = buildPlannedResolveInfo(exeContext, fieldPlan, childPath, fieldNodes);
          // completeValue does not unwrap thenables — await first (classic
          // executeField awaits before completeValue).
          const retained = completeRetainedThenable(property as PromiseLike<unknown>, value =>
            completeValue(exeContext, fieldPlan.returnType, fieldNodes, info, childPath, value),
          );
          if (retained.kind === 'async') {
            results[responseName] = undefined;
            const parentPartial = thinObjectMiss(results, true, pendingLeaves) as ThinObjectPartial;
            return {
              ...parentPartial,
              pendingFieldWork: [
                ...(parentPartial.pendingFieldWork ?? []),
                observePendingFieldWork(
                  retained.promise.then(
                    value => {
                      parentPartial.results[responseName] = value;
                    },
                    (bubbled: unknown) => {
                      handleRetainedObjectThenableRejection(
                        exeContext,
                        fieldPlan,
                        fieldNodes,
                        childPath,
                        parentType,
                        bubbled,
                        value => {
                          parentPartial.results[responseName] = value;
                        },
                      );
                    },
                  ),
                ),
              ],
            };
          }
          if (retained.kind === 'sync-reject') {
            handleRetainedObjectThenableRejection(
              exeContext,
              fieldPlan,
              fieldNodes,
              childPath,
              parentType,
              retained.reason,
              value => {
                results[responseName] = value;
              },
            );
            recordedGetterError = true;
            continue;
          }
          results[responseName] = retained.value;
          recordedGetterError = true;
          continue;
        }
        (property as PromiseLike<unknown>).then(undefined, () => undefined);
        return thinObjectMiss(results, recordedGetterError, pendingLeaves);
      }
    }
    if (fieldPlan.kind === 'leaf' && fieldPlan.leafType != null) {
      if (property == null) {
        if (fieldPlan.nonNull) {
          // Plain NonNull null without a prior method invoke — classic path for
          // exact error handling. (Method-returned null is handled above.)
          return thinObjectMiss(results, recordedGetterError, pendingLeaves);
        }
        results[responseName] = null;
        continue;
      }
      // No second `instanceof Error` probe — method/property paths above already
      // classified (one-shot getPrototypeOf proxies must not throw here).
      try {
        const serialized = fieldPlan.leafType.serialize(property);
        if (serialized == null) {
          // First serialize nullish — match completeLeafValue (always an error).
          const fieldPath = addPath(path, responseName, parentType.name);
          recordThinFieldError(
            responseName,
            new Error(
              `Expected \`${inspect(fieldPlan.leafType)}.serialize(${inspect(property)})\` to ` +
                `return non-nullable value, returned: ${inspect(serialized)}`,
            ),
            fieldNodes,
            fieldPlan,
            fieldPath,
          );
          recordedGetterError = true;
          exeContext.signal?.throwIfAborted();
          continue;
        }
        if (isPromise(serialized)) {
          // Match classic: settle the serialize promise as-is (no invented nullish error).
          registerPendingLeaf(responseName, serialized, fieldNodes, fieldPlan);
          recordedGetterError = true;
          continue;
        }
        results[responseName] = serialized;
      } catch (rawError) {
        // First serialize throw completes this field — do not re-serialize.
        // Match completeLeafValue: GraphQLError → Error (drop CRITICAL_ERROR).
        const err = rawError instanceof GraphQLError ? new Error(rawError.message) : rawError;
        const fieldPath = addPath(path, responseName, parentType.name);
        recordThinFieldError(responseName, err, fieldNodes, fieldPlan, fieldPath);
        recordedGetterError = true;
        exeContext.signal?.throwIfAborted();
      }
      continue;
    }
    if (fieldPlan.kind === 'object' && fieldPlan.skipIsTypeOf && fieldPlan.objectType != null) {
      if (property == null) {
        if (fieldPlan.nonNull) {
          return thinObjectMiss(results, recordedGetterError, pendingLeaves);
        }
        results[responseName] = null;
        continue;
      }
      if (!isObjectLike(property)) {
        return thinObjectMiss(results, recordedGetterError, pendingLeaves);
      }
      const childPath = addPath(path, responseName, parentType.name);
      const nullNestedField = (bubbled: unknown): void => {
        exeContext.signal?.throwIfAborted();
        // Locate at nested field before NonNull bubble (classic path parity).
        const error = locatedError(
          coerceError(bubbled),
          fieldNodes,
          pathToArray(childPath),
          exeContext.schemaCoordinateInErrors &&
            schemaCoordinateInfo(fieldPlan.fieldDef, parentType),
        );
        results[responseName] = handleFieldError(
          error,
          fieldPlan.returnType,
          exeContext.errors,
          exeContext.errorPropagation,
        );
      };
      // Live isTypeOf after compile: classic-complete the already-read value
      // (do not re-read a one-shot parent getter).
      if (fieldPlan.objectType.isTypeOf != null) {
        try {
          const completed = completeAlreadyReadObjectWithLiveIsTypeOf(
            exeContext,
            fieldPlan,
            fieldNodes,
            parentType,
            path,
            responseName,
            property,
          );
          if (isPromise(completed)) {
            if (!Object.prototype.hasOwnProperty.call(results, responseName)) {
              results[responseName] = undefined;
            }
            observePendingFieldWork(
              completed.then(
                value => {
                  results[responseName] = value;
                },
                (bubbled: unknown) => {
                  nullNestedField(bubbled);
                },
              ),
            );
            recordedGetterError = true;
            continue;
          }
          results[responseName] = completed;
          continue;
        } catch (bubbled) {
          if (fieldPlan.nonNull) {
            throw bubbled;
          }
          nullNestedField(bubbled);
          recordedGetterError = true;
          continue;
        }
      }
      const plan = exeContext.plan;
      if (plan == null) {
        return thinObjectMiss(results, recordedGetterError, pendingLeaves);
      }
      const rawSub = getPlannedSubfieldExecutions(plan, fieldNodes, fieldPlan.objectType);
      if (rawSub == null) {
        return thinObjectMiss(results, recordedGetterError, pendingLeaves);
      }
      // Filter inside the nested field boundary so directive throws null only
      // this nullable field (siblings like `label` survive).
      let nestedSubExecutions = rawSub;
      try {
        if (exeContext.plan?.skipIncludePredicates === true) {
          nestedSubExecutions = filterPlannedExecutions(rawSub, exeContext.variableValues);
        }
      } catch (bubbled) {
        nullNestedField(bubbled);
        recordedGetterError = true;
        exeContext.signal?.throwIfAborted();
        continue;
      }
      const applyNested = (
        nested: Record<string, unknown> | ThinObjectPartial | undefined,
      ): Record<string, unknown> | ThinObjectPartial | undefined => {
        if (isThinObjectPartial(nested)) {
          // Sync finishThin failures must null this field (not a parent) — CR 8468.
          let finished: MaybePromise<Record<string, unknown>>;
          try {
            finished = finishThinObjectPartial(
              exeContext,
              fieldPlan.objectType!,
              property,
              childPath,
              nestedSubExecutions,
              nested,
            );
          } catch (bubbled) {
            nullNestedField(bubbled);
            recordedGetterError = true;
            return undefined; // continue sync loop
          }
          if (isPromise(finished)) {
            // Do not block parent siblings on nested finish (deadlocks
            // release()-style cross-deps). Observe at this field boundary.
            if (!Object.prototype.hasOwnProperty.call(results, responseName)) {
              results[responseName] = undefined;
            }
            observePendingFieldWork(
              finished.then(
                nestedResult => {
                  results[responseName] = nestedResult;
                },
                (bubbled: unknown) => {
                  nullNestedField(bubbled);
                },
              ),
            );
            recordedGetterError = true;
            return undefined; // continue parent sync loop
          }
          results[responseName] = finished;
          recordedGetterError = true;
          return undefined; // signal: continue sync loop
        }
        if (nested === undefined) {
          // Nested walk fully declined. `thinObjectMiss(..., false)` can return
          // `undefined`, which this helper also uses as "continue sync loop" —
          // that collision skipped the current field (e.g. author with method
          // children). Force a partial so the parent finishes this field and
          // any later siblings via classic executeFields.
          return thinObjectMiss(results, true, pendingLeaves);
        }
        results[responseName] = nested;
        return undefined; // continue sync loop
      };
      let nested: ReturnType<typeof executePlannedSyncObjectFields>;
      // Skip try/catch around recurse when no NonNull child (nestedDefault).
      // finishThin sync failures are caught in applyNested — CR 8468.
      if (plannedSubExecutionsMayBubbleNonNull(nestedSubExecutions)) {
        try {
          nested = executePlannedSyncObjectFields(
            exeContext,
            fieldPlan.objectType!,
            property,
            childPath,
            nestedSubExecutions,
          );
        } catch (bubbled) {
          // NonNull child bubbled — stop at this nested object field.
          nullNestedField(bubbled);
          recordedGetterError = true;
          exeContext.signal?.throwIfAborted();
          continue;
        }
      } else {
        nested = executePlannedSyncObjectFields(
          exeContext,
          fieldPlan.objectType!,
          property,
          childPath,
          nestedSubExecutions,
        );
      }
      if (isPromise(nested)) {
        // Continue parent siblings while nested completes; join at boundary.
        // Parent has already moved on, so decline must classic-complete this
        // field in place (cannot return a parent-level thinObjectMiss).
        if (!Object.prototype.hasOwnProperty.call(results, responseName)) {
          results[responseName] = undefined;
        }
        observePendingFieldWork(
          nested.then(
            value => {
              try {
                if (isThinObjectPartial(value)) {
                  // finishThin may throw sync (e.g. NonNull remaining) —
                  // catch and route through the nested field boundary.
                  return Promise.resolve(
                    finishThinObjectPartial(
                      exeContext,
                      fieldPlan.objectType!,
                      property,
                      childPath,
                      nestedSubExecutions,
                      value,
                    ),
                  ).then(
                    nestedResult => {
                      results[responseName] = nestedResult;
                    },
                    (bubbled: unknown) => {
                      nullNestedField(bubbled);
                    },
                  );
                }
                if (value === undefined) {
                  return Promise.resolve(
                    executeObjectItemViaFields(
                      exeContext,
                      fieldPlan.objectType!,
                      property,
                      childPath,
                      nestedSubExecutions,
                    ),
                  ).then(
                    nestedResult => {
                      results[responseName] = nestedResult;
                    },
                    (bubbled: unknown) => {
                      nullNestedField(bubbled);
                    },
                  );
                }
                results[responseName] = value;
              } catch (bubbled) {
                nullNestedField(bubbled);
              }
            },
            (bubbled: unknown) => {
              nullNestedField(bubbled);
            },
          ),
        );
        recordedGetterError = true;
        continue;
      }
      const applied = applyNested(nested);
      if (applied !== undefined) {
        return applied;
      }
      continue;
    }
    // List / Abstract / LeafList — decline.
    return thinObjectMiss(results, recordedGetterError, pendingLeaves);
  }
  // Propagate recorded child errors to the parent as a partial (all keys
  // completed) so a later sibling miss keeps this object and only finishes
  // remaining parent fields.
  if (recordedGetterError || (pendingLeaves != null && pendingLeaves.size > 0)) {
    return thinObjectMiss(results, true, pendingLeaves);
  }
  return results;
}

function collectAndExecuteSubfields(
  exeContext: ExecutionContext,
  returnType: GraphQLObjectType,
  fieldNodes: Array<FieldNode>,
  path: Path,
  result: unknown,
  asyncPayloadRecord?: AsyncPayloadRecord,
): MaybePromise<Record<string, unknown>> {
  // Warm path: planned subfields for this fieldNodes + concrete type.
  // Variable @skip/@include: filter union subfield executions when predicates
  // are available; otherwise collect with real variables.
  // Incremental plans still store non-patch subfield maps — do not use them.
  const plan = exeContext.plan;
  const plannedSubfields =
    plan != null &&
    !plan.hasIncremental &&
    (!plan.collectionDependsOnVariables || plan.skipIncludePredicates)
      ? getPlannedSubfields(plan, fieldNodes, returnType)
      : undefined;
  if (plannedSubfields && exeContext.nulledPaths == null) {
    let plannedExecutions =
      plan != null ? getPlannedSubfieldExecutions(plan, fieldNodes, returnType) : undefined;
    // Variable-dependent plans without a bound execution list cannot safely
    // walk the union subfield map — fall through to classic collect.
    if (!(plan?.skipIncludePredicates && plannedExecutions == null)) {
      if (plannedExecutions != null && plan?.skipIncludePredicates) {
        plannedExecutions = filterPlannedExecutions(
          plannedExecutions,
          exeContext.variableValues as VariableValues,
        );
      }
      // Sync nested objects (skipIsTypeOf): thin default-property walk without
      // per-field executeField / resolveInfo (nested default-resolver bench).
      if (
        plannedExecutions != null &&
        asyncPayloadRecord == null &&
        plan != null &&
        !plan.hasIncremental
      ) {
        const executions = plannedExecutions;
        return handleMaybePromise(
          () => executePlannedSyncObjectFields(exeContext, returnType, result, path, executions),
          thin => {
            if (thin !== undefined && !isThinObjectPartial(thin)) {
              return thin;
            }
            if (isThinObjectPartial(thin)) {
              // Getter errors / pending leaves already recorded — finish only
              // remaining children (and settle carried serialize promises).
              return finishThinObjectPartial(
                exeContext,
                returnType,
                result,
                path,
                executions,
                thin,
              );
            }
            return executeFields(
              exeContext,
              returnType,
              result,
              path,
              plannedSubfields,
              asyncPayloadRecord,
              executions,
            );
          },
        );
      }
      return executeFields(
        exeContext,
        returnType,
        result,
        path,
        plannedSubfields,
        asyncPayloadRecord,
        plannedExecutions,
      );
    }
  }

  // Collect sub-fields to execute to complete this value.
  const { fields: subFieldNodes, patches: subPatches } = collectSubfieldsFromContext(
    exeContext,
    returnType,
    fieldNodes,
  );

  if (subPatches.length === 0 && exeContext.nulledPaths == null) {
    // Classic / planning-disabled: skip executeFields plan-null redirect.
    if (exeContext.plan == null) {
      return executeFieldsClassic(
        exeContext,
        returnType,
        result,
        path,
        subFieldNodes,
        asyncPayloadRecord,
      );
    }
    return executeFields(exeContext, returnType, result, path, subFieldNodes, asyncPayloadRecord);
  }

  ensureIncrementalCollectState(exeContext);

  const parentDeferUsage =
    asyncPayloadRecord?.type === 'defer' ? asyncPayloadRecord.deferUsage : undefined;
  const fieldDetailsList = exeContext.fieldDetailsByFieldNodes?.get(fieldNodes);
  const subfieldCache = (exeContext.incrementalSubfieldCache ??= new WeakMap());
  let collectedByType = subfieldCache.get(fieldNodes);
  if (collectedByType == null) {
    collectedByType = new WeakMap();
    subfieldCache.set(fieldNodes, collectedByType);
  }
  let collected = collectedByType.get(returnType);
  if (collected == null) {
    collected = collectIncrementalSubfields(
      exeContext.schema,
      exeContext.fragments,
      exeContext.variableValues,
      returnType,
      fieldNodes,
      parentDeferUsage,
      fieldDetailsList,
    );
    collectedByType.set(returnType, collected);
  }
  const { groupedFieldSet } = collected;
  const parentDeferUsages = new Set<DeferUsage>();
  const plannedUsages = exeContext.deferUsagesForFieldNodes?.get(fieldNodes);
  if (plannedUsages) {
    for (const usage of plannedUsages) {
      parentDeferUsages.add(usage);
    }
  } else if (parentDeferUsage) {
    parentDeferUsages.add(parentDeferUsage);
  } else if (asyncPayloadRecord?.type === 'stream') {
    if (fieldDetailsList) {
      for (const details of fieldDetailsList) {
        if (details.deferUsage) {
          parentDeferUsages.add(details.deferUsage);
        }
      }
    }
  }
  const { groupedFieldSet: initialFields, newGroupedFieldSets } = buildExecutionPlan(
    groupedFieldSet,
    parentDeferUsages,
  );

  const subFields = executeFields(
    exeContext,
    returnType,
    result,
    path,
    groupedFieldSetToFieldMap(initialFields, exeContext.fieldDetailsByFieldNodes),
    asyncPayloadRecord,
  );

  executeDeferredGroups(
    exeContext,
    returnType,
    result,
    path,
    newGroupedFieldSets,
    asyncPayloadRecord,
  );

  return subFields;
}

function executeStreamField(
  path: Path,
  itemPath: Path,
  item: MaybePromise<unknown>,
  exeContext: ExecutionContext,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  itemType: GraphQLOutputType,
  label: string | undefined,
  parentContext: AsyncPayloadRecord | undefined,
  streamGroup: StreamGroup | undefined,
): AsyncPayloadRecord {
  const asyncPayloadRecord = new StreamRecord({
    label,
    path: itemPath,
    parentContext,
    exeContext,
    streamGroup,
  });
  if (isAtOrUnderNulledPath(asyncPayloadRecord.path, exeContext.nulledPaths)) {
    cancelAsyncPayload(exeContext, asyncPayloadRecord);
    return asyncPayloadRecord;
  }
  let completedItem: MaybePromise<unknown>;
  try {
    try {
      if (isPromise(item)) {
        completedItem = item.then(resolved =>
          completeValue(
            exeContext,
            itemType,
            fieldNodes,
            info,
            itemPath,
            resolved,
            asyncPayloadRecord,
          ),
        );
      } else {
        completedItem = completeValue(
          exeContext,
          itemType,
          fieldNodes,
          info,
          itemPath,
          item,
          asyncPayloadRecord,
        );
      }

      if (isPromise(completedItem)) {
        // Note: we don't rely on a `catch` method, but we do expect "thenable"
        // to take a second callback for the error case.
        completedItem = completedItem.then(undefined, rawError => {
          rawError = coerceError(rawError);
          const error = locatedError(
            rawError,
            fieldNodes,
            pathToArray(itemPath),
            exeContext.schemaCoordinateInErrors && info,
          );
          const handledError = handleFieldError(
            error,
            itemType,
            asyncPayloadRecord.errors,
            exeContext.errorPropagation,
          );
          filterSubsequentPayloads(exeContext, itemPath, asyncPayloadRecord);
          return handledError;
        });
      }
    } catch (rawError) {
      const coercedError = coerceError(rawError);
      const error = locatedError(
        coercedError,
        fieldNodes,
        pathToArray(itemPath),
        exeContext.schemaCoordinateInErrors && info,
      );
      completedItem = handleFieldError(
        error,
        itemType,
        asyncPayloadRecord.errors,
        exeContext.errorPropagation,
      );
      filterSubsequentPayloads(exeContext, itemPath, asyncPayloadRecord);
    }
  } catch (error) {
    asyncPayloadRecord.errors.push(error as GraphQLError);
    filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
    asyncPayloadRecord.addItems(null);
    return asyncPayloadRecord;
  }

  let completedItems: MaybePromise<Array<unknown> | null>;
  if (isPromise(completedItem)) {
    completedItems = completedItem.then(
      value => [value],
      error => {
        asyncPayloadRecord.errors.push(error);
        filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
        return null;
      },
    );
  } else {
    completedItems = [completedItem];
  }

  asyncPayloadRecord.addItems(completedItems);
  return asyncPayloadRecord;
}

async function executeStreamIteratorItem(
  iterator: AsyncIterator<unknown>,
  exeContext: ExecutionContext,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  itemType: GraphQLOutputType,
  asyncPayloadRecord: StreamRecord,
  itemPath: Path,
): Promise<IteratorResult<unknown>> {
  let item;
  try {
    const { value, done } = await iterator.next();
    if (done) {
      asyncPayloadRecord.setIsCompletedIterator();
      return { done, value: undefined };
    }
    item = value;
  } catch (rawError) {
    const coercedError = coerceError(rawError);
    const error = locatedError(
      coercedError,
      fieldNodes,
      pathToArray(itemPath),
      exeContext.schemaCoordinateInErrors && info,
    );
    const value = handleFieldError(
      error,
      itemType,
      asyncPayloadRecord.errors,
      exeContext.errorPropagation,
    );
    // Propagation would close the iterator in executeStreamIterator; keep doing so for
    // non-null items when the directive stops propagation.
    if (isNonNullType(itemType) && iterator.return) {
      iterator.return().catch(() => {
        // ignore errors
      });
    }
    // Mark the group complete without isCompletedIterator, so the error item
    // is still published. Don't continue if iterator throws.
    if (asyncPayloadRecord.streamGroup) {
      asyncPayloadRecord.streamGroup.iteratorCompleted = true;
    }
    return { done: true, value };
  }
  let completedItem;
  try {
    completedItem = completeValue(
      exeContext,
      itemType,
      fieldNodes,
      info,
      itemPath,
      item,
      asyncPayloadRecord,
    );

    if (isPromise(completedItem)) {
      completedItem = completedItem.then(undefined, rawError => {
        const error = locatedError(
          rawError,
          fieldNodes,
          pathToArray(itemPath),
          exeContext.schemaCoordinateInErrors && info,
        );
        const handledError = handleFieldError(
          error,
          itemType,
          asyncPayloadRecord.errors,
          exeContext.errorPropagation,
        );
        filterSubsequentPayloads(exeContext, itemPath, asyncPayloadRecord);
        return handledError;
      });
    }
    return { done: false, value: completedItem };
  } catch (rawError) {
    const error = locatedError(
      rawError,
      fieldNodes,
      pathToArray(itemPath),
      exeContext.schemaCoordinateInErrors && info,
    );
    const value = handleFieldError(
      error,
      itemType,
      asyncPayloadRecord.errors,
      exeContext.errorPropagation,
    );
    filterSubsequentPayloads(exeContext, itemPath, asyncPayloadRecord);
    return { done: false, value };
  }
}

async function executeStreamIterator(
  initialIndex: number,
  iterator: AsyncIterator<unknown>,
  exeContext: ExecutionContext,
  fieldNodes: Array<FieldNode>,
  info: GraphQLResolveInfo,
  itemType: GraphQLOutputType,
  path: Path,
  label: string | undefined,
  parentContext: AsyncPayloadRecord | undefined,
  streamGroup: StreamGroup | undefined,
): Promise<void> {
  let index = initialIndex;
  let previousAsyncPayloadRecord = parentContext ?? undefined;
  while (true) {
    const itemPath = addPath(path, index, undefined);
    const asyncPayloadRecord = new StreamRecord({
      label,
      path: itemPath,
      parentContext: previousAsyncPayloadRecord,
      iterator,
      exeContext,
      streamGroup,
    });
    if (isAtOrUnderNulledPath(asyncPayloadRecord.path, exeContext.nulledPaths)) {
      cancelAsyncPayload(exeContext, asyncPayloadRecord);
      if (iterator.return) {
        iterator.return().catch(() => {
          // ignore errors
        });
      }
      break;
    }

    let iteration;
    try {
      iteration = await executeStreamIteratorItem(
        iterator,
        exeContext,
        fieldNodes,
        info,
        itemType,
        asyncPayloadRecord,
        itemPath,
      );
    } catch (error) {
      asyncPayloadRecord.errors.push(error as GraphQLError);
      if (streamGroup) {
        streamGroup.iteratorCompleted = true;
      }
      filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
      asyncPayloadRecord.addItems(null);
      // entire stream has errored and bubbled upwards
      if (iterator?.return) {
        iterator.return().catch(() => {
          // ignore errors
        });
      }
      return;
    }

    const { done, value: completedItem } = iteration;

    let completedItems: MaybePromise<Array<unknown> | null>;
    if (isPromise(completedItem)) {
      completedItems = completedItem.then(
        value => [value],
        error => {
          asyncPayloadRecord.errors.push(error);
          filterSubsequentPayloads(exeContext, path, asyncPayloadRecord);
          return null;
        },
      );
    } else {
      completedItems = [completedItem];
    }

    asyncPayloadRecord.addItems(completedItems);

    if (done) {
      break;
    }
    previousAsyncPayloadRecord = asyncPayloadRecord;
    index++;
  }
}

/** True when `possibleAncestor` appears in `record`'s parentContext chain. */
function isAsyncPayloadAncestor(
  possibleAncestor: AsyncPayloadRecord,
  record: AsyncPayloadRecord,
): boolean {
  let current: AsyncPayloadRecord | undefined = record.parentContext;
  while (current) {
    if (current === possibleAncestor) {
      return true;
    }
    current = current.parentContext;
  }
  return false;
}

function filterSubsequentPayloads(
  exeContext: ExecutionContext,
  nullPath: Path | undefined,
  currentAsyncRecord: AsyncPayloadRecord | undefined,
): void {
  const nullPathArray = pathToArray(nullPath);
  const hasSubsequentPayloads = exeContext.subsequentPayloads.size > 0;
  // Record nulled paths only when incremental delivery is active. Allocating
  // `nulledPaths` on plain executions would force later object completions off
  // the direct subfield path. When subsequent payloads already exist (including
  // stream-only operations without @defer collect state), record the path so
  // later @stream indexes under it are skipped.
  if (exeContext.nulledPaths) {
    exeContext.nulledPaths.push(nullPathArray);
  } else if (hasSubsequentPayloads) {
    exeContext.nulledPaths = [nullPathArray];
  } else {
    return;
  }
  if (!hasSubsequentPayloads) {
    return;
  }
  exeContext.subsequentPayloads.forEach(asyncRecord => {
    if (asyncRecord === currentAsyncRecord || asyncRecord.cancelled) {
      // don't remove payload from where error originates
      return;
    }
    // Keep earlier @stream items that are ancestors of the failed record so
    // already-completed siblings (e.g. index 0) are still published.
    if (currentAsyncRecord && isAsyncPayloadAncestor(asyncRecord, currentAsyncRecord)) {
      return;
    }
    if (!pathStartsWith(asyncRecord.path, nullPathArray)) {
      // ancestor or a different branch: ancestor patches are pruned at yield
      return;
    }
    cancelAsyncPayload(exeContext, asyncRecord);
  });
}

/**
 * This method looks up the field on the given type definition.
 * It has special casing for the three introspection fields,
 * schema, __type and __typename. __typename is special because
 * it can always be queried as a field, even in situations where no
 * other fields are allowed, like on a Union. schema and __type
 * could get automatically added to the query type, but that would
 * require mutating type definitions, which would cause issues.
 *
 * @internal
 */
export function getFieldDef(
  schema: GraphQLSchema,
  parentType: GraphQLObjectType,
  fieldNode: FieldNode,
): Maybe<GraphQLField<unknown, unknown>> {
  const fieldName = fieldNode.name.value;

  if (fieldName === SchemaMetaFieldDef.name && schema.getQueryType() === parentType) {
    return SchemaMetaFieldDef;
  } else if (fieldName === TypeMetaFieldDef.name && schema.getQueryType() === parentType) {
    return TypeMetaFieldDef;
  } else if (fieldName === TypeNameMetaFieldDef.name) {
    return TypeNameMetaFieldDef;
  }
  return parentType.getFields()[fieldName];
}

export function isIncrementalResult<TData>(
  result: SingularExecutionResult<TData> | IncrementalExecutionResults<TData>,
): result is IncrementalExecutionResults<TData> {
  return 'incremental' in result;
}
