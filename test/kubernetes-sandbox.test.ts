import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { V1PersistentVolumeClaim, V1Pod } from "@kubernetes/client-node";
import { createKubernetesSandbox, type KubernetesSandboxOptions } from "../src/sandbox/kubernetes-sandbox.ts";
import { execExitCode, type KubernetesSandboxApi } from "../src/sandbox/kubernetes-api.ts";
import { sandboxScopeName } from "../src/sandbox/exec-sandbox-base.ts";
import { createLocalWorkspaceStore } from "../src/workspace/workspace-store.ts";
import { createMemoryMap } from "../src/persistence/durable-map.ts";
import { scopeId } from "../src/types.ts";
import { orgId } from "../src/config.ts";
import { hashId } from "../src/util/crypto.ts";

const NS = "qm-sandboxes";
const scope = scopeId("personal", "tester");
const layers = [{ scopeId: scope, mountPath: "/", mode: "rw" as const }];
const name = sandboxScopeName("qm", scope);

interface FakeOptions {
  startDelayReads?: number;
  waitingReason?: string;
  runningNotReady?: number;
}

function fakeApi(opts: FakeOptions = {}) {
  const pods = new Map<string, V1Pod>();
  const pvcs = new Map<string, V1PersistentVolumeClaim>();
  const readsLeft = new Map<string, number>();
  const calls: string[] = [];
  const commands: string[][] = [];
  const phases = new Map<string, string>();
  let uid = 0;
  let notReadyLeft = opts.runningNotReady ?? 0;
  const ready = (pod: V1Pod): V1Pod => {
    const phase = phases.get(pod.metadata!.name!);
    if (phase) return { ...pod, status: { phase } };
    return {
      ...pod,
      status: {
        phase: "Running",
        conditions: [{ type: "Ready", status: "True" }],
        containerStatuses: [{ name: "sandbox", ready: true } as never],
      },
    };
  };
  const api: KubernetesSandboxApi = {
    async readPod(_ns, n) {
      const pod = pods.get(n);
      if (!pod) return null;
      const left = readsLeft.get(n) ?? 0;
      if (left > 0) {
        readsLeft.set(n, left - 1);
        return {
          ...pod,
          status: {
            phase: "Pending",
            containerStatuses: [
              {
                name: "sandbox",
                ready: false,
                state: { waiting: { reason: opts.waitingReason ?? "ContainerCreating" } },
              } as never,
            ],
          },
        };
      }
      if (notReadyLeft > 0) {
        notReadyLeft--;
        return { ...pod, status: { phase: "Running", conditions: [{ type: "Ready", status: "False" }] } };
      }
      return ready(pod);
    },
    async createPod(ns, pod) {
      calls.push(`createPod ${pod.metadata!.name}`);
      assert.equal(ns, NS);
      if (pods.has(pod.metadata!.name!)) throw Object.assign(new Error("AlreadyExists"), { code: 409 });
      const created = { ...pod, metadata: { ...pod.metadata, uid: `pod-${++uid}` } };
      pods.set(pod.metadata!.name!, created);
      readsLeft.set(pod.metadata!.name!, opts.startDelayReads ?? 0);
      return created;
    },
    async deletePod(_ns, n, u) {
      calls.push(`deletePod ${n}`);
      const pod = pods.get(n);
      if (!pod) return false;
      assert.equal(pod.metadata!.uid, u, "delete must carry the live uid precondition");
      pods.delete(n);
      return true;
    },
    async listPods(_ns, selector) {
      const want = Object.fromEntries(selector.split(",").map((kv) => kv.split("=")));
      return [...pods.values()]
        .filter((p) => Object.entries(want).every(([k, v]) => p.metadata?.labels?.[k] === v))
        .map(ready);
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
    async deletePvc(_ns, n, u) {
      calls.push(`deletePvc ${n}`);
      const pvc = pvcs.get(n);
      if (!pvc) return false;
      assert.equal(pvc.metadata!.uid, u);
      pvcs.delete(n);
      return true;
    },
    exec(_ns, pod, container, command, { deadlineMs, stdin }) {
      assert.equal(container, "sandbox");
      assert.ok(pods.has(pod), `exec into missing pod ${pod}`);
      calls.push(`exec ${pod}`);
      commands.push(command);
      return new Promise((resolve, reject) => {
        const child = spawn(command[0]!, command.slice(1), { env: { ...process.env, HOME: home } });
        child.stdin.on("error", () => {});
        if (stdin) child.stdin.write(stdin);
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on("data", (b: Buffer) => out.push(b));
        child.stderr.on("data", (b: Buffer) => err.push(b));
        const timer = setTimeout(() => child.kill("SIGKILL"), deadlineMs);
        child.on("error", reject);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({
            code: code ?? 137,
            stdout: Buffer.concat(out),
            stderr: Buffer.concat(err),
            truncated: false,
            deadlineExceeded: false,
          });
        });
      });
    },
  };
  return { api, pods, pvcs, calls, commands, phases };
}

