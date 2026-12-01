/**
 * Classic vs planned dual-mode parity locks (R34–R39 CR rounds).
 * Behavior-identical consolidation of execution-plan-r34…r39 test files.
 */
import {
  GraphQLBoolean,
  GraphQLError,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  Kind,
  parse,
  versionInfo,
} from 'graphql';
import { isAsyncIterable } from '@graphql-tools/utils';
import {
  buildExecutionContext,
  CRITICAL_ERROR,
  execute,
  executeImpl,
  executeSync,
  isExecutionPlanningEnabled,
  setExecutionPlanningEnabled,
  subscribe,
  type SingularExecutionResult,
} from '../../execute.js';
import { compileExecutionPlan, isExecutionPlan } from '../../plan.js';

// --- from execution-plan-r34-parity-test.ts ---
async function executeClassic(
  args: Parameters<typeof execute>[0],
): Promise<SingularExecutionResult> {
  const ctx = buildExecutionContext(args, null);
  if (!('schema' in ctx)) {
    return { errors: [...ctx] };
  }
  const result = await executeImpl(ctx);
  return result as SingularExecutionResult;
}

function singular(r: unknown): SingularExecutionResult {
  expect(r).toBeDefined();
  return r as SingularExecutionResult;
}

/**
 * Bun's `expect().toEqual` does not treat GraphQLError instances as deep-equal
 * even when message/path/extensions match (Expected −0 / Received +0). Compare
 * data + stable error fields instead of the full result object.
 */
function expectExecutionParity(
  planned: SingularExecutionResult,
  classic: SingularExecutionResult,
): void {
  expect(planned.data).toEqual(classic.data);
  expect(
    planned.errors?.map(e => ({
      message: e.message,
      path: e.path,
      critical: e.extensions?.[CRITICAL_ERROR],
    })),
  ).toEqual(
    classic.errors?.map(e => ({
      message: e.message,
      path: e.path,
      critical: e.extensions?.[CRITICAL_ERROR],
    })),
  );
}

/** Planned side of a classic/planned comparison — always force a compiled plan. */
async function executePlanned(args: {
  schema: Parameters<typeof compileExecutionPlan>[0]['schema'];
  document: Parameters<typeof compileExecutionPlan>[0]['document'];
  rootValue?: unknown;
  variableValues?: Record<string, unknown> | null;
  signal?: AbortSignal;
}): Promise<SingularExecutionResult> {
  const plan = compileExecutionPlan({ schema: args.schema, document: args.document });
  expect(isExecutionPlan(plan)).toBe(true);
  return singular(
    await execute({
      plan: plan as never,
      rootValue: args.rootValue,
      variableValues: args.variableValues ?? undefined,
      signal: args.signal,
    }),
  );
}

describe('R34 classic parity (CR f26 reds)', () => {
  it('M5 callable thenable from list method', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const thenableFn = Object.assign(
      function () {
        return 'should not call';
      },
      {
        then(onFulfilled: (v: unknown) => unknown) {
          return Promise.resolve(onFulfilled([{ id: '1' }]));
        },
      },
    );
    const rootValue = {
      users() {
        return thenableFn;
      },
    };
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
  });

  it('M4 Major isTypeOf after promised item fulfills', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    let resolveItem!: (v: unknown) => void;
    const pending = new Promise(r => {
      resolveItem = r;
    });
    const plannedP = execute({ plan: plan as never, rootValue: { users: [pending] } });
    User.isTypeOf = () => false;
    resolveItem({ id: '1' });
    const planned = singular(await plannedP);
    delete (User as { isTypeOf?: unknown }).isTypeOf;

    User.isTypeOf = () => false;
    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: [Promise.resolve({ id: '1' })] },
      }),
    );
    delete (User as { isTypeOf?: unknown }).isTypeOf;
    expect(classic.data).toEqual({ users: [null] });
    expect(planned).toEqual(classic);
  });

  it('M3 Major NonNull null thenable: parity + no UHR', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          values: {
            type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLInt))),
          },
        },
      }),
    });
    const document = parse('{ values }');
    let plannedTail = 0;
    let classicTail = 0;
    const makeRoot = (onTail: () => void) => ({
      values: {
        get 0() {
          return Promise.resolve(null);
        },
        get 1() {
          onTail();
          return Promise.reject(new Error('tail-rej'));
        },
        get length() {
          return 2;
        },
        [Symbol.iterator]: Array.prototype[Symbol.iterator],
      },
    });
    const uhrs: unknown[] = [];
    const onUHR = (r: unknown) => {
      uhrs.push(r);
    };
    process.on('unhandledRejection', onUHR);
    try {
      const planned = singular(
        await executePlanned({
          schema,
          document,
          rootValue: makeRoot(() => {
            plannedTail += 1;
          }),
        }),
      );
      await new Promise(r => setImmediate(r));
      const classic = singular(
        await executeClassic({
          schema,
          document,
          rootValue: makeRoot(() => {
            classicTail += 1;
          }),
        }),
      );
      await new Promise(r => setImmediate(r));
      expect(planned).toEqual(classic);
      expect(plannedTail).toBe(classicTail);
      expect(uhrs).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUHR);
    }
  });

  it('M6 Minor null fulfilled serializer promise on [Custom!]', async () => {
    const Custom = new GraphQLScalarType({
      name: 'CustomNullSer',
      serialize() {
        return Promise.resolve(null);
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          values: { type: new GraphQLList(new GraphQLNonNull(Custom)) },
        },
      }),
    });
    const document = parse('{ values }');
    const rootValue = { values: [1] };
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
  });

  it('M1 Major sync CRITICAL serialize on promised primitive item', async () => {
    const Custom = new GraphQLScalarType({
      name: 'CustomCrit',
      serialize() {
        throw new GraphQLError('boom', {
          extensions: { [CRITICAL_ERROR]: true },
        });
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          values: { type: new GraphQLList(Custom) },
          ok: { type: GraphQLString, resolve: () => 'yes' },
        },
      }),
    });
    const document = parse('{ values ok }');
    const rootValue = { values: [Promise.resolve(1)] };
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
  });

  it('M8 Major nested @include nulls only nullable nested field', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { name: { type: GraphQLString } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse(
      'query ($show: Boolean = true) { user { profile { name @include(if: $show) } label } }',
    );
    const rootValue = {
      user: { profile: { name: 'n' }, label: 'L' },
    };
    const vars = { show: null };
    const planned = singular(
      await executePlanned({ schema, document, rootValue, variableValues: vars }),
    );
    const classic = singular(
      await executeClassic({ schema, document, rootValue, variableValues: vars }),
    );
    expect(planned).toEqual(classic);
    expect(planned.errors?.[0]?.path).toEqual(['user', 'profile']);
    expect(planned.data).toEqual({ user: { profile: null, label: 'L' } });
  });

  it('M8b Major NonNull nested @include path matches classic', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { name: { type: GraphQLString } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: new GraphQLNonNull(Profile) },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse(
      'query ($show: Boolean = true) { user { profile { name @include(if: $show) } label } }',
    );
    const rootValue = {
      user: { profile: { name: 'n' }, label: 'L' },
    };
    const vars = { show: null };
    // Classic first (true classic = buildExecutionContext(..., null) + executeImpl).
    const classic = singular(
      await executeClassic({ schema, document, rootValue, variableValues: vars }),
    );
    const planned = singular(
      await executePlanned({ schema, document, rootValue, variableValues: vars }),
    );
    expect(classic.errors?.[0]?.path).toEqual(['user', 'profile']);
    expect(planned.errors?.[0]?.path).toEqual(['user', 'profile']);
    expect(planned.data).toEqual(classic.data);
    expect(planned.data).toEqual({ user: null });
    expect(JSON.stringify(planned.errors)).toEqual(JSON.stringify(classic.errors));
  });
});

// --- from execution-plan-r35-triage3-test.ts ---
describe('R35 classic parity (CR triage3)', () => {
  it('4700986037 object-list method reuses first args read', async () => {
    let coerceCount = 0;
    const CountedInt = new GraphQLScalarType({
      name: 'CountedInt',
      serialize: v => v,
      parseValue: v => {
        coerceCount += 1;
        return v;
      },
      parseLiteral: ast => {
        coerceCount += 1;
        if (ast.kind !== Kind.INT) {
          throw new Error('bad');
        }
        return parseInt(ast.value, 10);
      },
    });
    const Item = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          items: {
            type: new GraphQLList(Item),
            args: { n: { type: CountedInt } },
          },
        },
      }),
    });
    const document = parse('{ items(n: 1) { id } }');
    const rootValue = {
      items(args: { n: number }) {
        return [{ id: String(args.n) }];
      },
    };

    coerceCount = 0;
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const classicCoerce = coerceCount;

    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    await execute({ schema, document, rootValue, plan: plan as any });
    coerceCount = 0;
    const planned = singular(await execute({ schema, document, rootValue, plan: plan as any }));

    expect(classic.data).toEqual({ items: [{ id: '1' }] });
    expect(planned.data).toEqual(classic.data);
    expect(classicCoerce).toBe(1);
    expect(coerceCount).toBe(1);
  });

  it('4700986045 live child resolver after compile (list item)', async () => {
    const Item = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(Item) } },
      }),
    });
    const document = parse('{ items { id } }');
    const rootValue = { items: [{ id: 'raw' }] };
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    Item.getFields()['id'].resolve = () => 'x';

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await execute({ schema, document, rootValue, plan: plan as any }));
    expect(classic.data).toEqual({ items: [{ id: 'x' }] });
    expect(planned.data).toEqual(classic.data);
  });

  it('4700986045 live child resolver after compile (nested object)', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { id } }');
    const rootValue = { user: { id: 'raw' } };
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    User.getFields()['id'].resolve = () => 'live';

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await execute({ schema, document, rootValue, plan: plan as any }));
    expect(classic.data).toEqual({ user: { id: 'live' } });
    expect(planned.data).toEqual(classic.data);
  });

  it('4700986050 NonNull child nulls nearest nullable profile in list item', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: new GraphQLNonNull(GraphQLID) } },
    });
    const Item = new GraphQLObjectType({
      name: 'Item',
      fields: { profile: { type: Profile } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(Item) } },
      }),
    });
    const document = parse('{ items { profile { id } } }');
    const rootValue = {
      items: [
        {
          get profile() {
            return {
              get id() {
                throw new Error('boom');
              },
            };
          },
        },
      ],
    };

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    expect(classic.data).toEqual({ items: [{ profile: null }] });
    expect(classic.errors?.[0]?.path).toEqual(['items', 0, 'profile', 'id']);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });

  it('4700986050 NonNull child nulls nearest nullable profile; preserves siblings', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: new GraphQLNonNull(GraphQLID) } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    const rootValue = {
      user: {
        label: 'L',
        get profile() {
          return {
            get id() {
              throw new Error('boom');
            },
          };
        },
      },
    };

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    expect(classic.data).toEqual({ user: { profile: null, label: 'L' } });
    expect(classic.errors?.[0]?.path).toEqual(['user', 'profile', 'id']);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });
});

// --- from execution-plan-r36-cr-e240-test.ts ---
describe('R36 classic parity (CR e240)', () => {
  it('4701777520 async reject under nullable nested keeps siblings', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: new GraphQLNonNull(GraphQLID) } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    const rootValue = {
      user: {
        label: 'L',
        profile: { id: Promise.reject(new Error('boom')) },
      },
    };
    const uhrs: unknown[] = [];
    const onUHR = (r: unknown) => {
      uhrs.push(r);
    };
    process.on('unhandledRejection', onUHR);
    try {
      const classic = singular(await executeClassic({ schema, document, rootValue }));
      const planned = singular(await executePlanned({ schema, document, rootValue }));
      expect(classic.data).toEqual({ user: { profile: null, label: 'L' } });
      expect(classic.errors?.[0]?.path).toEqual(['user', 'profile', 'id']);
      expect(planned.data).toEqual(classic.data);
      expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
      await new Promise<void>(resolve => {
        setImmediate(resolve);
      });
      expect(uhrs).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUHR);
    }
  });

  it('4701777511 late-installed isTypeOf on nested object after compile', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    const rootValue = { user: { profile: { id: '1' }, label: 'L' } };
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    Profile.isTypeOf = () => false;

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await execute({ schema, document, rootValue, plan: plan as any }));
    expect(classic.data).toEqual({ user: { profile: null, label: 'L' } });
    expect(classic.errors?.[0]?.path).toEqual(['user', 'profile']);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });

  it('4701777525 per-item isTypeOf installed by first list item getter', async () => {
    const document = parse('{ items { id } }');

    const ItemC = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schemaC = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemC) } },
      }),
    });
    let installedC = false;
    const rootC = {
      items: [
        {
          get id() {
            if (!installedC) {
              ItemC.isTypeOf = () => false;
              installedC = true;
            }
            return 'a';
          },
        },
        { id: 'b' },
      ],
    };
    const classic = singular(await executeClassic({ schema: schemaC, document, rootValue: rootC }));

    const ItemP = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schemaP = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemP) } },
      }),
    });
    const planP = compileExecutionPlan({ schema: schemaP, document });
    expect(isExecutionPlan(planP)).toBe(true);
    expect(ItemP.isTypeOf).toBeUndefined();
    let installedP = false;
    const rootP = {
      items: [
        {
          get id() {
            if (!installedP) {
              ItemP.isTypeOf = () => false;
              installedP = true;
            }
            return 'a';
          },
        },
        { id: 'b' },
      ],
    };
    const planned = singular(
      await execute({
        schema: schemaP,
        document,
        rootValue: rootP,
        plan: planP as any,
      }),
    );

    expect(classic.data).toEqual({ items: [{ id: 'a' }, null] });
    expect(classic.errors?.[0]?.path).toEqual(['items', 1]);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });
});

