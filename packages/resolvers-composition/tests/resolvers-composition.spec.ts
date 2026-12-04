import { GraphQLScalarType, Kind } from 'graphql';
import gql from 'graphql-tag';
import { execute, isIncrementalResult } from '@graphql-tools/executor';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { inspect } from '@graphql-tools/utils';
import { composeResolvers, ResolversComposerMapping } from '../src/index.js';

function createAsyncIterator<T>(array: T[]): AsyncIterator<T, T, T> {
  let i = 0;
  return {
    next: async () => {
      const returnVal = {
        done: i === array.length,
        value: array[i],
      };
      i++;
      return returnVal;
    },
  };
}

describe('Resolvers composition', () => {
  it('should compose resolvers without mutating the original resolvers', async () => {
    const queryResolver = () => 'FOO';
    const resolve = () => 'BAR';
    const subscribe = () => createAsyncIterator([1, 2]);
    const resolvers = {
      Query: {
        foo: queryResolver,
        bar: { resolve },
      },
      Subscription: {
        foo: { subscribe },
      },
    };
    const resolversComposition = {
      '*.*':
        (next: any) =>
        (...args: any[]) =>
          next(...args),
    };

    const composedResolvers = composeResolvers(resolvers, resolversComposition);

    expect(composedResolvers).not.toBe(resolvers);
    expect(composedResolvers.Query).not.toBe(resolvers.Query);
    expect(composedResolvers.Query.foo).not.toBe(queryResolver);
    expect(composedResolvers.Query.bar).not.toBe(resolvers.Query.bar);
    expect(composedResolvers.Query.bar.resolve).not.toBe(resolve);
    expect(composedResolvers.Subscription.foo.subscribe).not.toBe(subscribe);
    expect(resolvers.Query.foo).toBe(queryResolver);
    expect(resolvers.Query.bar.resolve).toBe(resolve);
    expect(resolvers.Subscription.foo.subscribe).toBe(subscribe);

    expect(await composedResolvers.Query.foo()).toBe('FOO');
    expect(composedResolvers.Query.bar.resolve()).toBe('BAR');
    expect((await composedResolvers.Subscription.foo.subscribe().next()).value).toBe(1);
  });

  it('should preserve wrappers across fields sharing resolver containers', async () => {
    const queryResolver = () => 'foo';
    const resolve = () => 'bar';
    const subscribe = () => 'baz';
    const resolvers = {
      Query: {
        foo: queryResolver,
        bar: { resolve, subscribe },
      },
    };
    const resolversComposition = {
      'Query.*': [
        (next: any) =>
          (...args: any[]) =>
            `[${next(...args)}]`,
        (next: any) =>
          (...args: any[]) =>
            `(${next(...args)})`,
      ],
    };

    const composedResolvers = composeResolvers(resolvers, resolversComposition);

    expect(composedResolvers.Query).not.toBe(resolvers.Query);
    expect(composedResolvers.Query.bar).not.toBe(resolvers.Query.bar);
    expect(await composedResolvers.Query.foo()).toBe('[(foo)]');
    expect(await composedResolvers.Query.bar.resolve()).toBe('[(bar)]');
    expect(await composedResolvers.Query.bar.subscribe()).toBe('[(baz)]');
    expect(resolvers.Query.foo).toBe(queryResolver);
    expect(resolvers.Query.bar.resolve).toBe(resolve);
    expect(resolvers.Query.bar.subscribe).toBe(subscribe);
  });

  it('should preserve inherited resolver fields when composing a container', async () => {
    const inherited = () => 'inherited';
    const queryContainer = Object.create({ inherited });
    queryContainer.foo = () => 'foo';

    const mutationContainer = { baz: () => 'baz' };
    // The root resolvers object also inherits a type container.
    const resolvers = Object.create({ Mutation: mutationContainer });
    resolvers.Query = queryContainer;

    const resolversComposition = {
      'Query.foo': [
        (next: any) =>
          (...args: any[]) =>
            `[${next(...args)}]`,
      ],
      'Mutation.baz': [
        (next: any) =>
          (...args: any[]) =>
            `{${next(...args)}}`,
      ],
    };

    const composedResolvers = composeResolvers(resolvers, resolversComposition);

    expect(await composedResolvers.Query.foo()).toBe('[foo]');
    expect(await composedResolvers.Query.inherited()).toBe('inherited');
    expect(await composedResolvers.Mutation.baz()).toBe('{baz}');
    expect(composedResolvers.Mutation).not.toBe(mutationContainer);
  });

  it('should compose regular resolvers', async () => {
    const getFoo = () => 'FOO';
    const typeDefs = gql`
      type Query {
        foo: String
      }
    `;
    const resolvers = {
      Query: {
        foo: async () => getFoo(),
      },
    };
    const resolversComposition = {
      'Query.foo':
        (next: (arg0: any, arg1: any, arg2: any, arg3: any) => void) =>
        async (root: any, args: any, context: any, info: any) => {
          const prevResult = await next(root, args, context, info);
          return getFoo() + prevResult;
        },
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);
    const schema = makeExecutableSchema({
      typeDefs,
      resolvers: composedResolvers,
    });

    const result = await execute({
      schema,

      document: gql`
        query {
          foo
        }
      `,
    });
    if (isIncrementalResult(result)) throw Error('result is incremental');
    expect(result.errors).toBeFalsy();
    expect(result.data!['foo']).toBe('FOOFOO');
  });
  it('should compose resolvers with resolve field', async () => {
    const getFoo = () => 'FOO';
    const typeDefs = gql`
      type Query {
        foo: String
      }
    `;
    const resolvers = {
      Query: {
        foo: {
          resolve: async () => getFoo(),
        },
      },
    };
    const resolversComposition = {
      'Query.foo':
        (next: (arg0: any, arg1: any, arg2: any, arg3: any) => void) =>
        async (root: any, args: any, context: any, info: any) => {
          const prevResult = await next(root, args, context, info);
          return getFoo() + prevResult;
        },
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);
    const schema = makeExecutableSchema({
      typeDefs,
      resolvers: composedResolvers,
    });

    const result = await execute({
      schema,

      document: gql`
        query {
          foo
        }
      `,
    });
    if (isIncrementalResult(result)) throw Error('result is incremental');
    expect(result.errors).toBeFalsy();
    expect(result.data!['foo']).toBe('FOOFOO');
  });
  it('should compose subscription resolvers', async () => {
    const array1 = [1, 2];
    const array2 = [3, 4];
    const resolvers = {
      Subscription: {
        foo: {
          subscribe: () => createAsyncIterator(array1),
        },
      },
    };

    const resolversComposition = {
      'Subscription.foo':
        (prevAsyncIteratorFactory: any) => (root: any, args: any, context: any, info: any) => {
          const prevAsyncIterator = prevAsyncIteratorFactory(root, args, context, info);
          const newAsyncIterator = createAsyncIterator(array2);
          return {
            async next() {
              const { value: v1, done } = await prevAsyncIterator.next();
              const { value: v2 } = await newAsyncIterator.next();
              if (!done) {
                return {
                  value: v1 + v2,
                  done,
                };
              } else {
                return {
                  value: undefined,
                  done,
                };
              }
            },
            [Symbol.asyncIterator](): AsyncIterator<number> {
              return this;
            },
          };
        },
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);
    const asyncIterator = composedResolvers.Subscription.foo.subscribe();
    expect((await asyncIterator.next()).value).toBe(4);
    expect((await asyncIterator.next()).value).toBe(6);
  });
  it('should be able to take nested composition objects', async () => {
    const getFoo = () => 'FOO';
    const typeDefs = gql`
      type Query {
        foo: String
      }
    `;
    const resolvers = {
      Query: {
        foo: async () => getFoo(),
      },
    };
    const resolversComposition: ResolversComposerMapping<typeof resolvers> = {
      Query: {
        foo: next => async () => {
          const prevResult = await next();
          return getFoo() + prevResult;
        },
      },
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);
    const schema = makeExecutableSchema({
      typeDefs,
      resolvers: composedResolvers,
    });

    const result = await execute({
      schema,
      document: gql`
        query {
          foo
        }
      `,
    });
    if (isIncrementalResult(result)) throw Error('result is incremental');
    expect(result.errors).toBeFalsy();
    expect(result.data!['foo']).toBe('FOOFOO');
  });
  it('should be able to take nested composition objects for subscription resolvers', async () => {
    const array1 = [1, 2];
    const array2 = [3, 4];
    const resolvers = {
      Subscription: {
        foo: {
          subscribe: () => createAsyncIterator(array1),
        },
      },
    };

    const resolversComposition: ResolversComposerMapping<typeof resolvers> = {
      Subscription: {
        foo: prevAsyncIteratorFactory => (root, args, context, info) => {
          const prevAsyncIterator = prevAsyncIteratorFactory(
            root,
            args,
            context,
            info,
          ) as AsyncIterator<any>;
          const newAsyncIterator = createAsyncIterator(array2);
          return {
            async next() {
              const { value: v1, done } = await prevAsyncIterator.next();
              const { value: v2 } = await newAsyncIterator.next();
              if (!done) {
                return {
                  value: v1 + v2,
                  done,
                };
              } else {
                return {
                  value: undefined,
                  done,
                };
              }
            },
            [Symbol.asyncIterator](): AsyncIterator<number> {
              return this as AsyncIterator<number>;
            },
          };
        },
      },
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);
    const asyncIterator = composedResolvers.Subscription.foo.subscribe();
    expect((await asyncIterator.next()).value).toBe(4);
    expect((await asyncIterator.next()).value).toBe(6);
  });

  it('should support *.* pattern', async () => {
    const resolvers = {
      Query: {
        foo: async () => 0,
        bar: async () => 1,
      },
      Mutation: {
        qux: async () => 2,
        baz: async () => 3,
      },
    };
    const resolversComposition = {
      '*.*': [
        (next: any) =>
          async (...args: any) => {
            const result = await next(...args);
            return result + 1;
          },
      ],
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);

    expect(await composedResolvers.Query.foo()).toBe(1);
    expect(await composedResolvers.Query.bar()).toBe(2);
    expect(await composedResolvers.Mutation.qux()).toBe(3);
    expect(await composedResolvers.Mutation.baz()).toBe(4);
  });

  it('should support *.* pattern and run it only for field resolvers, without scalars resolvers', async () => {
    const resolvers = {
      Query: {
        me: () => ({
          id: 1,
          age: 20,
        }),
      },
      PositiveInt: new GraphQLScalarType({
        name: 'PositiveInt',
        serialize: val => parseInt((val as any).toString()),
        parseValue: val => parseInt((val as any).toString()),
        parseLiteral: literal => {
          switch (literal.kind) {
            case Kind.INT:
            case Kind.FLOAT:
            case Kind.STRING: {
              const intVal = parseInt(literal.value.toString());
              if (intVal > 0) {
                return intVal;
              }
            }
          }
          throw new Error(`Value ${inspect(literal)} is not a positive integer`);
        },
      }),
    };

    const functionsCalledSet: Set<string> = new Set();
    const resolversComposition = {
      '*.*': [
        (next: any) => {
          functionsCalledSet.add(next.name);
          return next;
        },
      ],
    };

    composeResolvers(resolvers, resolversComposition);
    const functionsCalled = Array.from(functionsCalledSet);
    expect(functionsCalled).toContain('me');
    expect(functionsCalled).not.toContain('serialize');
    expect(functionsCalled).not.toContain('parseValue');
    expect(functionsCalled).not.toContain('parseLiteral');
  });

  it('should support glob pattern for fields - Query.{foo, bar}', async () => {
    const resolvers = {
      Query: {
        foo: async () => 0,
        bar: async () => 1,
        fooBar: async () => 2,
      },
      Mutation: {
        qux: async () => 3,
        baz: async () => 4,
      },
    };
    const resolversComposition = {
      'Query.{foo, bar}': [
        (next: any) =>
          async (...args: any) => {
            const result = await next(...args);
            return result + 1;
          },
      ],
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);

    expect(await composedResolvers.Query.foo()).toBe(1);
    expect(await composedResolvers.Query.bar()).toBe(2);
    expect(await composedResolvers.Query.fooBar()).toBe(2);
    expect(await composedResolvers.Mutation.qux()).toBe(3);
    expect(await composedResolvers.Mutation.baz()).toBe(4);
  });

  it('should compose all fields in brace lists with spaces after commas - Mutation.{foo, bar, baz, quux}', async () => {
    const resolvers = {
      Mutation: {
        foo: async () => 0,
        bar: async () => 1,
        baz: async () => 2,
        quux: async () => 3,
        other: async () => 4,
      },
    };
    const resolversComposition = {
      'Mutation.{foo, bar, baz, quux}': [
        (next: any) =>
          async (...args: any) => {
            const result = await next(...args);
            return result + 1;
          },
      ],
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);

    expect(await composedResolvers.Mutation.foo()).toBe(1);
    expect(await composedResolvers.Mutation.bar()).toBe(2);
    expect(await composedResolvers.Mutation.baz()).toBe(3);
    expect(await composedResolvers.Mutation.quux()).toBe(4);
    expect(await composedResolvers.Mutation.other()).toBe(4);
  });

  it('should support glob pattern for fields - Query.!{foo, bar}', async () => {
    const resolvers = {
      Query: {
        foo: async () => 0,
        bar: async () => 1,
        fooBar: async () => 2,
      },
      Mutation: {
        qux: async () => 3,
        baz: async () => 4,
      },
    };
    const resolversComposition = {
      'Query.!{foo, bar}': [
        (next: any) =>
          async (...args: any) => {
            const result = await next(...args);
            return result + 1;
          },
      ],
    };
    const composedResolvers = composeResolvers(resolvers, resolversComposition);

    expect(await composedResolvers.Query.foo()).toBe(0);
    expect(await composedResolvers.Query.bar()).toBe(1);
    expect(await composedResolvers.Query.fooBar()).toBe(3);
    expect(await composedResolvers.Mutation.qux()).toBe(3);
    expect(await composedResolvers.Mutation.baz()).toBe(4);
  });
  it('should handle nullish properties correctly', async () => {
    const getFoo = () => 'FOO';
    const resolvers = {
      Query: {
        foo: async () => getFoo(),
        bar: undefined,
      },
      Mutation: undefined,
    };
    const resolversComposition: any = {
      'Query.foo':
        (next: (arg0: any, arg1: any, arg2: any, arg3: any) => void) =>
        async (root: any, args: any, context: any, info: any) => {
          const prevResult = await next(root, args, context, info);
          return getFoo() + prevResult;
        },
      'Query.bar': undefined,
    };
    expect(() => composeResolvers(resolvers, resolversComposition)).not.toThrow();
  });
});
