import { Server } from 'http';
import { AddressInfo } from 'net';
import { Readable } from 'stream';
import express, { Express } from 'express';
import { buildSchema, GraphQLSchema, parse } from 'graphql';
import GraphQLUpload from 'graphql-upload/GraphQLUpload.mjs';
import graphqlUploadExpress from 'graphql-upload/graphqlUploadExpress.mjs';
import { execute } from '@graphql-tools/executor';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { stitchSchemas } from '@graphql-tools/stitch';
import { fetch, File, FormData } from '@whatwg-node/fetch';
import { describeIf } from '../../../packages/testing/utils.js';
import {
  createServerHttpLink,
  linkToExecutor,
  GraphQLUpload as ServerGraphQLUpload,
} from '../src/index.js';

function streamToString(stream: Readable) {
  const chunks: Array<Buffer> = [];
  return new Promise((resolve, reject) => {
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function startServer(e: Express): Promise<Server> {
  return new Promise((resolve, reject) => {
    e.listen(undefined as any, 'localhost', function (this: any, error: Error) {
      if (error) {
        reject(error);
      } else {
        resolve(this);
      }
    } as any);
  });
}

function testGraphqlMultipartRequest(query: string, port: number) {
  const body = new FormData();

  body.append(
    'operations',
    JSON.stringify({
      query,
      variables: {
        file: null,
      },
    }),
  );
  body.append('map', '{ "1": ["variables.file"] }');
  const file = new File(['abc'], __filename);
  body.append('1', file);

  return fetch(`http://localhost:${port.toString()}`, {
    method: 'POST',
    body,
  });
}

function getBasicGraphQLMiddleware(schema: GraphQLSchema) {
  return (req: any, res: any) => {
    Promise.resolve().then(async () => {
      const { query, variables, operationName } = req.body;
      const result = await execute({
        schema,
        document: parse(query),
        variableValues: variables,
        operationName,
      });
      res.json(result);
    });
  };
}

describeIf(!globalThis.Bun)('graphql upload', () => {
  let remoteServer: Server;
  let remotePort: number;
  let gatewayServer: Server;
  let gatewayPort: number;

  beforeAll(async () => {
    const remoteSchema = makeExecutableSchema({
      typeDefs: /* GraphQL */ `
        scalar Upload
        type Query {
          version: String
        }
        type Mutation {
          upload(file: Upload): String
        }
      `,
      resolvers: {
        Mutation: {
          upload: async (_root, { file }) => {
            const { createReadStream } = await file;
            const stream = createReadStream();
            const s = await streamToString(stream);
            return s;
          },
        },
        Upload: GraphQLUpload,
      },
    });

    const remoteApp = express().use(
      graphqlUploadExpress(),
      // Yoga causes leak, so we are removing that for now
      getBasicGraphQLMiddleware(remoteSchema),
    );

    remoteServer = await startServer(remoteApp);
    remotePort = (remoteServer.address() as AddressInfo).port;

    const nonExecutableSchema = buildSchema(/* GraphQL */ `
      scalar Upload
      type Query {
        version: String
      }
      type Mutation {
        upload(file: Upload): String
      }
    `);

    const gatewaySchema = stitchSchemas({
      subschemas: [
        {
          schema: nonExecutableSchema,
          executor: linkToExecutor(
            createServerHttpLink({
              uri: `http://localhost:${remotePort.toString()}`,
            }),
          ),
        },
      ],
      resolvers: {
        Upload: ServerGraphQLUpload,
      },
    });

    const gatewayApp = express().use(
      graphqlUploadExpress(),
      getBasicGraphQLMiddleware(gatewaySchema),
    );

    gatewayServer = await startServer(gatewayApp);
    gatewayPort = (gatewayServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    remoteServer.close();
    gatewayServer.close();
  });

  test('should return a file after uploading one', async () => {
    const query = /* GraphQL */ `
      mutation upload($file: Upload!) {
        upload(file: $file)
      }
    `;
    const res = await testGraphqlMultipartRequest(query, gatewayPort);

    expect(await res.json()).toEqual({
      data: {
        upload: 'abc',
      },
    });
  });

  test('awaits graphql-upload Upload.promise wire values before multipart', async () => {
    // Stitch backbone on GraphQL 17 forwards sources[].value (the Upload wrapper)
    // rather than the coerced Promise/FileUpload. AwaitVariablesLink must unwrap
    // `.promise` so UploadHttpLink still builds multipart FormData.
    const executor = linkToExecutor(
      createServerHttpLink({
        uri: `http://localhost:${remotePort.toString()}`,
      }),
    );

    const uploadWire = {
      promise: Promise.resolve({
        filename: 'wire.txt',
        mimetype: 'text/plain',
        encoding: 'utf-8',
        createReadStream: () => Readable.from([Buffer.from('from-wire')]),
      }),
    };

    const result = await executor({
      document: parse(/* GraphQL */ `
        mutation upload($file: Upload!) {
          upload(file: $file)
        }
      `),
      variables: {
        file: uploadWire,
      },
    });

    expect(result).toEqual({
      data: {
        upload: 'from-wire',
      },
    });
  });
});
