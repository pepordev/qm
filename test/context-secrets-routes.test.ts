import assert from "node:assert/strict";
import { test } from "node:test";
import { getSecretEnv, setSecretEnv } from "../src/api/routes/context-secrets.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import { scopeId } from "../src/types.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant } from "./support/test-tenant.ts";

test("only org admins who see a channel set its secrets, and only to enabled secret credentials", async () => {
  const built = buildApp(testConfig());
  const deps = testCore(built);
  await built.app.upsertDirectory(
    ["alice", "admin-alice"].map((principalId) => ({
      principalId,
      displayName: principalId,
      type: "internal" as const,
    })),
  );
  await built.serviceCreds.setServiceCredential(scopeId("org", "default-org"), {
    slug: "keeper",
    name: "Keeper",
    delivery: "secret",
    secret: "k",
    host: "",
  });
  const call = async (
    handle: (ctx: ApiCtx) => Promise<void>,
    principalId: string,
    body?: unknown,
    scope = "channel:C7",
  ) => {
    const out = { status: 0, body: undefined as unknown };
    const ctx = {
      res: {
        getHeader() {},
        writeHead(status: number) {
          out.status = status;
          return this;
        },
        end(data?: string) {
          out.body = data ? JSON.parse(data) : undefined;
        },
      },
      tenant: testTenant,
      url: new URL(`http://x/?principalId=${principalId}`),
      body: { principalId, ...(body as object) },
      params: { scope },
      app: {
        listContexts: async () => [{ scopeId: "channel:C7" }],
        personas: { roles: async (who: string) => new Map(who === "bob" ? [] : [["B1", "read"]]) },
      },
      deps,
    } as unknown as ApiCtx;
    await handle(ctx);
    return out;
  };

  assert.equal((await call(setSecretEnv, "alice", { env: { KEEPER: "keeper" } })).status, 403);
  assert.equal((await call(setSecretEnv, "admin-alice", { env: { KEEPER: "nope" } })).status, 400);
  assert.equal((await call(setSecretEnv, "admin-alice", { env: { KEEPER: "keeper" } })).status, 200);
  assert.deepEqual((await call(getSecretEnv, "alice")).body, { env: { KEEPER: "keeper" }, canEdit: false });

  const bot = "persona:B1";
  assert.equal((await call(setSecretEnv, "alice", { env: { KEEPER: "keeper" } }, bot)).status, 403);
  assert.equal((await call(setSecretEnv, "admin-alice", { env: { KEEPER: "keeper" } }, bot)).status, 200);
  assert.deepEqual((await call(getSecretEnv, "alice", undefined, bot)).body, {
    env: { KEEPER: "keeper" },
    canEdit: false,
  });
  assert.equal((await call(getSecretEnv, "bob", undefined, bot)).status, 403);
  assert.equal((await call(getSecretEnv, "alice", undefined, "personal:alice")).status, 400);
});
