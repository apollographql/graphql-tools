/**
 * mergeDeep microbenchmarks covering object merging, large arrays, and mixed sources.
 * Requires a prior `npm run build`. Run with: npm run test:bench
 */
import { test } from 'vitest';
import { mergeDeep as mergeDeepImported } from '@graphql-tools/utils';

function writeOpts(name: string): { writeResult: string } | Record<string, never> {
  return process.env['BENCH_WRITE'] ? { writeResult: `./benchmarks/results/${name}.json` } : {};
}

// Local binding avoids any remaining export-getter overhead on the hot path.
const mergeDeep = mergeDeepImported;

const objA = { a: 1, b: 'hello', c: true, d: 42, e: 'world' };
const objB = { b: 'updated', d: 99, f: false, g: 'extra' };

const manyObjects = Array.from({ length: 16 }, (_, i) => ({
  [`k${i}`]: i,
  shared: i,
  nested: { [`n${i}`]: i, flag: i % 2 === 0 },
}));

function makeNestedObject(seed: number, depth: number): Record<string, any> {
  if (depth === 0) {
    return { v1: seed, v2: `s-${seed}`, v3: seed % 2 === 0 };
  }
  return {
    left: makeNestedObject(seed + 1, depth - 1),
    right: makeNestedObject(seed + 2, depth - 1),
    common: { id: seed, label: `d-${depth}-${seed}` },
  };
}

const nestedA = makeNestedObject(1, 4);
const nestedB = makeNestedObject(100, 4);

class ProtoA {
  valA = 1;
  methodA() {
    return this.valA;
  }
}

class ProtoB {
  valB = 2;
  methodB() {
    return this.valB;
  }
}

const protoA = { a: new ProtoA(), shared: { x: 1, y: 2 } };
const protoB = { a: new ProtoB(), shared: { y: 3, z: 4 } };

const largeNumsA = Array.from({ length: 500 }, (_, i) => i);
const largeNumsB = Array.from({ length: 500 }, (_, i) => i + 500);
const largeNumsShort = Array.from({ length: 300 }, (_, i) => i + 1000);

const largeObjsA = Array.from({ length: 500 }, (_, i) => ({ id: i, a: i }));
const largeObjsB = Array.from({ length: 500 }, (_, i) => ({ id: i, b: i * 2 }));

const manyArrays = Array.from({ length: 16 }, (_, i) =>
  Array.from({ length: 10 + i }, (__, j) => i * 100 + j),
);

const smallArr1 = [1, 2, 3];
const smallArr2 = [4, 5, 6, 7, 8];
const smallArr3 = [9, 10, 11, 12, 13, 14, 15, 16];

const respectArrayLengthOpts = { respectArrayLength: true } as const;
const respectPrototypeOpts = { respectPrototype: true } as const;

test('utils mergeDeep benchmarks', async ({ bench }) => {
  await bench('2 shallow objects', { ...writeOpts('utils-mergeDeep-2-objects') }, () =>
    mergeDeep([objA, objB]),
  ).run();

  await bench('16 objects (many sources)', { ...writeOpts('utils-mergeDeep-many-objects') }, () =>
    mergeDeep(manyObjects),
  ).run();

  await bench(
    '2 nested objects (depth 4)',
    { ...writeOpts('utils-mergeDeep-nested-objects') },
    () => mergeDeep([nestedA, nestedB]),
  ).run();

  await bench(
    '2 nested objects (respectPrototype)',
    { ...writeOpts('utils-mergeDeep-nested-prototype') },
    () => mergeDeep([protoA, protoB], respectPrototypeOpts),
  ).run();

  await bench(
    '2 large arrays (500, equal length, concat)',
    { ...writeOpts('utils-mergeDeep-large-arrays-equal') },
    () => mergeDeep([largeNumsA, largeNumsB]),
  ).run();

  await bench(
    '2 large object arrays (500, respectArrayLength)',
    { ...writeOpts('utils-mergeDeep-large-arrays-equal-respect-length') },
    () => mergeDeep([largeObjsA, largeObjsB], respectArrayLengthOpts),
  ).run();

  await bench(
    '2 large arrays (500 vs 300, respectArrayLength)',
    { ...writeOpts('utils-mergeDeep-large-arrays-different') },
    () => mergeDeep([largeNumsA, largeNumsShort], respectArrayLengthOpts),
  ).run();

  await bench(
    '16 arrays (different lengths)',
    { ...writeOpts('utils-mergeDeep-many-arrays') },
    () => mergeDeep(manyArrays),
  ).run();

  await bench(
    'mixed: 3 diff-length arrays + undefined (respectArrayLength)',
    { ...writeOpts('utils-mergeDeep-mixed-arrays-undefined') },
    () => mergeDeep([smallArr1, smallArr2, smallArr3, undefined], respectArrayLengthOpts),
  ).run();

  await bench(
    'mixed: 3 diff-length arrays + scalar',
    { ...writeOpts('utils-mergeDeep-mixed-arrays-scalar') },
    () => mergeDeep([smallArr1, smallArr2, smallArr3, 'last']),
  ).run();

  await bench(
    'mixed: object + 2 arrays + object',
    { ...writeOpts('utils-mergeDeep-mixed-obj-arrays-obj') },
    () => mergeDeep([objA, smallArr1, smallArr2, objB]),
  ).run();
});
