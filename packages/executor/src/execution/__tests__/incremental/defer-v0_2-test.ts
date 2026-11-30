import {
  buildSchema,
  DocumentNode,
  GraphQLID,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  parse,
} from 'graphql';
import { mergeIncrementalResult } from '@graphql-tools/utils';
import { expectJSON } from '../../../__testUtils__/expectJSON.js';
import { resolveOnNextTick } from '../../../__testUtils__/resolveOnNextTick.js';
import type {
  InitialIncrementalExecutionResult,
  SubsequentIncrementalExecutionResult,
} from '../../execute.js';
import { execute } from '../../execute.js';

/**
 * Payload-format cases ported from graphql-js 17
 * `src/execution/incremental/__tests__/defer-test.ts`
 * (experimental incremental spec v0.2).
 */

const friendType = new GraphQLObjectType({
  fields: {
    id: { type: GraphQLID },
    name: { type: GraphQLString },
    nonNullName: { type: new GraphQLNonNull(GraphQLString) },
  },
  name: 'Friend',
});

const friends = [
  { name: 'Han', id: 2 },
  { name: 'Leia', id: 3 },
  { name: 'C-3PO', id: 4 },
];

const hero = { name: 'Luke', id: 1, friends };

const heroType = new GraphQLObjectType({
  fields: {
    id: { type: GraphQLID },
    name: { type: GraphQLString },
    slowField: {
      type: GraphQLString,
      resolve: async () => {
        await resolveOnNextTick();
        return 'slow';
      },
    },
    nonNullName: { type: new GraphQLNonNull(GraphQLString) },
    friends: { type: new GraphQLList(friendType) },
  },
  name: 'Hero',
});

const query = new GraphQLObjectType({
  fields: {
    hero: { type: heroType },
  },
  name: 'Query',
});

const schema = new GraphQLSchema({ query });

async function complete(document: DocumentNode, rootValue: unknown = { hero }) {
  const result = await execute({
    schema,
    document,
    rootValue,
    incrementalSpec: 'v0.2',
  });

  if ('initialResult' in result) {
    const results: Array<InitialIncrementalExecutionResult | SubsequentIncrementalExecutionResult> =
      [result.initialResult];
    for await (const patch of result.subsequentResults) {
      results.push(patch);
    }
    return results;
  }
  return result;
}

