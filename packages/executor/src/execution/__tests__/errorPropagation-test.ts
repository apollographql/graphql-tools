import { buildSchema, parse } from 'graphql';
import { expectJSON } from '../../__testUtils__/expectJSON.js';
import { execute } from '../execute.js';

/**
 * Ported from graphql-js 17 `src/execution/__tests__/errorPropagation-test.ts`.
 */

const schema = buildSchema(`
  type Query {
    foo: Int!
    user: User
  }

  type User {
    id: ID!
    name: String!
    tags: [String!]!
    stream: [String!]
  }

  directive @experimental_disableErrorPropagation on QUERY | MUTATION | SUBSCRIPTION
`);

const rootValue = {
  foo() {
    throw new Error('bar');
  },
  user: {
    id: '1',
    name() {
      throw new Error('name');
    },
    tags: ['a', null],
  },
};

function executeQuery(query: string) {
  return execute({ schema, document: parse(query), rootValue });
}

function rejectingIterable() {
  const iterator = {
    returned: false,
    calls: 0,
    next() {
      iterator.calls++;
      return iterator.calls === 1
        ? Promise.resolve({ done: false, value: 'a' })
        : Promise.reject(new Error('next'));
    },
    return() {
      iterator.returned = true;
      return Promise.resolve({ done: true, value: undefined });
    },
    [Symbol.asyncIterator]: () => iterator,
  };
  return iterator;
}

describe('Execute: error propagation', () => {
  it('with `@experimental_disableErrorPropagation` returns null', async () => {
    const result = await executeQuery(`
      query getFoo @experimental_disableErrorPropagation {
        foo
      }
    `);
    expectJSON(result).toDeepEqual({
      data: { foo: null },
      errors: [{ message: 'bar', path: ['foo'], locations: [{ line: 3, column: 9 }] }],
    });
  });

  it('without `@experimental_disableErrorPropagation` propagates the error', async () => {
    const result = await executeQuery(`
      query getFoo {
        foo
      }
    `);
    expectJSON(result).toDeepEqual({
      data: null,
      errors: [{ message: 'bar', path: ['foo'], locations: [{ line: 3, column: 9 }] }],
    });
  });

  it('with `@experimental_disableErrorPropagation` keeps the parent of a failed non-null field', async () => {
    const result = await executeQuery(`
      query getUser @experimental_disableErrorPropagation {
        user {
          id
          name
          tags
        }
      }
    `);
    expectJSON(result).toDeepEqual({
      data: { user: { id: '1', name: null, tags: ['a', null] } },
      errors: [
        { message: 'name', path: ['user', 'name'], locations: [{ line: 5, column: 11 }] },
        {
          message: 'Cannot return null for non-nullable field User.tags.',
          path: ['user', 'tags', 1],
          locations: [{ line: 6, column: 11 }],
        },
      ],
    });
  });

  it('without `@experimental_disableErrorPropagation` nulls the parent of a failed non-null field', async () => {
    const result = await executeQuery(`
      query getUser {
        user {
          id
          name
        }
      }
    `);
    expectJSON(result).toDeepEqual({
      data: { user: null },
      errors: [{ message: 'name', path: ['user', 'name'], locations: [{ line: 5, column: 11 }] }],
    });
  });

  it('with `@experimental_disableErrorPropagation` closes a stream whose `next()` rejects', async () => {
    const iterable = rejectingIterable();
    const result = await execute({
      schema,
      document: parse(`
        query getStream @experimental_disableErrorPropagation {
          user {
            stream @stream(initialCount: 1)
          }
        }
      `),
      rootValue: { user: { ...rootValue.user, stream: iterable } },
    });
    if (!('initialResult' in result)) throw new Error('Expected an incremental result');
    const subsequent: unknown[] = [];
    for await (const payload of result.subsequentResults) subsequent.push(payload);
    expectJSON(subsequent).toDeepEqual([
      {
        incremental: [
          {
            items: [null],
            path: ['user', 'stream', 1],
            errors: [
              {
                message: 'next',
                path: ['user', 'stream', 1],
                locations: [{ line: 4, column: 13 }],
              },
            ],
          },
        ],
        hasNext: false,
      },
    ]);
    expect(iterable.returned).toBe(true);
  });
});
