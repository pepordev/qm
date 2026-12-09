import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the sandbox base permits Claude Code's required install script", () => {
  const dockerfile = readFileSync(new URL("../fly/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /npm install -g --allow-scripts=@anthropic-ai\/claude-code/);
});

test("every artifact the sandbox base downloads is checksum-pinned", () => {
  const dockerfile = readFileSync(new URL("../fly/Dockerfile", import.meta.url), "utf8");
  const downloads = [...dockerfile.matchAll(/curl -fsSL "[^"]+" -o (\S+)/g)].map((m) => m[1]!);
  assert.ok(downloads.length >= 4);
  for (const file of downloads) {
    assert.ok(dockerfile.includes(`sha256sum -c -`) && dockerfile.includes(`  ${file}" | sha256sum -c -`), file);
  }
});

test("tool managers keep installs under the persistent home", () => {
  const dockerfile = readFileSync(new URL("../fly/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /install \/tmp\/mise\/bin\/mise \/usr\/local\/bin\/mise/);
  assert.match(dockerfile, /install \/tmp\/asdf \/usr\/local\/bin\/asdf/);
  assert.match(dockerfile, /ENV MISE_DATA_DIR=\/root\//);
  assert.match(dockerfile, /ENV ASDF_DATA_DIR=\/root\//);
  assert.match(dockerfile, /ENV NPM_CONFIG_PREFIX=\/root\//);
  assert.match(
    dockerfile,
    /ENV PATH="\/root\/\.local\/share\/mise\/shims:\/root\/\.asdf\/shims:\/root\/\.npm-global\/bin:/,
  );
});

test("the Keeper CLI is pinned and only reads its config from the attached credential", () => {
  const dockerfile = readFileSync(new URL("../fly/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /keeper-secrets-manager-cli-linux-\$\{TARGETARCH\}-\$\{KSM_VERSION\}\.tar\.gz/);
  assert.match(dockerfile, /COPY fly\/tools\/ksm \/usr\/local\/bin\/ksm/);
  const wrapper = readFileSync(new URL("../fly/tools/ksm", import.meta.url), "utf8");
  assert.match(wrapper, /KSM_CONFIG="\$KEEPER_CREDENTIALS"/);
  assert.match(wrapper, /exec \/opt\/ksm\/ksm "\$@"/);
});