let home = "";

function makeSandbox(fake: ReturnType<typeof fakeApi>, extra: Partial<KubernetesSandboxOptions> = {}) {
  home = extra.homeDir ?? mkdtempSync(join(tmpdir(), "kube-home-"));
  return createKubernetesSandbox(createLocalWorkspaceStore(mkdtempSync(join(tmpdir(), "kube-ws-"))), {
    namespace: NS,
    image: "registry.example/qm-sandbox@sha256:abc",
    storageClassName: "az-disk-retain",
    storageSize: "25Gi",
    homeDir: home,
    readyTimeoutSec: 5,
    store: createMemoryMap(),
    api: fake.api,
    ...extra,
  });
}

test("provision creates the home claim with the configured storage class and size", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers);
  assert.equal(h.coldStart, true);
  const pvc = fake.pvcs.get(name)!;
  assert.equal(pvc.spec?.storageClassName, "az-disk-retain");
  assert.equal(pvc.spec?.resources?.requests?.storage, "25Gi");
  assert.deepEqual(pvc.spec?.accessModes, ["ReadWriteOnce"]);
  assert.equal(pvc.metadata?.labels?.["qm.dev/org"], hashId([orgId()], 16));
  assert.equal(pvc.metadata?.annotations?.["qm.dev/scope"], scope);
});

test("omitting the storage class leaves the cluster default", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake, { storageClassName: undefined, storageSize: undefined });
  await sandbox.provision(layers);
  const pvc = fake.pvcs.get(name)!;
  assert.equal("storageClassName" in (pvc.spec ?? {}), false);
  assert.equal(pvc.spec?.resources?.requests?.storage, "10Gi");
});

test("sandbox pods are unprivileged and mount the claim as home", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake, {
    runtimeClassName: "kata-vm-isolation",
    nodeSelector: { agentpool: "sandbox" },
    tolerations: [{ key: "sandbox", operator: "Exists", effect: "NoSchedule" }],
    imagePullSecrets: ["regcred"],
  });
  await sandbox.provision(layers);
  const spec = fake.pods.get(name)!.spec!;
  const c = spec.containers[0]!;
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.runtimeClassName, "kata-vm-isolation");
  assert.deepEqual(spec.nodeSelector, { agentpool: "sandbox" });
  assert.deepEqual(spec.imagePullSecrets, [{ name: "regcred" }]);
  assert.equal(spec.tolerations?.length, 1);
  assert.equal(spec.securityContext?.seccompProfile?.type, "RuntimeDefault");
  assert.equal(c.securityContext?.privileged, false);
  assert.equal(c.securityContext?.allowPrivilegeEscalation, false);
  assert.deepEqual(c.securityContext?.capabilities?.drop, ["ALL"]);
  assert.equal(c.command?.[0], "/bin/sh");
  assert.match(
    c.command?.[2] ?? "",
    /rm -rf .*\.agent-proc.*exec sleep infinity/,
    "stale process records are cleared on start",
  );
  assert.equal(spec.hostUsers, false, "user namespaces by default");
  assert.equal(c.ports, undefined, "no listener: commands go through pods/exec");
  assert.deepEqual(spec.volumes?.find((v) => v.name === "home")?.persistentVolumeClaim, { claimName: name });
  assert.ok(spec.volumes?.find((v) => v.name === "processes")?.emptyDir, "process records never persist");
});

test("a running pod is reused; a pod from an older image is replaced while the claim is kept", async () => {
  const fake = fakeApi();
  await makeSandbox(fake).provision(layers);
  const claimUid = fake.pvcs.get(name)!.metadata!.uid;
  fake.calls.length = 0;

  const again = await makeSandbox(fake, { homeDir: home }).provision(layers);
  assert.equal(again.coldStart, false);
  assert.ok(!fake.calls.some((c) => c.startsWith("createPod")), "same config: no new pod");

  const upgraded = await makeSandbox(fake, {
    image: "registry.example/qm-sandbox@sha256:def",
    homeDir: home,
  }).provision(layers);
  assert.equal(upgraded.coldStart, true);
  assert.ok(fake.calls.includes(`deletePod ${name}`));
  assert.equal(fake.pods.get(name)!.spec!.containers[0]!.image, "registry.example/qm-sandbox@sha256:def");
  assert.equal(fake.pvcs.get(name)!.metadata!.uid, claimUid, "home claim survives an image change");
});

