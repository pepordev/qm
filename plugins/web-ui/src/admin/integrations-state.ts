import { openDesktopBrowser } from "../../../chassis/src/desktop-browser.ts";
import { SettingState } from "./setting-state.ts";

const SLACK_ERRORS: Record<string, string> = {
  slack_install_cancelled:
    "The install was cancelled in Slack. Choose Add to Slack in your QM conversation when you're ready.",
  workspace_already_connected: "That Slack workspace is already connected to another QM workspace.",
  workspace_not_enabled: "QM can't be added to that Slack workspace. Choose your own company's workspace.",
};
export type Api = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ ok: boolean; status?: number; data?: any }>;
export const context = { api: (async () => ({ ok: false })) as Api, orgScope: () => "" };
export const connectorName = (id: string) => (id === "x" ? "X" : id.charAt(0).toUpperCase() + id.slice(1));
export class SlackSetting extends SettingState {
  scope = "";
  collect() {
    if (this.key === "ack-emoji") return { names: [...(this.draft.names || [])] };
    return { on: !!this.draft.on };
  }
  change(value: any) {
    this.draft = { ...this.draft, ...value };
    this.changed();
  }
  load(value: any, scope: string, available: boolean) {
    this.scope = scope;
    this.available = available;
    this.draft = { on: !!value };
    if (this.key === "ack-emoji") this.draft = { names: [...(value || [])] };
    this.loaded();
  }
}
export const states = new Map(
  ["external-slack-participants", "channel-header-pin-default", "ack-emoji"].map((key) => [key, new SlackSetting(key)]),
);
export function loadScope(data: any, scope: string) {
  for (const [key, field] of Object.entries({
    "external-slack-participants": "externalSlackParticipants",
    "channel-header-pin-default": "channelHeaderPinDefault",
    "ack-emoji": "ackEmoji",
  }))
    states.get(key)!.load(data[field], scope, scope.startsWith("org:") && field in data);
}
type Connector = {
  provider: string;
  configured?: boolean;
  clientId?: string;
  enabled?: boolean;
  hasSecret?: boolean;
  updatedBy?: string;
  updatedAt?: string;
  inherited?: boolean;
  redirectPath?: string;
  scopes?: string[];
  setupGuide?: { url: string; console: string; steps: string[] };
};
class Status {
  message = "";
  tone = "";
  request = 0;
  render = () => {};
  setStatus(message: string, tone: string) {
    this.message = message;
    this.tone = tone;
    this.render();
  }
}
const denied = (result: { status?: number; data?: any }, fallback: string) =>
  result.status === 403 ? "Only an org admin can manage connectors." : result.data?.message || fallback;
