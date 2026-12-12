import { isSome } from './helpers.js';
import { isDangerousObjectKey } from './jsutils.js';

type BoxedTupleTypes<T extends any[]> = { [P in keyof T]: [T[P]] }[Exclude<keyof T, keyof any[]>];
type UnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (k: infer I) => void
  ? I
  : never;
type UnboxIntersection<T> = T extends { 0: infer U } ? U : never;

export interface MergeDeepRespectSymbols {
  enumerable?: boolean;
  nonEnumerable?: boolean;
}

export interface MergeDeepOptions {
  respectPrototype?: boolean;
  respectArrays?: boolean;
  respectArrayLength?: boolean;
  /**
   * How to handle own symbol keys while merging multiple sources.
   * Omitted / empty: drop symbols when merging two or more sources (historical default).
   * A single-source call is still an identity return (same object reference), including
   * any symbol keys, matching the previous `mergeDeep([x])` behavior.
   * - `enumerable`: merge enumerable symbols like string keys
   * - `nonEnumerable`: copy non-enumerable symbols via property descriptors
   */
  respectSymbols?: MergeDeepRespectSymbols;
}

type NormalizedMergeDeepOptions = {
  respectPrototype: boolean;
  respectArrays: boolean;
  respectArrayLength: boolean;
  respectSymbols: {
    enumerable: boolean;
    nonEnumerable: boolean;
  };
};