test("resources owned by another organization are refused", async () => {
  const fake = fakeApi();
  fake.pvcs.set(name, { metadata: { name, uid: "x", labels: { "qm.dev/sandbox": "true", "qm.dev/org": "other" } } });
  await assert.rejects(makeSandbox(fake).provision(layers), /not owned by this organization/);
  assert.ok(!fake.calls.some((c) => c.startsWith("createPod")));
});

test("image pull failures surface without waiting for the timeout", async () => {
  const fake = fakeApi({ startDelayReads: 100, waitingReason: "ImagePullBackOff" });
  await assert.rejects(makeSandbox(fake).provision(layers), /ImagePullBackOff/);
});

test("commands run through exec with exit codes and timeouts", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers, { env: { GREETING: "hola" } });
  const ok = await sandbox.run(h, 'echo "$GREETING from $(pwd)"');
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout.trim(), `hola from ${home}/workspace`);
  const failed = await sandbox.run(h, "echo nope >&2; exit 7");
  assert.equal(failed.code, 7);
  assert.match(failed.stderr, /nope/);
  const slow = await sandbox.run(h, "sleep 5", { timeoutMs: 1000 });
  assert.equal(slow.timedOut, true);
});

test("scripts too long for one argument still run", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers);
  const long = `x=${"a".repeat(200 * 1024)}; printf %s "\${#x}"`;
  const r = await sandbox.run(h, long);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, String(200 * 1024 + 0));
});

test("files round-trip through exec, including multi-chunk binaries", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers);
  const big = Buffer.alloc(700 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) % 256;
  await sandbox.writeFileBytes(h, "data/blob.bin", big);
  const back = await sandbox.readFileBytes(h, "data/blob.bin");
  assert.ok(back && Buffer.from(back).equals(big));
  await sandbox.writeFile(h, "notes.txt", "café\n");
  assert.equal(await sandbox.readFile(h, "notes.txt"), "café\n");
  assert.equal(await sandbox.readFile(h, "missing.txt"), null);
});

test("scratch sandboxes use a size-limited emptyDir and are deleted at teardown", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake, { ephemeralStorage: "3Gi" });
  const h = await sandbox.provision(layers, { scratch: { key: "job-1" } });
  const pod = fake.pods.get(h.id)!;
  assert.equal(pod.metadata?.labels?.["qm.dev/kind"], "scratch");
  assert.equal(pod.spec?.restartPolicy, "Never");
  assert.deepEqual(pod.spec?.volumes?.find((v) => v.name === "home")?.emptyDir, { sizeLimit: "3Gi" });
  assert.equal(fake.pvcs.size, 0);
  await sandbox.teardown(h);
  assert.equal(fake.pods.has(h.id), false);
});

test("destroyScope deletes the pod and the home claim", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  await sandbox.provision(layers);
  await sandbox.destroyScope!(scope);
  assert.equal(fake.pods.has(name), false);
  assert.equal(fake.pvcs.has(name), false);
});

test("idle scopes are parked: pod deleted, claim kept, running jobs protected", async () => {
  const fake = fakeApi();
  const store = createMemoryMap<{ lastActivityMs?: number }>();
  const sandbox = makeSandbox(fake, { store });
  const h = await sandbox.provision(layers);

  await store.put(scope, { lastActivityMs: Date.now() - 60_000 });
  const { processId } = await sandbox.startProcess!(h, "sleep 30");
  assert.deepEqual(await sandbox.reapDeepIdle!(1_000), { reaped: 0 }, "a running job keeps the pod");
  await sandbox.signalProcess!(h, processId, "KILL");
  for (let i = 0; i < 50 && (await sandbox.listProcesses!(h)).some((p) => p.status.state === "running"); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }

  await store.put(scope, { lastActivityMs: Date.now() - 60_000 });
  assert.deepEqual(await sandbox.reapDeepIdle!(1_000), { reaped: 1 });
  assert.equal(fake.pods.has(name), false);
  assert.equal(fake.pvcs.has(name), true, "home survives parking");
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.lifecycleState, "paused");

  const back = await sandbox.provision(layers);
  assert.equal(back.coldStart, true);
  assert.equal(fake.pods.has(name), true);
});