class ConnectorsState extends Status {
  catalog: Connector[] = [];
  list: Connector[] = [];
  editor = false;
  editing = "";
  draft = { provider: "", clientId: "", clientSecret: "", enabled: true };
  revision = 0;
  saving = false;
  get displayed(): Connector[] {
    return [
      ...this.list,
      ...this.catalog
        .filter((c) => c.configured && !this.list.some((e) => e.provider === c.provider))
        .map((c) => ({ provider: c.provider, inherited: true })),
    ];
  }
  change(field: string, value: string | boolean) {
    this.draft = { ...this.draft, [field]: value };
    this.revision++;
    this.render();
  }
  reset() {
    this.edit(undefined, false);
  }
  edit(connector?: Connector, editor = true) {
    this.editing = connector && !connector.inherited ? connector.provider : "";
    this.draft = {
      provider: connector?.provider || this.catalog[0]?.provider || "",
      clientId: connector?.clientId || "",
      clientSecret: "",
      enabled: connector?.enabled !== false,
    };
    this.editor = editor;
    this.revision++;
    this.render();
  }
  async load() {
    const request = ++this.request,
      scope = context.orgScope();
    const [catalog, result] = await Promise.all([
      context.api("GET", "/api/connector-catalog"),
      context.api("GET", "/api/scopes/" + encodeURIComponent(scope) + "?view=connectors"),
    ]);
    if (request !== this.request || scope !== context.orgScope()) return;
    if (!catalog.ok) return this.setStatus(catalog.data?.message || "Failed to load connector setup.", "err");
    this.catalog = catalog.data.catalog || [];
    if (!result.ok) return this.setStatus(denied(result, "Failed to load."), "err");
    this.list = result.data.connectors || [];
    if (!this.editing && !this.catalog.some((c) => c.provider === this.draft.provider))
      this.draft.provider = this.catalog[0]?.provider || "";
    this.render();
  }
  async save() {
    if (this.saving) return;
    const body = { ...this.draft, clientId: this.draft.clientId.trim() };
    if (!body.provider) return this.setStatus("Choose a connector.", "err");
    if (!body.clientId) return this.setStatus("Client ID is required.", "err");
    if (!body.clientSecret) return this.setStatus("Client secret is required.", "err");
    const revision = this.revision,
      scope = context.orgScope();
    this.saving = true;
    this.setStatus("Saving...", "saving");
    try {
      const result = await context.api("PUT", "/api/scopes/" + encodeURIComponent(scope) + "/connectors", body);
      if (scope !== context.orgScope()) return;
      if (!result.ok) return this.setStatus(denied(result, "Save failed."), "err");
      if (revision === this.revision) this.reset();
      await this.load();
      this.setStatus(revision + 1 === this.revision ? "Saved" : "Saved. Your newer edits are not saved.", "ok");
    } catch {
      this.setStatus("Save failed. Please try again.", "err");
    } finally {
      this.saving = false;
      this.render();
    }
  }
  async remove(provider: string) {
    if (
      !confirm(
        "Delete the OAuth client for " +
          connectorName(provider) +
          "? This hides the connector in everyone's web UI; existing links stop working.",
      )
    )
      return;
    const scope = context.orgScope(),
      revision = this.revision;
    const result = await context.api("PUT", "/api/scopes/" + encodeURIComponent(scope) + "/connectors", {
      provider,
      delete: true,
    });
    if (scope !== context.orgScope()) return;
    if (!result.ok) return this.setStatus(result.data?.message || "Delete failed.", "err");
    if (revision === this.revision && this.editing === provider) this.reset();
    await this.load();
    this.setStatus("Deleted", "ok");
  }
}
export const connectors = new ConnectorsState();
export type McpAuthMode = "oauth-user" | "none" | "bearer" | "client-credentials";
export type McpServerRow = {
  id: string;
  name: string;
  url: string;
  auth: McpAuthMode;
  credentialScope?: "shared" | "per-user";
  credentialHost?: string;
  clientId?: string;
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  oauthScopes?: string[];
  readOnly: boolean;
  enabled: boolean;
  updatedAt?: number;
  updatedBy?: string;
  hasBearerToken?: boolean;
  hasClientSecret?: boolean;
};
export type McpToolRow = { name: string; serverId: string; description?: string; readOnly?: boolean };
type McpDraft = {
  id: string;
  name: string;
  url: string;
  auth: McpAuthMode;
  clientId: string;
  clientSecret: string;
  bearerToken: string;
  oauthIssuer: string;
  oauthScopes: string;
  readOnly: boolean;
  enabled: boolean;
};
const MCP_ID = /^[a-z][a-z0-9-]{1,39}$/;
const emptyMcpDraft = (): McpDraft => ({
  id: "",
  name: "",
  url: "",
  auth: "oauth-user",
  clientId: "",
  clientSecret: "",
  bearerToken: "",
  oauthIssuer: "",
  oauthScopes: "",
  readOnly: false,
  enabled: true,
});
export class McpServersState {
  list: McpServerRow[] = [];
  tools: McpToolRow[] = [];
  available = true;
  editor = false;
  editing = "";
  draft: McpDraft = emptyMcpDraft();
  revision = 0;
  saving = false;
  message = "";
  tone = "";
  request = 0;
  render = () => {};
  change<K extends keyof McpDraft>(field: K, value: McpDraft[K]) {
    this.draft = { ...this.draft, [field]: value };
    this.revision++;
    this.render();
  }
  toolsFor(id: string): McpToolRow[] {
    return this.tools.filter((t) => t.serverId === id);
  }
  reset() {
    this.editor = false;
    this.editing = "";
    this.draft = emptyMcpDraft();
    this.revision++;
    this.render();
  }
  edit(server?: McpServerRow) {
    this.editing = server?.id || "";
    this.draft = server
      ? {
          ...emptyMcpDraft(),
          id: server.id,
          name: server.name,
          url: server.url,
          auth: server.auth,
          clientId: server.clientId || "",
          oauthScopes: (server.oauthScopes || []).join(" "),
          readOnly: server.readOnly,
          enabled: server.enabled,
        }
      : emptyMcpDraft();
    this.editor = true;
    this.revision++;
    this.render();
  }
  setStatus(message: string, tone: string) {
    this.message = message;
    this.tone = tone;
    this.render();
  }
  private failure(result: { status?: number; data?: any }, fallback: string): string {
    if (result.status === 403) return "Only an org admin can manage MCP servers.";
    return result.data?.message || fallback;
  }
  async load() {
    const request = ++this.request;
    const result = await context.api("GET", "/api/mcp-servers");
    if (request !== this.request) return;
    if (result.status === 404) {
      this.available = false;
      return this.render();
    }
    this.available = true;
    if (!result.ok) return this.setStatus(this.failure(result, "Failed to load MCP servers."), "err");
    this.list = result.data?.servers || [];
    this.tools = result.data?.tools || [];
    this.render();
  }
  body(): Record<string, unknown> {
    const d = this.draft;
    const body: Record<string, unknown> = {
      name: d.name.trim() || d.id.trim(),
      url: d.url.trim(),
      auth: d.auth,
      readOnly: d.readOnly,
      enabled: d.enabled,
    };
    if (d.auth === "oauth-user") {
      if (d.clientId.trim()) body.clientId = d.clientId.trim();
      if (d.oauthIssuer.trim()) body.oauthIssuer = d.oauthIssuer.trim();
      if (d.oauthScopes.trim()) body.oauthScopes = d.oauthScopes.trim();
    }
    if (d.auth === "bearer" && d.bearerToken) body.bearerToken = d.bearerToken;
    if (d.auth === "client-credentials") {
      body.clientId = d.clientId.trim();
      if (d.clientSecret) body.clientSecret = d.clientSecret;
    }
    return body;
  }
  validate(): string {
    const d = this.draft;
    const existing = this.list.find((s) => s.id === this.editing);
    if (!MCP_ID.test(d.id.trim()))
      return "ID must be 2-40 characters: lowercase letters, digits, hyphens, starting with a letter.";
    let url: URL;
    try {
      url = new URL(d.url.trim());
    } catch {
      return "Enter the server URL, e.g. https://mcp.example.com/mcp.";
    }
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      return "The server URL must use HTTPS.";
    if (d.auth === "bearer" && !d.bearerToken && !(existing?.auth === "bearer" && existing.hasBearerToken))
      return "Bearer authentication needs a token.";
    if (d.auth === "client-credentials") {
      if (!d.clientId.trim()) return "Client credentials need a client ID.";
      if (!d.clientSecret && !(existing?.auth === "client-credentials" && existing.hasClientSecret))
        return "Client credentials need a client secret.";
    }
    return "";
  }
  async save() {
    if (this.saving) return;
    const problem = this.validate();
    if (problem) return this.setStatus(problem, "err");
    const id = this.draft.id.trim(),
      revision = this.revision,
      body = this.body();
    this.saving = true;
    this.setStatus(
      this.draft.auth === "oauth-user" && !this.draft.clientId.trim()
        ? "Registering QM with the server..."
        : "Saving...",
      "saving",
    );
    try {
      const result = await context.api("PUT", "/api/mcp-servers/" + encodeURIComponent(id), body);
      if (!result.ok) return this.setStatus(this.failure(result, "Save failed."), "err");
      if (revision === this.revision) this.reset();
      await this.load();
      const tools = Array.isArray(result.data?.tools) ? result.data.tools.length : undefined;
      const note = revision + 1 === this.revision ? "" : " Your newer edits are not saved.";
      this.setStatus(
        (tools === undefined ? "Saved." : `Saved. ${tools} tool${tools === 1 ? "" : "s"} found.`) + note,
        "ok",
      );
    } catch {
      this.setStatus("Save failed. Please try again.", "err");
    } finally {
      this.saving = false;
      this.render();
    }
  }
  async setEnabled(server: McpServerRow, enabled: boolean) {
    const result = await context.api("PUT", "/api/mcp-servers/" + encodeURIComponent(server.id), {
      name: server.name,
      url: server.url,
      auth: server.auth,
      readOnly: server.readOnly,
      enabled,
      validate: false,
    });
    if (!result.ok) return this.setStatus(this.failure(result, "Update failed."), "err");
    await this.load();
    this.setStatus(enabled ? `${server.name} enabled.` : `${server.name} disabled.`, "ok");
  }
  async remove(server: McpServerRow) {
    if (
      !confirm(
        "Delete the MCP server " +
          server.name +
          "? Its tools disappear for everyone. People's connected accounts stay in their keychain until they remove them.",
      )
    )
      return;
    const revision = this.revision;
    const result = await context.api("DELETE", "/api/mcp-servers/" + encodeURIComponent(server.id));
    if (!result.ok) return this.setStatus(this.failure(result, "Delete failed."), "err");
    if (revision === this.revision && this.editing === server.id) this.reset();
    await this.load();
    this.setStatus("Deleted", "ok");
  }
}
export const mcpServers = new McpServersState();
class SlackInstallationState extends Status {
  data: Record<string, any> = {};
  editor = false;
  guide = false;
  botToken = "";
  appToken = "";
  revision = 0;
  busy = "";
  linkStarted = false;
  async load() {
    const request = ++this.request;
    const result = await context.api("GET", "/api/slack-installation");
    if (request !== this.request) return;
    if (!result.ok) return this.setStatus(result.data?.message || "Failed to load Slack status.", "err");
    this.data = result.data;
    const params = new URLSearchParams(location.search),
      step = params.get("slack");
    if ((!this.data.installAvailable && !this.data.configured) || params.get("setup") === "slack") this.guide = true;
    this.render();
    if (params.get("setup") === "slack")
      document.getElementById("card-slack-installation")?.scrollIntoView({ block: "start" });
    if (!this.linkStarted && this.data.installAvailable && ["setup", "install"].includes(step || "")) {
      this.linkStarted = true;
      if (this.data.configured && !(this.data.source === "service" && this.data.setup?.connected === false))
        this.setStatus("Slack is already configured. Return to your conversation.", "ok");
      else await this.start(step!);
    }
    if (step === "connected" && this.data.configured && this.data.setup?.connected)
      this.setStatus("Connected. You can return to your QM conversation.", "ok");
    const failure = params.get("slack_error");
    if (failure && !this.data.configured)
      this.setStatus(SLACK_ERRORS[failure] ?? `Slack wasn't connected (${failure}). Try Add to Slack again.`, "err");
  }
  async run(busy: string, work: () => Promise<unknown>, failure?: string) {
    this.busy = busy;
    this.render();
    try {
      await work();
    } catch (error) {
      if (!failure) throw error;
      this.setStatus(failure, "err");
    } finally {
      this.busy = "";
      this.render();
    }
  }
  async start(step = "install") {
    if (this.busy) return;
    const failure = "Could not start Slack installation. Please try again.";
    await this.run(
      "start",
      async () => {
        const browser = new URL(location.href);
        browser.searchParams.set("slack", step);
        if (await openDesktopBrowser(browser.href)) return;
        const result = await context.api("POST", "/api/slack-installation/start", { step });
        if (!result.ok || !result.data.url) return this.setStatus(result.data?.message || failure, "err");
        const form = document.createElement("form");
        form.method = "POST";
        form.action = result.data.url;
        document.body.appendChild(form);
        form.submit();
      },
      failure,
    );
  }
  async save() {
    if (this.busy) return;
    const botToken = this.botToken.trim(),
      appToken = this.appToken.trim(),
      revision = this.revision;
    if (!botToken || !appToken) return this.setStatus("Both Slack tokens are required.", "err");
    this.message = "Validating with Slack…";
    this.tone = "saving";
    await this.run(
      "save",
      async () => {
        const result = await context.api("PUT", "/api/slack-installation", { botToken, appToken });
        if (!result.ok) return this.setStatus(result.data?.message || "Slack validation failed.", "err");
        if (revision === this.revision) {
          this.botToken = "";
          this.appToken = "";
          this.editor = false;
        }
        await this.load();
        this.setStatus("Tokens verified and saved. Allow a few seconds, then test a mention and DM in Slack.", "ok");
      },
      "Slack validation failed. Please try again.",
    );
  }
  async remove() {
    if (
      this.busy ||
      !confirm(
        "Disconnect this Slack app? QM will stop replying in Slack until you reconnect. The app will remain installed in your workspace.",
      )
    )
      return;
    await this.run("remove", async () => {
      const result = await context.api("DELETE", "/api/slack-installation");
      if (!result.ok) return this.setStatus(result.data?.message || "Remove failed.", "err");
      await this.load();
      this.setStatus("Slack disconnected.", "ok");
    });
  }
}
export const installation = new SlackInstallationState();
export const emoji = {
  open: false,
  query: "",
  catalog: {} as Record<string, string>,
  standard: [] as string[][],
  loaded: false,
  error: "",
  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const result = await context.api("GET", "/api/slack-emoji");
      if (result.ok) {
        this.catalog = result.data.emoji || {};
        this.standard = result.data.standard || [];
      } else
        this.error =
          result.status === 404
            ? "Slack isn't connected on this deployment, so no emoji can be listed. Set SLACK_BOT_TOKEN on the core service (or complete the Slack installation on this page); on deployments where the token lives with the Slack plugin, the catalog appears after the plugin next starts and publishes it."
            : "Couldn't load emoji from Slack" +
              (result.data?.message ? " (" + result.data.message + ")" : "") +
              ". Check the bot token and try again.";
    } catch {
      this.error = "Couldn't reach the server to load emoji. Reload and try again.";
    }
    states.get("ack-emoji")!.render();
  },
};
