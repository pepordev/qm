import { test } from "node:test";
import assert from "node:assert/strict";
import { secretEnvProblem } from "../src/credentials/secret-env.ts";
import type { PublicServiceCredential } from "../src/credentials/keychain.ts";

test("a job's env must map valid names to enabled secrets or drop them", async () => {
  const credential = (slug: string, extra: Partial<PublicServiceCredential>): PublicServiceCredential => ({
    slug,
    name: slug,
    delivery: "secret",
    host: "",
    deployments: true,
    enabled: true,
    hasSecret: true,
    updatedAt: 1,
    ...extra,
  });
  const serviceCreds = {
    listServiceCredentials: async () => [
      credential("steel-team-a", {}),
      credential("steel-off", { enabled: false }),
      credential("browse-steel", { delivery: "env", envKey: "STEEL_API_KEY" }),
    ],
  };
  assert.equal(await secretEnvProblem(serviceCreds, { STEEL_API_KEY: "steel-team-a" }), undefined);
  assert.equal(await secretEnvProblem(serviceCreds, null), undefined);
  assert.equal(await secretEnvProblem(serviceCreds, { STEEL_API_KEY: null }), undefined);
  assert.match((await secretEnvProblem(serviceCreds, {})) ?? "", /at least one/);
  assert.match((await secretEnvProblem(serviceCreds, { AGENT_KEY: "steel-team-a" })) ?? "", /valid env var name/);
  assert.match((await secretEnvProblem(serviceCreds, { STEEL_API_KEY: "browse-steel" })) ?? "", /isn't a secret/);
  assert.match((await secretEnvProblem(serviceCreds, { STEEL_API_KEY: "steel-off" })) ?? "", /turned off/);
});
