import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import type { DeployProvider } from "../src/deploy/deploy-provider.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testDeployBackings, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";

function svc(managedScaleToZero: boolean) {
  const deployStore = createDeployStore(testDeployBackings());
  let destroys = 0;
  const provider: DeployProvider = {
    profile: { managedScaleToZero },
    apply: async () => ({ host: "127.0.0.1", port: 5000 }),
    destroy: async () => {
      destroys++;
    },
  };
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider,
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "reap-")),
  });
  return {
    deploy,
    deployStore,
    get destroys() {
      return destroys;
    },
  };
}

const future = Date.now() + 1_000_000;

test("unmanaged provider: an idle app is reaped (destroyed, stopped, endpoint cleared)", async () => {
  const { deploy, deployStore } = svc(false);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  assert.equal((await deployStore.get(d.id))!.status, "running");

  const stopped = await deploy.reapIdleApps(60_000, future);
  assert.equal(stopped, 1);
  assert.equal((await deployStore.get(d.id))!.status, "stopped");
  assert.equal((await deployStore.get(d.id))!.endpoint, null);
});

test("managed provider: reap is a no-op — the platform sleeps/wakes it, endpoint stays valid", async () => {
  const { deploy, deployStore, destroys } = svc(true);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });

  const stopped = await deploy.reapIdleApps(60_000, future);
  assert.equal(stopped, 0);
  assert.equal(destroys, 0);
  assert.equal((await deployStore.get(d.id))!.status, "running");
  assert.deepEqual((await deployStore.get(d.id))!.endpoint, { host: "127.0.0.1", port: 5000 });
});

test("unmanaged provider: an always-on app is never reaped", async () => {
  const { deploy, deployStore } = svc(false);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  await deploy.setAppAlwaysOn(d.id, true);

  const stopped = await deploy.reapIdleApps(60_000, future);
  assert.equal(stopped, 0);
  assert.equal((await deployStore.get(d.id))!.status, "running");
});

async function settle(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("wake did not finish");
}

test("pdev: a request to an idle-stopped app wakes it (waking, then running again)", async () => {
  const { deploy, deployStore } = svc(false);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  assert.equal(await deploy.reapIdleApps(60_000, future), 1);

  const waking = await deploy.reachApp(d.id, "U1", { bypassAcl: true });
  assert.equal(waking.status, "waking");
  assert.ok(waking.status === "waking" && waking.name);
  await settle(async () => (await deployStore.get(d.id))!.status === "running");
  assert.deepEqual((await deployStore.get(d.id))!.endpoint, { host: "127.0.0.1", port: 5000 });
  const reach = await deploy.reachApp(d.id, "U1", { bypassAcl: true });
  assert.equal(reach.status, "ok");
  assert.equal(await deploy.reapIdleApps(60_000), 0);
});

test("pdev: wake: false keeps the upstream not_found for stopped apps", async () => {
  const { deploy } = svc(false);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  await deploy.reapIdleApps(60_000, future);
  assert.deepEqual(await deploy.reachApp(d.id, "U1", { bypassAcl: true, wake: false }), {
    status: "not_found",
  });
});

test("pdev: a stranger cannot wake an app they cannot reach", async () => {
  const { deploy, deployStore } = svc(false);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  await deploy.reapIdleApps(60_000, future);
  assert.deepEqual(await deploy.reachApp(d.id, "U2"), { status: "denied" });
  assert.equal((await deployStore.get(d.id))!.status, "stopped");
});
