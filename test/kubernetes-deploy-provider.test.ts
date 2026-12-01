import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { V1PersistentVolumeClaim, V1Pod } from "@kubernetes/client-node";
import {
  createKubernetesDeployProvider,
  type KubernetesDeployProviderOptions,
} from "../src/deploy/kubernetes-deploy-provider.ts";
import type { KubernetesSandboxApi } from "../src/sandbox/kubernetes-api.ts";
import type { PublishedApp, AppVersion } from "../src/deploy/deploy-store.ts";
import { createNoopAdvisoryLock } from "../src/persistence/advisory-lock.ts";
import { testMap } from "./support/test-database.ts";
import { scopeId } from "../src/types.ts";

const NS = "qm-apps";

interface FakeOptions {
  startCode?: number;
  podPhase?: string;
  waitingReason?: string;
}

function fakeApi(opts: FakeOptions = {}) {
  const pods = new Map<string, V1Pod>();
  const pvcs = new Map<string, V1PersistentVolumeClaim>();
  const calls: string[] = [];
  const scripts: string[] = [];
  const unpacked = new Map<string, string>();
  let uid = 0;
  let ip = 10;
  const live = (pod: V1Pod): V1Pod => {
    if (opts.podPhase || opts.waitingReason)
      return {
        ...pod,
        status: {
          phase: opts.podPhase ?? "Pending",
          containerStatuses: opts.waitingReason
            ? [{ name: "app", ready: false, state: { waiting: { reason: opts.waitingReason } } } as never]
            : [],
        },
      };
    return {
      ...pod,
      status: {
        phase: "Running",
        podIP: pod.metadata!.annotations!["test/ip"],
        conditions: [{ type: "Ready", status: "True" }],
      },
    };
  };
  const api: KubernetesSandboxApi = {
    async readPod(ns, n) {
      assert.equal(ns, NS);
      const pod = pods.get(n);
      return pod ? live(pod) : null;
    },
    async createPod(ns, pod) {
      assert.equal(ns, NS);
      calls.push(`createPod ${pod.metadata!.name}`);
      const created = {
        ...pod,
        metadata: {
          ...pod.metadata,
          uid: `pod-${++uid}`,
          annotations: { ...pod.metadata!.annotations, "test/ip": `10.1.0.${++ip}` },
        },
      };
      pods.set(pod.metadata!.name!, created);
      return created;
    },
    async deletePod(_ns, n, u) {
      calls.push(`deletePod ${n}`);
      const pod = pods.get(n);
      if (!pod) return false;
      assert.equal(pod.metadata!.uid, u, "delete carries the live uid precondition");
      pods.delete(n);
      return true;
    },
    async listPods(_ns, selector) {
      const want = Object.fromEntries(selector.split(",").map((kv) => kv.split("=")));
      return [...pods.values()]
        .filter((p) => Object.entries(want).every(([k, v]) => p.metadata?.labels?.[k] === v))
        .map(live);
    },
    async readPvc(_ns, n) {
      return pvcs.get(n) ?? null;
    },
    async createPvc(_ns, pvc) {
      calls.push(`createPvc ${pvc.metadata!.name}`);
      const created = { ...pvc, metadata: { ...pvc.metadata, uid: `pvc-${++uid}` } };
      pvcs.set(pvc.metadata!.name!, created);
      return created;
    },
    async deletePvc() {
      throw new Error("the deploy provider never deletes app data");
    },
    async exec(_ns, pod, container, command, { stdin }) {
      assert.equal(container, "app");
      assert.ok(pods.has(pod), `exec into missing pod ${pod}`);
      assert.deepEqual(command.slice(0, 2), ["/bin/sh", "-c"]);
      const script = command[2]!;
      scripts.push(script);
      const ok = {
        code: 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        truncated: false,
        deadlineExceeded: false,
      };
      if (stdin) {
        const target = mkdtempSync(join(tmpdir(), "kube-app-"));
        const r = spawnSync("tar", ["-xf", "-", "-C", target], { input: stdin });
        assert.equal(r.status, 0, r.stderr.toString());
        const guestDir = /-C '([^']+)'/.exec(script)![1]!;
        unpacked.set(`${pod}:${guestDir}`, target);
        assert.match(script, new RegExp(`head -c ${stdin.length} \\|`), "reads exactly the bundle length");
        return ok;
      }
      if (script.includes("qm: entrypoint exited") || script.includes("listening()"))
        return { ...ok, code: opts.startCode ?? 0 };
      return ok;
    },
  };
  return { api, pods, pvcs, calls, scripts, unpacked };
}

function deployment(id = "dep-1234567890abcdef"): PublishedApp {
  return {
    id,
    name: "status-board",
    ownerScopeId: scopeId("personal", "alice"),
    createdBy: "alice",
  } as unknown as PublishedApp;
}

function version(files: Record<string, string> = { "server.js": "console.log(1)" }): AppVersion {
  const dir = mkdtempSync(join(tmpdir(), "kube-snap-"));
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  return {
    version: 1,
    createdAt: Date.now(),
    entrypoint: "node server.js",
    snapshotDir: dir,
    env: { APP_MODE: "prod", AGENT_API_URL: "https://harness.example", AGENT_CREDENTIAL_TOKEN: "secret-token" },
  };
}

function provider(fake: ReturnType<typeof fakeApi>, extra: Partial<KubernetesDeployProviderOptions> = {}) {
  return createKubernetesDeployProvider({
    namespace: NS,
    image: "registry.example/qm/sandbox-base:1",
    storageClassName: "az-disk",
    readyTimeoutSec: 2,
    readyWindowSec: 1,
    imagePullSecrets: ["regcred"],
    apiUrl: "http://qm-core.qm.svc.cluster.local:8080/",
    store: testMap(),
    advisoryLock: createNoopAdvisoryLock(),
    api: fake.api,
    ...extra,
  });
}

