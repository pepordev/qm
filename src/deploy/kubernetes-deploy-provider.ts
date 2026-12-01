import { randomUUID } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { V1PersistentVolumeClaim, V1Pod, V1Toleration } from "@kubernetes/client-node";
import type { PublishedApp, AppVersion } from "./deploy-store.ts";
import type { DeployEndpoint, DeployProvider } from "./deploy-provider.ts";
import {
  appEnv as declaredAppEnv,
  appGone,
  appLaunch,
  appLogs,
  appReporter,
  bundleEntries,
  exportEnv,
  waitAppReady,
  type AppErrorSink,
  type Exec,
} from "./shared-deploy-provider.ts";
import { makeTar } from "../sandbox/tar.ts";
import { createKubernetesSandboxApi, loadKubeConfig, type KubernetesSandboxApi } from "../sandbox/kubernetes-api.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { orgId as configOrgId } from "../config.ts";
import { createKeyedQueue, sleep } from "../util/async.ts";
import { hashId } from "../util/crypto.ts";
import { shq } from "../util/shell.ts";
import { execFailure, swallow } from "../util/errors.ts";

const CONTAINER = "app";
const APP_DIR = "/app";
const HOME_DIR = "/root";
const DATA_DIR = "/data";
const APP_PORT_DEFAULT = 8080;
const DEFAULT_NAMESPACE = "qm-apps";
const DEFAULT_PREFIX = "qma";
const DEFAULT_STORAGE_SIZE = "1Gi";
const DEFAULT_EPHEMERAL_STORAGE = "2Gi";
const DEFAULT_CPUS = 0.5;
const DEFAULT_MEMORY_MB = 512;
const DEFAULT_READY_TIMEOUT_SEC = 180;
const APP_READY_WINDOW_SEC = 60;
const APP_START_EXEC_TIMEOUT_SEC = 60;
const UNPACK_TIMEOUT_SEC = 300;
const EXEC_GRACE_MS = 15_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const POLL_MS = 1_000;
const DELETE_WAIT_MS = 60_000;
const RESOLVE_CACHE_MS = 15_000;
const RESOLVE_CACHE_MAX = 500;