// --- from execution-plan-r37-cr-pushback-test.ts ---
describe('R37 classic parity (CR pushbacks 7511/7525/1868)', () => {
  it('4701777511 plain list nested: late isTypeOf on item nested object', async () => {
    const document = parse('{ items { profile { id } label } }');

    const ProfileC = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const ItemC = new GraphQLObjectType({
      name: 'Item',
      fields: {
        profile: { type: ProfileC },
        label: { type: GraphQLString },
      },
    });
    const schemaC = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemC) } },
      }),
    });
    ProfileC.isTypeOf = () => false;
    const rootC = { items: [{ profile: { id: '1' }, label: 'L' }] };

    const ProfileP = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const ItemP = new GraphQLObjectType({
      name: 'Item',
      fields: {
        profile: { type: ProfileP },
        label: { type: GraphQLString },
      },
    });
    const schemaP = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemP) } },
      }),
    });
    const planP = compileExecutionPlan({ schema: schemaP, document });
    expect(isExecutionPlan(planP)).toBe(true);
    ProfileP.isTypeOf = () => false;
    const rootP = { items: [{ profile: { id: '1' }, label: 'L' }] };

    const classic = singular(await executeClassic({ schema: schemaC, document, rootValue: rootC }));
    const planned = singular(
      await execute({ schema: schemaP, document, rootValue: rootP, plan: planP as any }),
    );
    expect(classic.data).toEqual({ items: [{ profile: null, label: 'L' }] });
    expect(classic.errors?.[0]?.path).toEqual(['items', 0, 'profile']);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });

  it('4701777511 one-shot nested getter: retain first read on live isTypeOf decline', async () => {
    const document = parse('{ user { profile { id } label } }');

    const ProfileC = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const UserC = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: ProfileC },
        label: { type: GraphQLString },
      },
    });
    const schemaC = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: UserC } },
      }),
    });
    ProfileC.isTypeOf = () => false;
    let readsC = 0;
    const rootC = {
      user: {
        label: 'L',
        get profile() {
          readsC++;
          if (readsC === 1) {
            return { id: '1' };
          }
          return null;
        },
      },
    };

    const ProfileP = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const UserP = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: ProfileP },
        label: { type: GraphQLString },
      },
    });
    const schemaP = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: UserP } },
      }),
    });
    const planP = compileExecutionPlan({ schema: schemaP, document });
    expect(isExecutionPlan(planP)).toBe(true);
    ProfileP.isTypeOf = () => false;
    let readsP = 0;
    const rootP = {
      user: {
        label: 'L',
        get profile() {
          readsP++;
          if (readsP === 1) {
            return { id: '1' };
          }
          return null;
        },
      },
    };

    const classic = singular(await executeClassic({ schema: schemaC, document, rootValue: rootC }));
    const planned = singular(
      await execute({ schema: schemaP, document, rootValue: rootP, plan: planP as any }),
    );
    expect(classic.data).toEqual({ user: { profile: null, label: 'L' } });
    expect(classic.errors?.[0]?.path).toEqual(['user', 'profile']);
    expect(readsC).toBe(1);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
    expect(readsP).toBe(1);
  });

  it('4701891868 stashed pending leaf: Promise id + mid-item isTypeOf keeps index 0', async () => {
    const document = parse('{ items { id } }');

    const ItemC = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schemaC = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemC) } },
      }),
    });
    let installedC = false;
    const rootC = {
      items: [
        {
          get id() {
            if (!installedC) {
              ItemC.isTypeOf = () => false;
              installedC = true;
            }
            return Promise.resolve('a');
          },
        },
        { id: 'b' },
      ],
    };
    const classic = singular(await executeClassic({ schema: schemaC, document, rootValue: rootC }));

    const ItemP = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schemaP = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemP) } },
      }),
    });
    const planP = compileExecutionPlan({ schema: schemaP, document });
    expect(isExecutionPlan(planP)).toBe(true);
    expect(ItemP.isTypeOf).toBeUndefined();
    let installedP = false;
    const rootP = {
      items: [
        {
          get id() {
            if (!installedP) {
              ItemP.isTypeOf = () => false;
              installedP = true;
            }
            return Promise.resolve('a');
          },
        },
        { id: 'b' },
      ],
    };
    const planned = singular(
      await execute({
        schema: schemaP,
        document,
        rootValue: rootP,
        plan: planP as any,
      }),
    );

    expect(classic.data).toEqual({ items: [{ id: 'a' }, null] });
    expect(classic.errors?.[0]?.path).toEqual(['items', 1]);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });
});

// --- from execution-plan-r38-cr-stash-test.ts ---
describe('R38 classic parity (CR stash / method isTypeOf)', () => {
  it('4702060963 thenable added mid-item keeps stash at index 0', async () => {
    const document = parse('{ items { id } }');

    const ItemC = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schemaC = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemC) } },
      }),
    });
    let installedC = false;
    const item0C: { id: unknown; then?: unknown } = {
      get id() {
        if (!installedC) {
          ItemC.isTypeOf = () => false;
          installedC = true;
          (item0C as { then?: unknown }).then = (onFulfilled: unknown, onRejected: unknown) =>
            Promise.resolve({ id: 'a' }).then(onFulfilled as any, onRejected as any);
        }
        return Promise.resolve('a');
      },
    };
    const classic = singular(
      await executeClassic({
        schema: schemaC,
        document,
        rootValue: { items: [item0C, { id: 'b' }] },
      }),
    );

    const ItemP = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schemaP = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemP) } },
      }),
    });
    const planP = compileExecutionPlan({ schema: schemaP, document });
    expect(isExecutionPlan(planP)).toBe(true);
    expect(ItemP.isTypeOf).toBeUndefined();
    let installedP = false;
    const item0P: { id: unknown; then?: unknown } = {
      get id() {
        if (!installedP) {
          ItemP.isTypeOf = () => false;
          installedP = true;
          (item0P as { then?: unknown }).then = (onFulfilled: unknown, onRejected: unknown) =>
            Promise.resolve({ id: 'a' }).then(onFulfilled as any, onRejected as any);
        }
        return Promise.resolve('a');
      },
    };
    const planned = singular(
      await execute({
        schema: schemaP,
        document,
        rootValue: { items: [item0P, { id: 'b' }] },
        plan: planP as any,
      }),
    );

    expect(classic.data).toEqual({ items: [{ id: 'a' }, null] });
    expect(classic.errors?.[0]?.path).toEqual(['items', 1]);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });

  it('4702079292 method profile installs isTypeOf — keep item0', async () => {
    const document = parse('{ items { profile { id } label } }');

    const ProfileC = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const ItemC = new GraphQLObjectType({
      name: 'Item',
      fields: {
        profile: { type: ProfileC },
        label: { type: GraphQLString },
      },
    });
    const schemaC = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemC) } },
      }),
    });
    let installedC = false;
    const classic = singular(
      await executeClassic({
        schema: schemaC,
        document,
        rootValue: {
          items: [
            {
              label: 'L0',
              get profile() {
                if (!installedC) {
                  ItemC.isTypeOf = () => false;
                  installedC = true;
                }
                return () => ({ id: 'a' });
              },
            },
            { profile: { id: 'b' }, label: 'L1' },
          ],
        },
      }),
    );

    const ProfileP = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const ItemP = new GraphQLObjectType({
      name: 'Item',
      fields: {
        profile: { type: ProfileP },
        label: { type: GraphQLString },
      },
    });
    const schemaP = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(ItemP) } },
      }),
    });
    const planP = compileExecutionPlan({ schema: schemaP, document });
    expect(isExecutionPlan(planP)).toBe(true);
    expect(ItemP.isTypeOf).toBeUndefined();
    let installedP = false;
    const planned = singular(
      await execute({
        schema: schemaP,
        document,
        rootValue: {
          items: [
            {
              label: 'L0',
              get profile() {
                if (!installedP) {
                  ItemP.isTypeOf = () => false;
                  installedP = true;
                }
                return () => ({ id: 'a' });
              },
            },
            { profile: { id: 'b' }, label: 'L1' },
          ],
        },
        plan: planP as any,
      }),
    );

    expect(classic.data).toEqual({
      items: [{ profile: { id: 'a' }, label: 'L0' }, null],
    });
    expect(classic.errors?.[0]?.path).toEqual(['items', 1]);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });
});

