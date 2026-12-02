import assert from "node:assert/strict";
import { test } from "node:test";
import { getContextPolicy, setContextPolicy } from "../src/api/routes/context-policy.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import { createPostgresChannelPolicyStore } from "../src/surface-cache/channel-policy-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { personalScope } from "../src/types.ts";

function fakeRes() {
  const out = { status: 0, body: undefined as unknown };
  return {
    res: {
      getHeader() {},
      writeHead(status: number) {
        out.status = status;
        return this;
      },
      end(data?: string) {
        out.body = data ? JSON.parse(data) : undefined;
      },
    } as unknown as ApiCtx["res"],
    out,
  };
}

function makeCtx(over: {
  scope?: string;
  url?: string;
  body?: unknown;
  contexts?: string[];
  store?: ReturnType<typeof createPostgresChannelPolicyStore>;
  homeChannels?: Record<string, string>;
}): {
  ctx: ApiCtx;
  out: { status: number; body: unknown };
  store: ReturnType<typeof createPostgresChannelPolicyStore>;
} {
  const { res, out } = fakeRes();
  const store = over.store ?? createPostgresChannelPolicyStore(testDatabaseUrl());
  const audits: unknown[] = [];
  const ctx = {
    res,
    tenant: testTenant,
    url: new URL(over.url ?? "http://x/"),
    body: over.body,
    params: { scope: over.scope ?? decodeURIComponent(new URL(over.url ?? "http://x/").pathname.split("/")[3] ?? "") },
    app: {
      listContexts: async () => (over.contexts ?? []).map((scopeId) => ({ scopeId })),
    },
    deps: {
      channelPolicy: store,
      projects: {
        slackChannel: async (ref: string) => {
          const channelId = over.homeChannels?.[ref];
          return channelId ? { channelId, channelName: channelId, linkedBy: "owner", linkedAt: 1 } : undefined;
        },
      },
      surfaceCache: { bots: async () => [{ id: "B09SEEN", name: "Seen" }] },
      auditLog: { record: (_t: unknown, e: unknown) => audits.push(e) },
    },
  } as unknown as ApiCtx;
  return { ctx, out, store };
}

test("context policy read requires membership and a Slack-backed scope", async () => {
  const member = makeCtx({
    url: "http://x/v1/contexts/channel:C1/ambient-policy?principalId=alice",
    contexts: ["channel:C1"],
  });
  await member.store.set("C1", "flag launches", { setBy: "someone", bots: { B01NOISY: { name: "Noisy Bot" } } });
  await getContextPolicy(member.ctx);
  assert.equal(member.out.status, 200);
  const policy = (member.out.body as { policy: { orders: string; bots: Record<string, { name?: string }> } }).policy;
  assert.equal(policy.orders, "flag launches");
  assert.deepEqual(policy.bots, { B01NOISY: { name: "Noisy Bot" } });
  assert.deepEqual((member.out.body as { policy: { otherBots: unknown } }).policy.otherBots, [
    { id: "B09SEEN", name: "Seen" },
  ]);

  const outsider = makeCtx({ url: "http://x/v1/contexts/channel:C1/ambient-policy?principalId=mallory", contexts: [] });
  await getContextPolicy(outsider.ctx);
  assert.equal(outsider.out.status, 403);

  const personal = makeCtx({
    url: "http://x/v1/contexts/personal:alice/ambient-policy?principalId=alice",
    contexts: [personalScope("alice")],
  });
  await getContextPolicy(personal.ctx);
  assert.equal(personal.out.status, 400);
});

test("context policy write validates trigger bots, persists, and audits", async () => {
  const { ctx, out, store } = makeCtx({
    contexts: ["channel:C2"],
    scope: "channel:C2",
    body: {
      principalId: "alice",
      orders: "watch for deploy failures",
      bots: { B0123456789: { name: "Deploy Bot" } },
    },
  });
  await setContextPolicy(ctx);
  assert.equal(out.status, 200);
  const stored = await store.get("C2");
  assert.equal(stored?.orders, "watch for deploy failures");
  assert.deepEqual(stored?.bots, { B0123456789: { name: "Deploy Bot" } });
  assert.equal(stored?.setBy, "alice");
  assert.deepEqual((out.body as { policy: { otherBots: unknown } }).policy.otherBots, [
    { id: "B09SEEN", name: "Seen" },
  ]);

  const bad = makeCtx({
    contexts: ["channel:C2"],
    store,
    scope: "channel:C2",
    body: { principalId: "alice", orders: "", bots: { "Deploy Bot": {} } },
  });
  await setContextPolicy(bad.ctx);
  assert.equal(bad.out.status, 400);

  const outsider = makeCtx({
    contexts: [],
    store,
    scope: "channel:C2",
    body: { principalId: "mallory", orders: "", bots: {} },
  });
  await setContextPolicy(outsider.ctx);
  assert.equal(outsider.out.status, 403);
  assert.equal((await store.get("C2"))?.orders, "watch for deploy failures");
});

