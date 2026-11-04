import { createHash, randomUUID } from "node:crypto";
import type { V1PersistentVolumeClaim, V1Pod, V1Toleration } from "@kubernetes/client-node";
import type { WorkspaceStore } from "../workspace/workspace-store.ts";
import { createMemoryAdvisoryLock, type AdvisoryLock } from "../persistence/advisory-lock.ts";
import { createMemoryMap, type DurableMap } from "../persistence/durable-map.ts";
import { orgId as configOrgId } from "../config.ts";
import { sleep } from "../util/async.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { hashId } from "../util/crypto.ts";
import { createExecProcessSessions, type ExecProcessIo } from "./exec-process-session.ts";
import {
  createBackendBlobStaging,
  createExecExport,
  createExecFileOps,
  type BlobStagingOptions,
} from "./exec-file-ops.ts";
import { ephemeralCredLinkPaths, type CredentialPathSpec } from "../credentials/resident-paths.ts";
import { visibleNotInstalled, visibleTools } from "./sandbox.ts";
import { createExecSandboxBase, sandboxScopeName } from "./exec-sandbox-base.ts";
import { createLayerToolInstaller } from "./layer-tool-install.ts";
import { createConfigEpochResolver, type StoredConfigEpoch } from "./config-epoch.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import { createKubernetesSandboxApi, loadKubeConfig, type KubernetesSandboxApi } from "./kubernetes-api.ts";
import type {
  AgentComputerProfile,
  ComputerStatus,
  ExecResult,
  ProvisionOptions,
  Sandbox,
  SandboxHandle,
  TeardownOptions,
} from "./sandbox.ts";
import type { WorkspaceLayer } from "../types.ts";

const HOME_DIR = "/root";
const CONTAINER = "sandbox";
const DEFAULT_PREFIX = "qm";
const DEFAULT_STORAGE_SIZE = "10Gi";
const DEFAULT_EPHEMERAL_STORAGE = "4Gi";
const DEFAULT_CPUS = 1;
const DEFAULT_MEMORY_MB = 2048;
const DEFAULT_READY_TIMEOUT_SEC = 180;
const DEFAULT_TIMEOUT_SEC = 600;
const READY_POLL_MS = 1_000;
const DELETE_POLL_MS = 1_000;
const DELETE_WAIT_MS = 60_000;
const EXEC_GRACE_MS = 30_000;
const KILL_AFTER_SEC = 5;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_READ_BYTES = 256 * 1024 * 1024;
const READ_CHUNK = 4 * 1024 * 1024;
const MISSING_RC = 3;
const TIMEOUT_RC = 124;
const ACTIVITY_WRITE_INTERVAL_MS = 60_000;
const DEFAULT_IDLE_STOP_SEC = 15 * 60;
const ACTIVITY_CACHE_MAX = 4096;
const GUEST_PROBE_TIMEOUT_SEC = 15;
const SCRATCH_MIN_DEADLINE_SEC = 4 * 3600;

const LABEL_MANAGED = "app.kubernetes.io/managed-by";
const LABEL_SANDBOX = "qm.dev/sandbox";
const LABEL_ORG = "qm.dev/org";
const LABEL_KIND = "qm.dev/kind";
const ANNOTATION_SCOPE = "qm.dev/scope";
const ANNOTATION_CONFIG = "qm.dev/config";
const ANNOTATION_EPOCH = "qm.dev/config-epoch";