// --- from execution-plan-r39-cr-boundary-test.ts ---
describe('R39 classic parity (CR 8433/8456/8468)', () => {
  it('4705778433 per-event pristine sees live resolve mid-subscription', async () => {
    const document = parse('subscription { items { id } }');

    const ItemC = new GraphQLObjectType({
      name: 'Item',
      fields: { id: { type: GraphQLString } },
    });
    const schemaC = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { _empty: { type: GraphQLString } },
      }),
      subscription: new GraphQLObjectType({
        name: 'Subscription',
        fields: {
          items: {
            type: ItemC,
            subscribe: async function* () {
              yield { items: { id: 'raw1' } };
              yield { items: { id: 'raw2' } };
            },
          },
        },
      }),
    });

    const prevPlanning = isExecutionPlanningEnabled();
    setExecutionPlanningEnabled(false);
    try {
      const classicSub = await subscribe({ schema: schemaC, document });
      expect(isAsyncIterable(classicSub)).toBe(true);
      const classicIter = (classicSub as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      const classic1 = singular((await classicIter.next()).value);
      ItemC.getFields()['id'].resolve = () => 'patched';
      const classic2 = singular((await classicIter.next()).value);
      await classicIter.return?.();

      const ItemP = new GraphQLObjectType({
        name: 'Item',
        fields: { id: { type: GraphQLString } },
      });
      const schemaP = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: { _empty: { type: GraphQLString } },
        }),
        subscription: new GraphQLObjectType({
          name: 'Subscription',
          fields: {
            items: {
              type: ItemP,
              subscribe: async function* () {
                yield { items: { id: 'raw1' } };
                yield { items: { id: 'raw2' } };
              },
            },
          },
        }),
      });
      const plan = compileExecutionPlan({ schema: schemaP, document });
      expect(isExecutionPlan(plan)).toBe(true);
      // Explicit plan — no need to flip auto-planning on for subscribe.
      const plannedSub = await subscribe({
        schema: schemaP,
        document,
        plan: plan as any,
      });
      expect(isAsyncIterable(plannedSub)).toBe(true);
      const plannedIter = (plannedSub as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      const planned1 = singular((await plannedIter.next()).value);
      ItemP.getFields()['id'].resolve = () => 'patched';
      const planned2 = singular((await plannedIter.next()).value);
      await plannedIter.return?.();

      expect(classic1.data).toEqual({ items: { id: 'raw1' } });
      expect(classic2.data).toEqual({ items: { id: 'patched' } });
      expect(planned1.data).toEqual(classic1.data);
      expect(planned2.data).toEqual(classic2.data);
    } finally {
      setExecutionPlanningEnabled(prevPlanning);
    }
  });

  it('CR Additional 4523: mid-execute resolve install wins over pristine snapshot', async () => {
    // Warm plan records defaultPropertyResolvesPristine; setup installs
    // Query.score.resolve while root property score is still 1. Classic calls
    // the installed resolver (2); planned must not keep reading the property.
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          setup: {
            type: GraphQLString,
            resolve(_s, _a, _c, info) {
              info.schema.getQueryType()!.getFields()['score'].resolve = () => 2;
              return 'done';
            },
          },
          score: { type: GraphQLInt },
        },
      }),
    });
    const document = parse('{ setup score }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);

    schema.getQueryType()!.getFields()['score'].resolve = undefined;
    const classic = await executeClassic({
      schema,
      document,
      rootValue: { score: 1 },
    });

    schema.getQueryType()!.getFields()['score'].resolve = undefined;
    const planned = singular(
      await execute({
        plan: plan as never,
        rootValue: { score: 1 },
      }),
    );

    expect(classic.data).toEqual({ setup: 'done', score: 2 });
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors).toEqual(classic.errors);
  });

  it('4710038647 abort before resolve: subscribe aborted + no query root', async () => {
    const schema = new GraphQLSchema({
      // No query root — subscribe-only schema (valid at the GraphQLSchema type).
      query: undefined,
      subscription: new GraphQLObjectType({
        name: 'Subscription',
        fields: {
          n: {
            type: GraphQLInt,
            subscribe: async function* () {
              yield { n: 1 };
            },
          },
        },
      }),
    });
    const document = parse('subscription { n }');
    const acP = new AbortController();
    const acC = new AbortController();
    acP.abort(new DOMException('aborted', 'AbortError'));
    acC.abort(new DOMException('aborted', 'AbortError'));

    let plannedThrown: unknown;
    let classicThrown: unknown;
    try {
      await subscribe({ schema, document, signal: acP.signal });
    } catch (e) {
      plannedThrown = e;
    }
    try {
      buildExecutionContext({ schema, document, signal: acC.signal }, null);
    } catch (e) {
      classicThrown = e;
    }
    expect((plannedThrown as Error)?.name).toBe('AbortError');
    expect((classicThrown as Error)?.name).toBe('AbortError');
  });

  it('4710038661 root-leaf throwing then getter keeps sibling ok', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString },
          score: { type: GraphQLInt },
        },
      }),
    });
    const document = parse('{ ok score }');
    const rootValue = {
      ok: 'yes',
      score: {
        get then() {
          throw new Error('then boom');
        },
      },
    };
    const args = { schema, document, rootValue };
    const planned = await executePlanned(args);
    const classic = await executeClassic(args);
    expect(classic.data).toEqual({ ok: 'yes', score: null });
    expect(classic.errors?.[0]?.path).toEqual(['score']);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });

  it('4710038673 Phase B reuses Phase A Error classification (proxy getPrototypeOf)', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          users: { type: new GraphQLList(User) },
        },
      }),
    });
    const document = parse('{ users { id } }');

    function makeProxy() {
      let calls = 0;
      const item: any = { __typename: 'User', id: 'a' };
      return new Proxy(item, {
        getPrototypeOf(target) {
          calls++;
          if (calls === 1) {
            User.isTypeOf = (v: unknown) => (v as any)?.__typename === 'User';
            return Object.getPrototypeOf(target);
          }
          throw new Error('proto trap throw');
        },
      });
    }

    User.isTypeOf = undefined;
    const classic = await executeClassic({
      schema,
      document,
      rootValue: { users: [makeProxy()] },
    });
    User.isTypeOf = undefined;
    const planned = await executePlanned({
      schema,
      document,
      rootValue: { users: [makeProxy()] },
    });
    expect(classic.data).toEqual({ users: [{ id: 'a' }] });
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors).toEqual(classic.errors);
  });

  it('4710038686 non-native thenable then starts sync during list traversal', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          users: { type: new GraphQLList(User) },
        },
      }),
    });
    const document = parse('{ users { id } }');

    function makeRoot() {
      let label = 'a';
      const thenable = {
        then(onFulfilled?: (v: unknown) => unknown) {
          const resolved = {
            get id() {
              return label;
            },
          };
          return onFulfilled ? onFulfilled(resolved) : resolved;
        },
      };
      return {
        users: [
          thenable,
          {
            get id() {
              label = 'b';
              return 'x';
            },
          },
        ],
      };
    }

    const classic = await executeClassic({
      schema,
      document,
      rootValue: makeRoot(),
    });
    const planned = await executePlanned({
      schema,
      document,
      rootValue: makeRoot(),
    });
    expect(classic.data).toEqual({ users: [{ id: 'a' }, { id: 'x' }] });
    expect(planned.data).toEqual(classic.data);
  });

  it('4712216283 thenable return then-getter throw stays at item index', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    function makeItem() {
      return {
        then(onFulfilled?: (v: unknown) => unknown) {
          onFulfilled?.({ id: 'a' });
          return {
            get then() {
              throw new Error('return-then-boom');
            },
          };
        },
      };
    }
    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: [makeItem(), { id: 'b' }] },
      }),
    );
    const planned = singular(
      await executePlanned({
        schema,
        document,
        rootValue: { users: [makeItem(), { id: 'b' }] },
      }),
    );
    expect(classic.data).toEqual({ users: [null, { id: 'b' }] });
    expect(planned).toEqual(classic);
    expect(planned.errors?.[0]?.path).toEqual(['users', 0]);
    expect(planned.errors?.[0]?.message).toBe('return-then-boom');
  });

  it('4712216275 classification throw Error-with-then is not awaited', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    function makeItem() {
      const boom = new Error('then-boom') as Error & {
        then?: (onFulfilled?: (v: unknown) => unknown) => unknown;
      };
      boom.then = onFulfilled => onFulfilled?.({ id: 'a' });
      const item: Record<string, unknown> = {};
      Object.defineProperty(item, 'then', {
        enumerable: false,
        configurable: true,
        get() {
          throw boom;
        },
      });
      return item;
    }
    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: [makeItem(), { id: 'b' }] },
      }),
    );
    const planned = singular(
      await executePlanned({
        schema,
        document,
        rootValue: { users: [makeItem(), { id: 'b' }] },
      }),
    );
    expect(classic.data).toEqual({ users: [null, { id: 'b' }] });
    expectExecutionParity(planned, classic);
    expect(planned.errors?.[0]?.message).toBe('then-boom');
    expect(planned.errors?.[0]?.path).toEqual(['users', 0]);
  });

  it('4712216283b thenable-resolved proxy: no second getPrototypeOf in completeListItemValue', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    function makeThenable() {
      let calls = 0;
      const resolved: any = { __typename: 'User', id: 'a' };
      const proxy = new Proxy(resolved, {
        getPrototypeOf(target) {
          calls++;
          if (calls === 1) {
            User.isTypeOf = (v: unknown) => (v as any)?.__typename === 'User';
            return Object.getPrototypeOf(target);
          }
          throw new Error('proto trap throw');
        },
      });
      return {
        then(onFulfilled?: (v: unknown) => unknown) {
          return onFulfilled ? onFulfilled(proxy) : proxy;
        },
      };
    }
    User.isTypeOf = undefined;
    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: [makeThenable()] },
      }),
    );
    User.isTypeOf = undefined;
    const planned = singular(
      await executePlanned({
        schema,
        document,
        rootValue: { users: [makeThenable()] },
      }),
    );
    expect(classic.data).toEqual({ users: [{ id: 'a' }] });
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors).toEqual(classic.errors);
  });

  it('4712216268 Error-with-then users property is awaited (thin object-list)', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    function makeRoot() {
      const err = new Error('should-await') as Error & {
        then?: (onFulfilled?: (v: unknown) => unknown) => unknown;
      };
      err.then = onFulfilled => onFulfilled?.([{ id: 'a' }]);
      return { users: err };
    }
    const classic = singular(await executeClassic({ schema, document, rootValue: makeRoot() }));
    const planned = singular(await executePlanned({ schema, document, rootValue: makeRoot() }));
    expect(classic.data).toEqual({ users: [{ id: 'a' }] });
    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
  });

  it('4705778456 Object.create(null) getter nulls nearest nullable profile', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: {
        id: { type: GraphQLString },
        label: { type: GraphQLString },
      },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id label } label } }');
    const rootValue = {
      user: {
        label: 'keep-me',
        get profile() {
          return {
            get id() {
              throw Object.create(null);
            },
            label: 'inner',
          };
        },
      },
    };

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const planned = singular(await execute({ schema, document, rootValue, plan: plan as any }));

    // Safe coerceError absorbs Object.create(null) at the leaf; nested
    // boundary still keeps any escaped child throw from bubbling to `user`.
    expect(classic.data).toEqual({
      user: { profile: { id: null, label: 'inner' }, label: 'keep-me' },
    });
    expect(classic.errors?.[0]?.path).toEqual(['user', 'profile', 'id']);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });

  it('4706996094 coerceError message-getter throw stays at id; keeps siblings', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: {
        id: { type: GraphQLID },
        label: { type: GraphQLString },
      },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id label } label } }');
    const rootValue = {
      user: {
        label: 'keep-me',
        get profile() {
          return {
            get id() {
              throw {
                get message() {
                  throw new Error('message getter failed');
                },
              };
            },
            label: 'inner',
          };
        },
      },
    };

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const planned = singular(await execute({ schema, document, rootValue, plan: plan as any }));

    // coerceError must not rethrow from hostile getters; nullable id absorbs.
    expect(classic.data).toEqual({
      user: { profile: { id: null, label: 'inner' }, label: 'keep-me' },
    });
    expect(classic.errors?.[0]?.path).toEqual(['user', 'profile', 'id']);
    expect(classic.errors?.[0]?.message).toBe('message getter failed');
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
    expect(planned.errors?.[0]?.message).toBe(classic.errors?.[0]?.message);
  });

  it('4705778468 sync finishThin NonNull failure nulls profile; keeps label', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: {
        prefix: { type: GraphQLString },
        fail: {
          type: new GraphQLNonNull(GraphQLID),
          args: { flag: { type: GraphQLBoolean } },
          resolve(_src, args: { flag?: boolean | null }) {
            if (args.flag) {
              throw new Error('fail-sync');
            }
            return 'ok';
          },
        },
      },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { prefix fail(flag: true) } label } }');
    const rootValue = {
      user: {
        label: 'keep-me',
        profile: { prefix: 'p' },
      },
    };

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const planned = singular(await execute({ schema, document, rootValue, plan: plan as any }));

    expect(classic.data).toEqual({ user: { profile: null, label: 'keep-me' } });
    expect(classic.errors?.[0]?.path).toEqual(['user', 'profile', 'fail']);
    expect(planned.data).toEqual(classic.data);
    expect(planned.errors?.[0]?.path).toEqual(classic.errors?.[0]?.path);
  });
});

