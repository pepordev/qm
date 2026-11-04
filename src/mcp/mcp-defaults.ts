import { PROVIDERS } from "../connectors/oauth.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { isValidMcpServerId, type McpServer, type McpServerStore } from "./mcp-server-store.ts";
import { httpsUrl, parseScopes } from "./oauth-discovery.ts";
import { setupOAuthUserServer } from "./mcp-oauth-setup.ts";

export interface McpDefaultServer {
  id: string;
  name: string;
  url: string;
  auth: "none" | "oauth-user";
  clientId?: string;
  oauthIssuer?: string;
  oauthScopes?: string[];
  readOnly: boolean;
}

export interface SeededMcpDefault {
  at: number;
}

const SECRET_FIELDS = ["bearerToken", "clientSecret"];

export function parseMcpDefaultServers(raw: string | undefined): McpDefaultServer[] {
  if (raw === undefined || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MCP_DEFAULT_SERVERS is not valid JSON — set a JSON array of servers, or unset it.");
  }
  if (!Array.isArray(parsed)) throw new Error("MCP_DEFAULT_SERVERS must be a JSON array.");
  const seen = new Set<string>();
  return parsed.map((entry: unknown, index) => {
    const at = `MCP_DEFAULT_SERVERS[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${at} must be an object.`);
    const e = entry as Record<string, unknown>;
    for (const field of SECRET_FIELDS) {
      if (field in e) throw new Error(`${at}.${field} is not allowed: default servers are configured without secrets.`);
    }
    const id = typeof e.id === "string" ? e.id : "";
    if (!isValidMcpServerId(id)) throw new Error(`${at}.id must be 2-40 lowercase letters, digits or hyphens.`);
    if (PROVIDERS[id]) throw new Error(`${at}.id ${id} is reserved by a built-in connector.`);
    if (seen.has(id)) throw new Error(`${at}.id ${id} is duplicated.`);
    seen.add(id);
    const url = httpsUrl(e.url);
    if (!url || new URL(url).search || new URL(url).hash) throw new Error(`${at}.url must be an HTTPS URL.`);
    const auth = e.auth ?? "oauth-user";
    if (auth !== "none" && auth !== "oauth-user") throw new Error(`${at}.auth must be none or oauth-user.`);
    const oauthIssuer = e.oauthIssuer === undefined ? undefined : httpsUrl(e.oauthIssuer);
    if (e.oauthIssuer !== undefined && !oauthIssuer) throw new Error(`${at}.oauthIssuer must be an HTTPS URL.`);
    const scopes = e.oauthScopes === undefined ? undefined : parseScopes(e.oauthScopes);
    return {
      id,
      name: typeof e.name === "string" && e.name.trim() ? e.name.trim().slice(0, 80) : id,
      url,
      auth,
      ...(typeof e.clientId === "string" && e.clientId.trim() ? { clientId: e.clientId.trim() } : {}),
      ...(oauthIssuer ? { oauthIssuer } : {}),
      ...(scopes ? { oauthScopes: scopes } : {}),
      readOnly: e.readOnly === true,
    };
  });
}

export async function seedMcpDefaultServers(
  store: McpServerStore,
  defaults: readonly McpDefaultServer[],
  opts: {
    seeded: DurableMap<SeededMcpDefault>;
    redirectUri: (id: string) => string | undefined;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
    now?: () => number;
  },
): Promise<{ seeded: string[]; failed: Array<{ id: string; error: string }> }> {
  const seeded: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  const now = opts.now ?? Date.now;
  for (const d of defaults) {
    if (await opts.seeded.get(d.id)) continue;
    if (await store.get(d.id)) {
      await opts.seeded.put(d.id, { at: now() });
      continue;
    }
    try {
      const host = new URL(d.url).hostname;
      if (
        d.auth === "oauth-user" &&
        Object.values(PROVIDERS).some((p) => p.hosts.some((h) => host === h || host.endsWith(`.${h}`)))
      ) {
        throw new Error(`credential host ${host} is already used by a built-in connector`);
      }
      const redirectUri = opts.redirectUri(d.id);
      const oauth =
        d.auth === "oauth-user"
          ? await setupOAuthUserServer(
              {
                url: d.url,
                ...(d.clientId ? { clientId: d.clientId } : {}),
                ...(d.oauthIssuer ? { oauthIssuer: d.oauthIssuer } : {}),
                ...(d.oauthScopes ? { oauthScopes: d.oauthScopes } : {}),
              },
              {
                clientName: "QM",
                ...(redirectUri ? { redirectUri } : {}),
                ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
              },
            )
          : undefined;
      const server: McpServer = {
        id: d.id,
        name: d.name,
        url: d.url,
        auth: d.auth,
        credentialScope: d.auth === "oauth-user" ? "per-user" : "shared",
        ...(d.auth === "oauth-user" ? { credentialHost: host, credentialAccountType: "default" as const } : {}),
        ...oauth,
        readOnly: d.readOnly,
        enabled: true,
        updatedAt: now(),
        updatedBy: "system:mcp-defaults",
      };
      if (!(await store.get(d.id))) {
        await store.put(server);
        seeded.push(d.id);
      }
      await opts.seeded.put(d.id, { at: now() });
    } catch (e) {
      failed.push({ id: d.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { seeded, failed };
}
