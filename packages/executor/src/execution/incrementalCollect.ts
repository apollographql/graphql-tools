import {
  FieldNode,
  FragmentDefinitionNode,
  FragmentSpreadNode,
  GraphQLObjectType,
  GraphQLSchema,
  InlineFragmentNode,
  Kind,
  SelectionSetNode,
} from 'graphql';
import {
  doesFragmentConditionMatch,
  getDirectiveValues,
  getFieldEntryKey,
  GraphQLDeferDirective,
  shouldIncludeNode,
  type VariableValues,
} from '@graphql-tools/utils';
import { getBySet } from './getBySet.js';
import { isSameSet } from './isSameSet.js';

/**
 * graphql-js 17 DeferUsage: a @defer selection and its parent chain.
 * Overlapping fields keep one FieldDetails without deferUsage so they execute
 * in the parent group instead of again in the deferred patch.
 */
export interface DeferUsage {
  label: string | undefined;
  parentDeferUsage: DeferUsage | undefined;
}

export interface FieldDetails {
  node: FieldNode;
  deferUsage?: DeferUsage;
}

export type FieldDetailsList = ReadonlyArray<FieldDetails>;
export type GroupedFieldSet = ReadonlyMap<string, FieldDetailsList>;
export type DeferUsageSet = ReadonlySet<DeferUsage>;

export interface ExecutionPlan {
  groupedFieldSet: GroupedFieldSet;
  newGroupedFieldSets: Map<DeferUsageSet, GroupedFieldSet>;
}

class FieldDetailsMap extends Map<string, Array<FieldDetails>> {
  add(key: string, item: FieldDetails): void {
    const group = this.get(key);
    if (group === undefined) {
      this.set(key, [item]);
    } else {
      group.push(item);
    }
  }
}

interface CollectFieldsContext<TVariables = any> {
  schema: GraphQLSchema;
  fragments: Record<string, FragmentDefinitionNode>;
  variableValues: VariableValues<TVariables>;
  runtimeType: GraphQLObjectType;
  visitedFragmentNames: Map<string, boolean>;
}

export function collectIncrementalFields<TVariables = any>(
  schema: GraphQLSchema,
  fragments: Record<string, FragmentDefinitionNode>,
  variableValues: VariableValues<TVariables>,
  runtimeType: GraphQLObjectType,
  selectionSet: SelectionSetNode,
  parentDeferUsage?: DeferUsage,
): {
  groupedFieldSet: GroupedFieldSet;
  newDeferUsages: ReadonlyArray<DeferUsage>;
} {
  const groupedFieldSet = new FieldDetailsMap();
  const newDeferUsages: Array<DeferUsage> = [];
  const context: CollectFieldsContext = {
    schema,
    fragments,
    variableValues,
    runtimeType,
    visitedFragmentNames: new Map(),
  };
  collectFieldsImpl(context, selectionSet, groupedFieldSet, newDeferUsages, parentDeferUsage);
  return { groupedFieldSet, newDeferUsages };
}

export function collectIncrementalSubfields<TVariables = any>(
  schema: GraphQLSchema,
  fragments: Record<string, FragmentDefinitionNode>,
  variableValues: VariableValues<TVariables>,
  returnType: GraphQLObjectType,
  fieldNodes: ReadonlyArray<FieldNode>,
  parentDeferUsage?: DeferUsage,
  fieldDetailsList?: FieldDetailsList,
): {
  groupedFieldSet: GroupedFieldSet;
  newDeferUsages: ReadonlyArray<DeferUsage>;
} {
  const groupedFieldSet = new FieldDetailsMap();
  const newDeferUsages: Array<DeferUsage> = [];
  const context: CollectFieldsContext = {
    schema,
    fragments,
    variableValues,
    runtimeType: returnType,
    visitedFragmentNames: new Map(),
  };
  const count = fieldNodes.length;
  for (let i = 0; i < count; i++) {
    const node = fieldNodes[i];
    if (node.selectionSet) {
      // Prefer this occurrence's collected FieldDetails. Repeated list items
      // share the same AST FieldNode, so a FieldNode-keyed map is overwritten
      // across items and nested async fields complete under the wrong usage.
      const deferUsage = fieldDetailsList ? fieldDetailsList[i]?.deferUsage : parentDeferUsage;
      collectFieldsImpl(context, node.selectionSet, groupedFieldSet, newDeferUsages, deferUsage);
    }
  }
  return { groupedFieldSet, newDeferUsages };
}