// --- CR majors 4707945006 / 5017 / 5023 / 5030 / 5059 ---
describe('CR majors classic parity (4707945006–5059)', () => {
  it('4707945006 fragment @include on non-matching type still errors', async () => {
    const Dog = new GraphQLObjectType({
      name: 'Dog',
      fields: { name: { type: GraphQLString } },
    });
    const Cat = new GraphQLObjectType({
      name: 'Cat',
      fields: { name: { type: GraphQLString } },
    });
    const Pet = new GraphQLUnionType({
      name: 'Pet',
      types: [Dog, Cat],
      resolveType: () => 'Dog',
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { pet: { type: Pet } },
      }),
    });
    const document = parse(
      'query ($show: Boolean = true) { pet { __typename ... on Cat @include(if: $show) { name } } }',
    );
    const rootValue = { pet: { name: 'fido' } };
    const vars = { show: null };

    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const classic = singular(
      await executeClassic({ schema, document, rootValue, variableValues: vars }),
    );
    const planned = singular(
      await execute({ plan: plan as never, rootValue, variableValues: vars }),
    );
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ pet: null });
    expect(planned.errors?.[0]?.path).toEqual(['pet']);
    // GQL17: `@include(if:)` …; GQL16: Argument "if" of non-null type "Boolean!" …
    expect(planned.errors?.[0]?.message).toMatch(/@include\(if:\)|Argument "if"/);

    // show:false — Dog typename, no error
    const classicFalse = singular(
      await executeClassic({
        schema,
        document,
        rootValue,
        variableValues: { show: false },
      }),
    );
    const plannedFalse = singular(
      await execute({
        plan: plan as never,
        rootValue,
        variableValues: { show: false },
      }),
    );
    expect(plannedFalse).toEqual(classicFalse);
    expect(plannedFalse).toEqual({ data: { pet: { __typename: 'Dog' } } });

    // planning-disabled uses the same predicate compiler
    const prevPlanningDisabled = isExecutionPlanningEnabled();
    setExecutionPlanningEnabled(false);
    try {
      const disabled = singular(
        await execute({ schema, document, rootValue, variableValues: vars }),
      );
      expect(disabled).toEqual(classic);
    } finally {
      setExecutionPlanningEnabled(prevPlanningDisabled);
    }
  });

  it('4707945017 observe root promise after runner fails inline', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          a: { type: new GraphQLNonNull(GraphQLInt) },
          b: { type: GraphQLInt },
        },
      }),
    });
    const document = parse('{ a b }');

    async function run(mode: 'planned' | 'classic') {
      let rejectB!: (r: unknown) => void;
      const bPromise = new Promise<number>((_resolve, reject) => {
        rejectB = reject;
      });
      let thenCalls = 0;
      const tracked = Object.assign(bPromise, {
        then(
          onFulfilled?: ((value: number) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) {
          thenCalls += 1;
          return Promise.prototype.then.call(this, onFulfilled, onRejected);
        },
      });
      const rootValue = {
        a: {
          then(onFulfilled: (v: unknown) => unknown) {
            return new Promise((resolve, reject) => {
              try {
                resolve(onFulfilled(null));
              } catch (e) {
                reject(e);
              }
            });
          },
        },
        b: tracked,
      };
      const uhrs: string[] = [];
      const onUhr = (reason: unknown) => {
        uhrs.push(reason instanceof Error ? reason.message : String(reason));
      };
      process.on('unhandledRejection', onUhr);
      let result: SingularExecutionResult | undefined;
      try {
        result =
          mode === 'planned'
            ? singular(await executePlanned({ schema, document, rootValue }))
            : singular(await executeClassic({ schema, document, rootValue }));
      } catch {
        // ignore
      }
      const observed = thenCalls;
      rejectB(new Error(`late-b-${mode}`));
      await new Promise<void>(r => setImmediate(r));
      await new Promise<void>(r => setImmediate(r));
      tracked.then(undefined, () => undefined);
      await new Promise<void>(r => setImmediate(r));
      process.off('unhandledRejection', onUhr);
      return { result, observed, uhrs };
    }

    const planned = await run('planned');
    const classic = await run('classic');

    expect(planned.result?.data).toBeNull();
    expect(planned.result?.errors?.[0]?.path).toEqual(['a']);
    expect(classic.result?.data).toBeNull();
    expect(classic.result?.errors?.[0]?.path).toEqual(['a']);
    // Both modes must observe b (no UHR).
    expect(planned.observed).toBeGreaterThan(0);
    expect(classic.observed).toBeGreaterThan(0);
    expect(planned.uhrs).toEqual([]);
    expect(classic.uhrs).toEqual([]);
  });

  it('4707945023 AggregateError CRITICAL_ERROR from thin object-list', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          users: { type: new GraphQLList(User) },
          ok: { type: GraphQLString, resolve: () => 'yes' },
        },
      }),
    });
    const document = parse('{ users { id } ok }');
    const critical = new GraphQLError('crit', {
      extensions: { [CRITICAL_ERROR]: true },
    });
    const rootValue = {
      users() {
        throw new AggregateError([critical], 'agg');
      },
    };

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
    expect(planned.errors?.[0]?.message).toBe('crit');
    expect(planned.errors?.[0]?.extensions?.[CRITICAL_ERROR]).toBe(true);
    expect(planned.errors?.[0]?.path).toEqual(['users']);
  });

  it('4707945030 thenable classification throw at list item index', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const item0: Record<string, unknown> = {};
    Object.defineProperty(item0, 'then', {
      enumerable: false,
      configurable: true,
      get() {
        throw new Error('then-boom');
      },
    });
    const rootValue = { users: [item0, { id: 'b' }] };

    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ users: [null, { id: 'b' }] });
    expect(planned.errors?.[0]?.path).toEqual(['users', 0]);
    expect(planned.errors?.[0]?.message).toBe('then-boom');
  });

  it('4707945030b leaf-list thenable classification throw keeps sibling (nullable)', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { values: { type: new GraphQLList(GraphQLString) } },
      }),
    });
    const document = parse('{ values }');
    const item0: Record<string, unknown> = {};
    Object.defineProperty(item0, 'then', {
      enumerable: false,
      configurable: true,
      get() {
        throw new Error('then-boom');
      },
    });
    const rootValue = { values: [item0, 'b'] };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const planned = singular(await execute({ plan: plan as never, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ values: [null, 'b'] });
    expect(planned.errors?.[0]?.path).toEqual(['values', 0]);
  });

  it('4707945030c leaf-list thenable classification throw bubbles NonNull item', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          values: { type: new GraphQLList(new GraphQLNonNull(GraphQLString)) },
          label: { type: GraphQLString },
        },
      }),
    });
    const document = parse('{ values label }');
    const item0: Record<string, unknown> = {};
    Object.defineProperty(item0, 'then', {
      enumerable: false,
      configurable: true,
      get() {
        throw new Error('then-boom');
      },
    });
    const rootValue = { values: [item0, 'b'], label: 'L' };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const planned = singular(await execute({ plan: plan as never, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ values: null, label: 'L' });
    expect(planned.errors?.[0]?.path).toEqual(['values', 0]);
  });

  (versionInfo.major >= 17 ? it : it.skip)(
    '4707945059 GQL17 nested value-form default via embedded vars',
    async () => {
      const Cfg = new GraphQLInputObjectType({
        name: 'Cfg',
        fields: {
          limit: {
            type: new GraphQLNonNull(GraphQLInt),
            // GraphQL 17 value-form default (typed loosely for dual GQL16/17 check).
            ...({ default: { value: 5 } } as object),
          },
        },
      });
      const schema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: {
            f: {
              type: GraphQLString,
              args: {
                tags: { type: new GraphQLList(GraphQLString) },
                cfg: {
                  type: new GraphQLNonNull(Cfg),
                  ...({
                    default: { literal: { kind: Kind.OBJECT, fields: [] } },
                  } as object),
                },
              },
              resolve: (_s, args) => JSON.stringify(args),
            },
          },
        }),
      });
      const document = parse('query ($tag: String) { f(tags: [$tag]) }');
      const variableValues = { tag: 'x' };

      const classic = singular(await executeClassic({ schema, document, variableValues }));
      const planned = singular(await executePlanned({ schema, document, variableValues }));
      expect(planned).toEqual(classic);
      expect(planned.data).toEqual({
        f: JSON.stringify({ tags: ['x'], cfg: { limit: 5 } }),
      });
      expect(planned.errors).toBeUndefined();
    },
  );

  (versionInfo.major >= 17 ? it : it.skip)(
    '4707945059b compileMissingAstArgMessages does not parseLiteral schema defaults',
    async () => {
      let parseLiteralCalls = 0;
      const Counted = new GraphQLScalarType({
        name: 'Counted',
        serialize: v => v,
        parseValue: v => v,
        parseLiteral(node) {
          parseLiteralCalls += 1;
          return (node as { value: string }).value;
        },
      });
      const schema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: {
            parent: {
              type: new GraphQLObjectType({
                name: 'Parent',
                fields: {
                  child: {
                    type: GraphQLString,
                    args: {
                      tag: {
                        type: new GraphQLNonNull(Counted),
                        ...({
                          default: { literal: { kind: Kind.STRING, value: 'x' } },
                        } as object),
                      },
                    },
                    resolve: () => 'ok',
                  },
                },
              }),
              resolve: () => null,
            },
          },
        }),
      });
      // Schema validation may parse defaults — reset after construction.
      parseLiteralCalls = 0;
      const document = parse('{ parent { child } }');
      const plan = compileExecutionPlan({ schema, document });
      expect(isExecutionPlan(plan)).toBe(true);
      // Compile must not coerce schema defaults (custom-scalar parseLiteral).
      expect(parseLiteralCalls).toBe(0);
      const classic = singular(await executeClassic({ schema, document }));
      expect(classic.data).toEqual({ parent: null });
      parseLiteralCalls = 0;
      const planned = singular(await execute({ plan: plan as never }));
      expect(planned.data).toEqual({ parent: null });
      // Skipped child under null parent must not coerce the unused default.
      expect(parseLiteralCalls).toBe(0);
    },
  );

  it('4708535559 matching fragment directive when children NEVER_INCLUDE', async () => {
    const Box = new GraphQLObjectType({
      name: 'Box',
      fields: {
        id: { type: GraphQLString },
        extra: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { box: { type: Box } },
      }),
    });
    const document = parse(
      'query ($show: Boolean = true) { box { id ... @include(if: $show) { extra @skip(if: true) } } }',
    );
    const rootValue = { box: { id: '1', extra: 'x' } };
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const classic = singular(
      await executeClassic({ schema, document, rootValue, variableValues: { show: null } }),
    );
    const planned = singular(
      await execute({ plan: plan as never, rootValue, variableValues: { show: null } }),
    );
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ box: null });
    expect(planned.errors?.[0]?.path).toEqual(['box']);

    const classicOk = singular(
      await executeClassic({ schema, document, rootValue, variableValues: { show: true } }),
    );
    const plannedOk = singular(
      await execute({ plan: plan as never, rootValue, variableValues: { show: true } }),
    );
    expect(plannedOk).toEqual(classicOk);
    expect(plannedOk).toEqual({ data: { box: { id: '1' } } });
  });

  it('4708535559b named fragment spread directive when children NEVER_INCLUDE', async () => {
    const Box = new GraphQLObjectType({
      name: 'Box',
      fields: {
        id: { type: GraphQLString },
        extra: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { box: { type: Box } },
      }),
    });
    const document = parse(
      'query ($show: Boolean = true) { box { id ...F @include(if: $show) } } fragment F on Box { extra @skip(if: true) }',
    );
    const rootValue = { box: { id: '1', extra: 'x' } };
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const planned = singular(
      await execute({ plan: plan as never, rootValue, variableValues: { show: null } }),
    );
    // Absolute: classic collectFields reports the spread directive error.
    expect(planned.data).toEqual({ box: null });
    expect(planned.errors?.[0]?.path).toEqual(['box']);
    expect(planned.errors?.[0]?.message).toMatch(/@include\(if:\)|Argument "if"/);

    const plannedOk = singular(
      await execute({ plan: plan as never, rootValue, variableValues: { show: true } }),
    );
    expect(plannedOk).toEqual({ data: { box: { id: '1' } } });
  });

  it('4708535571b field @include before repeated spread — selection-order errors', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          value: { type: GraphQLString, resolve: () => 'v' },
          other: { type: GraphQLString, resolve: () => 'o' },
        },
      }),
    });
    const document = parse(
      'query ($a: Boolean = true, $b: Boolean = true) { value @include(if: $a) ...F ...F @include(if: $b) } fragment F on Query { other }',
    );
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const planned = singular(
      await execute({
        plan: plan as never,
        variableValues: { a: null, b: null },
      }),
    );
    // Classic collectFields reports the field `$a` error before the second
    // spread's `$b`. GQL17 messages name the variable; GQL16 does not — pin
    // order by source location of the first error.
    expect(planned.data).toBeNull();
    expect(planned.errors?.length).toBeGreaterThan(0);
    const msg = planned.errors?.[0]?.message ?? '';
    if (versionInfo.major >= 17) {
      expect(msg).toMatch(/\$a/);
      expect(msg).not.toMatch(/\$b/);
    } else {
      const src = document.loc!.source.body;
      const fieldAt = src.indexOf('@include(if: $a)');
      const spreadAt = src.lastIndexOf('@include(if: $b)');
      expect(fieldAt).toBeGreaterThanOrEqual(0);
      expect(spreadAt).toBeGreaterThan(fieldAt);
      const col = planned.errors?.[0]?.locations?.[0]?.column;
      expect(col).toBeDefined();
      // 1-indexed column must land on the earlier field include, not `$b`.
      expect(col!).toBeLessThan(spreadAt + 1);
      expect(col!).toBeGreaterThan(fieldAt);
    }
  });

  it('4708535571 repeated fragment spread directive before visited skip', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { value: { type: GraphQLString, resolve: () => 'ok' } },
      }),
    });
    const document = parse(
      'query ($show: Boolean = true) { ...F ...F @include(if: $show) } fragment F on Query { value }',
    );
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const classic = singular(
      await executeClassic({ schema, document, variableValues: { show: null } }),
    );
    const planned = singular(
      await execute({ plan: plan as never, variableValues: { show: null } }),
    );
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
    expect(planned.errors?.length).toBeGreaterThan(0);

    const classicFalse = singular(
      await executeClassic({ schema, document, variableValues: { show: false } }),
    );
    const plannedFalse = singular(
      await execute({ plan: plan as never, variableValues: { show: false } }),
    );
    expect(plannedFalse).toEqual(classicFalse);
    expect(plannedFalse).toEqual({ data: { value: 'ok' } });
  });

  it('4708535586 Phase B later-item then installs isTypeOf — keep classification', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);

    function makeItem(id: string) {
      let thenReads = 0;
      const isTypeOfArgs: unknown[] = [];
      const item = {
        get then() {
          thenReads += 1;
          if (thenReads === 1) {
            User.isTypeOf = value => {
              isTypeOfArgs.push(value);
              return true;
            };
            return undefined;
          }
          throw new Error('second then read');
        },
        id,
      };
      return { item, getThenReads: () => thenReads, getIsTypeOfArgs: () => isTypeOfArgs };
    }

    // Later item: first slot pending promise forces Phase B classification.
    const laterP = makeItem('2');
    let resolveFirst!: (v: unknown) => void;
    const first = new Promise(r => {
      resolveFirst = r;
    });
    const plannedP = execute({
      plan: plan as never,
      rootValue: { users: [first, laterP.item] },
    });
    resolveFirst({ id: '1' });
    const planned = singular(await plannedP);
    delete (User as { isTypeOf?: unknown }).isTypeOf;

    const laterC = makeItem('2');
    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: [Promise.resolve({ id: '1' }), laterC.item] },
      }),
    );
    delete (User as { isTypeOf?: unknown }).isTypeOf;

    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: '1' }, { id: '2' }] });
    expect(laterP.getThenReads()).toBe(1);
    expect(laterC.getThenReads()).toBe(1);
    // Predicate must run on the later item itself (not only the resolved first).
    expect(laterP.getIsTypeOfArgs()).toContain(laterP.item);
    expect(laterC.getIsTypeOfArgs()).toContain(laterC.item);
  });

  it('4708535586b Phase A retained item then installs isTypeOf — keep classification', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);

    function makeRetained(id: string) {
      let thenReads = 0;
      const isTypeOfArgs: unknown[] = [];
      const item = {
        get then() {
          thenReads += 1;
          if (thenReads === 1) {
            User.isTypeOf = value => {
              isTypeOfArgs.push(value);
              return true;
            };
            return undefined;
          }
          throw new Error('second then read');
        },
        id,
      };
      return { item, getThenReads: () => thenReads, getIsTypeOfArgs: () => isTypeOfArgs };
    }

    // Sync list: first item classified in Phase A, handed off for live isTypeOf.
    const retainedP = makeRetained('1');
    const planned = singular(
      await execute({ plan: plan as never, rootValue: { users: [retainedP.item] } }),
    );
    delete (User as { isTypeOf?: unknown }).isTypeOf;

    const retainedC = makeRetained('1');
    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: [retainedC.item] },
      }),
    );
    delete (User as { isTypeOf?: unknown }).isTypeOf;

    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: '1' }] });
    expect(retainedP.getThenReads()).toBe(1);
    expect(retainedC.getThenReads()).toBe(1);
    expect(retainedP.getIsTypeOfArgs()).toContain(retainedP.item);
    expect(retainedC.getIsTypeOfArgs()).toContain(retainedC.item);
  });

  it('4708535575 fulfilled AggregateError CRITICAL_ERROR from thin object-list', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          users: { type: new GraphQLList(User) },
          ok: { type: GraphQLString, resolve: () => 'yes' },
        },
      }),
    });
    const document = parse('{ users { id } ok }');
    const critical = new GraphQLError('crit', {
      extensions: { [CRITICAL_ERROR]: true },
    });
    const rootValue = {
      // Async so the AggregateError is a fulfilled value (not a sync throw
      // caught before the thin object-list fulfillment callback).
      async users() {
        return new AggregateError([critical], 'agg');
      },
    };
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await execute({ plan: plan as never, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
    expect(planned.errors?.[0]?.message).toBe('crit');
    expect(planned.errors?.[0]?.extensions?.[CRITICAL_ERROR]).toBe(true);
  });

  it('4709307266 Phase A Error handoff reaches handleFieldError in Phase B', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        id: {
          type: GraphQLString,
          resolve: (parent: { id?: string }) => parent.id ?? null,
        },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const rootValue = { users: [new Error('missing'), { id: 'b' }] };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await execute({ plan: plan as never, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ users: [null, { id: 'b' }] });
    expect(planned.errors?.[0]?.path).toEqual(['users', 0]);
    expect(planned.errors?.[0]?.message).toBe('missing');
  });

  it('4709307250 Phase B thenable Error is awaited (not treated as Error)', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    // Pending first item forces Phase B for the second slot.
    const pending = new Promise<{ id: string }>(resolve => {
      setTimeout(() => resolve({ id: 'a' }), 0);
    });
    const thenableError = new Error('should-not-surface') as Error & {
      then: (
        onFulfilled?: (v: unknown) => unknown,
        onRejected?: (e: unknown) => unknown,
      ) => PromiseLike<unknown>;
    };
    thenableError.then = (onFulfilled, onRejected) =>
      Promise.resolve({ id: 'b' }).then(onFulfilled as never, onRejected as never);
    const rootValue = { users: [pending, thenableError] };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await execute({ plan: plan as never, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: 'a' }, { id: 'b' }] });
  });

  it('4709307239 Phase A thenable handoff before getPrototypeOf probe', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const backing = Promise.resolve({ id: '1' });
    const item = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (onFulfilled: (v: unknown) => unknown, onRejected: (e: unknown) => unknown) =>
              backing.then(onFulfilled, onRejected);
          }
          return undefined;
        },
        getPrototypeOf() {
          throw new Error('proto-boom');
        },
      },
    );
    const rootValue = { users: [item] };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await execute({ plan: plan as never, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: '1' }] });
  });

  it('4712362733 thin object-list property: then read once after negative classify', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');

    function makeRoot() {
      let thenReads = 0;
      const users = [{ id: 'a' }];
      Object.defineProperty(users, 'then', {
        configurable: true,
        enumerable: false,
        get() {
          thenReads += 1;
          if (thenReads === 1) {
            return undefined;
          }
          throw new Error('second then read');
        },
      });
      return { rootValue: { users }, getThenReads: () => thenReads };
    }

    const c = makeRoot();
    const classic = singular(await executeClassic({ schema, document, rootValue: c.rootValue }));
    const p = makeRoot();
    const planned = singular(await executePlanned({ schema, document, rootValue: p.rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: 'a' }] });
    expect(p.getThenReads()).toBe(1);
    expect(c.getThenReads()).toBe(1);
  });

  it('4712362739 thin object-list property thenable: sync + sibling order', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        id: {
          type: GraphQLString,
          resolve(parent: { id: string; stamp?: string }) {
            return parent.stamp ?? parent.id;
          },
        },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          users: { type: new GraphQLList(User) },
          sibling: {
            type: GraphQLString,
            resolve(root: { stampBox: { v: string } }) {
              root.stampBox.v = 'late';
              return 'sib';
            },
          },
        },
      }),
    });
    const document = parse('{ users { id } sibling }');

    function makeRoot() {
      const stampBox = { v: 'early' };
      const thenable = {
        then(onFulfilled?: (v: unknown) => unknown) {
          return onFulfilled?.([
            {
              id: 'a',
              get stamp() {
                return stampBox.v;
              },
            },
          ]);
        },
      };
      return { users: thenable, sibling: 'x', stampBox };
    }

    const classic = singular(await executeClassic({ schema, document, rootValue: makeRoot() }));
    const planned = singular(await executePlanned({ schema, document, rootValue: makeRoot() }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ users: [{ id: 'early' }], sibling: 'sib' });
  });

  it('4712362748 finishResolved: knownIsPromise false skips user then getter', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');

    function makeItem() {
      let isTypeOfInstalled = false;
      return {
        then(onFulfilled?: (v: unknown) => unknown) {
          const user: Record<string, unknown> = { id: 'a' };
          Object.defineProperty(user, 'then', {
            configurable: true,
            enumerable: false,
            get() {
              throw new Error('user-then-boom');
            },
          });
          if (!isTypeOfInstalled) {
            User.isTypeOf = () => true;
            isTypeOfInstalled = true;
          }
          return onFulfilled?.(user);
        },
      };
    }

    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: [makeItem()] },
      }),
    );
    delete (User as { isTypeOf?: unknown }).isTypeOf;

    const planned = singular(
      await executePlanned({
        schema,
        document,
        rootValue: { users: [makeItem()] },
      }),
    );
    delete (User as { isTypeOf?: unknown }).isTypeOf;

    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: 'a' }] });
  });

  it('4712362757 Phase B: chain then() throw before later slot accessor (User!)', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          users: { type: new GraphQLList(new GraphQLNonNull(User)) },
        },
      }),
    });
    const document = parse('{ users { id } }');

    function makeList() {
      let slot1Reads = 0;
      const slot0 = {
        then(onFulfilled?: (v: unknown) => unknown) {
          onFulfilled?.({ id: 'a' });
          return {
            then() {
              throw new Error('chain-then-throw');
            },
          };
        },
      };
      const list: unknown[] = [slot0, undefined];
      Object.defineProperty(list, '1', {
        configurable: true,
        enumerable: true,
        get() {
          slot1Reads += 1;
          throw new Error('slot1-boom');
        },
      });
      return { list, getSlot1Reads: () => slot1Reads };
    }

    const c = makeList();
    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: c.list },
      }),
    );
    const p = makeList();
    const planned = singular(
      await executePlanned({
        schema,
        document,
        rootValue: { users: p.list },
      }),
    );
    expect(planned).toEqual(classic);
    expect(classic.data).toEqual({ users: null });
    expect(classic.errors?.[0]?.message).toBe('chain-then-throw');
    expect(classic.errors?.[0]?.path).toEqual(['users', 0]);
    // Assert planned path directly — GraphQLError toEqual is message-only,
    // so a wrong planned path could hide behind planned === classic.
    expect(planned.errors?.[0]?.path).toEqual(['users', 0]);
    expect(c.getSlot1Reads()).toBe(0);
    expect(p.getSlot1Reads()).toBe(0);
  });

  it('4712721903 thin object-list method: array proxy getPrototypeOf once', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');

    function makeRoot() {
      let protoReads = 0;
      const arr = [{ id: 'a' }];
      const list = new Proxy(arr, {
        getPrototypeOf() {
          protoReads += 1;
          if (protoReads === 1) {
            return Array.prototype;
          }
          throw new Error('second getPrototypeOf');
        },
        get(target, prop, receiver) {
          if (prop === 'then') {
            return undefined;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return {
        rootValue: {
          users() {
            return list;
          },
        },
        getProtoReads: () => protoReads,
      };
    }

    const c = makeRoot();
    const classic = singular(await executeClassic({ schema, document, rootValue: c.rootValue }));
    const p = makeRoot();
    const planned = singular(await executePlanned({ schema, document, rootValue: p.rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: 'a' }] });
    expect(p.getProtoReads()).toBe(1);
    expect(c.getProtoReads()).toBe(1);
  });

  it('4712587204 thin object-list property: array proxy getPrototypeOf once', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');

    function makeRoot() {
      let protoReads = 0;
      const arr = [{ id: 'a' }];
      const users = new Proxy(arr, {
        getPrototypeOf() {
          protoReads += 1;
          if (protoReads === 1) {
            return Array.prototype;
          }
          throw new Error('second getPrototypeOf');
        },
        get(target, prop, receiver) {
          if (prop === 'then') {
            return undefined;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return { rootValue: { users }, getProtoReads: () => protoReads };
    }

    const c = makeRoot();
    const classic = singular(await executeClassic({ schema, document, rootValue: c.rootValue }));
    const p = makeRoot();
    const planned = singular(await executePlanned({ schema, document, rootValue: p.rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: 'a' }] });
    expect(p.getProtoReads()).toBe(1);
    expect(c.getProtoReads()).toBe(1);
  });

  it('4712587211 Phase B: sync chain then return must not trackAsync-cast', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          users: { type: new GraphQLList(new GraphQLNonNull(User)) },
        },
      }),
    });
    const document = parse('{ users { id } }');

    function makeItem() {
      return {
        then(onFulfilled?: (v: unknown) => unknown) {
          onFulfilled?.({ id: 'a' });
          return {
            then(onFulfilled2?: (v: unknown) => unknown) {
              return onFulfilled2?.(undefined);
            },
          };
        },
      };
    }

    const planned = singular(
      await executePlanned({
        schema,
        document,
        rootValue: { users: [makeItem()] },
      }),
    );
    // Custom thenable whose `.then` returns undefined sync must not TypeError
    // inside trackAsync (cast-as-Promise). finishResolved already wrote the item.
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: 'a' }] });
  });

  it('4709647621 Phase A stash: pending leaf must not reclassify as Error', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);

    function makeItem0(): Record<string, unknown> {
      const item0: Record<string, unknown> = {};
      Object.defineProperty(item0, 'id', {
        enumerable: true,
        configurable: true,
        get() {
          // Mid-field: become an Error without being an item-level Error handoff.
          Object.setPrototypeOf(item0, Error.prototype);
          return Promise.resolve('a');
        },
      });
      return item0;
    }

    // Fresh lists — the getter mutates the item prototype (cannot share).
    const classic = singular(
      await executeClassic({
        schema,
        document,
        rootValue: { users: [makeItem0(), { id: 'b' }] },
      }),
    );
    const planned = singular(
      await execute({
        plan: plan as never,
        rootValue: { users: [makeItem0(), { id: 'b' }] },
      }),
    );
    expect(planned).toEqual(classic);
    expect(planned.errors).toBeUndefined();
    expect(planned.data).toEqual({ users: [{ id: 'a' }, { id: 'b' }] });
  });
});

