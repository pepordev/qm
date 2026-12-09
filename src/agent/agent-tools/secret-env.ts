import { Type } from "typebox";
import type { SecretEnv } from "../../types.ts";

export function secretEnvParam(job: "cron" | "webhook") {
  return Type.Optional(
    Type.Union([Type.Null(), Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))], {
      description: `create/patch: org secrets this ${job} gets, as {"ENV_VAR": "secret-slug"}, on top of its project's secrets; "ENV_VAR": null drops a project secret (patch replaces; null removes). When its runs end up with any secret they can use only those org credentials, each named as a handle like any other.`,
    }),
  );
}

export function fmtSecretEnv(env: SecretEnv): string {
  return Object.entries(env)
    .map(([key, slug]) => `${key}=${slug ?? "(dropped)"}`)
    .join(", ");
}
