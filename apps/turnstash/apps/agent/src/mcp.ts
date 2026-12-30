import { BadRequest, FindInput, ReadInput } from "@aqt/turnstash-api";
import { isJsonObject } from "@aqt/turnstash-core";
import { Context, Effect, Layer, Predicate, Schema } from "effect";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import { Command } from "effect/cli";

import pkg from "../package.json" with { type: "json" };
import { ArchiveError, clientFor, connection, explainFailures } from "./archive.ts";
import {
  decodeInput,
  findDescription,
  findParameters,
  lookupRequest,
  lookups,
  readDescription,
  readParameters,
} from "./find.ts";
import type { ApiClient } from "./push.ts";

const isExplained = Schema.is(Schema.Union([ArchiveError, BadRequest]));

const unanswered =
  "The archive did not answer. Retry once. If it fails again, go on without it and tell the user.";

const addTool = <E>(
  tool: {
    readonly name: string;
    readonly title: string;
    readonly description: string;
    readonly parameters: typeof findParameters | typeof readParameters;
    readonly required: string;
  },
  run: (
    input: Schema.JsonObject,
    context: McpSchema.McpRequestContext["Service"],
  ) => Effect.Effect<{ readonly text: string }, E>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: tool.name,
        description: tool.description,
        inputSchema: {
          type: "object",
          properties: tool.parameters,
          required: [tool.required],
          additionalProperties: false,
        },
        annotations: {
          title: tool.title,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      }),
      annotations: Context.empty(),
      handle: (payload: Schema.Json) =>
        McpSchema.McpRequestContext.use((context) =>
          run(isJsonObject(payload) ? payload : {}, context).pipe(
            Effect.match({
              onSuccess: ({ text }) => ({ text, isError: false }),
              onFailure: (error) => ({
                text: isExplained(error) ? error.message : unanswered,
                isError: true,
              }),
            }),
            Effect.map(
              ({ text, isError }) =>
                new McpSchema.CallToolResult({ isError, content: [{ type: "text", text }] }),
            ),
          ),
        ),
    });
  });

const decodeFind = decodeInput(FindInput);
const decodeRead = decodeInput(ReadInput);

const registrations = (client: ApiClient) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* addTool(
        {
          name: "find",
          title: "Find past sessions",
          description: findDescription,
          parameters: findParameters,
          required: "query",
        },
        (input, context) => {
          // Codex names the calling thread with each request, because one server can outlive a thread.
          const thread = context.requestMetadata?.["threadId"];
          return decodeFind(input).pipe(
            Effect.flatMap((query) =>
              lookups.find(client, query, Predicate.isString(thread) ? [thread] : []),
            ),
            explainFailures,
          );
        },
      );
      yield* addTool(
        {
          name: "read",
          title: "Read a past session",
          description: readDescription,
          parameters: readParameters,
          required: "session",
        },
        (input) =>
          decodeRead(input).pipe(
            Effect.flatMap((query) => lookups.read(client, query)),
            explainFailures,
          ),
      );
    }),
  );

export const mcp = Command.make(
  "mcp",
  { server: connection.server, token: connection.token },
  Effect.fn("cli.mcp")(function* (flags) {
    const { client } = yield* clientFor(flags, lookupRequest);
    yield* Layer.launch(
      McpServer.layerStdio({
        name: "turnstash",
        version: pkg.version,
        protocols: [
          McpProtocol.v2025_11_25,
          McpProtocol.v2025_06_18,
          McpProtocol.v2025_03_26,
          McpProtocol.v2024_11_05,
        ],
        registrations: registrations(client),
      }),
    );
  }),
).pipe(
  Command.withDescription("Serve find and read to coding agents over MCP on stdin and stdout"),
);