describe('Execute: defer directive (incremental spec v0.2)', () => {
  it('Can defer fragments containing scalar types', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          id
          ...NameFragment @defer
        }
      }
      fragment NameFragment on Hero {
        name
      }
    `);
    const result = await complete(document);

    expectJSON(result).toDeepEqual([
      {
        data: {
          hero: {
            id: '1',
          },
        },
        pending: [{ id: '0', path: ['hero'] }],
        hasNext: true,
      },
      {
        incremental: [
          {
            data: {
              name: 'Luke',
            },
            id: '0',
          },
        ],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('Returns label from defer directive', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          id
          ...NameFragment @defer(label: "defer-label")
        }
      }
      fragment NameFragment on Hero {
        name
      }
    `);
    const result = await complete(document);

    expectJSON(result).toDeepEqual([
      {
        data: {
          hero: {
            id: '1',
          },
        },
        pending: [{ id: '0', path: ['hero'], label: 'defer-label' }],
        hasNext: true,
      },
      {
        incremental: [
          {
            data: {
              name: 'Luke',
            },
            id: '0',
          },
        ],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('Treats null defer label the same as no label', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          id
          ...NameFragment @defer(label: null)
        }
      }
      fragment NameFragment on Hero {
        name
      }
    `);
    const result = await complete(document);

    expectJSON(result).toDeepEqual([
      {
        data: { hero: { id: '1' } },
        pending: [{ id: '0', path: ['hero'] }],
        hasNext: true,
      },
      {
        incremental: [
          {
            data: { name: 'Luke' },
            id: '0',
          },
        ],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('Can disable defer using if argument', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          id
          ...NameFragment @defer(if: false)
        }
      }
      fragment NameFragment on Hero {
        name
      }
    `);
    const result = await complete(document);

    expectJSON(result).toDeepEqual({
      data: {
        hero: {
          id: '1',
          name: 'Luke',
        },
      },
    });
  });

  it('Does not disable defer with null if argument', async () => {
    const document = parse(`
      query HeroNameQuery($shouldDefer: Boolean) {
        hero {
          id
          ...NameFragment @defer(if: $shouldDefer)
        }
      }
      fragment NameFragment on Hero {
        name
      }
    `);
    const result = await complete(document);
    expectJSON(result).toDeepEqual([
      {
        data: { hero: { id: '1' } },
        pending: [{ id: '0', path: ['hero'] }],
        hasNext: true,
      },
      {
        incremental: [
          {
            data: { name: 'Luke' },
            id: '0',
          },
        ],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('Can defer fragments on the top level Query field', async () => {
    const document = parse(`
      query HeroNameQuery {
        ...QueryFragment @defer(label: "DeferQuery")
      }
      fragment QueryFragment on Query {
        hero {
          id
        }
      }
    `);
    const result = await complete(document);

    expectJSON(result).toDeepEqual([
      {
        data: {},
        pending: [{ id: '0', path: [], label: 'DeferQuery' }],
        hasNext: true,
      },
      {
        incremental: [
          {
            data: {
              hero: {
                id: '1',
              },
            },
            id: '0',
          },
        ],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('Can defer a fragment within an already deferred fragment', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          ...TopFragment @defer(label: "DeferTop")
        }
      }
      fragment TopFragment on Hero {
        id
        ...NestedFragment @defer(label: "DeferNested")
      }
      fragment NestedFragment on Hero {
        friends {
          name
        }
      }
    `);
    const result = await complete(document);

    expectJSON(result).toDeepEqual([
      {
        data: {
          hero: {},
        },
        pending: [{ id: '0', path: ['hero'], label: 'DeferTop' }],
        hasNext: true,
      },
      {
        pending: [{ id: '1', path: ['hero'], label: 'DeferNested' }],
        incremental: [
          {
            data: {
              id: '1',
            },
            id: '0',
          },
          {
            data: {
              friends: [{ name: 'Han' }, { name: 'Leia' }, { name: 'C-3PO' }],
            },
            id: '1',
          },
        ],
        completed: [{ id: '0' }, { id: '1' }],
        hasNext: false,
      },
    ]);
  });

  it('announces a nested defer before delivering a grandchild that finished first', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          ...D1 @defer(label: "DeferD1")
        }
      }
      fragment D1 on Hero {
        id
        ...D2 @defer(label: "DeferD2")
      }
      fragment D2 on Hero {
        slowField
        ...D3 @defer(label: "DeferD3")
      }
      fragment D3 on Hero {
        friends {
          name
        }
      }
    `);
    const result = await complete(document);
    const payloads = result as Array<
      InitialIncrementalExecutionResult | SubsequentIncrementalExecutionResult
    >;

    const pendingIds = new Set<string>();
    for (const payload of payloads) {
      for (const pending of payload.pending ?? []) {
        pendingIds.add(pending.id);
      }
      for (const patch of payload.incremental ?? []) {
        expect(patch.id).toBeDefined();
        expect(pendingIds.has(patch.id as string)).toBe(true);
      }
      for (const entry of payload.completed ?? []) {
        expect(pendingIds.has(entry.id)).toBe(true);
      }
    }

    const initial = payloads[0];
    const executionResult = {
      data: 'data' in initial ? initial.data : undefined,
    };
    mergeIncrementalResult({
      incrementalResult: { pending: initial.pending },
      executionResult,
    });
    for (const payload of payloads.slice(1)) {
      mergeIncrementalResult({ incrementalResult: payload, executionResult });
    }
    expect(executionResult.data).toEqual({
      hero: {
        id: '1',
        slowField: 'slow',
        friends: [{ name: 'Han' }, { name: 'Leia' }, { name: 'C-3PO' }],
      },
    });
  });

  it('Does not emit empty defer fragments', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          ... @defer {
            name @skip(if: true)
          }
        }
      }
    `);
    const result = await complete(document);
    expectJSON(result).toDeepEqual({
      data: {
        hero: {},
      },
    });
  });

  it('Emits children of empty defer fragments', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          ... @defer {
            ... @defer {
              name
            }
          }
        }
      }
    `);
    const result = await complete(document);
    expectJSON(result).toDeepEqual([
      {
        data: {
          hero: {},
        },
        pending: [{ id: '0', path: ['hero'] }],
        hasNext: true,
      },
      {
        incremental: [{ data: { name: 'Luke' }, id: '0' }],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('keeps an empty list in a deferred payload', async () => {
    const result = await complete(parse('{ hero { ... @defer { friends { name } } } }'), {
      hero: { friends: [] },
    });
    expectJSON(result).toDeepEqual([
      {
        data: { hero: {} },
        pending: [{ id: '0', path: ['hero'] }],
        hasNext: true,
      },
      {
        incremental: [{ data: { friends: [] }, id: '0' }],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('keeps a placeholder object when all subfields are deferred further', async () => {
    const result = await complete(parse('{ ... @defer { hero { ... @defer { name } } } }'));
    expectJSON(result).toDeepEqual([
      {
        data: {},
        pending: [{ id: '0', path: [] }],
        hasNext: true,
      },
      {
        pending: [{ id: '1', path: ['hero'] }],
        incremental: [{ data: { hero: {} }, id: '0' }],
        completed: [{ id: '0' }],
        hasNext: true,
      },
      {
        incremental: [{ data: { name: 'Luke' }, id: '1' }],
        completed: [{ id: '1' }],
        hasNext: false,
      },
    ]);
  });

  it('completes overlapping sibling @defer labels', async () => {
    const result = await complete(
      parse(`
        {
          hero {
            ... @defer(label: "A") { id name }
            ... @defer(label: "B") { id }
          }
        }
      `),
    );
    expectJSON(result).toDeepEqual([
      {
        data: { hero: {} },
        pending: [
          { id: '0', path: ['hero'], label: 'A' },
          { id: '1', path: ['hero'], label: 'B' },
        ],
        hasNext: true,
      },
      {
        incremental: [
          { data: { id: '1', name: 'Luke' }, id: '0' },
          { data: { id: '1' }, id: '1' },
        ],
        completed: [{ id: '0' }, { id: '1' }],
        hasNext: false,
      },
    ]);
  });

  it('Can separately emit defer fragments with different labels with varying fields', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          ... @defer(label: "DeferID") {
            id
          }
          ... @defer(label: "DeferName") {
            name
          }
        }
      }
    `);
    const result = await complete(document);
    expectJSON(result).toDeepEqual([
      {
        data: {
          hero: {},
        },
        pending: [
          { id: '0', path: ['hero'], label: 'DeferID' },
          { id: '1', path: ['hero'], label: 'DeferName' },
        ],
        hasNext: true,
      },
      {
        incremental: [
          { data: { id: '1' }, id: '0' },
          { data: { name: 'Luke' }, id: '1' },
        ],
        completed: [{ id: '0' }, { id: '1' }],
        hasNext: false,
      },
    ]);
  });

  it('Can defer an inline fragment', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          id
          ... on Hero @defer {
            name
          }
        }
      }
    `);
    const result = await complete(document);
    expectJSON(result).toDeepEqual([
      {
        data: { hero: { id: '1' } },
        pending: [{ id: '0', path: ['hero'] }],
        hasNext: true,
      },
      {
        incremental: [
          {
            data: { name: 'Luke' },
            id: '0',
          },
        ],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('Can deduplicate multiple defers on the same object', async () => {
    const document = parse(`
      query {
        hero {
          friends {
            ... @defer {
              ...FriendFrag
              ... @defer {
                ...FriendFrag
              }
            }
          }
        }
      }

      fragment FriendFrag on Friend {
        id
        name
      }
    `);
    const result = await complete(document);
    expectJSON(result).toDeepEqual([
      {
        data: { hero: { friends: [{}, {}, {}] } },
        pending: [
          { id: '0', path: ['hero', 'friends', 0] },
          { id: '1', path: ['hero', 'friends', 1] },
          { id: '2', path: ['hero', 'friends', 2] },
        ],
        hasNext: true,
      },
      {
        incremental: [
          { data: { id: '2', name: 'Han' }, id: '0' },
          { data: { id: '3', name: 'Leia' }, id: '1' },
          { data: { id: '4', name: 'C-3PO' }, id: '2' },
        ],
        completed: [{ id: '0' }, { id: '1' }, { id: '2' }],
        hasNext: false,
      },
    ]);
  });

  it('Handles errors thrown in deferred fragments', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          id
          ...NameFragment @defer
        }
      }
      fragment NameFragment on Hero {
        name
      }
    `);
    const result = await complete(document, {
      hero: {
        ...hero,
        name: () => {
          throw new Error('bad');
        },
      },
    });
    expectJSON(result).toDeepEqual([
      {
        data: { hero: { id: '1' } },
        pending: [{ id: '0', path: ['hero'] }],
        hasNext: true,
      },
      {
        incremental: [
          {
            data: { name: null },
            id: '0',
            errors: [
              {
                message: 'bad',
                locations: [{ line: 9, column: 9 }],
                path: ['hero', 'name'],
              },
            ],
          },
        ],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  });

  it('Handles non-nullable errors thrown in deferred fragments', async () => {
    const document = parse(`
      query HeroNameQuery {
        hero {
          id
          ...NameFragment @defer
        }
      }
      fragment NameFragment on Hero {
        nonNullName
      }
    `);
    const result = await complete(document, {
      hero: {
        ...hero,
        nonNullName: () => null,
      },
    });
    expectJSON(result).toDeepEqual([
      {
        data: { hero: { id: '1' } },
        pending: [{ id: '0', path: ['hero'] }],
        hasNext: true,
      },
      {
        completed: [
          {
            id: '0',
            errors: [
              {
                message: 'Cannot return null for non-nullable field Hero.nonNullName.',
                locations: [{ line: 9, column: 9 }],
                path: ['hero', 'nonNullName'],
              },
            ],
          },
        ],
        hasNext: false,
      },
    ]);
  });

  it('does not split deferred fragments in repeated list items when nested fields are async', async () => {
    const listSchema = buildSchema(`
      directive @defer(if: Boolean = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { parents: [Parent!]! }
      type Parent { items: [Item!]! }
      type Item { id: ID!, detail: Detail!, summary: Detail!, image: Detail! }
      type Detail { text: String! }
    `);
    const parents = ['a', 'b'].map(parent => ({
      items: ['1', '2', '3'].map(item => {
        const id = parent + item;
        return {
          id,
          detail: () => Promise.resolve({ text: id }),
          summary: () => Promise.resolve({ text: id }),
          image: () => Promise.resolve({ text: id }),
        };
      }),
    }));
    const result = await execute({
      schema: listSchema,
      document: parse(`{
        parents {
          items {
            id
            ... @defer(label: "Detail") { detail { text } }
            ... @defer(label: "Summary") { summary { text } }
            ... @defer(label: "Image") { image { text } }
          }
        }
      }`),
      rootValue: { parents },
      incrementalSpec: 'v0.2',
    });

    expect('initialResult' in result).toBe(true);
    if (!('initialResult' in result)) {
      return;
    }

    const payloads: Array<
      InitialIncrementalExecutionResult | SubsequentIncrementalExecutionResult
    > = [result.initialResult];
    for await (const part of result.subsequentResults) {
      payloads.push(part);
    }

    const pending = payloads.flatMap(payload => [...(payload.pending ?? [])]);
    const incremental = payloads.flatMap(payload => [...(payload.incremental ?? [])]);

    expect(pending).toHaveLength(18);
    expect(incremental).toHaveLength(18);
    expect(pending.filter(entry => entry.path.length > 4)).toEqual([]);
    for (const entry of pending) {
      expect(entry.path).toEqual(['parents', expect.any(Number), 'items', expect.any(Number)]);
    }
    expect(pending.filter(entry => entry.label === 'Detail')).toHaveLength(6);
    expect(pending.filter(entry => entry.label === 'Summary')).toHaveLength(6);
    expect(pending.filter(entry => entry.label === 'Image')).toHaveLength(6);

    for (const patch of incremental) {
      expect(patch).toHaveProperty('data');
      const data = (patch as { data?: Record<string, { text: string }> }).data;
      expect(data).toBeDefined();
      const keys = Object.keys(data ?? {});
      expect(keys).toHaveLength(1);
      const field = keys[0];
      expect(['detail', 'summary', 'image']).toContain(field);
      expect(data?.[field]).toEqual({
        text: expect.stringMatching(/^[ab][123]$/),
      });
    }

    const executionResult: { data?: unknown } = {
      data: result.initialResult.data,
    };
    mergeIncrementalResult({
      incrementalResult: { pending: result.initialResult.pending },
      executionResult,
    });
    for (const payload of payloads.slice(1)) {
      mergeIncrementalResult({ incrementalResult: payload, executionResult });
    }
    expect(executionResult.data).toEqual({
      parents: ['a', 'b'].map(parent => ({
        items: ['1', '2', '3'].map(item => {
          const id = parent + item;
          return {
            id,
            detail: { text: id },
            summary: { text: id },
            image: { text: id },
          };
        }),
      })),
    });
  });
});
