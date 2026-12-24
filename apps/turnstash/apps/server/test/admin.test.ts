import { expect } from "bun:test";

import { Effect } from "effect";

import { apiClient, dbTest } from "./support.ts";

dbTest(
  "admin inputs holding a NUL character or changing nothing are rejected with 400",
  function* () {
    const request = yield* apiClient();
    const nul = "a\u0000b";
    const id = "11111111-1111-4111-8111-111111111111";
    const plan = { name: nul, monthlyPrice: 1 };
    const requests: ReadonlyArray<readonly [method: string, path: string, body?: unknown]> = [
      ["POST", "/tokens", { name: nul, scopes: ["read"] }],
      ["POST", "/plans", { ...plan, provider: "claude", startedOn: "2026-01-01" }],
      ["PATCH", `/plans/${id}`, { name: nul }],
      ["PATCH", `/plans/${id}`, {}],
      ["POST", `/plans/${id}/change`, { ...plan, effectiveOn: "2026-02-01" }],
      ["PUT", "/pricing/rules", { model: nul, rule: { kind: "unpriced", reason: "free" } }],
      ["PUT", "/pricing/rules", { model: "proxy", rule: { kind: "alias", target: nul } }],
      ["DELETE", `/pricing/rules?model=${encodeURIComponent(nul)}`],
      ["POST", "/pricing/revalue", { catalogVersion: nul }],
      ["POST", "/enroll", { name: nul, os: "linux", arch: "x64", agentVersion: "1" }],
      ["POST", "/bookmarks", { conversationId: id, target: { kind: "message", messageKey: nul } }],
    ];
    const statuses = yield* Effect.forEach(requests, ([method, path, body]) =>
      Effect.map(request(method, path, body), ({ status }) => `${method} ${path} ${status}`),
    );
    expect(statuses).toEqual(requests.map(([method, path]) => `${method} ${path} 400`));
  },
);