test("ambientEnabled round-trips through the member route and rejects non-booleans", async () => {
  const store = createPostgresChannelPolicyStore(testDatabaseUrl());
  const off = makeCtx({
    contexts: ["channel:C5"],
    store,
    scope: "channel:C5",
    body: { principalId: "alice", orders: "", bots: {}, ambientEnabled: false },
  });
  await setContextPolicy(off.ctx);
  assert.equal(off.out.status, 200);
  assert.equal((off.out.body as any).policy.ambientEnabled, false);
  assert.equal((await store.get("C5"))?.ambientEnabled, false);

  const read = makeCtx({
    url: "http://x/v1/contexts/channel:C5/ambient-policy?principalId=alice",
    contexts: ["channel:C5"],
    store,
  });
  await getContextPolicy(read.ctx);
  assert.equal((read.out.body as any).policy.ambientEnabled, false);

  const bad = makeCtx({
    contexts: ["channel:C5"],
    store,
    scope: "channel:C5",
    body: { principalId: "alice", orders: "", bots: {}, ambientEnabled: "nope" },
  });
  await setContextPolicy(bad.ctx);
  assert.equal(bad.out.status, 400);
  assert.equal((await store.get("C5"))?.ambientEnabled, false, "a rejected write changes nothing");

  const cleared = makeCtx({
    contexts: ["channel:C5"],
    store,
    scope: "channel:C5",
    body: { principalId: "alice", orders: "", bots: {}, ambientEnabled: null },
  });
  await setContextPolicy(cleared.ctx);
  assert.equal(cleared.out.status, 200);
  assert.equal((cleared.out.body as any).policy.ambientEnabled, null, "null clears back to the default rule");
  assert.equal((await store.get("C5"))?.ambientEnabled, undefined);
});

test("a stale baseUpdatedAt bounces instead of reverting a concurrent edit", async () => {
  const store = createPostgresChannelPolicyStore(testDatabaseUrl());
  await store.set("C3", "v1", { setBy: "agent" });
  const current = await store.get("C3");
  const stale = makeCtx({
    contexts: ["channel:C3"],
    store,
    scope: "channel:C3",
    body: {
      principalId: "alice",
      orders: "v2",
      bots: {},
      baseUpdatedAt: (current?.updatedAt ?? 0) - 1,
    },
  });
  await setContextPolicy(stale.ctx);
  assert.equal(stale.out.status, 409);
  assert.equal((await store.get("C3"))?.orders, "v1");

  const fresh = makeCtx({
    contexts: ["channel:C3"],
    store,
    scope: "channel:C3",
    body: { principalId: "alice", orders: "v2", bots: {}, baseUpdatedAt: current?.updatedAt ?? 0 },
  });
  await setContextPolicy(fresh.ctx);
  assert.equal(fresh.out.status, 200);
  assert.equal((await store.get("C3"))?.orders, "v2");
});

test("a project with a home channel reads and writes the channel's policy, which Slack ambient uses", async () => {
  const store = createPostgresChannelPolicyStore(testDatabaseUrl());
  await store.set("C-HOME", "", { setBy: "owner", bots: { B0ADPCI: { name: "adp-upgrade-ci" } } });
  const homeChannels = { "web-project-p1": "C-HOME" };
  const read = makeCtx({
    url: "http://x/v1/contexts/group:web-project-p1/ambient-policy?principalId=alice",
    contexts: ["group:web-project-p1"],
    store,
    homeChannels,
  });
  await getContextPolicy(read.ctx);
  assert.equal(read.out.status, 200);
  const policy = (read.out.body as { policy: { bots: Record<string, { name?: string }>; updatedAt: number } }).policy;
  assert.deepEqual(policy.bots, { B0ADPCI: { name: "adp-upgrade-ci" } });

  const write = makeCtx({
    body: {
      principalId: "alice",
      orders: "watch the pipeline",
      bots: { B0ADPCI: { name: "adp-upgrade-ci" }, B0DEPLOY: { name: "deploybot" } },
      baseUpdatedAt: policy.updatedAt,
    },
    scope: "group:web-project-p1",
    contexts: ["group:web-project-p1"],
    store,
    homeChannels,
  });
  await setContextPolicy(write.ctx);
  assert.equal(write.out.status, 200);
  assert.deepEqual(Object.keys((await store.get("C-HOME"))?.bots ?? {}).sort(), ["B0ADPCI", "B0DEPLOY"]);
  assert.equal(await store.get("web-project-p1"), null);
});