const EXEC_WRAPPER = [
  "f=$(mktemp /tmp/qm-exec.XXXXXX) || exit 125",
  'dd bs=1 count="$2" of="$f" 2>/dev/null || { rm -f "$f"; exit 125; }',
  "S=; command -v setsid >/dev/null 2>&1 && S=setsid",
  'if [ "$3" = 1 ]; then exec 3<&0; $S /bin/sh "$f" <&3 3<&- & else $S /bin/sh "$f" </dev/null & fi',
  "p=$!",
  '( sleep "$1" & s=$!; trap \'kill $s 2>/dev/null; exit 0\' TERM; wait $s || exit 0; : > "$f.timeout"; kill -TERM -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; sleep 5; kill -KILL -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null ) </dev/null >/dev/null 2>&1 &',
  "w=$!",
  'wait "$p"; rc=$?',
  'kill -TERM "$w" 2>/dev/null',
  `[ -e "$f.timeout" ] && rc=${TIMEOUT_RC}`,
  'rm -f "$f" "$f.timeout"',
  "exit $rc",
].join("\n");

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const QUANTITY = /^\d+(\.\d+)?(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$/;

export interface StoredKubernetesSandbox {
  lastActivityMs?: number;
}

export interface KubernetesSandboxOptions extends BlobStagingOptions {
  namespace: string;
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
  homeDir?: string;
  readyTimeoutSec?: number;
  defaultTimeoutSec?: number;
  idleStopSec?: number;
  sandboxApiUrl?: string;
  publicApiUrl?: string;
  store?: DurableMap<StoredKubernetesSandbox>;
  epochStore?: DurableMap<StoredConfigEpoch>;
  advisoryLock?: AdvisoryLock;
  inCluster?: boolean;
  extraTools?: string[];
  credentialPaths?: CredentialPathSpec[];
  layerToolFiles?: () => readonly LayerInstallFile[];
  api?: KubernetesSandboxApi;
  onError?: (e: { category: string; code: string; message: string; scopeLabel?: string }) => void;
}

type Kind = "resident" | "scratch";

interface RawResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
  truncated: boolean;
  timedOut: boolean;
}

function validateOptions(opts: KubernetesSandboxOptions, prefix: string): void {
  if (!DNS_LABEL.test(opts.namespace) || opts.namespace.length > 63) {
    throw new Error(`kubernetes sandbox: invalid namespace ${JSON.stringify(opts.namespace)}`);
  }
  if (!opts.image.trim()) throw new Error("kubernetes sandbox: KUBERNETES_SANDBOX_IMAGE is required");
  if (!DNS_LABEL.test(prefix) || prefix.length > 7) {
    throw new Error(`kubernetes sandbox: name prefix must be a DNS label of at most 7 characters`);
  }
  for (const [name, value] of [
    ["storage size", opts.storageSize],
    ["ephemeral storage", opts.ephemeralStorage],
  ] as const) {
    if (value !== undefined && !QUANTITY.test(value)) {
      throw new Error(`kubernetes sandbox: invalid ${name} quantity ${JSON.stringify(value)}`);
    }
  }
  for (const [name, value] of [
    ["cpus", opts.cpus],
    ["memoryMb", opts.memoryMb],
    ["readyTimeoutSec", opts.readyTimeoutSec],
  ] as const) {
    if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
      throw new Error(`kubernetes sandbox: ${name} must be a positive number`);
    }
  }
  for (const [name, value] of [
    ["storage class", opts.storageClassName],
    ["runtime class", opts.runtimeClassName],
  ] as const) {
    if (value !== undefined && (!DNS_SUBDOMAIN.test(value) || value.length > 253)) {
      throw new Error(`kubernetes sandbox: invalid ${name} ${JSON.stringify(value)}`);
    }
  }
  if (opts.idleStopSec !== undefined && !(Number.isFinite(opts.idleStopSec) && opts.idleStopSec >= 0)) {
    throw new Error("kubernetes sandbox: idleStopSec must be zero or a positive number");
  }
  if (!(opts.homeDir ?? HOME_DIR).startsWith("/")) throw new Error("kubernetes sandbox: homeDir must be absolute");
  if (opts.sandboxApiUrl !== undefined && !/^https?:\/\//.test(opts.sandboxApiUrl)) {
    throw new Error("kubernetes sandbox: KUBERNETES_SANDBOX_API_URL must be an http(s) URL");
  }
}

function podReady(pod: V1Pod): boolean {
  return (
    pod.status?.phase === "Running" &&
    !pod.metadata?.deletionTimestamp &&
    (pod.status.conditions ?? []).some((c) => c.type === "Ready" && c.status === "True")
  );
}

function podDead(pod: V1Pod): boolean {
  return (
    pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded" || Boolean(pod.metadata?.deletionTimestamp)
  );
}

function rewriteApiUrl(env: Record<string, string>, from: string, to: string): Record<string, string> {
  const src = from.replace(/\/+$/, "");
  const dst = to.replace(/\/+$/, "");
  const out = { ...env };
  for (const key of ["AGENT_API_URL", "BROWSE_LAB_BASE_URL"]) {
    const value = out[key];
    if (value !== undefined && (value === src || value.startsWith(`${src}/`))) out[key] = dst + value.slice(src.length);
  }
  return out;
}

