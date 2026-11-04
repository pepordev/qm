---
name: install-tools
description: When someone asks for a CLI, runtime or language version the agent computer does not have (glab, kubectl, terraform, helm, node 20, python 3.12, a JS CLI, …), find it with mise, asdf or npm and install it under $HOME so it persists on this computer, instead of curl-piping installers or using apt.
---

# Installing tools on the agent computer

The image ships `mise`, `asdf` and `npm`, with their data under `$HOME`:

| Manager | Installs to            | On PATH via                 |
| ------- | ---------------------- | --------------------------- |
| mise    | `~/.local/share/mise`  | `~/.local/share/mise/shims` |
| asdf    | `~/.asdf`              | `~/.asdf/shims`             |
| npm     | `~/.npm-global` (`-g`) | `~/.npm-global/bin`         |

Everything under `$HOME` survives turns and pod replacement for this scope (person, room or
project). It is not shared with other scopes, and scratch computers keep nothing. System
paths (`apt-get`, `/usr/local`) reset to the image, so never install there.

## 1. Check first

```bash
command -v <tool> && <tool> --version
command -v mise asdf npm
```

If the tool is already there, use it. If `mise`, `asdf` or `npm` is missing, this computer
uses a different image: say so and fall back to the cloud-cli guidance rather than guessing.

## 2. Pick the source, in this order

1. **mise registry** — the default for CLIs and runtimes. Its registry maps short names to
   verified backends (aqua, GitHub releases with checksums, core runtimes):

   ```bash
   mise registry <tool>
   mise search <partial-name>
   mise ls-remote <tool>
   mise use -g -y <tool>@<version>
   <tool> --version
   ```

   `mise use -g` records the version in `~/.config/mise/config.toml`, so it is restored on
   the next turn. Prefer an explicit version over `latest` when the user cares about one.
   mise hides releases newer than its minimum release age; do not override that.

2. **npm** — for tools published as npm packages (JavaScript/TypeScript CLIs):

   ```bash
   npm view <package> name version repository.url maintainers
   npm install -g --ignore-scripts <package>@<version>
   ```

   Confirm the package is the official one (the repository URL matches the project the user
   means) before installing. Drop `--ignore-scripts` only if the tool fails without its
   install script and the package is the official one.

3. **asdf plugins** — only when mise has no entry. asdf plugins are third-party shell
   scripts from Git repositories, so check who maintains the plugin before adding it:

   ```bash
   asdf plugin list all | grep -i <tool>
   asdf plugin add <tool>
   asdf list all <tool>
   asdf install <tool> <version>
   asdf set -u <tool> <version>
   ```

   `asdf set -u` writes `~/.tool-versions` so the version is the default everywhere.

For Python packages that ship a CLI, `mise use -g -y pipx:<package>@<version>` keeps them
isolated and persistent.

## 3. Boundaries

- Never pipe a downloaded script into a shell (`curl … | sh`) and never use `sudo` or
  `apt-get`; if none of the three managers has the tool, tell the user and offer the
  closest alternative instead of hand-installing a binary.
- Ask before installing from an unofficial publisher, a fork, or a plugin repository you
  cannot tie to the tool's maintainers.
- Pin versions when reproducibility matters, and do not upgrade an installed tool unless
  asked.
- Tell the user what you installed, which manager and version, and that it persists only
  for this scope. If the whole organization will need the tool, suggest asking the operator
  to add it to the sandbox image.