describe('R40 classic parity (CR 6114278788)', () => {
  it('4740778774 knownPlan schema mismatch falls back to request schema', async () => {
    const schemaA = new GraphQLSchema({
      description: 'A',
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { hello: { type: GraphQLString, resolve: () => 'from-A' } },
      }),
    });
    const schemaB = new GraphQLSchema({
      description: 'B',
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { hello: { type: GraphQLString, resolve: () => 'from-B' } },
      }),
    });
    const document = parse('{ hello }');
    const planA = compileExecutionPlan({ schema: schemaA, document });
    expect(isExecutionPlan(planA)).toBe(true);
    const ctx = buildExecutionContext({ schema: schemaB, document, rootValue: {} }, planA as never);
    expect('schema' in ctx).toBe(true);
    if (!('schema' in ctx)) return;
    expect(ctx.schema.description).toBe('B');
    const planned = singular(await executeImpl(ctx));
    const classicB = singular(await executeClassic({ schema: schemaB, document, rootValue: {} }));
    expect(planned).toEqual(classicB);
    expect(planned.data).toEqual({ hello: 'from-B' });
  });

  it('4740778783 root leaf getter abort before throw', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { value: { type: GraphQLInt } },
      }),
    });
    const document = parse('{ value }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);

    function makeRoot(ac: AbortController) {
      return {
        get value() {
          ac.abort(new Error('aborted-reason'));
          throw new Error('getter-boom');
        },
      };
    }

    const acC = new AbortController();
    await expect(
      Promise.resolve().then(() =>
        executeClassic({
          schema,
          document,
          rootValue: makeRoot(acC),
          signal: acC.signal,
        }),
      ),
    ).rejects.toThrow('aborted-reason');

    const acP = new AbortController();
    await expect(
      Promise.resolve().then(() =>
        execute({
          plan: plan as never,
          rootValue: makeRoot(acP),
          signal: acP.signal,
        }),
      ),
    ).rejects.toThrow('aborted-reason');
  });

  it('4740778804 leaf method returns Error before serialize', async () => {
    const Custom = new GraphQLScalarType({
      name: 'CustomErrSer',
      serialize(value: unknown) {
        if (value instanceof Error) {
          return `serialized-error:${value.message}`;
        }
        return String(value);
      },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: Custom } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    const rootValue = {
      users: [
        {
          id() {
            return new Error('missing');
          },
        },
      ],
    };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ users: [{ id: null }] });
    expect(planned.errors?.[0]?.message).toBe('missing');
    expect(planned.errors?.[0]?.path).toEqual(['users', 0, 'id']);
  });

  it('4740778809 nested leaf then getter throw stays at id', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: {
        id: { type: GraphQLString },
        label: { type: GraphQLString },
      },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id label } label } }');
    function makeRoot() {
      const idVal: Record<string, unknown> = {};
      Object.defineProperty(idVal, 'then', {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error('id-then-boom');
        },
      });
      return {
        user: {
          label: 'user-label',
          profile: {
            label: 'profile-label',
            get id() {
              return idVal;
            },
          },
        },
      };
    }
    const classic = singular(await executeClassic({ schema, document, rootValue: makeRoot() }));
    const planned = singular(await executePlanned({ schema, document, rootValue: makeRoot() }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({
      user: {
        profile: { id: null, label: 'profile-label' },
        label: 'user-label',
      },
    });
    expect(planned.errors?.[0]?.message).toBe('id-then-boom');
    expect(planned.errors?.[0]?.path).toEqual(['user', 'profile', 'id']);
  });

  it('4740778812 derived pendingFieldWork observed across sibling NonNull throw', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: new GraphQLNonNull(GraphQLID) } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: new GraphQLNonNull(Profile) },
        fatal: { type: new GraphQLNonNull(GraphQLInt) },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } fatal } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);

    function makeRoot() {
      let rejectId!: (e: unknown) => void;
      const idP = new Promise<string>((_res, rej) => {
        rejectId = rej;
      });
      return {
        rootValue: {
          user: {
            profile: { id: idP },
            get fatal() {
              throw new Error('fatal-sync');
            },
          },
        },
        rejectId: () => rejectId(new Error('id-late-reject')),
      };
    }

    const uhrs: unknown[] = [];
    const onUHR = (r: unknown) => {
      uhrs.push(r);
    };
    process.on('unhandledRejection', onUHR);
    try {
      const c = makeRoot();
      const classicP = Promise.resolve(
        executeClassic({ schema, document, rootValue: c.rootValue }),
      ).then(singular);
      await Promise.resolve();
      c.rejectId();
      const classic = await classicP;

      const p = makeRoot();
      const plannedP = Promise.resolve(
        execute({ plan: plan as never, rootValue: p.rootValue }),
      ).then(singular);
      await Promise.resolve();
      p.rejectId();
      const planned = await plannedP;
      await new Promise(r => setTimeout(r, 20));

      expect(planned).toEqual(classic);
      expect(planned.data).toEqual({ user: null });
      expect(planned.errors?.[0]?.message).toBe('fatal-sync');
      expect(uhrs).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUHR);
    }
  });

  it('4740778823 leaf-list AggregateError CRITICAL_ERROR unwrap', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          scores: {
            type: new GraphQLList(GraphQLInt),
            resolve() {
              const critical = new GraphQLError('crit', {
                extensions: { [CRITICAL_ERROR]: true },
              });
              return Promise.reject(new AggregateError([critical], 'agg'));
            },
          },
          ok: { type: GraphQLString, resolve: () => 'yes' },
        },
      }),
    });
    const document = parse('{ scores ok }');
    const classic = singular(await executeClassic({ schema, document }));
    const planned = singular(await executePlanned({ schema, document }));
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
    expect(planned.errors?.[0]?.message).toBe('crit');
    expect(planned.errors?.[0]?.extensions?.[CRITICAL_ERROR]).toBe(true);
    expect(planned.errors?.[0]?.path).toEqual(['scores']);
  });
});

