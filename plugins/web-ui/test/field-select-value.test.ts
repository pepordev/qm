import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createServer } from "vite";

test("a select keeps the chosen value when its panel is drawn into a fresh pane", async () => {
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
    const scope = "channel:slack-T1-C1";
    const draw = () => {
      const host = dom.window.document.createElement("div");
      render(ambientPolicySection(scope), host);
      app.replaceChildren(host);
    };
    await loadAmbientPolicy(scope, draw);
    const select = () => app.querySelector<HTMLSelectElement>("#ambient-enabled")!;
    assert.equal(select().value, "default");
    select().value = "off";
    select().dispatchEvent(new dom.window.Event("change"));
    await Promise.resolve();
    assert.equal(select().value, "off");
    assert.equal(select().selectedOptions[0]?.textContent?.trim(), "Off");
  } finally {
    await vite.close();
    for (const [key, value] of Object.entries(previous)) Reflect.set(globalThis, key, value);
  }
});
