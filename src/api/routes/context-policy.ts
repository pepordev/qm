import { parseScopeId } from "../../types.ts";
import { parseBotLedger } from "../../surface-cache/channel-policy-store.ts";
import { sendJson } from "../http.ts";
import { audit, isObj } from "./shared.ts";
import { type ApiCtx, type Route } from "./route.ts";
import type { ServerDeps } from "../deps.ts";

const MAX_ORDERS_CHARS = 20_000;

export async function ambientPolicyContainer(
  deps: Pick<ServerDeps, "projects">,
  scope: string,
): Promise<string | undefined> {
  const { kind, ref } = parseScopeId(scope);
  if (!ref || (kind !== "channel" && kind !== "group")) return undefined;
  const home = kind === "group" ? await deps.projects?.slackChannel(ref) : undefined;
  return home?.channelId ?? ref;
}

async function memberScope(ctx: ApiCtx, principalId: string, scope: string): Promise<boolean> {
  const contexts = await ctx.app.listContexts(principalId);
  return contexts.some((c) => c.scopeId === scope);
}

export async function getContextPolicy(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const principalId = (url.searchParams.get("principalId") ?? "").trim();
  const scope = (ctx.params.scope ?? "").trim();
  if (!principalId || !scope)
    return sendJson(res, 400, { error: "bad_request", message: "principalId and scope required" });
  const container = await ambientPolicyContainer(deps, scope);
  if (!container)
    return sendJson(res, 400, {
      error: "bad_request",
      message: "ambient policy applies to channel and group scopes only",
    });
  if (!deps.channelPolicy)
    return sendJson(res, 404, { error: "not_found", message: "not available on this deployment" });
  if (!(await memberScope(ctx, principalId, scope))) return sendJson(res, 403, { error: "forbidden" });
  const p = await deps.channelPolicy.get(container);
  return sendJson(res, 200, {
    policy: {
      orders: p?.orders ?? "",
      bots: p?.bots ?? {},
      ambientEnabled: p?.ambientEnabled ?? null,
      updatedAt: p?.updatedAt ?? 0,
    },
  });
}

export async function setContextPolicy(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const b = isObj(body) ? body : {};
  const principalId = typeof b.principalId === "string" ? b.principalId.trim() : "";
  const scope = (ctx.params.scope ?? "").trim();
  if (!principalId || !scope)
    return sendJson(res, 400, { error: "bad_request", message: "principalId and scope required" });
  const container = await ambientPolicyContainer(deps, scope);
  if (!container)
    return sendJson(res, 400, {
      error: "bad_request",
      message: "ambient policy applies to channel and group scopes only",
    });
  if (!deps.channelPolicy)
    return sendJson(res, 404, { error: "not_found", message: "not available on this deployment" });
  if (!(await memberScope(ctx, principalId, scope))) return sendJson(res, 403, { error: "forbidden" });
  if (typeof b.orders !== "string")
    return sendJson(res, 400, { error: "bad_request", message: "orders (string) required" });
  if (b.orders.length > MAX_ORDERS_CHARS)
    return sendJson(res, 400, {
      error: "bad_request",
      message: `standing order is capped at ${MAX_ORDERS_CHARS} characters — it is rendered into every ambient judgment`,
    });
  const parsed = parseBotLedger(b.bots ?? {});
  if ("error" in parsed) return sendJson(res, 400, { error: "bad_request", message: parsed.error });
  if (b.ambientEnabled !== undefined && b.ambientEnabled !== null && typeof b.ambientEnabled !== "boolean")
    return sendJson(res, 400, {
      error: "bad_request",
      message: "ambientEnabled must be a boolean or null (null = default rule)",
    });
  const current = await deps.channelPolicy.get(container);
  if (typeof b.baseUpdatedAt === "number" && (current?.updatedAt ?? 0) !== b.baseUpdatedAt) {
    return sendJson(res, 409, {
      error: "conflict",
      message: "this channel's policy changed since you loaded it — reload and re-apply your edit",
    });
  }
  const p = await deps.channelPolicy.set(container, b.orders, {
    setBy: principalId,
    bots: parsed.bots,
    ambientEnabled: b.ambientEnabled as boolean | null | undefined,
  });
  audit(deps, { principalId, action: "surface.policy.set", resource: container, scopeLabel: scope });
  return sendJson(res, 200, {
    policy: { orders: p.orders, bots: p.bots, ambientEnabled: p.ambientEnabled ?? null, updatedAt: p.updatedAt },
  });
}

export const contextPolicyRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "GET",
    path: "/v1/contexts/:scope/ambient-policy",
    browser: true,
    actor: "query.principalId",
    auth: "source",
    handle: getContextPolicy,
  },
  {
    method: "PUT",
    path: "/v1/contexts/:scope/ambient-policy",
    browser: true,
    actor: "body.principalId",
    auth: "source",
    handle: setContextPolicy,
  },
];
