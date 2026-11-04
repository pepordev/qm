import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createServer } from "vite";

test("a bot's handling keeps the chosen mode when the settings panel is drawn into a fresh pane", async () => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    customElements: dom.window.customElements,
    fetch: async () => Response.json({ policy: { orders: "", bots: {}, ambientEnabled: null, updatedAt: 0 } }),
  };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Reflect.set(globalThis, key, value);
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { render } = await vite.ssrLoadModule("lit");
    const { ambientPolicySection, loadAmbientPolicy } = await vite.ssrLoadModule("/src/ambient-policy.ts");
    const app = dom.window.document.getElementById("app")!;
    const scope = "group:web-project-p1";
    const draw = () => {
      const host = dom.window.document.createElement("div");
      render(ambientPolicySection(scope), host);
      app.replaceChildren(host);
    };
    await loadAmbientPolicy(scope, draw);
    const name = app.querySelector<HTMLInputElement>('input[aria-label="Bot name"]')!;
    name.value = "adp-upgrade-ci";
    name.dispatchEvent(new dom.window.Event("input"));
    app.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    const mode = () => app.querySelector<HTMLSelectElement>('select[aria-label="Handling for adp-upgrade-ci"]')!;
    mode().value = "user";
    mode().dispatchEvent(new dom.window.Event("change"));
    await Promise.resolve();
    assert.equal(mode().value, "user");
    assert.equal(mode().selectedOptions[0]?.textContent?.trim(), "Treat like a person");
  } finally {
    await vite.close();
    for (const [key, value] of Object.entries(previous)) Reflect.set(globalThis, key, value);
  }
});
