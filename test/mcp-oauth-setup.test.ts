import { test } from "node:test";
import assert from "node:assert/strict";
import { setupOAuthUserServer } from "../src/mcp/mcp-oauth-setup.ts";
import { parseMcpDefaultServers, seedMcpDefaultServers, type SeededMcpDefault } from "../src/mcp/mcp-defaults.ts";
import { createMcpServerStore, type McpServer } from "../src/mcp/mcp-server-store.ts";
import { createMemoryMap } from "../src/persistence/durable-map.ts";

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

test("default MCP servers are validated and never carry secrets", () => {
  assert.deepEqual(parseMcpDefaultServers(undefined), []);
  assert.deepEqual(
    parseMcpDefaultServers('[{"id":"gitlab-mcp","name":"GitLab","url":"https://gitlab.com/api/v4/mcp"}]'),
    [{ id: "gitlab-mcp", name: "GitLab", url: "https://gitlab.com/api/v4/mcp", auth: "oauth-user", readOnly: false }],
  );
  assert.throws(() => parseMcpDefaultServers("{"), /not valid JSON/);
  assert.throws(
    () => parseMcpDefaultServers('[{"id":"x1","url":"https://a.example/mcp","clientSecret":"s"}]'),
    /not allowed/,
  );
  assert.throws(() => parseMcpDefaultServers('[{"id":"github","url":"https://a.example/mcp"}]'), /reserved/);
  assert.throws(() => parseMcpDefaultServers('[{"id":"plain","url":"http://a.example/mcp"}]'), /HTTPS/);
  assert.throws(
    () =>
      parseMcpDefaultServers('[{"id":"dup","url":"https://a.example/mcp"},{"id":"dup","url":"https://b.example/mcp"}]'),
    /duplicated/,
  );
});

test("seeding registers missing defaults once and never overwrites an admin's server", async () => {
  const store = createMcpServerStore(createMemoryMap<McpServer>());
  const seededIds = createMemoryMap<SeededMcpDefault>();
  let registrations = 0;
  const { fetchImpl } = fakeFetch({
    ...gitlabLike,
    "https://code.example/oauth/register": () => json({ client_id: `dyn-${++registrations}` }),
  });
  const defaults = parseMcpDefaultServers(
    JSON.stringify([
      { id: "code", name: "Code", url: "https://code.example/api/v4/mcp" },
      { id: "admin-owned", url: "https://code.example/api/v4/mcp" },
      { id: "broken", url: "https://nowhere.example/mcp" },
    ]),
  );
  await store.put({
    id: "admin-owned",
    name: "Kept",
    url: "https://other.example/mcp",
    auth: "none",
    readOnly: true,
    enabled: false,
    updatedAt: 1,
    updatedBy: "internal:admin",
  });
  const first = await seedMcpDefaultServers(store, defaults, {
    seeded: seededIds,
    redirectUri: (id) => `https://qm.example/v1/connectors/oauth/${id}/callback`,
    fetchImpl,
  });
  assert.deepEqual(first.seeded, ["code"]);
  assert.deepEqual(
    first.failed.map((f) => f.id),
    ["broken"],
  );
  const code = (await store.get("code"))!;
  assert.equal(code.auth, "oauth-user");
  assert.equal(code.credentialScope, "per-user");
  assert.equal(code.credentialHost, "code.example");
  assert.equal(code.clientId, "dyn-1");
  assert.equal(code.readOnly, false, "defaults stay out of strict read-only turns unless declared read-only");
  assert.equal((await store.get("admin-owned"))!.name, "Kept");
  const again = await seedMcpDefaultServers(store, defaults, {
    seeded: seededIds,
    redirectUri: () => "https://qm.example/cb",
    fetchImpl,
  });
  assert.deepEqual(again.seeded, []);
  assert.equal(registrations, 1, "an existing default is not registered again");

  await store.delete("code");
  await store.delete("admin-owned");
  const afterDelete = await seedMcpDefaultServers(store, defaults, {
    seeded: seededIds,
    redirectUri: () => "https://qm.example/cb",
    fetchImpl,
  });
  assert.deepEqual(afterDelete.seeded, [], "an admin-deleted default stays deleted");
  assert.ok(!(await store.get("code")));
  assert.ok(!(await store.get("admin-owned")));
  assert.deepEqual(
    afterDelete.failed.map((f) => f.id),
    ["broken"],
    "defaults that never registered keep retrying",
  );
});
