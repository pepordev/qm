import { PassThrough, Writable } from "node:stream";
import {
  ApiException,
  CoreV1Api,
  Exec,
  KubeConfig,
  type V1PersistentVolumeClaim,
  type V1Pod,
  type V1Status,
} from "@kubernetes/client-node";
import { errMessage } from "../util/errors.ts";

interface KubernetesExecResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
  truncated: boolean;
  deadlineExceeded: boolean;
}

export interface KubernetesSandboxApi {
  readPod(namespace: string, name: string): Promise<V1Pod | null>;
  createPod(namespace: string, pod: V1Pod): Promise<V1Pod>;
  deletePod(namespace: string, name: string, uid: string): Promise<boolean>;
  listPods(namespace: string, labelSelector: string): Promise<V1Pod[]>;
  readPvc(namespace: string, name: string): Promise<V1PersistentVolumeClaim | null>;
  createPvc(namespace: string, pvc: V1PersistentVolumeClaim): Promise<V1PersistentVolumeClaim>;
  deletePvc(namespace: string, name: string, uid: string): Promise<boolean>;
  exec(
    namespace: string,
    pod: string,
    container: string,
    command: string[],
    opts: { deadlineMs: number; maxOutputBytes: number; stdin?: Uint8Array },
  ): Promise<KubernetesExecResult>;
}

type ExecClient = Pick<Exec, "exec">;

const STDIN_CHUNK = 1024 * 1024;
const PING_INTERVAL_MS = 30_000;

export function execExitCode(status: V1Status): number {
  if (status.status === "Success") return 0;
  if (status.reason === "NonZeroExitCode") {
    const cause = status.details?.causes?.find((c) => c.reason === "ExitCode");
    const code = Number.parseInt(cause?.message ?? "", 10);
    if (Number.isInteger(code)) return code;
  }
  throw new Error(`kubernetes exec failed: ${status.message ?? status.reason ?? "unknown status"}`);
}

function asError(error: unknown, context: string): Error {
  if (error instanceof Error) return error;
  const inner = (error as { error?: unknown } | null)?.error;
  if (inner instanceof Error) return new Error(`${context}: ${inner.message}`, { cause: inner });
  const message = (error as { message?: unknown } | null)?.message;
  return new Error(`${context}: ${typeof message === "string" ? message : errMessage(error)}`);
}

class CappedSink extends Writable {
  private readonly chunks: Buffer[] = [];
  private readonly cap: number;
  private size = 0;
  truncated = false;
  constructor(cap: number) {
    super();
    this.cap = cap;
  }
  override _write(chunk: Buffer, _enc: BufferEncoding, done: (error?: Error | null) => void): void {
    const room = this.cap - this.size;
    if (room > 0) {
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      this.chunks.push(Buffer.from(part));
      this.size += part.length;
    }
    if (chunk.length > room) this.truncated = true;
    done();
  }
  buffer(): Buffer {
    return Buffer.concat(this.chunks, this.size);
  }
}

export function loadKubeConfig(inCluster: boolean): KubeConfig {
  const kc = new KubeConfig();
  if (inCluster) kc.loadFromCluster();
  else kc.loadFromDefault();
  return kc;
}

export function runExec(
  client: ExecClient,
  namespace: string,
  pod: string,
  container: string,
  command: string[],
  opts: { deadlineMs: number; maxOutputBytes: number; stdin?: Uint8Array },
): Promise<KubernetesExecResult> {
  return new Promise((resolve, reject) => {
    const stdout = new CappedSink(opts.maxOutputBytes);
    const stderr = new CappedSink(opts.maxOutputBytes);
    const input = opts.stdin ? new PassThrough() : null;
    let settled = false;
    let socket: { close(): void } | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    const result = (code: number, deadlineExceeded: boolean): KubernetesExecResult => ({
      code,
      stdout: stdout.buffer(),
      stderr: stderr.buffer(),
      truncated: stdout.truncated || stderr.truncated,
      deadlineExceeded,
    });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(ping);
      fn();
      socket?.close();
    };
    const timer = setTimeout(() => finish(() => resolve(result(124, true))), opts.deadlineMs);
    client
      .exec(namespace, pod, container, command, stdout, stderr, input, false, (status) =>
        finish(() => {
          try {
            resolve(result(execExitCode(status), false));
          } catch (error) {
            reject(asError(error, "kubernetes exec"));
          }
        }),
      )
      .then((ws) => {
        socket = ws;
        if (settled) {
          ws.close();
          return;
        }
        ping = setInterval(() => ws.ping(), PING_INTERVAL_MS);
        ws.on("error", (error: unknown) => finish(() => reject(asError(error, "kubernetes exec"))));
        ws.on("close", () => finish(() => reject(new Error("kubernetes exec closed without a status"))));
        if (input && opts.stdin) {
          for (let i = 0; i < opts.stdin.length; i += STDIN_CHUNK) {
            input.write(Buffer.from(opts.stdin.subarray(i, i + STDIN_CHUNK)));
          }
        }
      })
      .catch((error: unknown) => finish(() => reject(asError(error, "kubernetes exec connect"))));
  });
}

export function createKubernetesSandboxApi(
  kc: KubeConfig,
  execClient: ExecClient = new Exec(kc),
): KubernetesSandboxApi {
  const core = kc.makeApiClient(CoreV1Api);
  const deleteOptions = (uid: string) => ({ preconditions: { uid }, propagationPolicy: "Background" });

  async function orNull<T>(op: Promise<T>): Promise<T | null> {
    try {
      return await op;
    } catch (error) {
      if (error instanceof ApiException && error.code === 404) return null;
      throw error;
    }
  }

  async function deleted(op: Promise<unknown>): Promise<boolean> {
    try {
      await op;
      return true;
    } catch (error) {
      if (error instanceof ApiException && error.code === 404) return false;
      throw error;
    }
  }

  return {
    readPod: (namespace, name) => orNull(core.readNamespacedPod({ namespace, name })),
    createPod: (namespace, body) => core.createNamespacedPod({ namespace, body }),
    deletePod: (namespace, name, uid) =>
      deleted(core.deleteNamespacedPod({ namespace, name, body: deleteOptions(uid) })),
    listPods: async (namespace, labelSelector) => (await core.listNamespacedPod({ namespace, labelSelector })).items,
    readPvc: (namespace, name) => orNull(core.readNamespacedPersistentVolumeClaim({ namespace, name })),
    createPvc: (namespace, body) => core.createNamespacedPersistentVolumeClaim({ namespace, body }),
    deletePvc: (namespace, name, uid) =>
      deleted(core.deleteNamespacedPersistentVolumeClaim({ namespace, name, body: deleteOptions(uid) })),
    exec: (namespace, pod, container, command, opts) => runExec(execClient, namespace, pod, container, command, opts),
  };
}