test("invalid quantities and names are rejected at startup", () => {
  const fake = fakeApi();
  assert.throws(() => makeSandbox(fake, { storageSize: "lots" }), /storage size/);
  assert.throws(() => makeSandbox(fake, { namespace: "Bad_NS" }), /namespace/);
  assert.throws(() => makeSandbox(fake, { image: " " }), /IMAGE is required/);
});

test("exec status codes map to exit codes", () => {
  assert.equal(execExitCode({ status: "Success" }), 0);
  assert.equal(
    execExitCode({
      status: "Failure",
      reason: "NonZeroExitCode",
      details: { causes: [{ reason: "ExitCode", message: "42" }] },
    }),
    42,
  );
  assert.throws(() => execExitCode({ status: "Failure", message: 'container "sandbox" not found' }), /not found/);
});

test("the longest allowed prefix still yields valid scratch pod names", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake, { namePrefix: "abcdefg" });
  const h = await sandbox.provision(layers, { scratch: { key: "k".repeat(200) } });
  assert.ok(h.id.length <= 63, `${h.id} is ${h.id.length} characters`);
  assert.match(h.id, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
  assert.throws(() => makeSandbox(fakeApi(), { namePrefix: "abcdefgh" }), /at most 7 characters/);
});

test("command text, env values, and file bytes never appear in the exec argv", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers, { env: { API_TOKEN: "tok-sensitive-123" } });
  await sandbox.run(h, "echo argv-check-marker");
  await sandbox.writeFile(h, "secret.txt", "file-sensitive-456");
  assert.equal(await sandbox.readFile(h, "secret.txt"), "file-sensitive-456");
  const argv = fake.commands.flat().join("\n");
  for (const needle of ["tok-sensitive-123", "argv-check-marker", "file-sensitive-456", "secret.txt"]) {
    assert.ok(!argv.includes(needle), `${needle} leaked into the exec argv`);
  }
});

test("commands that read stdin see EOF instead of hanging", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers);
  const r = await sandbox.run(h, "cat; echo done", { timeoutMs: 5000 });
  assert.equal(r.timedOut, false);
  assert.equal(r.stdout.trim(), "done");
});

test("timeouts kill background children of the command", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers);
  const started = Date.now();
  const r = await sandbox.run(h, "sleep 30 & sleep 30", { timeoutMs: 1000 });
  assert.equal(r.timedOut, true);
  assert.equal(r.code, 124);
  if (existsSync("/usr/bin/setsid")) assert.ok(Date.now() - started < 10_000, "the whole process group is killed");
});

test("a newer config epoch replaces older pods, and older replicas never downgrade them", async () => {
  const fake = fakeApi();
  const epochStore = createMemoryMap<{ generation: number }>();
  const oldImage = "registry.example/qm-sandbox@sha256:abc";
  const newImage = "registry.example/qm-sandbox@sha256:def";
  await makeSandbox(fake, { image: oldImage, epochStore }).provision(layers);
  await makeSandbox(fake, { image: newImage, epochStore, homeDir: home }).provision(layers);
  assert.equal(fake.pods.get(name)!.spec!.containers[0]!.image, newImage);
  assert.equal(fake.pods.get(name)!.metadata!.annotations!["qm.dev/config-epoch"], "2");
  fake.calls.length = 0;
  const old = await makeSandbox(fake, { image: oldImage, epochStore, homeDir: home }).provision(layers);
  assert.equal(old.coldStart, false);
  assert.ok(!fake.calls.some((c) => c.startsWith("deletePod")), "older replica keeps the newer pod");
  assert.equal(fake.pods.get(name)!.spec!.containers[0]!.image, newImage);
});

test("a stale pod with a running job is kept until the job ends", async () => {
  const fake = fakeApi();
  const first = makeSandbox(fake);
  const h = await first.provision(layers);
  await first.startProcess!(h, "sleep 30");
  const homeDir = home;
  const upgraded = createKubernetesSandbox(createLocalWorkspaceStore(mkdtempSync(join(tmpdir(), "kube-ws-"))), {
    namespace: NS,
    image: "registry.example/qm-sandbox@sha256:def",
    homeDir,
    readyTimeoutSec: 5,
    api: fake.api,
  });
  fake.calls.length = 0;
  const again = await upgraded.provision(layers);
  assert.equal(again.coldStart, false);
  assert.ok(!fake.calls.some((c) => c.startsWith("deletePod")));
  for (const p of await first.listProcesses!(h)) await first.signalProcess!(h, p.processId, "KILL");
});

