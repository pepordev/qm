import { test } from "node:test";
import assert from "node:assert/strict";
import { setupOAuthUserServer } from "../src/mcp/mcp-oauth-setup.ts";

type Route = (init?: RequestInit) => Response | Promise<Response>;

function fakeFetch(routes: Record<string, Route>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(init ? { init } : {}) });
    assert.equal(init?.redirect, "error", "discovery never follows redirects");
    const route = routes[url];
    return route ? route(init) : new Response(null, { status: 404 });
  };
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const gitlabLike = {
  "https://code.example/.well-known/oauth-protected-resource/api/v4/mcp": () =>
    json({
      resource: "https://code.example/api/v4/mcp",
      authorization_servers: ["https://code.example"],
      scopes_supported: ["mcp"],
    }),
  "https://code.example/.well-known/oauth-authorization-server": () =>
    json({
      authorization_endpoint: "https://code.example/oauth/authorize",
      token_endpoint: "https://code.example/oauth/token",
      registration_endpoint: "https://code.example/oauth/register",
    }),
};

test("protected-resource metadata leads to the authorization server and a pre-registered client skips registration", async () => {
  const { fetchImpl, calls } = fakeFetch(gitlabLike);
  const setup = await setupOAuthUserServer(
    { url: "https://code.example/api/v4/mcp", clientId: "app-1" },
    { clientName: "QM", redirectUri: "https://qm.example/cb", fetchImpl },
  );
  assert.deepEqual(setup, {
    clientId: "app-1",
    oauthIssuer: "https://code.example/",
    oauthAuthorizeUrl: "https://code.example/oauth/authorize",
    oauthTokenUrl: "https://code.example/oauth/token",
    oauthScopes: ["mcp"],
  });
  assert.ok(!calls.some((c) => c.url.endsWith("/oauth/register")));
});

test("without a clientId the server is registered dynamically as a public PKCE client", async () => {
  let registered: Record<string, unknown> | undefined;
  const { fetchImpl } = fakeFetch({
    ...gitlabLike,
    "https://code.example/oauth/register": (init) => {
      registered = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return json({ client_id: "dyn", client_secret: "issued" }, 201);
    },
  });
  const setup = await setupOAuthUserServer(
    { url: "https://code.example/api/v4/mcp" },
    { clientName: "QM", redirectUri: "https://qm.example/v1/connectors/oauth/gitlab-mcp/callback", fetchImpl },
  );
  assert.equal(setup.clientId, "dyn");
  assert.equal(setup.clientSecret, "issued");
  assert.deepEqual(registered, {
    client_name: "QM",
    redirect_uris: ["https://qm.example/v1/connectors/oauth/gitlab-mcp/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "mcp",
  });
});

test("an origin without protected-resource metadata falls back to its own authorization-server metadata", async () => {
  const { fetchImpl } = fakeFetch({
    "https://mcp.vendor.example/.well-known/oauth-authorization-server": () =>
      json({
        authorization_endpoint: "https://mcp.vendor.example/v1/authorize",
        token_endpoint: "https://mcp.vendor.example/v1/token",
        registration_endpoint: "https://mcp.vendor.example/v1/register",
      }),
    "https://mcp.vendor.example/v1/register": () => json({ client_id: "vendor-client" }),
  });
  const setup = await setupOAuthUserServer(
    { url: "https://mcp.vendor.example/v1/mcp" },
    { clientName: "QM", redirectUri: "https://qm.example/cb", fetchImpl },
  );
  assert.equal(setup.clientId, "vendor-client");
  assert.equal(setup.oauthScopes.length, 0);
  assert.equal(setup.clientSecret, undefined);
});

test("registration failures, insecure endpoints and missing redirect URIs are reported, not stored", async () => {
  const rejected = fakeFetch({
    ...gitlabLike,
    "https://code.example/oauth/register": () => json({ error: "invalid_redirect_uri" }, 400),
  });
  await assert.rejects(
    setupOAuthUserServer(
      { url: "https://code.example/api/v4/mcp" },
      { clientName: "QM", redirectUri: "https://qm.example/cb", fetchImpl: rejected.fetchImpl },
    ),
    /rejected \(HTTP 400\)/,
  );
  await assert.rejects(
    setupOAuthUserServer(
      { url: "https://code.example/api/v4/mcp" },
      { clientName: "QM", fetchImpl: fakeFetch(gitlabLike).fetchImpl },
    ),
    /PUBLIC_WEB_URL/,
  );
  const insecure = fakeFetch({
    "https://plain.example/.well-known/oauth-authorization-server": () =>
      json({ authorization_endpoint: "http://plain.example/authorize", token_endpoint: "http://plain.example/token" }),
  });
  await assert.rejects(
    setupOAuthUserServer(
      { url: "https://plain.example/mcp", clientId: "c" },
      { clientName: "QM", fetchImpl: insecure.fetchImpl },
    ),
    /HTTPS OAuth authorize and token endpoints/,
  );
});
