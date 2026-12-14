import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  deployProviderExtension,
  extensionDeliveryVisible,
  extensionPersonaDetail,
  registerExtension,
  resetExtensionsForTest,
  sandboxBackendExtension,
  shapeTrigger,
} from "../src/extensions/registry.ts";
import { enabledSandboxBackends, sandboxSettings } from "../src/sandbox/sandbox-settings.ts";
import { deploySettings } from "../src/deploy/deploy-settings.ts";
import { tenantMayUse, type SandboxBackendName } from "../src/sandbox/sandbox-routing.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import type { DeployProvider } from "../src/deploy/deploy-provider.ts";
import { scopeId, type Destination } from "../src/types.ts";
import type { TriggerDeps } from "../src/triggers/run-trigger.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";

afterEach(() => resetExtensionsForTest());

const fakeSandbox = {} as Sandbox;
const fakeProvider = {} as DeployProvider;

test("with no extensions, unknown sandbox backends and deploy providers are still refused", () => {
  assert.throws(() => sandboxSettings({ SANDBOX_BACKEND: "fake" }), /not recognized/);
  assert.throws(() => deploySettings({ DEPLOY_PROVIDER: "fake" }, undefined), /not recognized/);
  assert.equal(sandboxBackendExtension("fake"), undefined);
});

test("a registered sandbox backend is accepted, validated, and enabled when configured", () => {
  const validated: Array<[string | undefined, boolean]> = [];
  registerExtension({
    name: "fake-sandbox",
    sandboxBackends: [
      {
        name: "fake",
        tenantSeparated: true,
        configured: (env) => Boolean(env.FAKE_IMAGE),
        validate: (env, selected) => validated.push([env.FAKE_IMAGE, selected]),
        build: () => fakeSandbox,
      },
    ],
  });
  const selected = sandboxSettings({ SANDBOX_BACKEND: "fake", FAKE_IMAGE: "img" });
  assert.equal(selected.sandboxBackend, "fake");
  assert.deepEqual(validated, [["img", true]]);
  assert.ok(enabledSandboxBackends(selected).includes("fake" as SandboxBackendName));

  const alongside = sandboxSettings({ SANDBOX_BACKEND: "local", FAKE_IMAGE: "img" });
  assert.ok(enabledSandboxBackends(alongside).includes("fake" as SandboxBackendName));
  const absent = sandboxSettings({ SANDBOX_BACKEND: "local" });
  assert.ok(!enabledSandboxBackends(absent).includes("fake" as SandboxBackendName));
  assert.equal(tenantMayUse("fake" as SandboxBackendName), true);
});

test("registering the same extension twice keeps the first registration", () => {
  registerExtension({ name: "dup", deployProviders: [{ name: "one", build: () => fakeProvider }] });
  registerExtension({ name: "dup", deployProviders: [{ name: "two", build: () => fakeProvider }] });
  assert.ok(deployProviderExtension("one"));
  assert.equal(deployProviderExtension("two"), undefined);
});

test("a registered deploy provider is accepted and validated", () => {
  registerExtension({
    name: "fake-deploy",
    deployProviders: [
      {
        name: "fake",
        validate: (env) => {
          if (!env.FAKE_DEPLOY_IMAGE) throw new Error("FAKE_DEPLOY_IMAGE required");
        },
        build: () => fakeProvider,
      },
    ],
  });
  assert.throws(() => deploySettings({ DEPLOY_PROVIDER: "fake" }, undefined), /FAKE_DEPLOY_IMAGE required/);
  assert.equal(deploySettings({ DEPLOY_PROVIDER: "fake", FAKE_DEPLOY_IMAGE: "x" }, undefined).deployProvider, "fake");
});

test("trigger hooks reshape new triggers in registration order", () => {
  const base = { owner: "U1", createdBy: "U1", ownerScopeId: scopeId("personal", "U1") };
  assert.deepEqual(shapeTrigger("cron", base), base);
  registerExtension({
    name: "a",
    triggers: { beforeCreate: (_kind, input) => ({ ...input, owner: "B", createdBy: "B" }) },
  });
  registerExtension({
    name: "b",
    triggers: {
      beforeCreate: (kind, input) => (kind === "webhook" ? { ...input, owner: "W", createdBy: "W" } : input),
    },
  });
  assert.equal(shapeTrigger("cron", base).owner, "B");
  assert.equal(shapeTrigger("webhook", base).owner, "W");
});

test("delivery hooks return the first definite verdict", async () => {
  const input = {
    deps: {} as TriggerDeps,
    actorId: "system:persona:p1",
    actorScope: scopeId("persona", "p1"),
    destination: { kind: "dm", principalId: "U1" } as unknown as Destination,
  };
  assert.equal(await extensionDeliveryVisible(input), undefined);
  registerExtension({ name: "undecided", triggers: { deliveryVisible: async () => undefined } });
  registerExtension({ name: "deny", triggers: { deliveryVisible: async () => false } });
  registerExtension({ name: "allow", triggers: { deliveryVisible: async () => true } });
  assert.equal(await extensionDeliveryVisible(input), false);
});

test("persona detail hooks each add their own fields", async () => {
  const input = { ctx: {} as ApiCtx, home: scopeId("persona", "p1"), viewer: { actorId: "U1" } };
  assert.deepEqual(await extensionPersonaDetail(input), {});
  registerExtension({ name: "hooks", personas: { detail: async ({ home }) => ({ hooks: [home] }) } });
  registerExtension({ name: "none" });
  registerExtension({ name: "apps", personas: { detail: async ({ viewer }) => ({ apps: [viewer.actorId] }) } });
  assert.deepEqual(await extensionPersonaDetail(input), { hooks: ["persona:p1"], apps: ["U1"] });
});