test("a running pod is only used once its Ready condition is true", async () => {
  const fake = fakeApi({ runningNotReady: 2 });
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers);
  assert.equal(h.coldStart, true);
  assert.equal((await sandbox.run(h, "echo ok")).stdout.trim(), "ok");
});

test("scratch pods carry a deadline and finished ones are reaped", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake);
  const h = await sandbox.provision(layers, { scratch: { key: "job-2" } });
  assert.ok((fake.pods.get(h.id)!.spec!.activeDeadlineSeconds ?? 0) > 0);
  fake.phases.set(h.id, "Failed");
  const { reaped } = await sandbox.reapDeepIdle!(60_000);
  assert.equal(reaped, 1);
  assert.equal(fake.pods.has(h.id), false);
});

test("recently active scopes are not reaped", async () => {
  const fake = fakeApi();
  const store = createMemoryMap<{ lastActivityMs?: number }>();
  const sandbox = makeSandbox(fake, { store });
  await sandbox.provision(layers);
  assert.deepEqual(await sandbox.reapDeepIdle!(60_000), { reaped: 0 });
  assert.equal(fake.pods.has(name), true);
});

test("a claim annotated for another scope is refused", async () => {
  const fake = fakeApi();
  fake.pvcs.set(name, {
    metadata: {
      name,
      uid: "x",
      labels: { "qm.dev/sandbox": "true", "qm.dev/org": hashId([orgId()], 16) },
      annotations: { "qm.dev/scope": "other-scope" },
    },
  });
  await assert.rejects(makeSandbox(fake).provision(layers), /different scope/);
});

test("the sandbox API URL replaces the public URL only for this backend's env", async () => {
  const fake = fakeApi();
  const sandbox = makeSandbox(fake, {
    publicApiUrl: "https://qm.example.com",
    sandboxApiUrl: "http://qm-core.qm.svc:8080",
  });
  const h = await sandbox.provision(layers, {
    env: {
      AGENT_API_URL: "https://qm.example.com",
      BROWSE_LAB_BASE_URL: "https://qm.example.com/v1/browser-model",
      OTHER: "https://qm.example.com",
    },
  });
  assert.equal(h.env?.AGENT_API_URL, "http://qm-core.qm.svc:8080");
  assert.equal(h.env?.BROWSE_LAB_BASE_URL, "http://qm-core.qm.svc:8080/v1/browser-model");
  assert.equal(h.env?.OTHER, "https://qm.example.com");
});

test("idle pods stop after the idle-stop window, sooner than deep idle", async () => {
  const fake = fakeApi();
  const store = createMemoryMap<{ lastActivityMs?: number }>();
  const sandbox = makeSandbox(fake, { store, idleStopSec: 60 });
  await sandbox.provision(layers);
  await store.put(scope, { lastActivityMs: Date.now() - 30_000 });
  assert.deepEqual(await sandbox.reapDeepIdle!(3 * 24 * 3600_000), { reaped: 0 }, "still inside the window");
  await store.put(scope, { lastActivityMs: Date.now() - 120_000 });
  assert.deepEqual(await sandbox.reapDeepIdle!(3 * 24 * 3600_000), { reaped: 1 });
  assert.equal(fake.pods.has(name), false);
  assert.equal(fake.pvcs.has(name), true, "the home volume is kept");
});

test("idle stop can be disabled, leaving only deep idle", async () => {
  const fake = fakeApi();
  const store = createMemoryMap<{ lastActivityMs?: number }>();
  const sandbox = makeSandbox(fake, { store, idleStopSec: 0 });
  await sandbox.provision(layers);
  await store.put(scope, { lastActivityMs: Date.now() - 3600_000 });
  assert.deepEqual(await sandbox.reapDeepIdle!(3 * 24 * 3600_000), { reaped: 0 });
  assert.deepEqual(await sandbox.reapDeepIdle!(0), { reaped: 0 });
  assert.throws(() => makeSandbox(fakeApi(), { idleStopSec: -1 }), /idleStopSec/);
});

test("a long-running command keeps its sandbox marked active", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const fake = fakeApi();
  const store = createMemoryMap<{ lastActivityMs?: number }>();
  const sandbox = makeSandbox(fake, { store, idleStopSec: 60 });
  const h = await sandbox.provision(layers);
  await store.put(scope, { lastActivityMs: 1 });
  const running = sandbox.run(h, "sleep 1");
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(61_000);
  await running;
  assert.ok(((await store.get(scope))?.lastActivityMs ?? 0) > Date.now() - 10_000, "heartbeat refreshed activity");
});
