/** R45 classic/planned locks for CR 4756640656–0779 (efda81c94 review). */
import {
  GraphQLError,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  parse,
} from 'graphql';
import {
  CRITICAL_ERROR,
  execute,
  setExecutionPlanningEnabled,
  type SingularExecutionResult,
} from '../../execute.js';

function singular(r: unknown): SingularExecutionResult {
  if (r && typeof r === 'object' && 'initialResult' in (r as object)) {
    throw new Error('unexpected incremental');
  }
  return r as SingularExecutionResult;
}

async function executeClassic(
  args: Parameters<typeof execute>[0],
): Promise<SingularExecutionResult> {
  setExecutionPlanningEnabled(false);
  try {
    return singular(await execute(args));
  } finally {
    setExecutionPlanningEnabled(true);
  }
}

async function executePlanned(
  args: Parameters<typeof execute>[0],
): Promise<SingularExecutionResult> {
  setExecutionPlanningEnabled(true);
  return singular(await execute(args));
}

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
    await Promise.resolve();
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
    expect(planned).toEqual(classic);
    expect(p.users[0].getReads()).toBe(1);
  });
});