export function createKubernetesSandbox(workspace: WorkspaceStore, opts: KubernetesSandboxOptions): Sandbox {
  const prefix = opts.namePrefix ?? DEFAULT_PREFIX;
  const homeDir = opts.homeDir ?? HOME_DIR;
  const procDir = `${homeDir}/.agent-proc`;
  validateOptions(opts, prefix);
  const api = opts.api ?? createKubernetesSandboxApi(loadKubeConfig(opts.inCluster ?? false));
  const ns = opts.namespace;
  const defaultTimeoutSec = opts.defaultTimeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const readyTimeoutMs = (opts.readyTimeoutSec ?? DEFAULT_READY_TIMEOUT_SEC) * 1000;
  const storageSize = opts.storageSize ?? DEFAULT_STORAGE_SIZE;
  const ephemeralStorage = opts.ephemeralStorage ?? DEFAULT_EPHEMERAL_STORAGE;
  const cpus = opts.cpus ?? DEFAULT_CPUS;
  const memoryMb = opts.memoryMb ?? DEFAULT_MEMORY_MB;
  const userNamespace = opts.userNamespace ?? true;
  const idleStopMs = (opts.idleStopSec ?? DEFAULT_IDLE_STOP_SEC) * 1000;
  const scratchDeadlineSec = Math.max(SCRATCH_MIN_DEADLINE_SEC, defaultTimeoutSec * 4);
  const store = opts.store ?? createMemoryMap<StoredKubernetesSandbox>();
  const advisoryLock = opts.advisoryLock ?? createMemoryAdvisoryLock();
  const orgLabel = hashId([configOrgId()], 16);
  const ownerSelector = `${LABEL_SANDBOX}=true,${LABEL_ORG}=${orgLabel}`;
  const generationKey = createHash("sha256")
    .update(
      JSON.stringify([
        opts.image,
        opts.runtimeClassName ?? "",
        cpus,
        memoryMb,
        ephemeralStorage,
        homeDir,
        userNamespace,
        Object.entries(opts.nodeSelector ?? {}).sort(),
        opts.tolerations ?? [],
        [...(opts.imagePullSecrets ?? [])].sort(),
      ]),
    )
    .digest("hex")
    .slice(0, 32);
  const fingerprint = generationKey.slice(0, 16);
  const configEpoch = createConfigEpochResolver(
    opts.epochStore ?? createMemoryMap<StoredConfigEpoch>(),
    generationKey,
    advisoryLock,
    `kubernetes-config-epoch:${configOrgId()}`,
  );
  const running = new Set<string>();
  const lastActivityWrite = new Map<string, number>();
  const lifecycleKey = (key: string) => `kubernetes-sandbox:${configOrgId()}:${key}`;

  const report = (code: string, message: string, scopeLabel?: string) =>
    opts.onError?.({ category: "sandbox", code, message, ...(scopeLabel ? { scopeLabel } : {}) });

  function owned(meta: { labels?: Record<string, string> } | undefined): boolean {
    return meta?.labels?.[LABEL_SANDBOX] === "true" && meta.labels[LABEL_ORG] === orgLabel;
  }

  function assertOwned(name: string, meta: { labels?: Record<string, string> } | undefined): void {
    if (!owned(meta)) throw new Error(`kubernetes sandbox: refusing ${name}, not owned by this organization`);
  }

  function assertScope(name: string, meta: { annotations?: Record<string, string> } | undefined, scope: string): void {
    if (meta?.annotations?.[ANNOTATION_SCOPE] !== scope) {
      throw new Error(`kubernetes sandbox ${name}: belongs to a different scope`);
    }
  }

  function metadata(name: string, kind: Kind, scope: string, epoch: number) {
    return {
      name,
      namespace: ns,
      labels: { [LABEL_MANAGED]: "qm", [LABEL_SANDBOX]: "true", [LABEL_ORG]: orgLabel, [LABEL_KIND]: kind },
      annotations: { [ANNOTATION_SCOPE]: scope, [ANNOTATION_CONFIG]: fingerprint, [ANNOTATION_EPOCH]: String(epoch) },
    };
  }

  function podManifest(name: string, kind: Kind, scope: string, epoch: number): V1Pod {
    const resources = {
      cpu: String(cpus),
      memory: `${memoryMb}Mi`,
      "ephemeral-storage": ephemeralStorage,
    };
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: metadata(name, kind, scope, epoch),
      spec: {
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        shareProcessNamespace: true,
        restartPolicy: kind === "resident" ? "Always" : "Never",
        terminationGracePeriodSeconds: 5,
        ...(kind === "scratch" ? { activeDeadlineSeconds: scratchDeadlineSec } : {}),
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
            command: ["/bin/sh", "-c", `rm -rf ${shq(procDir)}/* 2>/dev/null; exec sleep infinity`],
            env: [{ name: "HOME", value: homeDir }],
            securityContext: {
              privileged: false,
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
            resources: { requests: resources, limits: resources },
            volumeMounts: [
              { name: "home", mountPath: homeDir },
              { name: "processes", mountPath: procDir },
            ],
          },
        ],
        volumes: [
          { name: "processes", emptyDir: {} },
          kind === "resident"
            ? { name: "home", persistentVolumeClaim: { claimName: name } }
            : { name: "home", emptyDir: { sizeLimit: ephemeralStorage } },
        ],
      },
    };
  }

  function claimManifest(name: string, scope: string): V1PersistentVolumeClaim {
    return {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { ...metadata(name, "resident", scope, 0), annotations: { [ANNOTATION_SCOPE]: scope } },
      spec: {
        accessModes: ["ReadWriteOnce"],
        resources: { requests: { storage: storageSize } },
        ...(opts.storageClassName ? { storageClassName: opts.storageClassName } : {}),
      },
    };
  }

  async function waitPodGone(name: string, uid: string): Promise<void> {
    const deadline = Date.now() + DELETE_WAIT_MS;
    for (;;) {
      const pod = await api.readPod(ns, name);
      if (!pod || pod.metadata?.uid !== uid) return;
      if (Date.now() > deadline) throw new Error(`kubernetes sandbox ${name}: pod still terminating`);
      await sleep(DELETE_POLL_MS);
    }
  }

  async function deletePod(name: string, existing?: V1Pod | null): Promise<void> {
    running.delete(name);
    const pod = existing === undefined ? await api.readPod(ns, name) : existing;
    if (!pod) return;
    assertOwned(name, pod.metadata);
    const uid = pod.metadata?.uid;
    if (!uid) throw new Error(`kubernetes sandbox ${name}: pod has no uid`);
    await api.deletePod(ns, name, uid);
    await waitPodGone(name, uid);
  }

  async function deleteClaim(name: string): Promise<void> {
    const pvc = await api.readPvc(ns, name);
    if (!pvc) return;
    assertOwned(name, pvc.metadata);
    const uid = pvc.metadata?.uid;
    if (!uid) throw new Error(`kubernetes sandbox ${name}: claim has no uid`);
    await api.deletePvc(ns, name, uid);
  }

  async function waitPodReady(name: string, uid: string, onStatus?: (text: string) => void): Promise<void> {
    const deadline = Date.now() + readyTimeoutMs;
    let announced = false;
    for (;;) {
      const pod = await api.readPod(ns, name);
      if (!pod || pod.metadata?.uid !== uid)
        throw new Error(`kubernetes sandbox ${name}: pod disappeared while starting`);
      if (podReady(pod)) return;
      if (podDead(pod)) throw new Error(`kubernetes sandbox ${name}: pod ${pod.status?.phase} while starting`);
      const waiting = pod.status?.containerStatuses?.find((c) => c.name === CONTAINER)?.state?.waiting;
      if (
        waiting?.reason &&
        /ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainerConfigError/.test(waiting.reason)
      ) {
        throw new Error(
          `kubernetes sandbox ${name}: ${waiting.reason}${waiting.message ? `: ${waiting.message}` : ""}`,
        );
      }
      if (Date.now() > deadline) {
        const why =
          waiting?.reason ?? pod.status?.conditions?.find((c) => c.status !== "True")?.reason ?? pod.status?.phase;
        throw new Error(`kubernetes sandbox ${name}: not ready after ${readyTimeoutMs / 1000}s (${why ?? "pending"})`);
      }
      if (!announced) {
        onStatus?.("Starting your computer…");
        announced = true;
      }
      await sleep(READY_POLL_MS);
    }
  }

  async function startPod(name: string, kind: Kind, scope: string, onStatus?: (text: string) => void): Promise<void> {
    const epoch = await configEpoch();
    let pod: V1Pod;
    try {
      pod = await api.createPod(ns, podManifest(name, kind, scope, epoch));
    } catch (error) {
      const existing = await api.readPod(ns, name);
      if (!existing) throw error;
      assertOwned(name, existing.metadata);
      assertScope(name, existing.metadata, scope);
      pod = existing;
    }
    const uid = pod.metadata?.uid;
    if (!uid) throw new Error(`kubernetes sandbox ${name}: created pod has no uid`);
    await waitPodReady(name, uid, onStatus);
    running.add(name);
  }

  async function ensureClaim(name: string, scope: string): Promise<void> {
    const existing = await api.readPvc(ns, name);
    if (existing) {
      assertOwned(name, existing.metadata);
      assertScope(name, existing.metadata, scope);
      if (existing.metadata?.deletionTimestamp)
        throw new Error(`kubernetes sandbox ${name}: home volume is being deleted`);
      return;
    }
    try {
      await api.createPvc(ns, claimManifest(name, scope));
    } catch (error) {
      const raced = await api.readPvc(ns, name);
      if (!raced) throw error;
      assertOwned(name, raced.metadata);
      assertScope(name, raced.metadata, scope);
    }
  }

  async function podIsStale(pod: V1Pod): Promise<boolean> {
    const stamped = Number(pod.metadata?.annotations?.[ANNOTATION_EPOCH] ?? 0);
    const current = await configEpoch();
    if (stamped > current) return false;
    if (stamped < current) return true;
    return pod.metadata?.annotations?.[ANNOTATION_CONFIG] !== fingerprint;
  }

  async function ensureResident(name: string, scope: string, onStatus?: (text: string) => void) {
    return advisoryLock.withLock(lifecycleKey(scope), async () => {
      await ensureClaim(name, scope);
      const pod = await api.readPod(ns, name);
      if (pod) {
        assertOwned(name, pod.metadata);
        assertScope(name, pod.metadata, scope);
        const uid = pod.metadata?.uid;
        if (!podDead(pod) && uid) {
          const stale = await podIsStale(pod);
          if (!stale || (podReady(pod) && (await runningJobs(name)) > 0)) {
            if (!podReady(pod)) await waitPodReady(name, uid, onStatus);
            running.add(name);
            await touch(scope);
            return { coldStart: false };
          }
        }
        await deletePod(name, pod);
      }
      await startPod(name, "resident", scope, onStatus);
      await touch(scope);
      return { coldStart: true };
    });
  }

  async function touch(scope: string, force = true): Promise<void> {
    const now = Date.now();
    if (!force && now - (lastActivityWrite.get(scope) ?? 0) < ACTIVITY_WRITE_INTERVAL_MS) return;
    if (lastActivityWrite.size >= ACTIVITY_CACHE_MAX) lastActivityWrite.clear();
    lastActivityWrite.set(scope, now);
    await store.put(scope, { lastActivityMs: now }).catch(swallowAs("kubernetes-sandbox: activity write", undefined));
  }

  async function runRaw(
    name: string,
    script: string,
    timeoutSec: number,
    input?: Uint8Array,
    maxOutputBytes = MAX_OUTPUT_BYTES,
  ): Promise<RawResult> {
    const body = Buffer.from(script, "utf8");
    const stdin = input ? Buffer.concat([body, input]) : body;
    const r = await api.exec(
      ns,
      name,
      CONTAINER,
      ["/bin/sh", "-c", EXEC_WRAPPER, "qm-exec", String(timeoutSec), String(body.length), input ? "1" : "0"],
      { deadlineMs: (timeoutSec + KILL_AFTER_SEC) * 1000 + EXEC_GRACE_MS, maxOutputBytes, stdin },
    );
    return {
      code: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
      truncated: r.truncated,
      timedOut: r.deadlineExceeded || r.code === TIMEOUT_RC,
    };
  }

  async function runCommand(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const r = await runRaw(name, script, timeoutSec);
    const stderr = r.stderr.toString("utf8") + (r.truncated ? `\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]` : "");
    return { stdout: r.stdout.toString("utf8"), stderr, code: r.code, timedOut: r.timedOut };
  }

  async function execRaw(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const scope = base.scopeFor(name);
    if (!scope) return runCommand(name, script, timeoutSec);
    void touch(scope, false);
    const heartbeat = setInterval(() => void touch(scope, false), ACTIVITY_WRITE_INTERVAL_MS);
    try {
      return await runCommand(name, script, timeoutSec);
    } finally {
      clearInterval(heartbeat);
    }
  }

  async function writeAbsBytes(name: string, absPath: string, data: Uint8Array): Promise<void> {
    const part = `${absPath}.${randomUUID().slice(0, 8)}.part`;
    const timeoutSec = 120 + Math.ceil(data.length / (1024 * 1024));
    const script =
      `mkdir -p "$(dirname ${shq(absPath)})" && head -c ${data.length} > ${shq(part)} && ` +
      `sz=$(wc -c < ${shq(part)}) && [ "$sz" -eq ${data.length} ] && mv -f ${shq(part)} ${shq(absPath)} && ` +
      `printf %s "$sz" || { rc=$?; rm -f ${shq(part)}; exit $rc; }`;
    const r = await runRaw(name, script, timeoutSec, data);
    const written = Number.parseInt(r.stdout.toString("utf8").trim(), 10);
    if (r.code !== 0 || written !== data.length) {
      throw new Error(
        `kubernetes write ${absPath} failed (rc=${r.code}, ${Number.isFinite(written) ? written : 0}/${data.length} bytes)` +
          (r.stderr.length ? `: ${r.stderr.toString("utf8").slice(0, 200)}` : ""),
      );
    }
  }

  async function readAbsBytes(name: string, absPath: string): Promise<Uint8Array | null> {
    const script =
      `[ -e ${shq(absPath)} ] || exit ${MISSING_RC}; s=$(wc -c < ${shq(absPath)}) || exit 1; echo "$s"; ` +
      `if [ "$s" -le ${READ_CHUNK} ]; then cat ${shq(absPath)}; fi`;
    const r = await runRaw(name, script, 120, undefined, READ_CHUNK + 64);
    if (r.code === MISSING_RC) return null;
    if (r.code !== 0) {
      throw new Error(`kubernetes read ${absPath} failed (${r.code}): ${r.stderr.toString("utf8").slice(0, 200)}`);
    }
    const nl = r.stdout.indexOf(0x0a);
    const declared = Number.parseInt(
      r.stdout
        .subarray(0, nl < 0 ? undefined : nl)
        .toString("utf8")
        .trim(),
      10,
    );
    if (!Number.isFinite(declared) || nl < 0) throw new Error(`kubernetes read ${absPath}: bad size header`);
    if (declared > MAX_READ_BYTES) {
      throw new Error(`kubernetes read ${absPath}: ${declared} bytes exceeds the ${MAX_READ_BYTES}-byte limit`);
    }
    let out: Buffer;
    if (declared <= READ_CHUNK) {
      out = r.stdout.subarray(nl + 1);
    } else {
      const parts: Buffer[] = [];
      for (let i = 0; i < Math.ceil(declared / READ_CHUNK); i++) {
        const c = await runRaw(
          name,
          `dd if=${shq(absPath)} bs=${READ_CHUNK} skip=${i} count=1 2>/dev/null`,
          120,
          undefined,
          READ_CHUNK,
        );
        if (c.code !== 0) throw new Error(`kubernetes read ${absPath} chunk ${i} failed (${c.code})`);
        parts.push(c.stdout);
      }
      out = Buffer.concat(parts);
    }
    if (out.length !== declared) throw new Error(`kubernetes read ${absPath}: truncated (${out.length}/${declared})`);
    return out;
  }

  const base = createExecSandboxBase({
    workspace,
    label: "kubernetes",
    prefix,
    homeDir,
    defaultTimeoutSec,
    credentialPaths: opts.credentialPaths ?? [],
    ...(opts.layerToolFiles ? { installLayerTools: createLayerToolInstaller(opts.layerToolFiles) } : {}),
    deleteFailureCode: "pod_delete_failed",
    onError: opts.onError,
    exec: execRaw,
    writeAbsBytes,
    readAbsBytes,
    ensureResident: (name, onStatus) => ensureResident(name, base.scopeFor(name) ?? "default", onStatus),
    isProvisioned: (name) => running.has(name),
    async recreateScratch(name) {
      await deletePod(name).catch(swallowAs("kubernetes-sandbox: stale scratch delete", undefined));
      await startPod(name, "scratch", "scratch", undefined);
    },
    async deleteInstance(name) {
      const scope = base.scopeFor(name);
      await advisoryLock.withLock(lifecycleKey(scope ?? name), async () => {
        await deletePod(name);
        await deleteClaim(name);
      });
      if (scope) await store.delete(scope).catch(swallowAs("kubernetes-sandbox: forget scope", undefined));
    },
    forgetInstance: (name) => running.delete(name),
  });

  const provision = (layers: WorkspaceLayer[], provOpts?: ProvisionOptions): Promise<SandboxHandle> => {
    if (!opts.sandboxApiUrl || !opts.publicApiUrl || !provOpts?.env) return base.provision(layers, provOpts);
    return base.provision(layers, {
      ...provOpts,
      env: rewriteApiUrl(provOpts.env, opts.publicApiUrl, opts.sandboxApiUrl),
    });
  };

  const profile: AgentComputerProfile = {
    backend: "kubernetes",
    writablePersistence: "resident_disk",
    processSessions: true,
    egressEnforcement: "none",
    spec: {
      os: `Linux container on Kubernetes (${opts.image}); only ${homeDir} persists, on a ${storageSize} volume — system-wide installs reset when the pod is replaced`,
      runtimes: ["Node", "Python 3"],
      get tools() {
        return visibleTools([
          "git",
          "gh",
          "curl",
          "jq",
          "tar",
          "python3",
          "npm",
          "mise",
          "asdf",
          "ksm",
          ...(opts.extraTools ?? []),
        ]);
      },
      get notInstalled() {
        return visibleNotInstalled(["aws", "gcloud", "kubectl", "flyctl", "glab"], opts.extraTools ?? []);
      },
      cpus,
      memoryMb,
      homeDir,
      workdir: base.workspaceDir,
    },
  };

  const procIo: ExecProcessIo = {
    async run(handle, command, execOpts): Promise<ExecResult> {
      const timeoutSec = execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec;
      return execRaw(handle.id, command, timeoutSec);
    },
  };
  const procSessions = createExecProcessSessions(procIo);

  const execFileOps = createExecFileOps({
    label: "kubernetes",
    exec: (id, script, t) => execRaw(id, script, t),
    writeInline: (id, abs, data) => writeAbsBytes(id, abs, data),
  });

  const blobStaging = createBackendBlobStaging("kubernetes", (id, script, t) => execRaw(id, script, t), {
    ...opts,
    ...(opts.sandboxApiUrl ? { apiBaseUrl: opts.sandboxApiUrl } : {}),
  });

  const execExport = createExecExport({
    label: "kubernetes",
    exec: (id, script, t) => execRaw(id, script, t),
    readAbsBytes,
    defaultHomeDir: homeDir,
    ephemeralCredentialPrefixes: ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => rel),
  });

  async function runningJobs(name: string): Promise<number> {
    const r = await runCommand(
      name,
      `n=0; for d in ${shq(procDir)}/*/; do [ -d "$d" ] && [ ! -f "$d/code" ] || continue; ` +
        `p=$(cat "$d/pid" 2>/dev/null) || continue; ` +
        `{ kill -0 -"$p" 2>/dev/null || kill -0 "$p" 2>/dev/null; } && n=$((n+1)); done; echo "$n"`,
      GUEST_PROBE_TIMEOUT_SEC,
    );
    const count = Number.parseInt(r.stdout.trim(), 10);
    return r.code === 0 && Number.isFinite(count) ? count : Number.POSITIVE_INFINITY;
  }

  async function withScopeLock(scope: string, fn: () => Promise<void>): Promise<void> {
    const key = lifecycleKey(scope);
    if (advisoryLock.tryWithLock) await advisoryLock.tryWithLock(key, fn);
    else await advisoryLock.withLock(key, fn);
  }

  async function reapScratch(): Promise<number> {
    let reaped = 0;
    const pods = await api.listPods(ns, `${ownerSelector},${LABEL_KIND}=scratch`);
    for (const pod of pods) {
      const name = pod.metadata?.name;
      const uid = pod.metadata?.uid;
      if (!name || !uid || !owned(pod.metadata) || pod.metadata?.deletionTimestamp) continue;
      const started = pod.metadata?.creationTimestamp ? new Date(pod.metadata.creationTimestamp).getTime() : Date.now();
      const expired = Date.now() - started > (scratchDeadlineSec + 600) * 1000;
      const finished = pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded";
      if (!expired && !finished) continue;
      try {
        await api.deletePod(ns, name, uid);
        running.delete(name);
        reaped++;
      } catch (error) {
        report("scratch_reap_failed", errMessage(error));
      }
    }
    return reaped;
  }

  return {
    profile,
    startProcess: procSessions.startProcess,
    readProcess: procSessions.readProcess,
    writeStdin: procSessions.writeStdin,
    signalProcess: procSessions.signalProcess,
    listProcesses: procSessions.listProcesses,
    ...execFileOps,
    ...blobStaging,
    provision,
    run: base.run,
    writeFileBytes: base.writeFileBytes,
    writeFile: base.writeFile,
    readFileBytes: base.readFileBytes,
    readFile: base.readFile,
    exportFiles: execExport.exportFiles,
    teardown: (handle, tdOpts?: TeardownOptions) => base.teardown(handle, tdOpts),

    async computerStatus(scopeId: string): Promise<ComputerStatus> {
      const name = sandboxScopeName(prefix, scopeId);
      let pod: V1Pod | null;
      let pvc: V1PersistentVolumeClaim | null;
      try {
        [pod, pvc] = await Promise.all([api.readPod(ns, name), api.readPvc(ns, name)]);
      } catch (error) {
        return { machine: `lookup failed: ${errMessage(error)}`, guestResponsive: false };
      }
      if (pod && !owned(pod.metadata))
        return { machine: `pod ${name} is not owned by this organization`, guestResponsive: false };
      const volume = pvc ? `home volume ${pvc.status?.phase ?? "pending"} (${storageSize})` : "no home volume";
      if (!pod) {
        return pvc
          ? { machine: `parked; ${volume}`, lifecycleState: "paused", provisioned: true, guestResponsive: false }
          : { machine: "no computer provisioned yet", provisioned: false, guestResponsive: false };
      }
      const machine = `pod ${name} ${pod.status?.phase ?? "Unknown"}; ${volume}`;
      if (!podReady(pod)) return { machine, listed: pod.status?.phase, provisioned: true, guestResponsive: false };
      let guestResponsive = false;
      let probeError: string | undefined;
      try {
        guestResponsive = (await runCommand(name, "true", GUEST_PROBE_TIMEOUT_SEC)).code === 0;
      } catch (error) {
        probeError = errMessage(error);
      }
      return {
        machine,
        listed: pod.status?.phase,
        lifecycleState: "running",
        provisioned: true,
        guestResponsive,
        ...(probeError ? { probeError } : {}),
      };
    },

    async restartComputer(scopeId: string): Promise<void> {
      const name = sandboxScopeName(prefix, scopeId);
      await base.provisionQueue(scopeId, () => advisoryLock.withLock(lifecycleKey(scopeId), () => deletePod(name)));
    },

    async destroyScope(scopeId: string): Promise<void> {
      const name = sandboxScopeName(prefix, scopeId);
      await base.provisionQueue(scopeId, () =>
        advisoryLock.withLock(lifecycleKey(scopeId), async () => {
          await deletePod(name);
          await deleteClaim(name);
        }),
      );
      await store.delete(scopeId).catch(swallowAs("kubernetes-sandbox: forget scope", undefined));
    },

    async reapDeepIdle(deepIdleMs: number): Promise<{ reaped: number }> {
      const idleMs = Math.min(
        deepIdleMs > 0 ? deepIdleMs : Number.POSITIVE_INFINITY,
        idleStopMs > 0 ? idleStopMs : Number.POSITIVE_INFINITY,
      );
      if (!Number.isFinite(idleMs)) return { reaped: 0 };
      const cutoff = Date.now() - idleMs;
      let reaped = await reapScratch().catch((error: unknown) => {
        report("scratch_reap_failed", errMessage(error));
        return 0;
      });
      const pods = await api.listPods(ns, `${ownerSelector},${LABEL_KIND}=resident`);
      for (const listed of pods) {
        const name = listed.metadata?.name;
        const scope = listed.metadata?.annotations?.[ANNOTATION_SCOPE];
        if (!name || !scope || !owned(listed.metadata)) continue;
        try {
          await withScopeLock(scope, async () => {
            const rec = await store.get(scope);
            if (!rec?.lastActivityMs) {
              await touch(scope);
              return;
            }
            if (rec.lastActivityMs > cutoff) return;
            const pod = await api.readPod(ns, name);
            if (!pod || pod.metadata?.uid !== listed.metadata?.uid || !owned(pod.metadata)) return;
            if (podReady(pod) && (await runningJobs(name)) > 0) return;
            await deletePod(name, pod);
            reaped++;
          });
        } catch (error) {
          report("deep_idle_reap_failed", errMessage(error), scope);
        }
      }
      return { reaped };
    },
  };
}
