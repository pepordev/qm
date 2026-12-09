import { orgId } from "../config.ts";
import { isValidServiceCredentialEnvKey, type ServiceCredentialStore } from "../credentials/keychain.ts";
import { scopeId } from "../types.ts";

export async function cronEnvProblem(
  serviceCreds: Pick<ServiceCredentialStore, "listServiceCredentials"> | undefined,
  env: Readonly<Record<string, string>> | null | undefined,
): Promise<string | undefined> {
  if (!env) return undefined;
  const entries = Object.entries(env);
  if (!entries.length) return "env needs at least one VAR: secret pair; pass null to remove it";
  const secrets = new Map(
    ((await serviceCreds?.listServiceCredentials(scopeId("org", orgId()))) ?? [])
      .filter((record) => record.delivery === "secret")
      .map((record) => [record.slug, record]),
  );
  for (const [envKey, slug] of entries) {
    if (!isValidServiceCredentialEnvKey(envKey))
      return `${envKey} isn't a valid env var name: use UPPER_SNAKE_CASE outside AGENT_*`;
    const secret = secrets.get(slug);
    if (!secret) return `"${slug}" isn't a secret in this organization`;
    if (!secret.enabled || !secret.hasSecret) return `secret "${slug}" is turned off or has no value`;
  }
  return undefined;
}