test("apply runs the app in a locked-down pod with its data claim and returns the pod address", async () => {
  const fake = fakeApi();
  const p = provider(fake);
  const d = deployment();
  const endpoint = await p.apply(d, version());
  assert.equal(fake.pods.size, 1);
  const pod = [...fake.pods.values()][0]!;
  assert.deepEqual(endpoint, { host: pod.metadata!.annotations!["test/ip"], port: 8080 });
  assert.equal(pod.metadata!.labels!["qm.dev/app"], "true");
  assert.equal(pod.metadata!.annotations!["qm.dev/app-name"], "status-board");
  const spec = pod.spec!;
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.enableServiceLinks, false);
  assert.equal(spec.hostUsers, false);
  assert.deepEqual(spec.imagePullSecrets, [{ name: "regcred" }]);
  const c = spec.containers[0]!;
  assert.equal(c.securityContext?.allowPrivilegeEscalation, false);
  assert.deepEqual(c.securityContext?.capabilities?.drop, ["ALL"]);
  assert.equal(c.resources?.limits?.memory, "512Mi");
  assert.ok(spec.volumes!.every((v) => v.emptyDir || v.persistentVolumeClaim));
  assert.ok(!JSON.stringify(spec).includes("secret-token"), "the app env never lands in the pod spec");

  const claim = [...fake.pvcs.values()][0]!;
  assert.equal(claim.spec?.storageClassName, "az-disk");
  assert.equal(claim.spec?.resources?.requests?.storage, "1Gi");
  assert.equal(spec.volumes!.find((v) => v.name === "data")?.persistentVolumeClaim?.claimName, claim.metadata!.name);

  const tree = fake.unpacked.get(`${pod.metadata!.name}:/app`)!;
  assert.equal(readFileSync(join(tree, "server.js"), "utf8"), "console.log(1)");
  const start = fake.scripts.find((s) => s.includes("node server.js"))!;
  assert.match(start, /export AGENT_CREDENTIAL_TOKEN='secret-token'/);
  assert.match(
    start,
    /export AGENT_API_URL='http:\/\/qm-core\.qm\.svc\.cluster\.local:8080'/,
    "core is called in-cluster",
  );
  assert.match(start, /export DATA_DIR='\/data'/);
  assert.match(start, /export PORT='8080'/);
});

test("redeploy retires the old pod before the next one mounts the claim, and keeps the data", async () => {
  const fake = fakeApi();
  const p = provider(fake);
  const d = deployment();
  await p.apply(d, version());
  await p.apply(d, version({ "server.js": "v2" }));
  assert.equal(fake.pods.size, 1);
  const creates = fake.calls.filter((c) => c.startsWith("createPod"));
  const del = fake.calls.findIndex((c) => c.startsWith("deletePod"));
  assert.ok(del > fake.calls.indexOf(creates[0]!) && del < fake.calls.indexOf(creates[1]!));
  assert.equal(fake.calls.filter((c) => c.startsWith("createPvc")).length, 1);
});

test("resolveEndpoint follows the stored pod and hands the app back for a re-apply once the pod is gone", async () => {
  const fake = fakeApi();
  const p = provider(fake, { resolveCacheMs: 0 });
  const d = deployment();
  const v = version();
  const endpoint = await p.apply(d, v);
  assert.deepEqual(await p.resolveEndpoint!(d, v), endpoint);
  fake.pods.clear();
  assert.equal(await p.resolveEndpoint!(d, v), null);
});

test("destroy removes the pod but never the app data", async () => {
  const fake = fakeApi();
  const p = provider(fake);
  const d = deployment();
  await p.apply(d, version());
  await p.destroy(d);
  assert.equal(fake.pods.size, 0);
  assert.equal(fake.pvcs.size, 1);
  assert.equal(await p.logs!(d, { tailLines: 10 }), null);
});

test("a failing app start deletes the half-started pod", async () => {
  const fake = fakeApi({ startCode: 98 });
  const p = provider(fake);
  await assert.rejects(p.apply(deployment(), version()), /app start failed \(exit 98\)/);
  assert.equal(fake.pods.size, 0);
});

test("an image that cannot be pulled fails fast instead of waiting out the timeout", async () => {
  const fake = fakeApi({ waitingReason: "ImagePullBackOff" });
  const p = provider(fake, { readyTimeoutSec: 60 });
  const started = Date.now();
  await assert.rejects(p.apply(deployment(), version()), /ImagePullBackOff/);
  assert.ok(Date.now() - started < 10_000);
  assert.equal(fake.pods.size, 0);
});

test("pods of another deployment or organization are never touched", async () => {
  const fake = fakeApi();
  const p = provider(fake);
  await p.apply(deployment("dep-a"), version());
  await p.apply(deployment("dep-b"), version());
  assert.equal(fake.pods.size, 2);
  await p.destroy(deployment("dep-a"));
  assert.equal(fake.pods.size, 1);
});

test("invalid settings are rejected at construction", () => {
  const fake = fakeApi();
  assert.throws(() => provider(fake, { image: " " }), /KUBERNETES_DEPLOY_IMAGE/);
  assert.throws(() => provider(fake, { namespace: "Bad_NS" }), /invalid namespace/);
  assert.throws(() => provider(fake, { storageSize: "lots" }), /quantity/);
  assert.throws(() => provider(fake, { apiUrl: "core:8080" }), /http\(s\) URL/);
});
