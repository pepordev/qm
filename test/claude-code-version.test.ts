import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const flyVersion = () => {
  const match = read("fly/Dockerfile").match(/@anthropic-ai\/claude-code@(\d+\.\d+\.\d+)/);
  assert.ok(match, "fly/Dockerfile pins @anthropic-ai/claude-code");
  return match[1]!;
};

const escape = (version: string) => version.replaceAll(".", "\\.");

test("every sandbox image pins the same Claude Code version", () => {
  const version = flyVersion();
  assert.match(read("deploy/e2b/e2b.Dockerfile"), new RegExp(`@anthropic-ai/claude-code@${escape(version)}(?![\\d.])`));
  assert.match(
    read("superserve/templates/qm-agent.ts"),
    new RegExp(`const CLAUDE_CODE_VERSION = "${escape(version)}";`),
  );
});

test("core reports the shipped Claude Code version on subscription credentials", () => {
  const version = flyVersion();
  const dockerfile = read("deploy/core/Dockerfile");
  assert.match(dockerfile, new RegExp(`ARG CLAUDE_CODE_VERSION=${escape(version)}\\b`));
  const patchLines = dockerfile.split("\n").filter((line) => line.includes("claudeCodeVersion"));
  assert.ok(patchLines.length >= 2, "core rewrites pi-ai's claudeCodeVersion and verifies the result");
  assert.ok(
    patchLines.some((line) => line.includes("${CLAUDE_CODE_VERSION}")),
    "the rewrite takes the version from the CLAUDE_CODE_VERSION build arg",
  );
});
