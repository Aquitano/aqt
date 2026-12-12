import { expect, test } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { MessagePage, Unauthorized } from "@aqt/turnstash-api";
import { Schema } from "effect";

import { runCli, withDirectory } from "./support.ts";

const decodeMessages = Schema.decodeUnknownSync(MessagePage);
const machineId = "d4aa4082-eaf3-4de6-acb0-23985c26d539";
const sessionId = "5b0d4c55-1d5b-4f43-9a5e-2f7f3c1e8a10";
const cursor = `1759838400000|${sessionId}`;

const page = {
  items: [
    {
      id: sessionId,
      provider: "claude",
      conversationKey: "session-1",
      parentId: null,
      title: "Fix the pricing swap",
      projectKey: "code-aqt-turnstash",
      projectPath: "~/code/aqt-turnstash",
      gitBranch: "main",
      startedAt: "2026-10-07T12:00:00.000Z",
      endedAt: "2026-10-07T12:30:00.000Z",
      messageCount: 12,
      requestCount: 4,
      costUsd: 1.25,
      machineIds: [machineId],
    },
  ],
  nextCursor: cursor,
};

const machines = [
  {
    id: machineId,
    name: "laptop",
    os: "linux",
    arch: "x64",
    agentVersion: "0.7.0",
    enrolledAt: "2026-09-01T08:00:00.000Z",
    lastSeenAt: null,
    costUsd: 1.25,
    conversations: 1,
  },
];

const withServer = async (
  respond: (url: URL, request: Request) => Response,
  body: (server: string) => Promise<void>,
) => {
  const server = Bun.serve({ port: 0, fetch: (request) => respond(new URL(request.url), request) });
  try {
    await body(server.url.origin);
  } finally {
    await server.stop(true);
  }
};

// A file where the config and state directories should be makes every attempt to create them fail.
const blockCollectorState = (directory: string) =>
  Promise.all(["config", "state"].map((name) => writeFile(join(directory, name), "")));

test("sessions list pages the archive with a read token and leaves collector state alone", () =>
  withDirectory(async (directory) => {
    await blockCollectorState(directory);
    const requests: Array<{ path: string; query: object; authorization: string | null }> = [];
    await withServer(
      (url, request) => {
        requests.push({
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          authorization: request.headers.get("authorization"),
        });
        return Response.json(url.pathname === "/api/machines/roster" ? machines : page);
      },
      async (server) => {
        const result = await runCli(
          directory,
          [
            "sessions",
            "list",
            "--server",
            server,
            "--machine",
            "laptop",
            "--from",
            "2026-10-01",
            "--cursor",
            cursor,
            "--limit",
            "50",
            "--json",
          ],
          { TURNSTASH_READ_TOKEN: "fixture-read-token", TZ: "Europe/Vienna" },
        );
        expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        expect(JSON.parse(result.stdout)).toEqual(page);
      },
    );
    expect(requests).toEqual([
      { path: "/api/machines/roster", query: {}, authorization: "Bearer fixture-read-token" },
      {
        path: "/api/conversations",
        query: {
          machineId,
          from: "2026-10-01",
          timeZone: "Europe/Vienna",
          cursor,
          limit: "50",
        },
        authorization: "Bearer fixture-read-token",
      },
    ]);
    expect((await readdir(directory)).filter((name) => name !== ".bun").toSorted()).toEqual([
      "config",
      "state",
    ]);
  }));