describe('R41 classic parity (CR 6115318119)', () => {
  it('4741569580 knownPlan override must match selected operation', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          a: { type: GraphQLString, resolve: () => 'A' },
          b: { type: GraphQLString, resolve: () => 'B' },
        },
      }),
    });
    const document = parse('query A { a } query B { b }');
    const planB = compileExecutionPlan({ schema, document, operationName: 'B' });
    expect(isExecutionPlan(planB)).toBe(true);

    const ambiguous = buildExecutionContext({ schema, document, rootValue: {} }, planB as never);
    expect(Array.isArray(ambiguous)).toBe(true);
    if (Array.isArray(ambiguous)) {
      expect(ambiguous[0]?.message).toMatch(/operation name/i);
    }

    const lone = parse('query A { a }');
    const planLone = compileExecutionPlan({ schema, document: lone });
    expect(isExecutionPlan(planLone)).toBe(true);
    const missing = buildExecutionContext(
      { schema, document: lone, operationName: 'Missing', rootValue: {} },
      planLone as never,
    );
    expect(Array.isArray(missing)).toBe(true);
    if (Array.isArray(missing)) {
      expect(missing[0]?.message).toMatch(/Unknown operation named "Missing"/);
    }
  });

  it('4741569590 Error-with-then from leaf method awaits', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    function makeRoot() {
      const err = new Error('thenable-err') as Error & { then: Promise<string>['then'] };
      const p = Promise.resolve('a');
      err.then = p.then.bind(p);
      return {
        users: [
          {
            id() {
              return err;
            },
          },
        ],
      };
    }
    const classic = singular(await executeClassic({ schema, document, rootValue: makeRoot() }));
    const planned = singular(await executePlanned({ schema, document, rootValue: makeRoot() }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ users: [{ id: 'a' }] });
  });

  it('4741569604 callable thenable from leaf method', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    function makeRoot() {
      const p = Promise.resolve('a');
      const fn = Object.assign(function () {}, { then: p.then.bind(p) });
      return {
        users: [
          {
            id() {
              return fn;
            },
          },
        ],
      };
    }
    const classic = singular(await executeClassic({ schema, document, rootValue: makeRoot() }));
    const planned = singular(await executePlanned({ schema, document, rootValue: makeRoot() }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ users: [{ id: 'a' }] });
  });

  it('4741569611 reuse negative thenable on method result', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    function makeRoot() {
      let thenReads = 0;
      // GraphQL String serialize uses valueOf (not toString) on objects.
      const obj: Record<string, unknown> = { valueOf: () => 'plain-id' };
      Object.defineProperty(obj, 'then', {
        configurable: true,
        enumerable: false,
        get() {
          thenReads += 1;
          if (thenReads === 1) return undefined;
          throw new Error('second-then-read');
        },
      });
      return {
        users: [
          {
            id() {
              return obj;
            },
          },
        ],
        getThenReads: () => thenReads,
      };
    }
    const c = makeRoot();
    const classic = singular(await executeClassic({ schema, document, rootValue: c }));
    const p = makeRoot();
    const planned = singular(await executePlanned({ schema, document, rootValue: p }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ users: [{ id: 'plain-id' }] });
    expect(planned.errors).toBeUndefined();
    expect(c.getThenReads()).toBe(1);
    expect(p.getThenReads()).toBe(1);
  });

  it('4741569631 nested then getter abort propagates', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { id } }');
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);

    function makeRoot(ac: AbortController) {
      const idVal: Record<string, unknown> = {};
      Object.defineProperty(idVal, 'then', {
        configurable: true,
        enumerable: false,
        get() {
          ac.abort(new Error('aborted-reason'));
          throw new Error('then-boom');
        },
      });
      return {
        user: {
          get id() {
            return idVal;
          },
        },
      };
    }

    const acC = new AbortController();
    await expect(
      Promise.resolve().then(() =>
        executeClassic({
          schema,
          document,
          rootValue: makeRoot(acC),
          signal: acC.signal,
        }),
      ),
    ).rejects.toThrow('aborted-reason');

    const acP = new AbortController();
    await expect(
      Promise.resolve().then(() =>
        execute({
          plan: plan as never,
          rootValue: makeRoot(acP),
          signal: acP.signal,
        }),
      ),
    ).rejects.toThrow('aborted-reason');
  });

  it('4741569648 fulfilled AggregateError CRITICAL from leaf-list', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          scores: {
            type: new GraphQLList(GraphQLInt),
            resolve() {
              const critical = new GraphQLError('crit', {
                extensions: { [CRITICAL_ERROR]: true },
              });
              return Promise.resolve(new AggregateError([critical], 'agg'));
            },
          },
          ok: { type: GraphQLString, resolve: () => 'yes' },
        },
      }),
    });
    const document = parse('{ scores ok }');
    const classic = singular(await executeClassic({ schema, document }));
    const planned = singular(await executePlanned({ schema, document }));
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
    expect(planned.errors?.[0]?.message).toBe('crit');
    expect(planned.errors?.[0]?.extensions?.[CRITICAL_ERROR]).toBe(true);
  });

  it('4741569668 retain first promised nested object field', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { profile: { type: Profile } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } } }');
    function makeRoot() {
      let reads = 0;
      return {
        user: {
          get profile() {
            reads += 1;
            if (reads === 1) return Promise.resolve({ id: 'a' });
            throw new Error('second profile read');
          },
        },
        getReads: () => reads,
      };
    }
    const c = makeRoot();
    const classic = singular(await executeClassic({ schema, document, rootValue: c }));
    const p = makeRoot();
    const planned = singular(await executePlanned({ schema, document, rootValue: p }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: { profile: { id: 'a' } } });
    expect(c.getReads()).toBe(1);
    expect(p.getReads()).toBe(1);
  });
});

describe('R42 classic parity (CR 6115823457)', () => {
  it('4741927049 instanceof Error throw stays at id leaf', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        id: { type: GraphQLString },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { id label } }');
    function makeRoot() {
      const proxy = new Proxy(
        {},
        {
          get(_t, prop) {
            if (prop === 'then') return undefined;
            return undefined;
          },
          getPrototypeOf() {
            throw new Error('proto-boom');
          },
        },
      );
      return {
        user: {
          label: 'keep-me',
          id() {
            return proxy;
          },
        },
      };
    }
    const classic = singular(await executeClassic({ schema, document, rootValue: makeRoot() }));
    const planned = singular(await executePlanned({ schema, document, rootValue: makeRoot() }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: { id: null, label: 'keep-me' } });
    expect(planned.errors?.[0]?.message).toBe('proto-boom');
    expect(planned.errors?.[0]?.path).toEqual(['user', 'id']);
  });

  it('4741927066 NonNull profile reject path includes profile', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: { profile: { type: new GraphQLNonNull(Profile) } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } } }');
    const rootValue = {
      user: {
        get profile() {
          return Promise.reject(new Error('offline'));
        },
      },
    };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: null });
    expect(planned.errors?.[0]?.message).toBe('offline');
    expect(planned.errors?.[0]?.path).toEqual(['user', 'profile']);
  });

  it('4741927079 AggregateError CRITICAL from retained profile promise', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        ok: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } ok } }');
    const critical = new GraphQLError('crit', {
      extensions: { [CRITICAL_ERROR]: true },
    });
    const rootValue = {
      user: {
        ok: 'yes',
        get profile() {
          return Promise.reject(new AggregateError([critical], 'agg'));
        },
      },
    };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
    expect(planned.errors?.[0]?.message).toBe('crit');
    expect(planned.errors?.[0]?.extensions?.[CRITICAL_ERROR]).toBe(true);
    expect(planned.errors?.[0]?.path).toEqual(['user', 'profile']);
  });

  it('4741927092 leaf-list method result classified once', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { scores: { type: new GraphQLList(GraphQLInt) } },
      }),
    });
    const document = parse('{ scores }');
    function makeRoot() {
      let thenReads = 0;
      const arr: number[] = Object.assign([1], {});
      Object.defineProperty(arr, 'then', {
        configurable: true,
        enumerable: false,
        get() {
          thenReads += 1;
          if (thenReads === 1) return undefined;
          throw new Error('second-then-read');
        },
      });
      return {
        scores() {
          return arr;
        },
        getThenReads: () => thenReads,
      };
    }
    const c = makeRoot();
    const classic = singular(await executeClassic({ schema, document, rootValue: c }));
    const p = makeRoot();
    const planned = singular(await executePlanned({ schema, document, rootValue: p }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ scores: [1] });
    expect(c.getThenReads()).toBe(1);
    expect(p.getThenReads()).toBe(1);
  });

  it('4741927108 fulfilled leaf-list iterator throw does not hang', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          scores: { type: new GraphQLList(GraphQLInt) },
          ok: { type: GraphQLString, resolve: () => 'yes' },
        },
      }),
    });
    const document = parse('{ scores ok }');
    function makeRoot() {
      return {
        scores() {
          return Promise.resolve(
            (function* () {
              yield new Promise(() => {
                /* never settles */
              });
              throw new Error('iter-boom');
            })(),
          );
        },
      };
    }
    const classic = singular(await executeClassic({ schema, document, rootValue: makeRoot() }));
    const planned = singular(await executePlanned({ schema, document, rootValue: makeRoot() }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ scores: null, ok: 'yes' });
    expect(planned.errors?.[0]?.message).toBe('iter-boom');
  });
});

