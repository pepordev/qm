import { Type } from "typebox";
import type { SecretEnv } from "../../types.ts";

export function secretEnvParam(job: "cron" | "webhook") {
  return Type.Optional(
    Type.Union([Type.Null(), Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))], {
      description: `create/patch: org secrets this ${job} gets, as {"ENV_VAR": "secret-slug"}, on top of its bot's or channel's secrets; "ENV_VAR": null drops one of those (patch replaces; null removes). When its runs end up with any secret they can use only those org credentials, each named as a handle like any other. A credential shared with a bot is used only where it is mapped: by the bot's own crons and webhooks that map it here (each job can map the same ENV_VAR to a different secret) or, for everyone talking to the bot, by the bot's own mapping, which a person's own credential for the same ENV_VAR overrides.`,
    }),
  );
}

export function fmtSecretEnv(env: SecretEnv): string {
  return Object.entries(env)
    .map(([key, slug]) => `${key}=${slug ?? "(dropped)"}`)
    .join(", ");
}