test("search removes image bodies split by highlighting before rendering or printing JSON", () =>
  withDirectory(async (directory) => {
    const hit = {
      conversationId: sessionId,
      messageId: machineId,
      messageKey: "step-1",
      seq: 1,
      role: "user",
      provider: "claude",
      title: null,
      projectKey: null,
      createdAt: "2026-10-07T12:00:00.000Z",
      score: 1,
    };
    const snippet = "before data:<b>image</b>/svg+xml;base64,PHN2Zy8+ after";
    const suffix = "AIAAAAAAAP///ywAAAAAAQABAAACAUwAOw";
    const context = [
      { seq: 0, role: "user", text: "see data:image/gif;base64,R0lGODlhAQAB\n" + suffix },
    ];
    await withServer(
      () =>
        Response.json({
          hits: [
            { ...hit, snippet, context },
            { ...hit, snippet: "<b>image</b> caption" },
          ],
        }),
      async (server) => {
        const args = ["search", "image", "--server", server];
        const env = { TURNSTASH_READ_TOKEN: "read" };
        const json = await runCli(directory, [...args, "--json"], env);
        expect(JSON.parse(json.stdout)).toMatchObject({
          hits: [{ snippet: "before [image] after" }, { snippet: "<b>image</b> caption" }],
        });
        const text = await runCli(directory, args, env);
        expect(text.stdout).toContain("before [image] after");
        expect(text.stdout).toContain("see [image]");
        expect(text.stdout).not.toContain(suffix);
        expect(text.stdout).not.toContain("PHN2Zy8+");
      },
    );
  }));

test("messages seek directly to a search hit and print no image bodies even from an older server", () =>
  withDirectory(async (directory) => {
    const data = "c2NyZWVuc2hvdA==";
    const seen: Array<object> = [];
    await withServer(
      (url) => {
        seen.push(Object.fromEntries(url.searchParams));
        return Response.json({
          items: [
            {
              id: sessionId,
              seq: 17,
              role: "user",
              messageKey: "key",
              parentMessageKey: null,
              createdAt: "2026-10-07T12:00:00.000Z",
              requests: [],
              parts: [
                { type: "text", text: "data:image/png;base64," + data },
                { type: "text", text: "see ![](data:image/png;base64," + data + ") below" },
                { type: "opaque", kind: "result", data: { mimeType: "image/png", data } },
              ],
            },
          ],
          toolExecutions: [],
          previousCursor: null,
          nextCursor: null,
        });
      },
      async (server) => {
        const result = await runCli(
          directory,
          [
            "sessions",
            "messages",
            sessionId,
            "--around",
            "17",
            "--compact",
            "--json",
            "--server",
            server,
          ],
          { TURNSTASH_READ_TOKEN: "read" },
        );
        expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        const response = decodeMessages(JSON.parse(result.stdout));
        expect(response.items[0]?.parts[0]).toEqual({ type: "text", text: "[image]" });
        expect(result.stdout).not.toContain(data);
        expect(result.stdout).toContain("below");
        expect(seen).toEqual([{ around: "17", view: "compact", limit: "11" }]);
      },
    );
  }));

test("Markdown export replaces wrapped image bodies without losing surrounding text", () =>
  withDirectory(async (directory) => {
    await withServer(
      () =>
        Response.json({
          filename: "example.md",
          markdown:
            "before ![drawing](data:image/png;base64,iVBORw0KGgoA \r\n  AAANSUhEUgAA\t\r\n  AAAA==) after",
        }),
      async (server) => {
        const result = await runCli(
          directory,
          ["sessions", "export", sessionId, "--server", server],
          { TURNSTASH_READ_TOKEN: "read" },
        );
        expect(result.stdout.trim()).toBe("before ![drawing]([image]) after");
      },
    );
  }));

test("a token the read API refuses is explained without being printed", () =>
  withDirectory(async (directory) => {
    await withServer(
      () =>
        Response.json(Schema.encodeSync(Unauthorized)(new Unauthorized({ reason: "invalid" })), {
          status: 401,
        }),
      async (server) => {
        const result = await runCli(directory, [
          "sessions",
          "list",
          "--server",
          server,
          "--token",
          "fixture-machine-token",
        ]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("the machine token used by sync cannot read the archive");
        expect(result.stdout + result.stderr).not.toContain("fixture-machine-token");
      },
    );
  }));

test("output longer than a pipe buffer reaches the reader in full", () =>
  withDirectory(async (directory) => {
    const markdown = "transcript line\n".repeat(16_384);
    await withServer(
      () => Response.json({ filename: "session.md", markdown }),
      async (server) => {
        const result = await runCli(
          directory,
          ["sessions", "export", sessionId, "--server", server],
          { TURNSTASH_READ_TOKEN: "fixture-read-token" },
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(`${markdown}\n`);
      },
    );
  }));
