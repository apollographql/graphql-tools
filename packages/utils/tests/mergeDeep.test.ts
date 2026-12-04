import { mergeDeep } from '@graphql-tools/utils';

describe('mergeDeep', () => {
  test('merges deeply', () => {
    const x = { a: { one: 1 } };
    const y = { a: { two: 2 } };
    expect(mergeDeep([x, y])).toEqual({ a: { one: 1, two: 2 } });
  });

  test('strips property symbols by default', () => {
    const x: any = {};
    const symbol = Symbol('symbol');
    x[symbol] = 'value';
    const y = { a: 2 };

    const merged = mergeDeep([x, y]);
    expect(merged).toStrictEqual({ a: 2 });
    expect(Object.getOwnPropertySymbols(merged)).toEqual([]);
  });

  test('returns a single source by identity, including its symbol keys', () => {
    const symbol = Symbol('symbol');
    const x: any = { a: 1, [symbol]: 'value' };

    const merged = mergeDeep([x]);
    expect(merged).toBe(x);
    expect(merged[symbol]).toEqual('value');
  });

  test('preserves enumerable property symbols when respectSymbols.enumerable is set', () => {
    const x: any = {};
    const symbol = Symbol('symbol');
    x[symbol] = 'value';
    const y = { a: 2 };

    const merged = mergeDeep([x, y], { respectSymbols: { enumerable: true } });
    expect(merged.a).toEqual(2);
    expect(merged[symbol]).toEqual('value');
    expect(Object.getOwnPropertySymbols(merged)).toEqual([symbol]);
  });

  test('merges enumerable property symbols from later sources when respectSymbols.enumerable is set', () => {
    const sym = Symbol('shared');
    const x: any = { [sym]: { one: 1 } };
    const y: any = { [sym]: { two: 2 } };

    const merged = mergeDeep([x, y], { respectSymbols: { enumerable: true } });
    expect(merged[sym]).toEqual({ one: 1, two: 2 });
  });

  test('preserves both enumerable and non-enumerable symbols when both flags are set', () => {
    const enumerableSym = Symbol('enumerable');
    const nonEnumerableSym = Symbol('annotation');
    const first: any = { a: 1, [enumerableSym]: 'visible' };
    Object.defineProperty(first, nonEnumerableSym, { value: 'annotated', writable: true });
    const second = { b: 2 };

    const merged = mergeDeep([first, second], {
      respectSymbols: { enumerable: true, nonEnumerable: true },
    });
    expect(merged.a).toEqual(1);
    expect(merged.b).toEqual(2);
    expect(merged[enumerableSym]).toEqual('visible');
    expect(merged[nonEnumerableSym]).toEqual('annotated');
  });

  test('preserves non-enumerable symbols via respectSymbols.nonEnumerable', () => {
    const sym = Symbol('annotation');
    const first: any = { a: 1 };
    Object.defineProperty(first, sym, { value: 'annotated', writable: true });
    const second = { b: 2 };
    const merged = mergeDeep([first, second], { respectSymbols: { nonEnumerable: true } });
    expect(merged.a).toEqual(1);
    expect(merged.b).toEqual(2);
    expect(merged[sym]).toEqual('annotated');
  });

  test('does not copy enumerable symbols when only nonEnumerable is enabled', () => {
    const enumerableSym = Symbol('enumerable');
    const nonEnumerableSym = Symbol('annotation');
    const first: any = { a: 1, [enumerableSym]: 'visible' };
    Object.defineProperty(first, nonEnumerableSym, { value: 'annotated', writable: true });
    const second = { b: 2 };
    const merged = mergeDeep([first, second], { respectSymbols: { nonEnumerable: true } });
    expect(merged.a).toEqual(1);
    expect(merged.b).toEqual(2);
    expect(merged[enumerableSym]).toBeUndefined();
    expect(merged[nonEnumerableSym]).toEqual('annotated');
  });

  test('overrides a repeated non-enumerable symbol from a later source without throwing', () => {
    const sym = Symbol('annotation');
    const first: any = { a: 1 };
    const second: any = { b: 2 };
    Object.defineProperty(first, sym, { value: 'first', writable: true });
    Object.defineProperty(second, sym, { value: 'second', writable: true });

    const merged = mergeDeep([first, second], { respectSymbols: { nonEnumerable: true } });
    expect(merged.a).toEqual(1);
    expect(merged.b).toEqual(2);
    expect(merged[sym]).toEqual('second');
  });

  test('overrides a default non-writable non-enumerable symbol from a later source', () => {
    const sym = Symbol('annotation');
    const first: any = { a: 1 };
    const second: any = { b: 2 };
    // Object.defineProperty defaults: writable/enumerable/configurable all false.
    Object.defineProperty(first, sym, { value: 'first' });
    Object.defineProperty(second, sym, { value: 'second' });

    const merged = mergeDeep([first, second], { respectSymbols: { nonEnumerable: true } });
    expect(merged.a).toEqual(1);
    expect(merged.b).toEqual(2);
    expect(merged[sym]).toEqual('second');
  });

  test('updates a non-configurable setter-backed non-enumerable symbol from a later source', () => {
    const sym = Symbol('annotation');
    let current = 'first';
    const first: any = { a: 1 };
    Object.defineProperty(first, sym, {
      enumerable: false,
      configurable: false,
      get() {
        return current;
      },
      set(value: string) {
        current = value;
      },
    });
    const second: any = { b: 2 };
    Object.defineProperty(second, sym, { value: 'second', writable: true });

    const merged = mergeDeep([first, second], { respectSymbols: { nonEnumerable: true } });
    expect(merged.a).toEqual(1);
    expect(merged.b).toEqual(2);
    expect(merged[sym]).toEqual('second');
  });

  test('merges prototypes', () => {
    const ClassA = class {
      a() {
        return 'a';
      }
    };
    const ClassB = class {
      b() {
        return 'b';
      }
    };

    const merged = mergeDeep([new ClassA(), new ClassB()], { respectPrototype: true });
    expect(merged.a()).toEqual('a');
    expect(merged.b()).toEqual('b');
  });

  test('merges prototype deeply', () => {
    const ClassA = class {
      a() {
        return 'a';
      }
    };
    const ClassB = class {
      b() {
        return 'b';
      }
    };

    const merged = mergeDeep([{ one: new ClassA() }, { one: new ClassB() }], {
      respectPrototype: true,
    });
    expect(merged.one.a()).toEqual('a');
    expect(merged.one.b()).toEqual('b');
    expect(merged.a).toBeUndefined();
  });

  it('merges arrays', () => {
    const x = { a: [1, 2, 5] };
    const y = { a: [3, 4] };
    expect(mergeDeep([x, y], { respectArrays: true })).toEqual({ a: [1, 2, 5, 3, 4] });
  });

  it('merges arrays with the same length', () => {
    const x = [{ a: 1 }, { b: 2 }];
    const y = [{ c: 3 }, { d: 4 }];
    expect(mergeDeep([x, y], { respectArrays: true, respectArrayLength: true })).toEqual([
      { a: 1, c: 3 },
      { b: 2, d: 4 },
    ]);
  });

  it('merges string arrays', () => {
    const a = { options: ['$A', '$B'] };
    const b = { options: ['$A', '$B'] };
    expect(mergeDeep([a, b], { respectArrays: true, respectArrayLength: true })).toEqual({
      options: ['$A', '$B'],
    });
  });

  it('skips undefined sources', () => {
    expect(mergeDeep([{ a: 'dsa' }, { a: 'dd', b: 1 }, undefined])).toEqual({ a: 'dd', b: 1 });
  });

  it('correctly handles mixed sources when earlier arrays have different lengths', () => {
    expect(mergeDeep([[1], [2, 3], undefined])).toStrictEqual([1, 2, 3]);
    expect(mergeDeep([[1], [2, 3], 'last'])).toEqual('last');
    expect(mergeDeep([[1], [2, 3], undefined], { respectArrayLength: true })).toStrictEqual([
      1, 2, 3,
    ]);
  });

  it('skips undefined sources after arrays of different lengths', () => {
    expect(
      mergeDeep([[1], [2, 3], [4, 5, 6], undefined], { respectArrayLength: true }),
    ).toStrictEqual([1, 2, 3, 4, 5, 6]);
  });

  it('merges an object after a scalar output', () => {
    expect(mergeDeep([[1], [2, 3], 'last', { a: 1 }])).toEqual({ a: 1 });
  });

  it.each([
    { label: 'a scalar', previous: 'last', prototype: Object.prototype },
    { label: 'an array', previous: [[1], [2, 3]], prototype: Array.prototype },
    {
      label: 'a function',
      previous: function previousFn() {
        return 'previous';
      },
      prototype: Function.prototype,
    },
  ])(
    'preserves an isolated prototype when an object replaces $label output',
    ({ previous, prototype }) => {
      const methodName = 'mergeDeepPrototypeTest';
      class Example {
        own = 1;
        [methodName]() {
          return 'example';
        }
      }
      const constructorDescriptor = Object.getOwnPropertyDescriptor(prototype, 'constructor')!;
      const toStringDescriptor = Object.getOwnPropertyDescriptor(prototype, 'toString')!;

      try {
        const merged = mergeDeep([previous, new Example()], { respectPrototype: true });

        expect(merged).toBeInstanceOf(Example);
        expect(merged.own).toBe(1);
        expect(merged[methodName]()).toBe('example');
        expect(prototype).not.toHaveProperty(methodName);
        expect(Object.getOwnPropertyDescriptor(prototype, 'constructor')).toEqual(
          constructorDescriptor,
        );
        expect(Object.getOwnPropertyDescriptor(prototype, 'toString')).toEqual(toStringDescriptor);
        if (typeof previous === 'function') {
          expect(merged).not.toBe(previous);
          expect((previous as any).own).toBeUndefined();
        }
      } finally {
        delete (prototype as any)[methodName];
        Object.defineProperty(prototype, 'constructor', constructorDescriptor);
        Object.defineProperty(prototype, 'toString', toStringDescriptor);
      }
    },
  );

  it('does not pollute Function.prototype or mutate function when replaced by plain object with respectPrototype', () => {
    const fnPrototype = Function.prototype;
    const toStringDescriptor = Object.getOwnPropertyDescriptor(fnPrototype, 'toString')!;
    const constructorDescriptor = Object.getOwnPropertyDescriptor(fnPrototype, 'constructor')!;
    const prevFn: any = () => 'v1';

    try {
      const merged = mergeDeep([prevFn, { resolve: () => 'v2' }], { respectPrototype: true });
      expect(merged).not.toBe(prevFn);
      expect(typeof merged.resolve).toBe('function');
      expect(merged.resolve()).toBe('v2');
      expect(prevFn.resolve).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(fnPrototype, 'toString')).toEqual(toStringDescriptor);
      expect(Object.getOwnPropertyDescriptor(fnPrototype, 'constructor')).toEqual(
        constructorDescriptor,
      );
    } finally {
      Object.defineProperty(fnPrototype, 'toString', toStringDescriptor);
      Object.defineProperty(fnPrototype, 'constructor', constructorDescriptor);
    }
  });

  it('does not carry an earlier class prototype across a scalar or array reset', () => {
    class ClassA {
      a() {
        return 'a';
      }
    }
    class ClassB {
      b() {
        return 'b';
      }
    }

    for (const reset of ['scalar', [1, 2]]) {
      const merged = mergeDeep([new ClassA(), reset, new ClassB()], { respectPrototype: true });
      expect(merged).toBeInstanceOf(ClassB);
      expect(merged).not.toBeInstanceOf(ClassA);
      expect(merged.b()).toBe('b');
      expect(merged.a).toBeUndefined();
    }
  });

  it('merges consecutive arrays after a non-array as a single run under respectArrayLength', () => {
    expect(
      mergeDeep(['first', [1], [2, 3], [4, 5, 6]], { respectArrayLength: true }),
    ).toStrictEqual([1, 2, 3, 4, 5, 6]);
    expect(
      mergeDeep(['first', [1], undefined, [2, 3], [4, 5, 6]], { respectArrayLength: true }),
    ).toStrictEqual([1, 2, 3, 4, 5, 6]);
    expect(
      mergeDeep(['first', [{ a: 1 }], undefined, [{ b: 2 }]], { respectArrayLength: true }),
    ).toStrictEqual([{ a: 1, b: 2 }]);
  });

  it('handles null, falsy primitives, undefined-only, and objects in mixed sources', () => {
    expect(mergeDeep([undefined, undefined])).toBeUndefined();
    expect(mergeDeep([[1], [2, 3], null])).toBeNull();
    expect(mergeDeep([[1], [2, 3], false])).toBe(false);
    expect(mergeDeep([[1], [2, 3], 0])).toBe(0);
    expect(mergeDeep([[1], [2, 3], ''])).toBe('');
    expect(mergeDeep([[1], [2, 3], { a: 1 }])).toStrictEqual({ a: 1 });
    expect(mergeDeep([[1], null, [2, 3]])).toStrictEqual([2, 3]);
    expect(mergeDeep([undefined, [1, 2], undefined, [3, 4]])).toStrictEqual([1, 2, 3, 4]);
    expect(
      mergeDeep([undefined, [{ a: 1 }], undefined, [{ b: 2 }]], { respectArrayLength: true }),
    ).toStrictEqual([{ a: 1, b: 2 }]);
  });

  it('preserves sparse array holes when paired only with undefined and merges holes under respectArrayLength', () => {
    const sparse = new Array<number>(3);
    sparse[0] = 1;
    sparse[2] = 3;
    const singleResult = mergeDeep([sparse, undefined]);
    expect(singleResult).toHaveLength(3);
    expect(1 in singleResult).toBe(false);

    expect(mergeDeep([sparse, [4, 5, 6]], { respectArrayLength: true })).toStrictEqual([4, 5, 6]);
  });

  it('does not mutate input arrays, functions, or nested objects when merging', () => {
    const arr: any = [1, 2];
    expect(mergeDeep([arr, { a: 1 }])).toStrictEqual({ a: 1 });
    expect(arr.a).toBeUndefined();

    const fn: any = () => 'fn';
    expect(mergeDeep([fn, { a: 1 }])).toStrictEqual({ a: 1 });
    expect(fn.a).toBeUndefined();

    const nestedA = { a: { x: 1 } };
    const nestedB = { b: 2 };
    const nestedC = { a: { y: 3 } };
    expect(mergeDeep([nestedA, nestedB, nestedC])).toStrictEqual({ a: { x: 1, y: 3 }, b: 2 });
    expect(nestedA).toStrictEqual({ a: { x: 1 } });
    expect(nestedC).toStrictEqual({ a: { y: 3 } });
  });

  it('overrides property value with null from later source', () => {
    expect(mergeDeep([{ a: 'foo' }, { a: null }])).toEqual({ a: null });
  });

  it('overrides null property value with non-null from later source', () => {
    expect(mergeDeep([{ a: null }, { a: 'foo' }])).toEqual({ a: 'foo' });
  });

  it('overrides property value with an explicit undefined from later source', () => {
    const merged = mergeDeep([{ a: 'foo', b: 'bar' }, { a: undefined }]);
    expect('a' in merged).toBe(true);
    expect(merged.a).toBeUndefined();
    expect(merged.b).toEqual('bar');
  });

  it('leaves a property untouched when a later source omits it, distinct from an explicit undefined', () => {
    const merged = mergeDeep([{ a: 'foo', b: 'bar' }, { b: 'baz' }]);
    expect(merged.a).toEqual('foo');
    expect(merged.b).toEqual('baz');
  });

  it('respects empty objects', () => {
    expect(mergeDeep([{}])).toEqual({});
  });

  it('respects multiple empty objects', () => {
    expect(mergeDeep([{}, {}])).toEqual({});
  });

  it('preserves nested empty objects', () => {
    expect(mergeDeep([{ data: {} }, { data: {} }])).toEqual({ data: {} });
  });

  it('returns undefined when an empty sources array passed', () => {
    expect(mergeDeep([])).toEqual(undefined);
  });

  it('does not let an own __proto__ key from a source change the prototype of the output', () => {
    // json parsing makes __proto__ a real own enumerable key, unlike an object literal
    const payload = JSON.parse('{"nested":{"__proto__":{"polluted":"yes"}}}');
    const merged = mergeDeep([{ nested: { a: 1 } }, payload]);
    expect(merged.nested.a).toEqual(1);
    expect(merged.nested.polluted).toBeUndefined();
    expect(Object.getPrototypeOf(merged.nested)).toBe(Object.prototype);
  });

  it('does not walk into inherited constructor/prototype when merging', () => {
    const payload = JSON.parse('{"constructor":{"prototype":{"polluted":"yes"}}}');
    const merged = mergeDeep([{ a: 1 }, payload]);
    expect(merged.a).toEqual(1);
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  describe('deprecated positional boolean API', () => {
    it('still accepts respectPrototype as the second argument', () => {
      const ClassA = class {
        a() {
          return 'a';
        }
      };
      const ClassB = class {
        b() {
          return 'b';
        }
      };

      const merged = mergeDeep([new ClassA(), new ClassB()], true);
      expect(merged.a()).toEqual('a');
      expect(merged.b()).toEqual('b');
    });

    it('still accepts respectArrays / respectArrayLength positionally', () => {
      const x = { a: [1, 2, 5] };
      const y = { a: [3, 4] };
      expect(mergeDeep([x, y], false, true)).toEqual({ a: [1, 2, 5, 3, 4] });
    });

    it('still maps the 5th positional flag to non-enumerable symbols only', () => {
      const enumerableSym = Symbol('enumerable');
      const nonEnumerableSym = Symbol('annotation');
      const first: any = { a: 1, [enumerableSym]: 'visible' };
      Object.defineProperty(first, nonEnumerableSym, { value: 'annotated', writable: true });
      const second = { b: 2 };
      const merged = mergeDeep([first, second], false, false, false, true);
      expect(merged.a).toEqual(1);
      expect(merged.b).toEqual(2);
      expect(merged[enumerableSym]).toBeUndefined();
      expect(merged[nonEnumerableSym]).toEqual('annotated');
    });
  });
});
