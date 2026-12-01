/** R44 classic/planned locks for CR 4756252276–2369 (e6b54 review). */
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
