import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { extensionModulesSetting } from "../config.ts";

let loaded: Promise<void> | undefined;

export function loadExtensions(setting: string | undefined = extensionModulesSetting()): Promise<void> {
  return (loaded ??= importExtensions(setting));
}

async function importExtensions(setting: string | undefined): Promise<void> {
  const raw = setting?.trim();
  if (raw === "none") return;
  const modules = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => pathToFileURL(isAbsolute(s) ? s : resolve(process.cwd(), s)))
    : [new URL("../ext/index.ts", import.meta.url)].filter((url) => existsSync(url));
  for (const url of modules) await import(url.href);
}