const LABEL_MANAGED = "app.kubernetes.io/managed-by";
const LABEL_APP = "qm.dev/app";
const LABEL_ORG = "qm.dev/org";
const LABEL_DEPLOYMENT = "qm.dev/deployment";
const ANNOTATION_NAME = "qm.dev/app-name";
const ANNOTATION_OWNER = "qm.dev/owner-scope";

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const QUANTITY = /^\d+(\.\d+)?(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$/;

export interface StoredKubernetesDeployBody {
  deploymentId: string;
  pod: string;
  uid: string;
  host: string;
  createdAtMs: number;
}

export interface KubernetesDeployProviderOptions {
  namespace?: string;
  image: string;
  storageClassName?: string;
  storageSize?: string;
  cpus?: number;
  memoryMb?: number;
  ephemeralStorage?: string;
  runtimeClassName?: string;
  nodeSelector?: Record<string, string>;
  tolerations?: V1Toleration[];
  imagePullSecrets?: string[];
  userNamespace?: boolean;
  namePrefix?: string;
  readyTimeoutSec?: number;
  readyWindowSec?: number;
  appPort?: number;
  apiUrl?: string;
  inCluster?: boolean;
  resolveCacheMs?: number;
  api?: KubernetesSandboxApi;
  store: DurableMap<StoredKubernetesDeployBody>;
  advisoryLock: AdvisoryLock;
  onError?: AppErrorSink;
}

function validate(opts: KubernetesDeployProviderOptions, ns: string, prefix: string): void {
  if (!DNS_LABEL.test(ns) || ns.length > 63)
    throw new Error(`kubernetes deploy: invalid namespace ${JSON.stringify(ns)}`);
  if (!opts.image?.trim()) throw new Error("kubernetes deploy: KUBERNETES_DEPLOY_IMAGE is required");
  if (!DNS_LABEL.test(prefix) || prefix.length > 7)
    throw new Error("kubernetes deploy: name prefix must be a DNS label of at most 7 characters");
  for (const [what, value] of [
    ["storage size", opts.storageSize],
    ["ephemeral storage", opts.ephemeralStorage],
  ] as const) {
    if (value !== undefined && !QUANTITY.test(value))
      throw new Error(`kubernetes deploy: invalid ${what} quantity ${JSON.stringify(value)}`);
  }
  for (const [what, value] of [
    ["cpus", opts.cpus],
    ["memoryMb", opts.memoryMb],
    ["readyTimeoutSec", opts.readyTimeoutSec],
  ] as const) {
    if (value !== undefined && !(Number.isFinite(value) && value > 0))
      throw new Error(`kubernetes deploy: ${what} must be a positive number`);
  }
  for (const [what, value] of [
    ["storage class", opts.storageClassName],
    ["runtime class", opts.runtimeClassName],
  ] as const) {
    if (value !== undefined && (!DNS_SUBDOMAIN.test(value) || value.length > 253))
      throw new Error(`kubernetes deploy: invalid ${what} ${JSON.stringify(value)}`);
  }
  if (opts.apiUrl !== undefined && !/^https?:\/\//.test(opts.apiUrl))
    throw new Error("kubernetes deploy: KUBERNETES_DEPLOY_API_URL must be an http(s) URL");
}

const podReady = (pod: V1Pod): boolean =>
  pod.status?.phase === "Running" &&
  !pod.metadata?.deletionTimestamp &&
  Boolean(pod.status.podIP) &&
  (pod.status.conditions ?? []).some((c) => c.type === "Ready" && c.status === "True");

const podDead = (pod: V1Pod): boolean =>
  pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded" || Boolean(pod.metadata?.deletionTimestamp);

function waitingReason(pod: V1Pod): string | undefined {
  for (const s of pod.status?.containerStatuses ?? []) {
    const reason = s.state?.waiting?.reason;
    if (reason) return reason;
  }
  return undefined;
}

const FATAL_WAITING = new Set(["ErrImagePull", "ImagePullBackOff", "InvalidImageName", "CreateContainerConfigError"]);

export function createKubernetesDeployProvider(opts: KubernetesDeployProviderOptions): DeployProvider {
  const ns = opts.namespace ?? DEFAULT_NAMESPACE;
  const prefix = opts.namePrefix ?? DEFAULT_PREFIX;
  validate(opts, ns, prefix);
  const api = opts.api ?? createKubernetesSandboxApi(loadKubeConfig(opts.inCluster ?? false));
  const storageSize = opts.storageSize ?? DEFAULT_STORAGE_SIZE;
  const ephemeralStorage = opts.ephemeralStorage ?? DEFAULT_EPHEMERAL_STORAGE;
  const cpus = opts.cpus ?? DEFAULT_CPUS;
  const memoryMb = opts.memoryMb ?? DEFAULT_MEMORY_MB;
  const userNamespace = opts.userNamespace ?? true;
  const readyTimeoutMs = (opts.readyTimeoutSec ?? DEFAULT_READY_TIMEOUT_SEC) * 1000;
  const readyWindowSec = opts.readyWindowSec ?? APP_READY_WINDOW_SEC;
  const APP_PORT = opts.appPort ?? APP_PORT_DEFAULT;
  const resolveCacheMs = opts.resolveCacheMs ?? RESOLVE_CACHE_MS;
  const store = opts.store;
  const orgLabel = hashId([configOrgId()], 16);
  const queue = createKeyedQueue<string>();
  const resolveCache = new LRUCache<string, DeployEndpoint>({
    max: RESOLVE_CACHE_MAX,
    ttl: Math.max(1, resolveCacheMs),
  });

  const deployLabel = (d: PublishedApp): string => hashId([d.id], 32);
  const baseName = (d: PublishedApp): string => `${prefix}-${hashId([configOrgId(), d.id], 12)}`;
  const claimName = (d: PublishedApp): string => `${baseName(d)}-data`;
  const selector = (d: PublishedApp): string =>
    `${LABEL_APP}=true,${LABEL_ORG}=${orgLabel},${LABEL_DEPLOYMENT}=${deployLabel(d)}`;
  const owned = (meta: { labels?: Record<string, string> } | undefined, d: PublishedApp): boolean =>
    meta?.labels?.[LABEL_APP] === "true" &&
    meta.labels[LABEL_ORG] === orgLabel &&
    meta.labels[LABEL_DEPLOYMENT] === deployLabel(d);

  const serialized = <T>(d: PublishedApp, fn: () => Promise<T>): Promise<T> =>
    queue(d.id, () => opts.advisoryLock.withLock(`kubernetes-deploy:${d.id}`, fn));

  const exec =
    (pod: string): Exec =>
    async (script, timeoutSec) => {
      const r = await api.exec(ns, pod, CONTAINER, ["/bin/sh", "-c", script], {
        deadlineMs: timeoutSec * 1000 + EXEC_GRACE_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      });
      return { stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8"), code: r.code };
    };

  function appEnv(version: AppVersion): Record<string, string> {
    const env = declaredAppEnv(version.env, { HOME: HOME_DIR, PORT: String(APP_PORT), DATA_DIR });
    if (opts.apiUrl && env.AGENT_API_URL !== undefined) env.AGENT_API_URL = opts.apiUrl.replace(/\/+$/, "");
    return env;
  }

  function labels(d: PublishedApp): Record<string, string> {
    return { [LABEL_MANAGED]: "qm", [LABEL_APP]: "true", [LABEL_ORG]: orgLabel, [LABEL_DEPLOYMENT]: deployLabel(d) };
  }

  function annotations(d: PublishedApp): Record<string, string> {
    return { [ANNOTATION_NAME]: d.name ?? d.id, [ANNOTATION_OWNER]: d.ownerScopeId };
  }

  function podManifest(d: PublishedApp, name: string): V1Pod {
    const resources = { cpu: String(cpus), memory: `${memoryMb}Mi`, "ephemeral-storage": ephemeralStorage };
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name, namespace: ns, labels: labels(d), annotations: annotations(d) },
      spec: {
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        restartPolicy: "Always",
        terminationGracePeriodSeconds: 10,
        ...(userNamespace ? { hostUsers: false } : {}),
        ...(opts.runtimeClassName ? { runtimeClassName: opts.runtimeClassName } : {}),
        ...(opts.nodeSelector ? { nodeSelector: opts.nodeSelector } : {}),
        ...(opts.tolerations?.length ? { tolerations: opts.tolerations } : {}),
        ...(opts.imagePullSecrets?.length ? { imagePullSecrets: opts.imagePullSecrets.map((n) => ({ name: n })) } : {}),
        securityContext: { seccompProfile: { type: "RuntimeDefault" } },
        containers: [
          {
            name: CONTAINER,
            image: opts.image,
            imagePullPolicy: "IfNotPresent",
            command: ["sleep", "infinity"],
            workingDir: APP_DIR,
            env: [{ name: "HOME", value: HOME_DIR }],
            ports: [{ name: "http", containerPort: APP_PORT, protocol: "TCP" }],
            securityContext: { privileged: false, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
            resources: { requests: resources, limits: resources },
            volumeMounts: [
              { name: "app", mountPath: APP_DIR },
              { name: "home", mountPath: HOME_DIR },
              { name: "data", mountPath: DATA_DIR },
            ],
          },
        ],
        volumes: [
          { name: "app", emptyDir: {} },
          { name: "home", emptyDir: {} },
          { name: "data", persistentVolumeClaim: { claimName: claimName(d) } },
        ],
      },
    };
  }

  function claimManifest(d: PublishedApp): V1PersistentVolumeClaim {
    return {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: claimName(d), namespace: ns, labels: labels(d), annotations: annotations(d) },
      spec: {
        accessModes: ["ReadWriteOnce"],
        resources: { requests: { storage: storageSize } },
        ...(opts.storageClassName ? { storageClassName: opts.storageClassName } : {}),
      },
    };
  }

  async function ensureClaim(d: PublishedApp): Promise<void> {
    const existing = await api.readPvc(ns, claimName(d));
    if (existing) {
      if (!owned(existing.metadata, d))
        throw new Error(`kubernetes deploy: refusing claim ${claimName(d)}, not owned by this deployment`);
      return;
    }
    await api.createPvc(ns, claimManifest(d)).catch(async (e: unknown) => {
      if ((e as { code?: number }).code === 409 && (await api.readPvc(ns, claimName(d)))) return;
      throw e;
    });
  }

  async function waitGone(name: string, uid: string): Promise<void> {
    const deadline = Date.now() + DELETE_WAIT_MS;
    for (;;) {
      const pod = await api.readPod(ns, name);
      if (!pod || pod.metadata?.uid !== uid) return;
      if (Date.now() > deadline) throw new Error(`kubernetes deploy: pod ${name} still terminating`);
      await sleep(POLL_MS);
    }
  }

  async function retirePods(d: PublishedApp): Promise<void> {
    const pods = await api.listPods(ns, selector(d));
    for (const pod of pods) {
      const name = pod.metadata?.name;
      const uid = pod.metadata?.uid;
      if (!name || !uid || !owned(pod.metadata, d)) continue;
      await api.deletePod(ns, name, uid);
      await waitGone(name, uid);
    }
  }

  async function waitReady(name: string): Promise<V1Pod> {
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      const pod = await api.readPod(ns, name);
      if (!pod) throw new Error(`kubernetes deploy: pod ${name} disappeared while starting`);
      if (podReady(pod)) return pod;
      if (podDead(pod)) throw new Error(`kubernetes deploy: pod ${name} ended (${pod.status?.phase ?? "deleted"})`);
      const reason = waitingReason(pod);
      if (reason && FATAL_WAITING.has(reason))
        throw new Error(`kubernetes deploy: pod ${name} cannot start: ${reason}`);
      if (Date.now() > deadline)
        throw new Error(
          `kubernetes deploy: pod ${name} not ready within ${readyTimeoutMs / 1000}s (${reason ?? pod.status?.phase ?? "unknown"})`,
        );
      await sleep(POLL_MS);
    }
  }

  async function unpack(pod: string, guestDir: string, dir: string): Promise<void> {
    const entries = await bundleEntries(dir);
    if (!entries.length) return;
    const tar = await makeTar(entries);
    const script = `mkdir -p ${shq(guestDir)} && head -c ${tar.length} | tar -xmf - -C ${shq(guestDir)}`;
    const r = await api.exec(ns, pod, CONTAINER, ["/bin/sh", "-c", script], {
      deadlineMs: UNPACK_TIMEOUT_SEC * 1000,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      stdin: tar,
    });
    if (r.code !== 0)
      throw execFailure(`kubernetes deploy: unpacking into ${guestDir}`, {
        code: r.code,
        stdout: r.stdout.toString("utf8"),
        stderr: r.stderr.toString("utf8"),
      });
  }

  async function startApp(d: PublishedApp, pod: string, version: AppVersion): Promise<void> {
    const run = exec(pod);
    const script = [
      `mkdir -p ${shq(APP_DIR)} ${shq(DATA_DIR)}`,
      exportEnv(appEnv(version)),
      appLaunch(`cd ${shq(APP_DIR)}; ${version.entrypoint}`, APP_PORT),
    ].join("; ");
    const r = await run(script, APP_START_EXEC_TIMEOUT_SEC);
    if (r.code !== 0) throw execFailure("kubernetes deploy app start", r);
    await waitAppReady(run, {
      appPort: APP_PORT,
      windowSec: readyWindowSec,
      report: appReporter(opts.onError, d, version.env),
    });
  }

  async function liveStored(d: PublishedApp): Promise<StoredKubernetesDeployBody | null> {
    const stored = await store.get(d.id);
    if (!stored) return null;
    const pod = await api.readPod(ns, stored.pod);
    if (pod && pod.metadata?.uid === stored.uid && podReady(pod) && pod.status?.podIP === stored.host) return stored;
    await store.delete(d.id).catch((e) => swallow("kubernetes-deploy: drop dead pod pointer", e));
    return null;
  }

  const endpointOf = (body: { host: string }): DeployEndpoint => ({ host: body.host, port: APP_PORT });

  return {
    profile: { managedScaleToZero: false, dataDir: DATA_DIR },

    apply: (d, version) =>
      serialized(d, async () => {
        resolveCache.delete(d.id);
        await store.delete(d.id).catch((e) => swallow("kubernetes-deploy: clear stale pointer", e));
        await retirePods(d);
        await ensureClaim(d);
        const name = `${baseName(d)}-${randomUUID().slice(0, 5)}`;
        const created = await api.createPod(ns, podManifest(d, name));
        const uid = created.metadata?.uid ?? "";
        try {
          const pod = await waitReady(name);
          await unpack(name, APP_DIR, version.snapshotDir);
          if (version.homeDir) await unpack(name, HOME_DIR, version.homeDir);
          await startApp(d, name, version);
          const host = pod.status!.podIP!;
          await store.put(d.id, {
            deploymentId: d.id,
            pod: name,
            uid: pod.metadata?.uid ?? uid,
            host,
            createdAtMs: Date.now(),
          });
          return endpointOf({ host });
        } catch (e) {
          if (uid)
            await api.deletePod(ns, name, uid).catch((err) => swallow("kubernetes-deploy: abandon failed pod", err));
          throw e;
        }
      }),

    async resolveEndpoint(d, version): Promise<DeployEndpoint | null> {
      const cached = resolveCache.get(d.id);
      if (cached) return cached;
      const stored = await liveStored(d);
      if (!stored) {
        resolveCache.delete(d.id);
        return null;
      }
      if (await appGone(exec(stored.pod), { appPort: APP_PORT, report: appReporter(opts.onError, d, version.env) }))
        return null;
      const endpoint = endpointOf(stored);
      if (resolveCacheMs > 0) resolveCache.set(d.id, endpoint);
      return endpoint;
    },

    async logs(d, logOpts): Promise<string | null> {
      const stored = await liveStored(d);
      if (!stored) return null;
      return appLogs(exec(stored.pod), logOpts.tailLines);
    },

    destroy: (d) =>
      serialized(d, async () => {
        resolveCache.delete(d.id);
        await retirePods(d);
        await store.delete(d.id).catch((e) => swallow("kubernetes-deploy: destroy clear pointer", e));
      }),
  };
}
