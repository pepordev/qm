import { parseScopeId, type ScopeId } from "../../types.ts";
import { secretEnvProblem } from "../../credentials/secret-env.ts";
import { sendJson } from "../http.ts";
import { audit, isObj, isOrgAdmin } from "./shared.ts";
import { type ApiCtx, type Route } from "./route.ts";

function sharedScope(scope: string): boolean {
  const { kind } = parseScopeId(scope);
  return kind === "channel" || kind === "group" || kind === "persona";
}

async function memberScope(ctx: ApiCtx, principalId: string, scope: string): Promise<boolean> {
  const { kind, ref } = parseScopeId(scope);
  if (kind === "persona") return !!ref && !!(await ctx.app.personas?.roles(principalId))?.has(ref);
  const contexts = await ctx.app.listContexts(principalId);
  return contexts.some((c) => c.scopeId === scope);
}

const notShared = (ctx: ApiCtx) =>
  sendJson(ctx.res, 400, { error: "bad_request", message: "secrets apply to channel and bot scopes only" });

export async function getSecretEnv(ctx: ApiCtx): Promise<void> {
  const principalId = (ctx.url.searchParams.get("principalId") ?? "").trim();
  const scope = (ctx.params.scope ?? "").trim();
  if (!sharedScope(scope)) return notShared(ctx);
  if (!(await memberScope(ctx, principalId, scope))) return sendJson(ctx.res, 403, { error: "forbidden" });
  const env = await ctx.deps.config.getSecretEnvDurable(scope as ScopeId);
  return sendJson(ctx.res, 200, { env: env ?? {}, canEdit: await isOrgAdmin(ctx, principalId) });
}

export async function setSecretEnv(ctx: ApiCtx): Promise<void> {
  const b = isObj(ctx.body) ? ctx.body : {};
  const principalId = typeof b.principalId === "string" ? b.principalId.trim() : "";
  const scope = (ctx.params.scope ?? "").trim();
  if (!sharedScope(scope)) return notShared(ctx);
  if (!(await memberScope(ctx, principalId, scope)) || !(await isOrgAdmin(ctx, principalId)))
    return sendJson(ctx.res, 403, { error: "forbidden", message: "only org admins change a context's secrets" });
  const env = b.env === null ? null : b.env;
  if (env !== null && (!isObj(env) || Object.values(env).some((slug) => typeof slug !== "string")))
    return sendJson(ctx.res, 400, { error: "bad_request", message: "env maps env var names to secret slugs" });
  const problem = await secretEnvProblem(ctx.deps.serviceCreds, env as Record<string, string> | null);
  if (problem) return sendJson(ctx.res, 400, { error: "bad_request", message: problem });
  await ctx.deps.config.setSecretEnv(scope as ScopeId, env as Record<string, string> | null);
  audit(ctx, { principalId, action: "context.secret-env", resource: scope, scopeLabel: scope });
  return sendJson(ctx.res, 200, { env: env ?? {}, canEdit: true });
}

export const contextSecretRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "GET",
    path: "/v1/contexts/:scope/secret-env",
    browser: true,
    actor: "query.principalId",
    auth: "source",
    handle: getSecretEnv,
  },
  {
    method: "PUT",
    path: "/v1/contexts/:scope/secret-env",
    browser: true,
    actor: "body.principalId",
    auth: "source",
    handle: setSecretEnv,
  },
];
