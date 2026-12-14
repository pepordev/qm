import type { nothing, TemplateResult } from "lit";
import type { icon } from "./icons";
import type { PersonaDetail, PersonaView } from "./bot-types";

declare global {
  interface ImportMeta {
    glob<M>(pattern: string, options: { eager: true }): Record<string, M>;
  }
}

export interface BotSectionKit {
  section(title: string, actions: TemplateResult | typeof nothing, body: TemplateResult, hint?: string): TemplateResult;
  empty(text: string): TemplateResult;
  rowAction(label: string, glyph: Parameters<typeof icon>[0], run: () => void): TemplateResult;
  askPersona(persona: PersonaView, prompt: string): Promise<void>;
}

export type BotSection = (persona: PersonaDetail, kit: BotSectionKit) => TemplateResult;

export interface WebUiExtension {
  botSections?: BotSection[];
}

const modules = import.meta.glob<WebUiExtension>("./ext/*/index.ts", { eager: true });

export const botSections: readonly BotSection[] = Object.values(modules).flatMap((m) => m.botSections ?? []);
