/** R46 classic/planned locks for CR 4756896936–6994 (276269 review). */
import {
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  parse,
} from 'graphql';
import {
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
