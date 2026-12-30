import { expect, test } from "bun:test";

import { type FindResult, NotFound, type ReadResult } from "@aqt/turnstash-api";
import { Schema } from "effect";

import { runCli, withDirectory, withMcp, withServer } from "./support.ts";

const session = "5b0d4c55-1d5b-4f43-9a5e-2f7f3c1e8a10";
const image = "data:image/png;base64,c2NyZWVuc2hvdA==";

const found: FindResult = {
  hits: [
    {
      session,
      position: 42,
      parent: null,
      provider: "claude",
      project: "~/code/lamp",
      machines: ["laptop"],
      date: "2026-10-07T12:00:00.000Z",
      request: "Fix the lamp",
      source: "failed output",
      excerpt: `EBULB: loose\n\nsee ${image}`,
      outcome: "The bulb was loose.",
      commits: ["01234567 fix: tighten the bulb"],
      pullRequests: ["https://example.com/lamp/pull/7"],
    },
  ],
  staleMachines: [{ name: "desk", lastSeenAt: "2026-09-01T00:00:00.000Z" }],
};
const foundText = `1. session ${session} position 42
   2026-10-07 · laptop · claude · ~/code/lamp
   Asked: Fix the lamp
   Match in failed output: EBULB: loose
   see [image]
   Last reply: The bulb was loose.
   Commits: 01234567 fix: tighten the bulb
   Pull requests: https://example.com/lamp/pull/7

Newer sessions are missing from: desk (last seen 2026-09-01).`;

const page: ReadResult = {
  session,
  title: "Lamp",
  project: "~/code/lamp",
  items: [
    { position: 42, role: "user", at: "2026-10-07T12:00:00.000Z", text: "Fix the lamp" },
    {
      position: 43,
      role: "assistant",
      at: "2026-10-07T12:01:00.000Z",
      text: "Looking",
      nextOffset: 7,
      remaining: 900,
    },
  ],
  previous: 42,
  next: null,
};
const pageText = `session ${session} · ~/code/lamp · Lamp

#42 user 2026-10-07T12:00
Fix the lamp

#43 assistant 2026-10-07T12:01
Looking
[900 more characters: position 43, textOffset 7]

Earlier: before 42. This is the end.`;

test("find and read print text for an agent, and leave out the session that asks", () =>
  withDirectory(async (directory) => {
    const seen: Array<string> = [];
    await withServer(
      (url) => {
        seen.push(`${url.pathname}${url.search}`);
        return Response.json(url.pathname === "/api/find" ? found : page);
      },
      async (server) => {
        const env = {
          TURNSTASH_READ_TOKEN: "read",
          TURNSTASH_SERVER: server,
          CLAUDE_CODE_SESSION_ID: "asking",
        };
        const find = await runCli(directory, ["find", "EBULB", "--limit", "99"], env);
        expect(find).toEqual({ exitCode: 0, stdout: `${foundText}\n`, stderr: "" });
        const read = await runCli(directory, ["read", session, "--position", "42"], env);
        expect(read).toEqual({ exitCode: 0, stdout: `${pageText}\n`, stderr: "" });
        const both = await runCli(
          directory,
          ["read", session, "--before", "1", "--after", "2"],
          env,
        );
        expect(both.exitCode).toBe(1);
        expect(both.stderr).toContain("Pass only one of position, before and after.");
      },
    );
    expect(seen).toEqual([
      "/api/find?query=EBULB&limit=99&asking=asking",
      `/api/conversations/${session}/read?position=42`,
    ]);
  }));

test("the MCP server offers the same two lookups and explains what went wrong", () =>
  withDirectory(async (directory) => {
    const asking: Array<string | null> = [];
    let status = 200;
    await withServer(
      (url) => {
        if (status !== 200) return new Response(null, { status });
        if (url.pathname !== "/api/find")
          return Response.json(
            Schema.encodeSync(NotFound)(new NotFound({ entity: "session", id: session })),
            { status: 404 },
          );
        asking.push(url.searchParams.get("asking"));
        return Response.json(found);
      },
      (server) =>
        withMcp(
          directory,
          { TURNSTASH_READ_TOKEN: "read", TURNSTASH_SERVER: server },
          async (request) => {
            const tools = await request("tools/list", {});
            expect(tools).toMatchObject({
              result: {
                tools: [
                  {
                    name: "find",
                    inputSchema: { required: ["query"], additionalProperties: false },
                  },
                  { name: "read", inputSchema: { required: ["session"] } },
                ],
              },
            });
            // Every agent pays for these in every session.
            expect(JSON.stringify(tools).length).toBeLessThan(2_100);

            const call = (name: string, args: Schema.JsonObject, meta: Schema.JsonObject = {}) =>
              request("tools/call", { name, arguments: args, _meta: meta });
            const answer = (text: string, isError: boolean) => ({
              result: { isError, content: [{ type: "text", text }] },
            });
            expect(
              await call("find", { query: "EBULB", project: null }, { threadId: "codex-thread" }),
            ).toMatchObject(answer(foundText, false));
            expect(asking).toEqual(["codex-thread"]);
            expect(await call("find", { q: "EBULB" })).toMatchObject(
              answer(
                "Unknown arguments: q. Accepted: query, project, machine, since, limit.",
                true,
              ),
            );
            expect(await call("read", { session })).toMatchObject(
              answer(`No session ${session}. Take the id from find.`, true),
            );
            status = 503;
            expect(await call("find", { query: "EBULB" })).toMatchObject(
              answer(
                "The archive did not answer. Retry once. If it fails again, go on without it and tell the user.",
                true,
              ),
            );
          },
        ),
    );
  }));
