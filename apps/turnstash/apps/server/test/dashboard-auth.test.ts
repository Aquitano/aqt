import { expect } from "bun:test";

import { dashboardCookie } from "@aqt/turnstash-api";
import { EnrollResponse, sha256Hex } from "@aqt/turnstash-core";
import { BunHttpServer } from "@effect/platform-bun";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";

import { AuthLive } from "../src/auth.ts";
import { type OidcAuth, ServerConfig } from "../src/config.ts";
import { DashboardRoutes, sealLogin } from "../src/dashboard-auth.ts";
import { Db } from "../src/db/client.ts";
import { blobs, blobsToMove, dashboardSessions } from "../src/db/schema.ts";
import { ApiLive } from "../src/http.ts";
import { OpenId } from "../src/openid.ts";
import { dbTest, jsonBody, type TestServices, upstreamReturning } from "./support.ts";

const origin = "https://turnstash.test";
const subject = "owner-id";
const identity = { subject, name: "Owner" };
const oidcAuth: OidcAuth = {
  mode: "oidc",
  issuer: "https://auth.test/",
  clientId: "turnstash",
  clientSecret: Redacted.make("secret"),
  origin,
  adminSubject: subject,
};
const loginState = { state: "state", verifier: "verifier", nonce: "nonce" };
const loginCookie = "__Host-turnstash-login";
const cookie = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(";")[0] ?? "";