describe('R43 classic parity (CR 4743690562–0610)', () => {
  it('4743690562 NonNull retained AggregateError CRITICAL → data null', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: new GraphQLNonNull(Profile) },
        ok: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } ok } }');
    const critical = new GraphQLError('crit', {
      extensions: { [CRITICAL_ERROR]: true },
    });
    const rootValue = {
      user: {
        ok: 'yes',
        get profile() {
          return Promise.reject(new AggregateError([critical], 'agg'));
        },
      },
    };
    const classic = singular(await executeClassic({ schema, document, rootValue }));
    const planned = singular(await executePlanned({ schema, document, rootValue }));
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
    expect(planned.errors?.[0]?.message).toBe('crit');
    expect(planned.errors?.[0]?.extensions?.[CRITICAL_ERROR]).toBe(true);
  });

  it('4743690581 AggregateError CRITICAL from instanceof probe → data null', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        id: { type: GraphQLString },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { id label } }');
    const critical = new GraphQLError('crit', {
      extensions: { [CRITICAL_ERROR]: true },
    });
    function makeRoot() {
      const proxy = new Proxy(
        {},
        {
          get(_t, prop) {
            if (prop === 'then') return undefined;
            return undefined;
          },
          getPrototypeOf() {
            throw new AggregateError([critical], 'agg');
          },
        },
      );
      return {
        user: {
          label: 'keep-me',
          id() {
            return proxy;
          },
        },
      };
    }
    const classic = singular(await executeClassic({ schema, document, rootValue: makeRoot() }));
    const planned = singular(await executePlanned({ schema, document, rootValue: makeRoot() }));
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
    expect(planned.errors?.[0]?.message).toBe('crit');
  });

  it('4743690597 leaf-list method result Error-probed once', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { scores: { type: new GraphQLList(GraphQLInt) } },
      }),
    });
    const document = parse('{ scores }');
    function makeRoot() {
      let protoReads = 0;
      const arr = [1];
      const proxy = new Proxy(arr, {
        get(t, prop, recv) {
          if (prop === 'then') return undefined;
          return Reflect.get(t, prop, recv);
        },
        getPrototypeOf() {
          protoReads += 1;
          if (protoReads === 1) return Array.prototype;
          throw new Error('second-proto');
        },
      });
      return {
        scores() {
          return proxy;
        },
        getProtoReads: () => protoReads,
      };
    }
    const c = makeRoot();
    const classic = singular(await executeClassic({ schema, document, rootValue: c }));
    const p = makeRoot();
    const planned = singular(await executePlanned({ schema, document, rootValue: p }));
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ scores: [1] });
    expect(c.getProtoReads()).toBe(1);
    expect(p.getProtoReads()).toBe(1);
  });

  it('4743690610 From walker no second unguarded Error probe', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        id: { type: GraphQLString },
        label: { type: GraphQLString },
        maybe: {
          type: new GraphQLObjectType({
            name: 'Maybe',
            fields: { x: { type: GraphQLString } },
          }),
        },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { maybe { x } id label } }');
    function makeRoot() {
      let maybeReads = 0;
      let protoReads = 0;
      const idProxy = new Proxy(
        {},
        {
          get(_t, prop) {
            if (prop === 'then') return undefined;
            return undefined;
          },
          getPrototypeOf() {
            protoReads += 1;
            if (protoReads === 1) return Object.prototype;
            throw new Error('second-proto');
          },
        },
      );
      return {
        user: {
          label: 'keep-me',
          get maybe() {
            maybeReads += 1;
            if (maybeReads === 1) {
              return function maybeMethod() {
                return { x: 'a' };
              };
            }
            return null;
          },
          id() {
            return idProxy;
          },
          getProtoReads: () => protoReads,
        },
      };
    }
    const c = makeRoot();
    const classic = singular(await executeClassic({ schema, document, rootValue: c }));
    const p = makeRoot();
    const planned = singular(await executePlanned({ schema, document, rootValue: p }));
    expect(planned.data).toEqual(classic.data);
    expect(planned.data).toEqual({
      user: { maybe: null, id: null, label: 'keep-me' },
    });
    expect(c.user.getProtoReads()).toBe(1);
    expect(p.user.getProtoReads()).toBe(1);
    expect(planned.errors?.some(e => e.message === 'second-proto')).toBeFalsy();
  });
});

// --- merged from execution-plan-r44-parity-test.ts ---
describe('R44 classic parity (CR 4756252276–2379)', () => {
  it('4756252284 disableErrorPropagation retained NonNull reject keeps siblings', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: new GraphQLNonNull(Profile) },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse(
      'query @experimental_disableErrorPropagation { user { profile { id } label } }',
    );
    const rootValue = {
      user: {
        label: 'keep',
        get profile() {
          return Promise.reject(new Error('offline'));
        },
      },
    };
    const classic = await executeClassic({ schema, document, rootValue });
    const planned = await executePlanned({ schema, document, rootValue });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: { profile: null, label: 'keep' } });
  });

  it('4756252292 direct-property Error probe stays at score leaf', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString },
          score: { type: GraphQLInt },
        },
      }),
    });
    const document = parse('{ ok score }');
    function makeRoot() {
      const proxy = new Proxy(
        {},
        {
          get(_t, prop) {
            if (prop === 'then') return undefined;
            return undefined;
          },
          getPrototypeOf() {
            throw new Error('proto-boom');
          },
        },
      );
      return { ok: 'yes', score: proxy };
    }
    const classic = await executeClassic({ schema, document, rootValue: makeRoot() });
    const planned = await executePlanned({ schema, document, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ ok: 'yes', score: null });
    expect(planned.errors?.[0]?.path).toEqual(['score']);
  });

  it('4756252305 root leaf method abort propagates', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { value: { type: GraphQLInt } },
      }),
    });
    const document = parse('{ value }');
    const ac = new AbortController();
    const rootValue = {
      value() {
        ac.abort(new Error('aborted-by-method'));
        throw new Error('method-throw');
      },
    };
    let classicErr: unknown;
    let plannedErr: unknown;
    try {
      await executeClassic({ schema, document, rootValue, signal: ac.signal });
    } catch (e) {
      classicErr = e;
    }
    const ac2 = new AbortController();
    const rootValue2 = {
      value() {
        ac2.abort(new Error('aborted-by-method'));
        throw new Error('method-throw');
      },
    };
    try {
      await executePlanned({ schema, document, rootValue: rootValue2, signal: ac2.signal });
    } catch (e) {
      plannedErr = e;
    }
    expect(plannedErr != null).toBe(classicErr != null);
  });

  it('4756252318 inline thenable settlement reads early id', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: {
        id: {
          type: GraphQLString,
          resolve(src: { box: { v: string } }) {
            return src.box.v;
          },
        },
      },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        mark: {
          type: GraphQLString,
          resolve(src: { box: { v: string } }) {
            src.box.v = 'late';
            return 'marked';
          },
        },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } mark } }');
    function makeRoot() {
      const box = { v: 'early' };
      const profile = {
        box,
        then(onFulfilled: (v: unknown) => unknown) {
          return onFulfilled({ box });
        },
      };
      return { user: { profile, box } };
    }
    const classic = await executeClassic({ schema, document, rootValue: makeRoot() });
    const planned = await executePlanned({ schema, document, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: { profile: { id: 'early' }, mark: 'marked' } });
  });

  it('4756252335 Error-with-then leaf-list property awaits', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { scores: { type: new GraphQLList(GraphQLInt) } },
      }),
    });
    const document = parse('{ scores }');
    const err = new Error('ignore-me') as Error & {
      then: (onFulfilled: (v: unknown) => unknown) => unknown;
    };
    err.then = (onFulfilled: (v: unknown) => unknown) => onFulfilled([1]);
    const rootValue = { scores: err };
    const classic = await executeClassic({ schema, document, rootValue });
    const planned = await executePlanned({ schema, document, rootValue });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ scores: [1] });
  });

  it('4756252357 NonNull leaf method null handled once (no Phase B restart)', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        id: { type: new GraphQLNonNull(GraphQLID) },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { id } }');
    function makeRoot() {
      let calls = 0;
      return {
        users: [
          {
            id() {
              calls += 1;
              if (calls === 1) return null;
              return 'second';
            },
            getCalls: () => calls,
          },
        ],
      };
    }
    const c = makeRoot();
    const classic = await executeClassic({ schema, document, rootValue: c });
    const p = makeRoot();
    const planned = await executePlanned({ schema, document, rootValue: p });
    expect(planned).toEqual(classic);
    expect(p.users[0].getCalls()).toBe(1);
    expect(planned.errors?.[0]?.path).toEqual(['users', 0, 'id']);
  });

  it('4756252369 retain first promised leaf-list through fallback', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        scores: { type: new GraphQLList(GraphQLInt) },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { scores } }');
    function makeRoot() {
      let reads = 0;
      return {
        user: {
          get scores() {
            reads += 1;
            if (reads === 1) return Promise.resolve([1]);
            throw new Error('second-read');
          },
          getReads: () => reads,
        },
      };
    }
    const c = makeRoot();
    const classic = await executeClassic({ schema, document, rootValue: c });
    const p = makeRoot();
    const planned = await executePlanned({ schema, document, rootValue: p });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: { scores: [1] } });
    expect(p.user.getReads()).toBe(1);
  });
});

