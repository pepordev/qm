import { buildDiscoveryUrls } from "@modelcontextprotocol/sdk/client/auth.js";
import { errMessage } from "../util/errors.ts";
import { httpsUrl, parseScopes } from "./oauth-discovery.ts";
import { publicFetch } from "../util/network.ts";

const DISCOVERY_TIMEOUT_MS = 10_000;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface OAuthUserSetupInput {
  url: string;
  clientId?: string;
  clientSecret?: string;
  oauthIssuer?: string;
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  oauthScopes?: string[];
}

export interface OAuthUserSetup {
  clientId: string;
  clientSecret?: string;
  oauthIssuer?: string;
  oauthAuthorizeUrl: string;
  oauthTokenUrl: string;
  oauthScopes: string[];
}

interface AuthServerMetadata {
  authorization_endpoint?: unknown;
  token_endpoint?: unknown;
  registration_endpoint?: unknown;
}

export function mcpOAuthRedirectUri(publicUrl: string, id: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/v1/connectors/oauth/${encodeURIComponent(id)}/callback`;
}

async function getJson(fetchImpl: Fetch, url: string, errors: string[]): Promise<Record<string, unknown> | undefined> {
  let r: Response;
  try {
    r = await fetchImpl(url, {
      redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch (e) {
    errors.push(`${url}: ${errMessage(e)}`);
    return undefined;
  }
  if (!r.ok) {
    errors.push(`${url}: HTTP ${r.status}`);
    return undefined;
  }
  const body: unknown = await r.json().catch(() => undefined);
  if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  errors.push(`${url}: response is not a JSON object`);
  return undefined;
}

async function protectedResource(
  fetchImpl: Fetch,
  resource: URL,
  errors: string[],
): Promise<{ issuer?: string; scopes?: string[] } | undefined> {
  const path = resource.pathname.replace(/\/+$/, "");
  for (const candidate of [
    `${resource.origin}/.well-known/oauth-protected-resource${path}`,
    `${resource.origin}/.well-known/oauth-protected-resource`,
  ]) {
    const meta = await getJson(fetchImpl, candidate, errors);
    const servers = Array.isArray(meta?.authorization_servers) ? meta.authorization_servers : [];
    const issuer = httpsUrl(servers[0]);
    if (issuer) return { issuer, ...(meta?.scopes_supported ? { scopes: parseScopes(meta.scopes_supported) } : {}) };
  }
  return undefined;
}

async function authServer(fetchImpl: Fetch, issuer: string, errors: string[]): Promise<AuthServerMetadata> {
  for (const { url } of buildDiscoveryUrls(issuer)) {
    const meta = await getJson(fetchImpl, url.href, errors);
    if (meta?.authorization_endpoint || meta?.token_endpoint) return meta;
  }
  return {};
}

async function register(
  fetchImpl: Fetch,
  endpoint: string,
  body: { redirectUri: string; clientName: string; scopes: string[] },
): Promise<{ clientId: string; clientSecret?: string }> {
  let r: Response;
  try {
    r = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: body.clientName,
        redirect_uris: [body.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(body.scopes.length ? { scope: body.scopes.join(" ") } : {}),
      }),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`dynamic client registration failed: ${errMessage(e)}`, { cause: e });
  }
  const result = (await r.json().catch(() => ({}))) as { client_id?: unknown; client_secret?: unknown };
  if (!r.ok || typeof result.client_id !== "string" || !result.client_id) {
    throw new Error(`dynamic client registration was rejected (HTTP ${r.status})`);
  }
  return {
    clientId: result.client_id,
    ...(typeof result.client_secret === "string" && result.client_secret ? { clientSecret: result.client_secret } : {}),
  };
}

export async function setupOAuthUserServer(
  input: OAuthUserSetupInput,
  opts: { redirectUri?: string; clientName: string; fetchImpl?: Fetch },
): Promise<OAuthUserSetup> {
  // Admin-supplied URLs: refuse private and loopback addresses, as core does for every MCP/OAuth endpoint.
  const fetchImpl = opts.fetchImpl ?? publicFetch;
  const resource = new URL(input.url);
  let authorize = httpsUrl(input.oauthAuthorizeUrl);
  let token = httpsUrl(input.oauthTokenUrl);
  let scopes = input.oauthScopes ?? [];
  let registrationEndpoint: string | undefined;
  const discoveryErrors: string[] = [];
  let issuerUsed = httpsUrl(input.oauthIssuer);
  if (!authorize || !token || !input.clientId) {
    const advertised = input.oauthIssuer ? undefined : await protectedResource(fetchImpl, resource, discoveryErrors);
    const issuer = httpsUrl(input.oauthIssuer) ?? advertised?.issuer ?? resource.origin;
    issuerUsed = issuer;
    const meta = await authServer(fetchImpl, issuer, discoveryErrors);
    authorize ??= httpsUrl(meta.authorization_endpoint);
    token ??= httpsUrl(meta.token_endpoint);
    registrationEndpoint = httpsUrl(meta.registration_endpoint);
    if (!scopes.length && advertised?.scopes) scopes = advertised.scopes;
  }
  if (!authorize || !token) {
    throw new Error(
      "could not find HTTPS OAuth authorize and token endpoints; set oauthIssuer or both endpoint URLs" +
        (discoveryErrors.length ? ` (discovery: ${discoveryErrors.join("; ")})` : ""),
    );
  }
  if (input.clientId) {
    return {
      clientId: input.clientId,
      ...(input.clientSecret ? { clientSecret: input.clientSecret } : {}),
      ...(issuerUsed ? { oauthIssuer: issuerUsed } : {}),
      oauthAuthorizeUrl: authorize,
      oauthTokenUrl: token,
      oauthScopes: scopes,
    };
  }
  if (!registrationEndpoint) {
    throw new Error("the OAuth server does not support dynamic client registration; provide a clientId");
  }
  if (!opts.redirectUri) throw new Error("dynamic client registration needs PUBLIC_WEB_URL for the redirect URI");
  const registered = await register(fetchImpl, registrationEndpoint, {
    redirectUri: opts.redirectUri,
    clientName: opts.clientName,
    scopes,
  });
  return {
    ...registered,
    ...(issuerUsed ? { oauthIssuer: issuerUsed } : {}),
    oauthAuthorizeUrl: authorize,
    oauthTokenUrl: token,
    oauthScopes: scopes,
  };
}