const openDashboard = Effect.gen(function* () {
  const services = Context.add(yield* Effect.context<TestServices>(), ServerConfig, {
    ...(yield* ServerConfig),
    auth: oidcAuth,
  });
  const provider = Layer.succeed(
    OpenId,
    OpenId.of({
      start: () => Effect.succeed({ ...loginState, url: "https://auth.test/authorize" }),
      finish: (url, login) =>
        Effect.sync(() => {
          expect(url.origin).toBe(origin);
          expect(url.searchParams.get("code")).toBe("test-code");
          expect(login).toMatchObject(loginState);
          return identity;
        }),
    }),
  );
  const web = HttpRouter.toWebHandler(
    Layer.mergeAll(ApiLive, DashboardRoutes).pipe(
      Layer.provide(AuthLive),
      Layer.provideMerge(Layer.succeedContext(services)),
      Layer.provideMerge(provider),
      Layer.provideMerge(upstreamReturning("")),
      Layer.provide(BunHttpServer.layerHttpServices),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
  const request = (path: string, headers: Record<string, string> = {}, init?: RequestInit) =>
    Effect.promise(() => web.handler(new Request(`${origin}${path}`, { ...init, headers })));
  return {
    request,
    status: (...args: Parameters<typeof request>) =>
      Effect.map(request(...args), (response) => response.status),
    callback: (login: string) =>
      request("/auth/callback?code=test-code", { cookie: login, host: "attacker.test" }),
  };
});

const signIn = Effect.fn(function* ({ request, callback }: Effect.Success<typeof openDashboard>) {
  const login = yield* request("/auth/login");
  expect(login.status).toBe(302);
  const signedIn = yield* callback(cookie(login, loginCookie));
  expect(signedIn.status).toBe(302);
  return { login, signedIn, session: { cookie: cookie(signedIn, dashboardCookie) } };
});

dbTest(
  "OIDC login sets a private session and rejects a missing, forged or tampered login cookie",
  function* () {
    const dashboard = yield* openDashboard;
    const { request, status, callback } = dashboard;
    expect(yield* jsonBody(yield* request("/auth/session"))).toEqual({ mode: "oidc", user: null });
    const { login, signedIn, session } = yield* signIn(dashboard);
    for (const { headers } of [login, signedIn]) {
      expect(headers.get("cache-control")).toBe("no-store");
      for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax"])
        expect(headers.get("set-cookie")).toContain(attribute);
    }
    expect(signedIn.headers.getSetCookie().join("\n")).toContain(`${loginCookie}=;`);
    const sealed = cookie(login, loginCookie).slice(`${loginCookie}=`.length);
    // header..iv.ciphertext.tag, so this changes the first byte of the ciphertext.
    const at = sealed.indexOf(".", sealed.indexOf("..") + 2) + 1;
    const tampered = `${sealed.slice(0, at)}${sealed[at] === "A" ? "B" : "A"}${sealed.slice(at + 1)}`;
    const forger = { ...oidcAuth, clientSecret: Redacted.make("another-secret") };
    const inAMinute = new Date(Date.now() + 60_000);
    const forged = yield* Effect.promise(() => sealLogin(forger, loginState, inAMinute));
    for (const value of [tampered, forged, "not-a-login"])
      expect((yield* callback(`${loginCookie}=${value}`)).status).toBe(401);
    expect(yield* status("/auth/callback?code=test-code")).toBe(401);
    expect(yield* jsonBody(yield* request("/auth/session", session))).toEqual({
      mode: "oidc",
      user: identity,
    });
    expect(yield* status("/api/stats", session)).toBe(200);
  },
);

dbTest(
  "dashboard sessions enroll machines with same-origin requests while agent tokens remain independent",
  function* () {
    const dashboard = yield* openDashboard;
    const { request, status } = dashboard;
    const { session } = yield* signIn(dashboard);
    const admin = { authorization: "Bearer admin-secret" };
    const enrollment = { name: "test-machine", os: "linux", arch: "x64", agentVersion: "test" };
    const enroll = (headers: Record<string, string>) =>
      request(
        "/api/enroll",
        { "content-type": "application/json", ...headers },
        { method: "POST", body: JSON.stringify(enrollment) },
      );
    for (const headers of [
      session,
      { ...session, origin: "https://attacker.test" },
      { ...session, origin, "sec-fetch-site": "cross-site" },
      { ...admin, origin },
    ])
      expect((yield* enroll(headers)).status).toBe(401);
    const enrolled = yield* enroll({ ...session, origin });
    expect(enrolled.status).toBe(200);
    const { token } = Schema.decodeUnknownSync(EnrollResponse)(yield* jsonBody(enrolled));
    const machine = { authorization: `Bearer ${token}` };
    expect(yield* status("/api/ingest/tombstones", machine)).toBe(200);
    expect((yield* enroll({ ...machine, origin })).status).toBe(401);
    expect(yield* status("/api/ingest/tombstones", session)).toBe(401);
    expect(yield* status("/api/stats", admin)).toBe(401);
    expect(yield* status("/api/stats")).toBe(401);
  },
);

dbTest("logout revokes the session and rejects cross-origin logout", function* () {
  const dashboard = yield* openDashboard;
  const { status } = dashboard;
  const { session } = yield* signIn(dashboard);
  const logout = (from: string) =>
    status("/auth/logout", { ...session, origin: from }, { method: "POST" });
  expect(yield* logout("https://attacker.test")).toBe(403);
  expect(yield* status("/api/stats", session)).toBe(200);
  expect(yield* logout(origin)).toBe(303);
  expect(yield* status("/api/stats", session)).toBe(401);
});

dbTest(
  "expired login, expired session and a session for a different owner are rejected",
  function* () {
    const db = yield* Db;
    const dashboard = yield* openDashboard;
    const { status, callback } = dashboard;
    const aSecondAgo = new Date(Date.now() - 1000);
    const expired = yield* Effect.promise(() => sealLogin(oidcAuth, loginState, aSecondAgo));
    expect((yield* callback(`${loginCookie}=${expired}`)).status).toBe(401);
    const { session } = yield* signIn(dashboard);
    for (const values of [{ subject: "another-owner" }, { subject, expiresAt: new Date(0) }]) {
      yield* db.update(dashboardSessions).set(values);
      expect(yield* status("/api/stats", session)).toBe(401);
    }
  },
);

dbTest("blob reads require dashboard authentication and return the original bytes", function* () {
  const db = yield* Db;
  const dashboard = yield* openDashboard;
  const { request, status } = dashboard;
  const data = Buffer.from([0, 255, 1, 254]);
  const sha256 = sha256Hex(data);
  yield* db.insert(blobs).values({ sha256 });
  yield* db.insert(blobsToMove).values({ sha256, data });
  const path = `/api/blobs/${sha256}`;
  expect(yield* status(path)).toBe(401);
  expect(yield* status(path, { authorization: "Bearer admin-secret" })).toBe(401);
  const { session } = yield* signIn(dashboard);
  const response = yield* request(path, session);
  expect(response.status).toBe(200);
  // A browser that opens the address saves the file and never runs it.
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(Buffer.from(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(data);
  expect(yield* status(`/api/blobs/${"0".repeat(64)}`, session)).toBe(404);
  expect(yield* status("/api/blobs/invalid", session)).toBe(400);
});