// --- merged from execution-plan-r45-parity-test.ts ---
describe('R45 classic parity (CR 4756640656–0779)', () => {
  it('4756640656 root leaf method abort rejects with abort reason', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { value: { type: GraphQLInt } },
      }),
    });
    const document = parse('{ value }');
    const reasonC = new Error('aborted-classic');
    const reasonP = new Error('aborted-planned');
    const ac = new AbortController();
    const rootC = {
      value() {
        ac.abort(reasonC);
        throw new Error('method-throw');
      },
    };
    let classicErr: unknown;
    try {
      await executeClassic({ schema, document, rootValue: rootC, signal: ac.signal });
    } catch (e) {
      classicErr = e;
    }
    const ac2 = new AbortController();
    const rootP = {
      value() {
        ac2.abort(reasonP);
        throw new Error('method-throw');
      },
    };
    let plannedErr: unknown;
    try {
      await executePlanned({ schema, document, rootValue: rootP, signal: ac2.signal });
    } catch (e) {
      plannedErr = e;
    }
    expect(classicErr).toBe(reasonC);
    expect(plannedErr).toBe(reasonP);
  });

  it('4756640674 retained thenable returned reject chain observed', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    function makeRoot() {
      const profile = {
        then(onFulfilled: (v: unknown) => unknown) {
          onFulfilled({ id: 'a' });
          return Promise.reject(new Error('chain-reject'));
        },
      };
      return { user: { profile, label: 'keep' } };
    }
    const classic = await executeClassic({ schema, document, rootValue: makeRoot() });
    const planned = await executePlanned({ schema, document, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
  });

  it('4756640690 root leaf proto probe abort propagates', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString },
          score: { type: GraphQLInt },
        },
      }),
    });
    const document = parse('{ score }');
    const reasonC = new Error('aborted-proto-c');
    const reasonP = new Error('aborted-proto-p');
    function makeRoot(ac: AbortController, reason: Error) {
      return {
        score: new Proxy(
          {},
          {
            get(_t, prop) {
              if (prop === 'then') return undefined;
              return undefined;
            },
            getPrototypeOf() {
              ac.abort(reason);
              throw new Error('proto-boom');
            },
          },
        ),
      };
    }
    const ac = new AbortController();
    let classicErr: unknown;
    try {
      await executeClassic({
        schema,
        document,
        rootValue: makeRoot(ac, reasonC),
        signal: ac.signal,
      });
    } catch (e) {
      classicErr = e;
    }
    const ac2 = new AbortController();
    let plannedErr: unknown;
    try {
      await executePlanned({
        schema,
        document,
        rootValue: makeRoot(ac2, reasonP),
        signal: ac2.signal,
      });
    } catch (e) {
      plannedErr = e;
    }
    expect(classicErr).toBe(reasonC);
    expect(plannedErr).toBe(reasonP);
  });

  it('4756640704 root leaf AggregateError CRITICAL from proto probe', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString },
          score: { type: GraphQLInt },
        },
      }),
    });
    const document = parse('{ ok score }');
    const critical = new GraphQLError('crit', {
      extensions: { [CRITICAL_ERROR]: true },
    });
    function makeRoot() {
      return {
        ok: 'yes',
        score: new Proxy(
          {},
          {
            get(_t, prop) {
              if (prop === 'then') return undefined;
              return undefined;
            },
            getPrototypeOf() {
              throw new AggregateError([critical], 'agg');
            },
          },
        ),
      };
    }
    const classic = await executeClassic({ schema, document, rootValue: makeRoot() });
    const planned = await executePlanned({ schema, document, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
    expect(planned.data).toBeNull();
  });

  it('4756640713 sync Error from retained thenable stays at profile', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    function makeRoot() {
      const profile = {
        then(onFulfilled: (v: unknown) => unknown) {
          return onFulfilled(new Error('offline'));
        },
      };
      return { user: { profile, label: 'keep' } };
    }
    const classic = await executeClassic({ schema, document, rootValue: makeRoot() });
    const planned = await executePlanned({ schema, document, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: { profile: null, label: 'keep' } });
  });

  it('4756640729 inline leaf-list thenable before sibling', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        scores: { type: new GraphQLList(GraphQLInt) },
        mark: {
          type: GraphQLString,
          resolve(src: { box: { v: number } }) {
            src.box.v = 2;
            return 'marked';
          },
        },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { scores mark } }');
    function makeRoot() {
      const box = { v: 1 };
      const scores = {
        then(onFulfilled: (v: unknown) => unknown) {
          return onFulfilled([
            {
              valueOf() {
                return box.v;
              },
            },
          ]);
        },
      };
      return { user: { scores, box } };
    }
    const classic = await executeClassic({ schema, document, rootValue: makeRoot() });
    const planned = await executePlanned({ schema, document, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
  });

  it('4756640736/4756896918 nested leaf-list runner waits for pending item', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        scores: { type: new GraphQLList(new GraphQLNonNull(GraphQLInt)) },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { scores } }');
    let resolveItem!: (v: number) => void;
    const pending = new Promise<number>(r => {
      resolveItem = r;
    });
    const rootValue = {
      user: {
        get scores() {
          return Promise.resolve([pending]);
        },
      },
    };
    const classicP = executeClassic({ schema, document, rootValue });
    const plannedP = executePlanned({ schema, document, rootValue });
    await Promise.resolve();
    let plannedSettledEarly = false;
    const earlySettleProbe = plannedP.then(
      () => {
        plannedSettledEarly = true;
      },
      () => {
        plannedSettledEarly = true;
      },
    );
    // Drain the microtask queue (and one macrotask) so an early response
    // settlement cannot hide behind a pending Promise.resolve sample.
    await new Promise<void>(r => setImmediate(r));
    expect(plannedSettledEarly).toBe(false);
    // Keep the probe referenced so eslint does not flag a floating thenable.
    expect(earlySettleProbe).toBeInstanceOf(Promise);
    resolveItem(1);
    const classic = await classicP;
    const planned = await plannedP;
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: { scores: [1] } });

    let rejectItem!: (e: Error) => void;
    const pendingReject = new Promise<number>((_r, j) => {
      rejectItem = j;
    });
    const rootReject = {
      user: {
        get scores() {
          return Promise.resolve([pendingReject]);
        },
      },
    };
    const classicR = executeClassic({ schema, document, rootValue: rootReject });
    const plannedR = executePlanned({ schema, document, rootValue: rootReject });
    await Promise.resolve();
    rejectItem(new Error('item-boom'));
    const classicReject = await classicR;
    const plannedReject = await plannedR;
    expect(plannedReject).toEqual(classicReject);
    expect(plannedReject.data).toEqual({ user: { scores: null } });
    expect(plannedReject.errors?.[0]?.path).toEqual(['user', 'scores', 0]);
  });

  it('4756640745 leaf-list property negative then classified once', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { scores: { type: new GraphQLList(GraphQLInt) } },
      }),
    });
    const document = parse('{ scores }');
    function makeRoot() {
      let thenReads = 0;
      const arr: number[] = Object.assign([1], {});
      Object.defineProperty(arr, 'then', {
        configurable: true,
        enumerable: false,
        get() {
          thenReads += 1;
          if (thenReads === 1) return undefined;
          throw new Error('second-then');
        },
      });
      return {
        scores: arr,
        getThenReads: () => thenReads,
      };
    }
    const c = makeRoot();
    const classic = await executeClassic({ schema, document, rootValue: c });
    const p = makeRoot();
    const planned = await executePlanned({ schema, document, rootValue: p });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ scores: [1] });
    expect(p.getThenReads()).toBe(1);
  });

  it('4756640757 leaf-list property Error probe once', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { scores: { type: new GraphQLList(GraphQLInt) } },
      }),
    });
    const document = parse('{ scores }');
    function makeRoot() {
      let protoReads = 0;
      const arr = [1];
      const proxy = new Proxy(arr, {
        get(t, prop, recv) {
          if (prop === 'then') return undefined;
          return Reflect.get(t, prop, recv);
        },
        getPrototypeOf() {
          protoReads += 1;
          if (protoReads === 1) return Array.prototype;
          throw new Error('second-proto');
        },
      });
      return { scores: proxy, getProtoReads: () => protoReads };
    }
    const c = makeRoot();
    const classic = await executeClassic({ schema, document, rootValue: c });
    const p = makeRoot();
    const planned = await executePlanned({ schema, document, rootValue: p });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ scores: [1] });
    expect(p.getProtoReads()).toBe(1);
  });

  it('4756640779 PreCR counts sync completed object thenable', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: {
          type: GraphQLString,
          args: { flag: { type: new GraphQLNonNull(GraphQLString) } },
          resolve: () => 'L',
        },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { users: { type: new GraphQLList(User) } },
      }),
    });
    const document = parse('{ users { profile { id } label(flag: true) } }');
    function makeRoot() {
      let profileReads = 0;
      const profile = {
        then(onFulfilled: (v: unknown) => unknown) {
          return onFulfilled({ id: 'a' });
        },
      };
      return {
        users: [
          {
            get profile() {
              profileReads += 1;
              if (profileReads === 1) return profile;
              throw new Error('second-profile');
            },
            getReads: () => profileReads,
          },
        ],
      };
    }
    const c = makeRoot();
    const classic = await executeClassic({ schema, document, rootValue: c });
    const p = makeRoot();
    const planned = await executePlanned({ schema, document, rootValue: p });
    expectExecutionParity(planned, classic);
    expect(p.users[0].getReads()).toBe(1);
  });
});

// --- merged from execution-plan-r46-parity-test.ts ---
describe('R46 classic parity (CR 4756896936–6994)', () => {
  it('4756896936 returned chain then-getter throw nulls profile', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    function makeRoot() {
      const profile = {
        then(onFulfilled: (v: unknown) => unknown) {
          const fulfilled = onFulfilled({ id: 'a' });
          return {
            get then() {
              throw new Error('chain-then-get');
            },
            // satisfy PromiseLike shape for typing without being used
            value: fulfilled,
          };
        },
      };
      return { user: { profile, label: 'keep' } };
    }
    const classic = await executeClassic({ schema, document, rootValue: makeRoot() });
    const planned = await executePlanned({ schema, document, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
    expect(planned.data).toEqual({ user: { profile: null, label: 'keep' } });
  });

  it('4756896963 returned chain then() throw before sibling mark', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLID } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        mark: {
          type: GraphQLString,
          resolve() {
            throw new Error('mark-boom');
          },
        },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } mark } }');
    function makeRoot() {
      const profile = {
        then(onFulfilled: (v: unknown) => unknown) {
          onFulfilled({ id: 'a' });
          return {
            then() {
              throw new Error('chain-then-throw');
            },
          };
        },
      };
      return { user: { profile } };
    }
    const classic = await executeClassic({ schema, document, rootValue: makeRoot() });
    const planned = await executePlanned({ schema, document, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
    expect(classic.errors?.map(e => e.message)).toEqual(['chain-then-throw', 'mark-boom']);
    expect(planned.errors?.map(e => e.message)).toEqual(['chain-then-throw', 'mark-boom']);
  });

  it('4756896994 leaf-list retain abort in then rejects with abort reason', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        scores: { type: new GraphQLList(GraphQLInt) },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { scores } }');
    const reasonC = new Error('aborted-scores-c');
    const reasonP = new Error('aborted-scores-p');
    function makeRoot(ac: AbortController, reason: Error) {
      return {
        user: {
          scores: {
            then() {
              ac.abort(reason);
              throw new Error('scores-then-throw');
            },
          },
        },
      };
    }
    const ac = new AbortController();
    let classicErr: unknown;
    try {
      await executeClassic({
        schema,
        document,
        rootValue: makeRoot(ac, reasonC),
        signal: ac.signal,
      });
    } catch (e) {
      classicErr = e;
    }
    const ac2 = new AbortController();
    let plannedErr: unknown;
    try {
      await executePlanned({
        schema,
        document,
        rootValue: makeRoot(ac2, reasonP),
        signal: ac2.signal,
      });
    } catch (e) {
      plannedErr = e;
    }
    expect(classicErr).toBe(reasonC);
    expect(plannedErr).toBe(reasonP);
  });
});

// --- CR 4757806177 / 4757806187 ---
describe('R47 classic parity (CR 4757806177–6187)', () => {
  it('4757806177 returned chain then(resolve) inline stays executeSync', () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLString } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    const completed = { id: 'p1' };
    function makeRoot() {
      return {
        user: {
          label: 'keep',
          profile: {
            then(onFulfilled?: (v: unknown) => unknown) {
              const next = onFulfilled ? onFulfilled(completed) : completed;
              return {
                then(resolve?: (v: unknown) => unknown) {
                  return resolve ? resolve(next) : next;
                },
              };
            },
          },
        },
      };
    }
    // Force true classic — executeSync(document) can auto-plan when enabled.
    const classicCtx = buildExecutionContext({ schema, document, rootValue: makeRoot() }, null);
    if (!('schema' in classicCtx)) {
      throw new Error('unexpected validation errors');
    }
    const classic = executeImpl(classicCtx);
    expect(classic).not.toBeInstanceOf(Promise);
    const plan = compileExecutionPlan({ schema, document });
    expect(isExecutionPlan(plan)).toBe(true);
    const planned = executeSync({ plan: plan as never, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
    expect((planned as SingularExecutionResult).data).toEqual({
      user: { profile: { id: 'p1' }, label: 'keep' },
    });
  });

  it('4758881555 thenable returning null without callback stays sync null', () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLString } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    function makeRoot() {
      return {
        user: {
          label: 'keep',
          profile: {
            then() {
              return null;
            },
          },
        },
      };
    }
    const classicCtx = buildExecutionContext({ schema, document, rootValue: makeRoot() }, null);
    if (!('schema' in classicCtx)) {
      throw new Error('unexpected validation errors');
    }
    const classic = executeImpl(classicCtx);
    expect(classic).not.toBeInstanceOf(Promise);
    const plan = compileExecutionPlan({ schema, document });
    const planned = executeSync({ plan: plan as never, rootValue: makeRoot() });
    expect(planned).toEqual(classic);
    expect((planned as SingularExecutionResult).data).toEqual({
      user: { profile: null, label: 'keep' },
    });
    expect((planned as SingularExecutionResult).errors).toBeUndefined();
  });

  it('4758881537 returned chain late reject after inline fulfill is joined', async () => {
    const Profile = new GraphQLObjectType({
      name: 'Profile',
      fields: { id: { type: GraphQLString } },
    });
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        profile: { type: Profile },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { profile { id } label } }');
    const completed = { id: 'p1' };
    function makeRoot() {
      return {
        user: {
          label: 'keep',
          profile: {
            then(onFulfilled?: (v: unknown) => unknown) {
              const next = onFulfilled ? onFulfilled(completed) : completed;
              return {
                then(resolve?: (v: unknown) => unknown) {
                  if (resolve) resolve(next);
                  return Promise.reject(new Error('late-reject'));
                },
              };
            },
          },
        },
      };
    }
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => {
      unhandled.push(r);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const plan = compileExecutionPlan({ schema, document });
      expect(isExecutionPlan(plan)).toBe(true);
      const planned = singular(await execute({ plan: plan as never, rootValue: makeRoot() }));
      await new Promise<void>(r => setImmediate(r));
      expect(unhandled).toEqual([]);
      expect(planned.data).toEqual({ user: { profile: null, label: 'keep' } });
      expect(planned.errors?.[0]?.message).toBe('late-reject');
      expect(planned.errors?.[0]?.path).toEqual(['user', 'profile']);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('4757806187 inline leaf-list thenable keeps fieldValue through async handoff', async () => {
    const User = new GraphQLObjectType({
      name: 'User',
      fields: {
        scores: { type: new GraphQLList(new GraphQLNonNull(GraphQLInt)) },
        label: { type: GraphQLString },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { user: { type: User } },
      }),
    });
    const document = parse('{ user { scores label } }');
    let resolveItem!: (v: number) => void;
    const pending = new Promise<number>(r => {
      resolveItem = r;
    });
    const scores = {
      then(onFulfilled?: (v: unknown) => unknown) {
        return onFulfilled ? onFulfilled([pending]) : [pending];
      },
    };
    const rootValue = { user: { scores, label: 'ok' } };
    const classicP = executeClassic({ schema, document, rootValue });
    const plannedP = executePlanned({ schema, document, rootValue });
    await new Promise<void>(r => setImmediate(r));
    resolveItem(1);
    const classic = await classicP;
    const planned = await plannedP;
    expectExecutionParity(planned, classic);
    expect(planned.data).toEqual({ user: { scores: [1], label: 'ok' } });
  });
});
