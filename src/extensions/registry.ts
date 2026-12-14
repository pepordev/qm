import type { Config } from "../config.ts";
import type { DeployProvider } from "../deploy/deploy-provider.ts";
import type { DeploymentLayerRuntime } from "../deployment/load-layer.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { BlobTransferStore } from "../persistence/blob-transfer.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import type { McpServerStore } from "../mcp/mcp-server-store.ts";
import type { PersonaService } from "../personas/persona-service.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { TriggerDeps } from "../triggers/run-trigger.ts";
import type { TriggerBase } from "../triggers/types.ts";
import type { Destination, ScopeId, TurnRequest } from "../types.ts";
import type { Tenant } from "../tenants/context.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { ApiCtx } from "../api/routes/route.ts";

export interface ExtensionSandboxError {
  category: string;
  code: string;
  message: string;
  scopeLabel?: string;
}

export interface ExtensionWiring {
  config: Config;
  env: NodeJS.ProcessEnv;
  artifactMap<T>(table: string): DurableMap<T>;
  processMap<T>(table: string): DurableMap<T>;
  advisoryLock: AdvisoryLock;
  leaderLease: LeaderLease;
  blobTransfer: BlobTransferStore;
  deploymentLayer: Pick<DeploymentLayerRuntime, "advertisedTools" | "credentialPaths" | "installFiles">;
  controlPlane: {
    signingSecret: string | undefined;
    capabilitySecret: string | undefined;
    apiBaseUrl: string | undefined;
  };
  onSandboxError(e: ExtensionSandboxError, error?: unknown): void;
}

export interface SandboxBackendExtension {
  name: string;
  configured(env: NodeJS.ProcessEnv): boolean;
  validate?(env: NodeJS.ProcessEnv, selected: boolean): void;
  tenantSeparated?: boolean;
  build(wiring: ExtensionWiring): Sandbox;
}

export interface DeployProviderExtension {
  name: string;
  validate?(env: NodeJS.ProcessEnv): void;
  build(wiring: ExtensionWiring): DeployProvider;
}

export interface ExtensionSweeper {
  label: string;
  intervalMs: number;
  immediate?: boolean;
  run(): unknown;
}

export interface ExtensionServices {
  personas?: Pick<PersonaService, "role" | "pinnedIn">;
  mcpServers?: McpServerStore;
}

export type TriggerKind = "cron" | "webhook";

export interface TriggerHooks {
  beforeCreate?<T extends Pick<TriggerBase, "owner" | "createdBy" | "ownerScopeId">>(
    kind: TriggerKind,
    input: T & { loopId?: string },
  ): T;
  deliveryVisible?(input: {
    deps: TriggerDeps;
    actorId: string;
    actorScope: ScopeId;
    destination: Destination;
  }): Promise<boolean | undefined>;
}

export interface TurnHooks {
  continueThread?(input: {
    tenant: Tenant;
    req: TurnRequest;
    sessions: Pick<SessionStore, "getByThread">;
    deliveries: Pick<DeliveryStore, "posted">;
  }): Promise<string | undefined>;
}

export interface PersonaHooks {
  detail?(input: {
    ctx: ApiCtx;
    home: ScopeId;
    viewer: NonNullable<ApiCtx["capability"]> | { actorId: string };
  }): Promise<Record<string, unknown>>;
}

export interface QmExtension {
  name: string;
  turns?: TurnHooks;
  personas?: PersonaHooks;
  validate?(env: NodeJS.ProcessEnv): void;
  sandboxBackends?: SandboxBackendExtension[];
  deployProviders?: DeployProviderExtension[];
  triggers?: TriggerHooks;
  sweepers?(wiring: ExtensionWiring): ExtensionSweeper[];
  start?(services: ExtensionServices, wiring: ExtensionWiring): void;
}

const registered: QmExtension[] = [];

export function registerExtension(extension: QmExtension): void {
  if (registered.some((e) => e.name === extension.name)) return;
  registered.push(extension);
}

export function extensions(): readonly QmExtension[] {
  return registered;
}

export function validateExtensions(env: NodeJS.ProcessEnv): void {
  for (const extension of registered) extension.validate?.(env);
}

export function resetExtensionsForTest(): void {
  registered.length = 0;
}

export function sandboxBackendExtensions(): SandboxBackendExtension[] {
  return registered.flatMap((e) => e.sandboxBackends ?? []);
}

export function sandboxBackendExtension(name: string): SandboxBackendExtension | undefined {
  return sandboxBackendExtensions().find((b) => b.name === name);
}

export function deployProviderExtension(name: string): DeployProviderExtension | undefined {
  return registered.flatMap((e) => e.deployProviders ?? []).find((p) => p.name === name);
}

export function triggerHooks(): TriggerHooks[] {
  return registered.flatMap((e) => (e.triggers ? [e.triggers] : []));
}

export function shapeTrigger<T extends Pick<TriggerBase, "owner" | "createdBy" | "ownerScopeId">>(
  kind: TriggerKind,
  input: T & { loopId?: string },
): T {
  let out: T = input;
  for (const hooks of triggerHooks()) if (hooks.beforeCreate) out = hooks.beforeCreate(kind, out);
  return out;
}

export async function extensionDeliveryVisible(
  input: Parameters<NonNullable<TriggerHooks["deliveryVisible"]>>[0],
): Promise<boolean | undefined> {
  for (const hooks of triggerHooks()) {
    const verdict = await hooks.deliveryVisible?.(input);
    if (verdict !== undefined) return verdict;
  }
  return undefined;
}

export async function extensionContinuedThread(
  input: Parameters<NonNullable<TurnHooks["continueThread"]>>[0],
): Promise<string | undefined> {
  for (const e of registered) {
    const threadRef = await e.turns?.continueThread?.(input);
    if (threadRef) return threadRef;
  }
  return undefined;
}

export async function extensionPersonaDetail(
  input: Parameters<NonNullable<PersonaHooks["detail"]>>[0],
): Promise<Record<string, unknown>> {
  const parts = await Promise.all(registered.map((e) => e.personas?.detail?.(input) ?? {}));
  return Object.assign({}, ...parts);
}