function isMergeDeepOptions(value: unknown): value is MergeDeepOptions {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeRespectSymbols(
  respectSymbols: MergeDeepRespectSymbols | undefined,
): NormalizedMergeDeepOptions['respectSymbols'] {
  return {
    enumerable: respectSymbols?.enumerable ?? false,
    nonEnumerable: respectSymbols?.nonEnumerable ?? false,
  };
}

function normalizeMergeDeepOptions(
  respectPrototypeOrOptions?: boolean | MergeDeepOptions,
  respectArrays = false,
  respectArrayLength = false,
  respectNonEnumerableSymbols = false,
): NormalizedMergeDeepOptions {
  if (isMergeDeepOptions(respectPrototypeOrOptions)) {
    return {
      respectPrototype: respectPrototypeOrOptions.respectPrototype ?? false,
      respectArrays: respectPrototypeOrOptions.respectArrays ?? false,
      respectArrayLength: respectPrototypeOrOptions.respectArrayLength ?? false,
      respectSymbols: normalizeRespectSymbols(respectPrototypeOrOptions.respectSymbols),
    };
  }

  return {
    respectPrototype: respectPrototypeOrOptions ?? false,
    respectArrays,
    respectArrayLength,
    // Legacy 5th positional arg maps to non-enumerable-only symbol handling.
    respectSymbols: {
      enumerable: false,
      nonEnumerable: respectNonEnumerableSymbols,
    },
  };
}

export function mergeDeep<S extends any[]>(
  sources: S,
  options?: MergeDeepOptions,
): UnboxIntersection<UnionToIntersection<BoxedTupleTypes<S>>> & any;
/**
 * @deprecated Prefer the `MergeDeepOptions` object form:
 * `mergeDeep(sources, { respectPrototype, respectArrays, respectArrayLength, respectSymbols })`.
 */
export function mergeDeep<S extends any[]>(
  sources: S,
  respectPrototype?: boolean,
  respectArrays?: boolean,
  respectArrayLength?: boolean,
  respectNonEnumerableSymbols?: boolean,
): UnboxIntersection<UnionToIntersection<BoxedTupleTypes<S>>> & any;
export function mergeDeep<S extends any[]>(
  sources: S,
  respectPrototypeOrOptions: boolean | MergeDeepOptions = false,
  respectArrays = false,
  respectArrayLength = false,
  respectNonEnumerableSymbols = false,
): UnboxIntersection<UnionToIntersection<BoxedTupleTypes<S>>> & any {
  const options = normalizeMergeDeepOptions(
    respectPrototypeOrOptions,
    respectArrays,
    respectArrayLength,
    respectNonEnumerableSymbols,
  );
  return mergeDeepWithOptions(sources, options);
}

function mergeArraySources(
  arraySources: any[][],
  expectedLength: number,
  areArraysInTheSameLength: boolean,
  options: NormalizedMergeDeepOptions,
): any[] {
  if (options.respectArrayLength && areArraysInTheSameLength) {
    const result = new Array(expectedLength);
    const sourceCount = arraySources.length;
    for (let index = 0; index < expectedLength; index++) {
      const items = new Array(sourceCount);
      for (let j = 0; j < sourceCount; j++) {
        items[j] = arraySources[j][index];
      }
      result[index] = mergeDeepWithOptions(items, options);
    }
    return result;
  }
  return arraySources.flat(1);
}

function mergeDeepWithOptions<S extends any[]>(
  sources: S,
  options: NormalizedMergeDeepOptions,
): UnboxIntersection<UnionToIntersection<BoxedTupleTypes<S>>> & any {
  const { respectPrototype, respectSymbols } = options;
  const respectEnumerableSymbols = respectSymbols.enumerable;
  const respectNonEnumerableSymbols = respectSymbols.nonEnumerable;

  const sourcesLength = sources.length;
  if (sourcesLength === 0) {
    return;
  }
  // Single-source is an identity return (historical behavior). Symbol policy below only
  // applies when merging two or more sources; stripping here would require cloning.
  if (sourcesLength === 1) {
    return sources[0];
  }
  const firstSource = sources[0];
  if (firstSource === undefined || Array.isArray(firstSource)) {
    let allArrays = true;
    let hasUndefined = firstSource === undefined;
    let arrayCount = hasUndefined ? 0 : 1;
    let firstArray: any[] | undefined = hasUndefined ? undefined : firstSource;
    let expectedLength = hasUndefined ? -1 : firstSource.length;
    let areArraysInTheSameLength = true;
    for (let i = 1; i < sourcesLength; i++) {
      const source = sources[i];
      // `undefined` sources are skipped when merging, so they must not change the strategy
      if (source === undefined) {
        hasUndefined = true;
        continue;
      }
      if (!Array.isArray(source)) {
        allArrays = false;
        break;
      }
      if (arrayCount === 0) {
        firstArray = source;
        expectedLength = source.length;
      } else if (expectedLength !== source.length) {
        areArraysInTheSameLength = false;
      }
      arrayCount++;
    }

    if (allArrays && arrayCount > 0) {
      if (arrayCount === 1) {
        return firstArray;
      }
      const arraySources = hasUndefined ? sources.filter(source => source !== undefined) : sources;
      return mergeArraySources(arraySources, expectedLength, areArraysInTheSameLength, options);
    }
  }

  let output: any;
  let outputIsObject = false;
  for (let i = 0; i < sourcesLength; i++) {
    const source = sources[i];
    if (source === undefined) {
      continue;
    }
    if (isObject(source)) {
      // A later object replaces any non-object output (null, scalar, array, or function)
      // instead of mutating it or writing onto a shared built-in prototype.
      if (!outputIsObject) {
        output = {};
        outputIsObject = true;
        if (respectPrototype) {
          Object.setPrototypeOf(output, Object.create(Object.getPrototypeOf(source)));
        }
      }
      if (respectPrototype) {
        const outputPrototype = Object.getPrototypeOf(output);
        const sourcePrototype = Object.getPrototypeOf(source);
        if (sourcePrototype) {
          for (const key of Object.getOwnPropertyNames(sourcePrototype)) {
            const descriptor = Object.getOwnPropertyDescriptor(sourcePrototype, key);
            if (isSome(descriptor)) {
              Object.defineProperty(outputPrototype, key, descriptor);
            }
          }
        }
      }

      for (const key in source) {
        // never let a source key reach the prototype chain
        if (isDangerousObjectKey(key)) {
          continue;
        }
        // An own key present with value `undefined` is an explicit override and must win,
        // distinct from the key being altogether absent from `source`. Assigning directly
        // (rather than recursing through mergeDeep) avoids the top-level `source === undefined`
        // skip above, which would otherwise silently discard this override and keep the prior
        // value.
        if (Object.prototype.hasOwnProperty.call(output, key) && source[key] !== undefined) {
          output[key] = mergeDeepWithOptions([output[key], source[key]], options);
        } else {
          output[key] = source[key];
        }
      }
      if (output != null && (respectEnumerableSymbols || respectNonEnumerableSymbols)) {
        for (const sym of Object.getOwnPropertySymbols(source)) {
          const descriptor = Object.getOwnPropertyDescriptor(source, sym)!;
          if (!descriptor.enumerable) {
            if (respectNonEnumerableSymbols) {
              // Keep intermediate non-enumerable symbols replaceable so later sources can
              // still win. Exact source descriptors (non-writable / non-configurable) would
              // otherwise freeze the first value for the rest of the merge.
              if (Object.prototype.hasOwnProperty.call(output, sym)) {
                const existing = Object.getOwnPropertyDescriptor(output, sym)!;
                if (existing.configurable) {
                  Object.defineProperty(output, sym, {
                    value: source[sym],
                    writable: true,
                    enumerable: false,
                    configurable: true,
                  });
                } else if (existing.writable || existing.set) {
                  output[sym] = source[sym];
                }
              } else {
                Object.defineProperty(output, sym, {
                  value: source[sym],
                  writable: true,
                  enumerable: false,
                  configurable: true,
                });
              }
            }
            continue;
          }
          if (!respectEnumerableSymbols) {
            continue;
          }
          const hasOwnSymbol = Object.prototype.hasOwnProperty.call(output, sym);
          if (hasOwnSymbol && source[sym] !== undefined) {
            const existing = Object.getOwnPropertyDescriptor(output, sym)!;
            const mergedValue = mergeDeepWithOptions([output[sym], source[sym]], options);
            if (existing.writable || existing.set) {
              output[sym] = mergedValue;
            } else if (existing.configurable) {
              Object.defineProperty(output, sym, {
                value: mergedValue,
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
            // Non-configurable read-only properties cannot be updated; keep the prior value.
          } else if (!hasOwnSymbol) {
            output[sym] = source[sym];
          } else {
            // Explicit undefined override, matching string-key behavior.
            const existing = Object.getOwnPropertyDescriptor(output, sym)!;
            if (existing.writable || existing.set) {
              output[sym] = source[sym];
            } else if (existing.configurable) {
              Object.defineProperty(output, sym, {
                value: source[sym],
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
          }
        }
      }
    } else if (Array.isArray(source)) {
      const runExpectedLength = source.length;
      let runSameLength = true;
      let run: any[][] | undefined;
      while (i + 1 < sourcesLength) {
        const next = sources[i + 1];
        if (next === undefined) {
          i++;
          continue;
        }
        if (!Array.isArray(next)) {
          break;
        }
        if (!run) {
          run = [source];
        }
        run.push(next);
        if (next.length !== runExpectedLength) {
          runSameLength = false;
        }
        i++;
      }
      output = run ? mergeArraySources(run, runExpectedLength, runSameLength, options) : source;
      outputIsObject = false;
    } else {
      output = source;
      outputIsObject = false;
    }
  }
  return output;
}

function isObject(item: any): boolean {
  return item && typeof item === 'object' && !Array.isArray(item);
}
