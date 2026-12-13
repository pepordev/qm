import { html, nothing, type TemplateResult } from "lit";
import { X } from "lucide";
import { isSharedScopeId } from "./core-bridge";
import { api } from "./core-fetch";
import { errMessage } from "../../chassis/src/errors";
import { icon } from "./icons";
import { tip } from "./tooltip";

interface SecretEnvWire {
  env?: Record<string, string> | null;
  canEdit?: boolean;
}

const envOf = (r: SecretEnvWire | undefined): Record<string, string> =>
  r?.env && typeof r.env === "object" ? r.env : {};

const secretsState = {
  scope: "",
  env: {} as Record<string, string>,
  canEdit: false,
  envKey: "",
  slug: "",
  busy: false,
  error: "",
};

const secretEnvPath = (scope: string) => `/api/contexts/${encodeURIComponent(scope)}/secret-env`;

async function load(scope: string, redraw: () => void): Promise<void> {
  Object.assign(secretsState, { scope, env: {}, canEdit: false, envKey: "", slug: "", error: "", busy: true });
  try {
    const r = await api<SecretEnvWire>(secretEnvPath(scope));
    if (secretsState.scope === scope) Object.assign(secretsState, { env: envOf(r), canEdit: r?.canEdit === true });
  } catch (error) {
    if (secretsState.scope === scope) secretsState.error = errMessage(error, "Couldn't load the secrets.");
  } finally {
    if (secretsState.scope === scope) secretsState.busy = false;
    redraw();
  }
}

async function save(scope: string, env: Record<string, string>, redraw: () => void): Promise<void> {
  secretsState.busy = true;
  secretsState.error = "";
  redraw();
  try {
    const r = await api<SecretEnvWire>(secretEnvPath(scope), {
      method: "PUT",
      body: JSON.stringify({ env: Object.keys(env).length ? env : null }),
    });
    Object.assign(secretsState, { env: envOf(r), envKey: "", slug: "" });
  } catch (error) {
    secretsState.error = errMessage(error, "Couldn't save the secrets.");
  } finally {
    secretsState.busy = false;
    redraw();
  }
}

export function contextSecretsSection(scope: string, redraw: () => void): TemplateResult | typeof nothing {
  const bot = scope.startsWith("persona:");
  if (!bot && !isSharedScopeId(scope)) return nothing;
  if (secretsState.scope !== scope) {
    void load(scope, redraw);
    return nothing;
  }
  const { env, canEdit } = secretsState;
  if (!canEdit && !Object.keys(env).length) return nothing;
  const without = (key: string) => Object.fromEntries(Object.entries(env).filter(([k]) => k !== key));
  return html`
    <section class="context-panel context-secrets" aria-labelledby="context-secrets-title">
      <div class="context-panel-heading">
        <h2 class="context-panel-title" id="context-secrets-title">Secrets</h2>
      </div>
      <div class="project-member-list">
        ${Object.entries(env).map(
          ([key, slug]) => html`
            <div class="project-member-row">
              <span class="project-member-name" dir="auto"><code>${key}</code> ← ${slug}</span>
              ${
                canEdit
                  ? html`<button
                      class="project-icon-button danger"
                      type="button"
                      aria-label=${`Remove ${key}`}
                      ${tip(`Remove ${key}`)}
                      ?disabled=${secretsState.busy}
                      @click=${() => void save(scope, without(key), redraw)}
                    >
                      ${icon(X, 15)}
                    </button>`
                  : nothing
              }
            </div>
          `,
        )}
      </div>
      ${
        canEdit
          ? html`<form
              class="context-secrets-form"
              @submit=${(e: Event) => {
                e.preventDefault();
                const envKey = secretsState.envKey.trim();
                const slug = secretsState.slug.trim();
                if (envKey && slug) void save(scope, { ...env, [envKey]: slug }, redraw);
              }}
            >
              <div class="project-member-search-row">
                <input
                  type="text"
                  autocomplete="off"
                  placeholder="ENV_VAR"
                  aria-label="Environment variable"
                  .value=${secretsState.envKey}
                  ?disabled=${secretsState.busy}
                  @input=${(e: Event) => {
                    secretsState.envKey = (e.target as HTMLInputElement).value;
                  }}
                />
              </div>
              <div class="project-member-search-row">
                <input
                  type="text"
                  autocomplete="off"
                  placeholder="secret slug"
                  aria-label="Secret"
                  .value=${secretsState.slug}
                  ?disabled=${secretsState.busy}
                  @input=${(e: Event) => {
                    secretsState.slug = (e.target as HTMLInputElement).value;
                  }}
                />
              </div>
              <div class="context-secrets-actions">
                <button class="btn primary" type="submit" ?disabled=${secretsState.busy}>Add</button>
              </div>
            </form>`
          : nothing
      }
      <p class="context-hint">
        ${
          bot
            ? "The secrets this bot uses, as env vars, while they're shared with it: its scheduled tasks and webhooks get them unless they map or drop the variable themselves, and people talking to the bot get them unless they hold a personal credential for the same variable. Secrets shared with the bot but not mapped here or by a job are never used."
            : "Every conversation, scheduled task and webhook in this channel gets these organization secrets as env vars, while they're shared with it."
        }
        Only organization admins can change them.
      </p>
      ${secretsState.error ? html`<div class="project-member-status error" aria-live="polite">${secretsState.error}</div>` : nothing}
    </section>
  `;
}
