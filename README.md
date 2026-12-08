 # pi-gondolin-mount

A basic extension for [pi](https://pi.dev) that allows mounting multiple drives into a sandboxed   [Gondolin](https://github.com/earendil-works/gondolin) micro-VM, using a familiar docker-compose-like syntax

## Why?

I found myself working on a project where I needed to copy a large number of files from a slow network drive. I didn't like any of the existing options for sandboxing an agent to do this for me, so I decided to extend the [Gondolin extension example](https://github.com/earendil-works/pi) from the pi repository to meet my needs

## Installation

**Requirements:**
- Node.js >= 23.6.0 (for `@earendil-works/gondolin`)
- QEMU (`sudo pacman -S qemu` on Arch, `sudo apt install qemu-utils qemu-system-x86` on Debian)

### Global install (recommended)

```sh
pi install npm:pi-gondolin-mount
```

Or install directly from git:

```sh
pi install git:https://github.com/abobco/pi-gondolin-mount.git
```

## Usage

Once installed globally, just run `pi` normally:

```sh
pi                                  # interactive session
pi -m "list files"                  # one-shot message
pi --model opus                     # pass pi options
```


By default the current working directory is mounted at `/workspace` inside the VM. File changes under `/workspace` write through to the host; other guest filesystem changes are isolated to the VM and lost when the session ends.

The guest path of the workspace is configurable — see [Workspace path](#workspace-path).

## Additional mounts

Create a `pi-gondolin-mount-config.yml` in your project directory to grant the VM access to directories outside the project. The file is searched for in the working directory and then each parent directory up to the filesystem root; the first one found wins. This lets a group of repositories under a common directory share the same config. It follows a docker-compose like syntax for mapping host directories to the VM. `<host-dir>:<guest-dir>:<privileges>`.

Example:
```yaml
mounts:
  - /home/user/data:/mnt/data        # read-write
  - /home/user/readonly:/mnt/ro:ro   # read-only
```

**Note: `pi-gondolin-mount-config.yml` is automatically masked from the VM**. This stops the sandboxed LLM from editing its own permissions

Instead of relying on the directory search, the `GONDOLIN_MOUNT_CONFIG` environment variable selects the local config file directly (relative paths resolve against the working directory). It wins over any `pi-gondolin-mount-config.yml` found in the directory search, so a wrapper script can pick a config with a single variable:

```sh
GONDOLIN_MOUNT_CONFIG=~/configs/xserver-toolchain.yml pi
```

A config selected this way is masked from the VM by basename as well.

## Default mounts

Mounts listed in `~/.pi/pi-gondolin-mount-config-default.yml` are merged into **every** session, regardless of the directory pi was started from. This is useful for directories the agent should always be able to read, e.g. pi skills:

```yaml
# ~/.pi/pi-gondolin-mount-config-default.yml
mounts:
  - /home/user/.pi/agent/skills:/home/user/.pi/agent/skills:ro
```

The file uses the same syntax as `pi-gondolin-mount-config.yml`. A local `pi-gondolin-mount-config.yml` (see [Additional mounts](#additional-mounts) for how it is located) can override a default mount by reusing its guest path; entries whose guest path overlaps the working directory are skipped (the workspace mount already covers them).

## Workspace path

By default the workspace is mounted at `/workspace` in the guest. To mount it elsewhere, set a `workspace` key in `pi-gondolin-mount-config.yml`, or the `GONDOLIN_GUEST_WORKSPACE` environment variable:

```yaml
# pi-gondolin-mount-config.yml
workspace: /workspace
```

```sh
GONDOLIN_GUEST_WORKSPACE=/workspace pi
```

Precedence: `GONDOLIN_GUEST_WORKSPACE` > `workspace` key in `pi-gondolin-mount-config.yml` > `/workspace`. The value must be an absolute guest path.

## VM resources

The VM defaults to 1G memory and 2 cpus, which is tight for large repositories (git status/log on a kernel-sized tree) and for toolchain builds. Two config keys change that:

```yaml
# pi-gondolin-mount-config.yml
memory: 4G   # qemu size syntax
cpus: 4      # positive integer
```

They apply to the session VM, to toolchain image builds, and to resumed toolchain images; the local config wins over the default config, and unset keys keep Gondolin's defaults.

## Git worktrees and submodules

When pi runs inside a linked git worktree (or a repository with submodules), the workspace's `.git` is a file pointing at the main repository's git directory — which lives outside the workspace and would be invisible in the VM, breaking `git commit` and friends. The extension detects this and automatically mounts the main repository's git directory into the guest at its host-identical path (read-write: commits write objects and refs there), so git commands work unchanged.

The mount shows up in the agent's system prompt like any additional mount. Set `worktree_git_mount: false` in the config to disable it, e.g. when you prefer to configure an explicit, narrower mount yourself.

Note: this gives the VM read-write access to the whole main repository git directory (all branches' objects and refs), not just the worktree's — inherent to committing from a worktree.

## Custom images

By default the sandbox boots Gondolin's stock guest image. To give the agent extra language runtimes or tools (Rust, Go, extra system packages, …), build a custom image with `gondolin build` and point the extension at it. See [`custom-images.md`](custom-images.md) for the full build reference. For a lighter alternative that reuses the stock base image and a simple package list, see [Toolchain packages](#toolchain-packages) below.

**Build requirements** (host): `lz4`, `cpio`, `e2fsprogs`. On Debian/Ubuntu: `sudo apt install lz4 cpio e2fsprogs`.

This repo ships [`rust-image-config.json`](rust-image-config.json) as a worked example — an `x86_64` Alpine image with `rustc`, `cargo`, and the common C/build deps (`gcc`, `musl-dev`, `git`, `openssl-dev`, `pkgconf`). Build and verify it:

```sh
npm install --ignore-scripts
npx gondolin build --config rust-image-config.json --output ./rust-assets
npx gondolin build --verify ./rust-assets

# sanity-check the toolchain inside the image
GONDOLIN_GUEST_DIR=./rust-assets npx gondolin exec -- sh -lc "rustc --version && cargo --version"
```

> Set `arch` in the config to match your host (`x86_64` or `aarch64`). Build outputs (`./*-assets/`) are gitignored.

**Rolling your own:** copy `rust-image-config.json`, keep the default `rootfsPackages` (the sandbox helpers and the extension's `bash` probe depend on `bash`/`openssh`/etc.), and add your packages. Search [pkgs.alpinelinux.org](https://pkgs.alpinelinux.org/packages) for package names.

### Using a custom image

Point the extension at the built asset directory. Two ways, config wins over the env var:

```yaml
# pi-gondolin-mount-config.yml — relative paths resolve against the config file's directory
image: ./rust-assets
```

```sh
# or, at launch time
GONDOLIN_GUEST_DIR=./rust-assets pi
```

Run `/gondolin` in a session to confirm which image is active. If the path isn't a valid build output (no `manifest.json`), the extension warns and falls back to the default image.

## Toolchain packages

The lighter alternative to a custom image: list apk packages in the config and the extension builds a persistent image once, then boots every session from it on a fresh copy-on-write overlay — packages survive across sessions, per-session filesystem changes do not.

```yaml
# pi-gondolin-mount-config.yml
packages:
  - git
  - gcc
  - meson
  - ninja
  - rust
  - cargo
image_size: 20G   # optional, sparse rootfs size (default 20G)
image_base: ""    # optional, image selector or asset directory to build on
                 # (default: Gondolin's stock image; GONDOLIN_BASE_IMAGE env
                 # var when no config sets it)
```

How it works:

- On the first start with a new package set, the extension boots a build VM, installs the packages, and checkpoints the result to `~/.cache/gondolin/prep/pi-image-<id>.qcow2` (`<id>` is a hash of the size and sorted package list, so identical configs share one image). This takes a few minutes and is announced in the status line.
- Every later start (including in other projects with the same package set) resumes that image instantly on a fresh overlay.
- Changing the package list builds the new image on the next start; reverting falls back to the previously built image.
- `packages` is ignored with a warning when `image` is set (they are mutually exclusive).
- Images are garbage-collected at session start once no config file references them anymore (their config changed its package list, moved away, or was deleted).
- `image_base` changes what the toolchain image is built on: an image-store selector (e.g. `alpine-base:latest`) or a `gondolin build` asset directory (relative paths resolve against the config file's directory). Precedence: `image_base` in the local config, then in the default config, then the `GONDOLIN_BASE_IMAGE` env var, then Gondolin's stock image. The base is part of the image hash, so different bases build different images.

Packages from `~/.pi/pi-gondolin-mount-config-default.yml` are merged into every project's list.

## Sandboxed CLAUDE.md

See [`sandbox-claude-template.md`](sandbox-claude-template.md) for a template system prompt written from the VM's perspective (`/workspace`, Alpine Linux, ephemeral filesystem).

### Local development

```sh
git clone https://github.com/abobco/pi-gondolin-mount.git
cd pi-gondolin-mount
npm install --ignore-scripts
```

Then load it with the `-e` flag:

```sh
pi -e /path/to/pi-gondolin-mount
```

## Credit

This extension is derived from the [Gondolin extension example](https://github.com/earendil-works/pi) in the official pi repository (`packages/coding-agent/examples/extensions/gondolin`). It differs from that extension in that it allows additional directory mounts to be configured via the `pi-gondolin-mount-config.yml` file.

## Architecture

```
pi-gondolin-mount/
├── index.ts                    # pi extension entry point
├── package.json
├── pi-gondolin-mount-config.yml                  # additional mount + image config (masked from VM)
├── rust-image-config.json      # example custom image build config (Rust toolchain)
└── sandbox-claude-template.md  # reference for sandboxed CLAUDE.md
```

The extension intercepts all of pi's built-in tools and routes them through a Gondolin micro-VM:

| Tool | How it's routed |
|------|----------------|
| Read, Write, Edit | VM filesystem operations with path translation |
| Bash | `vm.exec()` with CWD translated to `/workspace` |
| Ls, Find, Grep | VM filesystem traversal with glob/pattern matching |

VM lifecycle is managed automatically: created lazily on first `session_start`, reused across all tool calls, and destroyed on `session_shutdown`.