function collectFieldsImpl<TVariables = any>(
  context: CollectFieldsContext<TVariables>,
  selectionSet: SelectionSetNode,
  groupedFieldSet: FieldDetailsMap,
  newDeferUsages: Array<DeferUsage>,
  deferUsage?: DeferUsage,
): void {
  const { schema, fragments, variableValues, runtimeType, visitedFragmentNames } = context;

  for (const selection of selectionSet.selections) {
    switch (selection.kind) {
      case Kind.FIELD: {
        if (!shouldIncludeNode(variableValues, selection)) {
          continue;
        }
        groupedFieldSet.add(getFieldEntryKey(selection), {
          node: selection,
          deferUsage,
        });
        break;
      }
      case Kind.INLINE_FRAGMENT: {
        if (
          !shouldIncludeNode(variableValues, selection) ||
          !doesFragmentConditionMatch(schema, selection, runtimeType)
        ) {
          continue;
        }
        const newDeferUsage = getDeferUsage(variableValues, selection, deferUsage);
        if (!newDeferUsage) {
          collectFieldsImpl(
            context,
            selection.selectionSet,
            groupedFieldSet,
            newDeferUsages,
            deferUsage,
          );
        } else {
          newDeferUsages.push(newDeferUsage);
          collectFieldsImpl(
            context,
            selection.selectionSet,
            groupedFieldSet,
            newDeferUsages,
            newDeferUsage,
          );
        }
        break;
      }
      case Kind.FRAGMENT_SPREAD: {
        const fragName = selection.name.value;
        if (!shouldIncludeNode(variableValues, selection)) {
          continue;
        }
        const fragment = fragments[fragName];
        if (!fragment || !doesFragmentConditionMatch(schema, fragment, runtimeType)) {
          continue;
        }
        const newDeferUsage = getDeferUsage(variableValues, selection, deferUsage);
        const visitedAsDeferred = visitedFragmentNames.get(fragName);
        let maybeNewDeferUsage: DeferUsage | undefined;
        if (!newDeferUsage) {
          if (visitedAsDeferred === false) {
            continue;
          }
          visitedFragmentNames.set(fragName, false);
          maybeNewDeferUsage = deferUsage;
        } else {
          if (visitedAsDeferred !== undefined) {
            continue;
          }
          visitedFragmentNames.set(fragName, true);
          newDeferUsages.push(newDeferUsage);
          maybeNewDeferUsage = newDeferUsage;
        }
        collectFieldsImpl(
          context,
          fragment.selectionSet,
          groupedFieldSet,
          newDeferUsages,
          maybeNewDeferUsage,
        );
        break;
      }
    }
  }
}

function getDeferUsage<TVariables = any>(
  variableValues: VariableValues<TVariables>,
  node: FragmentSpreadNode | InlineFragmentNode,
  parentDeferUsage: DeferUsage | undefined,
): DeferUsage | undefined {
  const defer = getDirectiveValues(GraphQLDeferDirective, node, variableValues);
  if (!defer || defer['if'] === false) {
    return;
  }
  return {
    label: typeof defer['label'] === 'string' ? defer['label'] : undefined,
    parentDeferUsage,
  };
}

export function buildExecutionPlan(
  originalGroupedFieldSet: GroupedFieldSet,
  parentDeferUsages: DeferUsageSet = new Set<DeferUsage>(),
): ExecutionPlan {
  const groupedFieldSet = new Map<string, FieldDetailsList>();
  const newGroupedFieldSets = new Map<DeferUsageSet, Map<string, FieldDetailsList>>();
  for (const [responseKey, fieldDetailsList] of originalGroupedFieldSet) {
    const filteredDeferUsageSet = getFilteredDeferUsageSet(fieldDetailsList);
    if (isSameSet(filteredDeferUsageSet, parentDeferUsages)) {
      groupedFieldSet.set(responseKey, fieldDetailsList);
      continue;
    }
    let newGroupedFieldSet = getBySet(newGroupedFieldSets, filteredDeferUsageSet);
    if (newGroupedFieldSet === undefined) {
      newGroupedFieldSet = new Map();
      newGroupedFieldSets.set(filteredDeferUsageSet, newGroupedFieldSet);
    }
    newGroupedFieldSet.set(responseKey, fieldDetailsList);
  }
  return { groupedFieldSet, newGroupedFieldSets };
}

function getFilteredDeferUsageSet(fieldDetailsList: FieldDetailsList): ReadonlySet<DeferUsage> {
  const filteredDeferUsageSet = new Set<DeferUsage>();
  for (const fieldDetails of fieldDetailsList) {
    const deferUsage = fieldDetails.deferUsage;
    if (deferUsage === undefined) {
      filteredDeferUsageSet.clear();
      return filteredDeferUsageSet;
    }
    filteredDeferUsageSet.add(deferUsage);
  }
  for (const deferUsage of filteredDeferUsageSet) {
    let parentDeferUsage: DeferUsage | undefined = deferUsage.parentDeferUsage;
    while (parentDeferUsage !== undefined) {
      if (filteredDeferUsageSet.has(parentDeferUsage)) {
        filteredDeferUsageSet.delete(deferUsage);
        break;
      }
      parentDeferUsage = parentDeferUsage.parentDeferUsage;
    }
  }
  return filteredDeferUsageSet;
}

export function groupedFieldSetToFieldMap(
  groupedFieldSet: GroupedFieldSet,
  fieldDetailsByFieldNodes?: WeakMap<ReadonlyArray<FieldNode>, FieldDetailsList>,
): Map<string, Array<FieldNode>> {
  const fields = new Map<string, Array<FieldNode>>();
  for (const [responseKey, fieldDetailsList] of groupedFieldSet) {
    const fieldNodes = fieldDetailsList.map(details => details.node);
    // Key by the per-occurrence fieldNodes array, not the shared AST node.
    fieldDetailsByFieldNodes?.set(fieldNodes, fieldDetailsList);
    fields.set(responseKey, fieldNodes);
  }
  return fields;
}

export function rootDeferUsage(deferUsageSet: DeferUsageSet): DeferUsage | undefined {
  for (const usage of deferUsageSet) {
    if (usage.parentDeferUsage == null || !deferUsageSet.has(usage.parentDeferUsage)) {
      return usage;
    }
  }
  return undefined;
}

export function labelForDeferUsageSet(deferUsageSet: DeferUsageSet): string | undefined {
  return rootDeferUsage(deferUsageSet)?.label;
}
