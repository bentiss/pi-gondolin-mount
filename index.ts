/**
 * pi-gondolin-mount — Sandbox pi coding agents inside a Gondolin micro-VM
 * with configurable additional directory mounts.
 *
 * The host working directory is mounted at /workspace in the guest via a
 * ShadowProvider that masks pi-gondolin-mount-config.yml from the VM. File changes under
 * /workspace write through to the host; other guest filesystem changes are
 * isolated to the VM.
 *
 * Usage (preferred — install globally):
 *   pi install npm:pi-gondolin-mount
 *   pi install git:https://github.com/abobco/pi-gondolin-mount.git
 *
 * Usage (development — load from local path):
 *   pi -e /path/to/pi-gondolin-mount
 *
 * Requirements:
 *   - Node.js >= 23.6.0 for @earendil-works/gondolin
 *   - QEMU installed
 */

import fs from "node:fs/promises";
import os from "node:os";

import path from "node:path";
import { parse as parseYaml } from "yaml";
import { ReadonlyProvider, RealFSProvider, ShadowProvider, createShadowPathPredicate, VirtualProvider, VM } from "@earendil-works/gondolin";
import {
	acquireToolchainImage,
	buildToolchainImage,
	pruneToolchainImages,
	type ToolchainBuildOptions,
	resumeToolchainImage,
	toolchainId,
	type ToolchainSpec,
} from "./image-prep.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type BashOperations,
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	DEFAULT_MAX_BYTES,
	type EditOperations,
	type FindOperations,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	type LsOperations,
	type ReadOperations,
	truncateHead,
	truncateLine,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";

// Guest path the workspace is mounted at; resolved from the
// GONDOLIN_GUEST_WORKSPACE env var, the "workspace" config key, or
// "/workspace" (default).
let guestWorkspace = "/workspace";
const DEFAULT_GREP_LIMIT = 100;

const MOUNTS_CONFIG_FILENAME = "pi-gondolin-mount-config.yml";

// Files masked from the VM filesystem (read from host before VM creation)
const MASKED_GUEST_FILES = [
	`/${MOUNTS_CONFIG_FILENAME}`,
	// A config selected via GONDOLIN_MOUNT_CONFIG may have any name; mask it
	// by basename too so its contents (paths, package lists) stay hidden from
	// the guest when it lives inside the workspace.
	...(process.env.GONDOLIN_MOUNT_CONFIG?.trim()
		? [`/${path.basename(process.env.GONDOLIN_MOUNT_CONFIG.trim())}`]
		: []),
];

// Additional mounts configured via pi-gondolin-mount-config.yml (read from host before VM creation, masked from guest)
interface MountEntry {
	guestPath: string; // absolute guest path, e.g. "/mnt/data"
	hostPath: string; // absolute host path, e.g. "/home/user/data"
	mode: "ro" | "rw"; // read-only or read-write (default: "rw")
}

let additionalMounts: MountEntry[] = [];

// Custom Gondolin image directory in use (from config `image` or GONDOLIN_GUEST_DIR); undefined = default image
let activeImagePath: string | undefined;

// Toolchain image in use this session (from config `packages`); undefined = none
let activeToolchain: { id: string; spec: ToolchainSpec } | undefined;

// Default mounts merged into every session, from ~/.pi/pi-gondolin-mount-config-default.yml.
// Local pi-gondolin-mount-config.yml entries take precedence over defaults
// with the same guest path.
const DEFAULT_MOUNTS_FILE = ".pi/pi-gondolin-mount-config-default.yml";

interface ParsedMountsConfig {
	mounts: MountEntry[];
	image?: string;
	packages: string[];
	imageSize?: string;
	imageBase?: string;
	worktreeGitMount?: boolean;
	vmMemory?: string;
	vmCpus?: number;
	errors: string[];
}

async function parseMountsFile(
	filePath: string,
	options: { allowOverlap: boolean },
): Promise<ParsedMountsConfig> {
	const errors: string[] = [];
	const mounts: MountEntry[] = [];
	let image: string | undefined;
	const packages: string[] = [];
	let imageSize: string | undefined;
	let imageBase: string | undefined;
	let worktreeGitMount: boolean | undefined;
	let vmMemory: string | undefined;
	let vmCpus: number | undefined;

	// Resolve the guest workspace path before parsing mounts — the overlap
	// checks below and the VM workspace mount depend on it.
	// Precedence: env var > config "workspace" key > /workspace.
	const envWorkspace = process.env.GONDOLIN_GUEST_WORKSPACE?.trim();
	if (envWorkspace !== undefined && (envWorkspace === "" || !path.posix.isAbsolute(envWorkspace) || envWorkspace === "/")) {
		errors.push(`GONDOLIN_GUEST_WORKSPACE: must be an absolute guest path (e.g. "/workspace")`);
	} else if (envWorkspace) {
		guestWorkspace = toPosix(envWorkspace);
	}

	try {
		const raw = await fs.readFile(filePath, "utf8");
		let parsed: unknown;
		try {
			parsed = parseYaml(raw);
		} catch {
			errors.push(`${filePath}: invalid YAML`);
			return { mounts, errors, packages };
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			errors.push(`${filePath}: config must be a YAML object`);
			return { mounts, errors, packages };
		}
		const obj = parsed as Record<string, unknown>;
		const rawImage = obj.image;
		if (rawImage !== undefined && rawImage !== null) {
			if (typeof rawImage !== "string" || rawImage.trim() === "") {
				errors.push(`${filePath}: "image" must be a non-empty string (path to a gondolin build output directory)`);
			} else {
				image = path.isAbsolute(rawImage) ? rawImage : path.resolve(path.dirname(filePath), rawImage);
			}
		}
		const rawWorkspace = obj.workspace;
		if (rawWorkspace !== undefined && rawWorkspace !== null) {
			if (
				typeof rawWorkspace !== "string" ||
				rawWorkspace.trim() === "" ||
				!path.posix.isAbsolute(rawWorkspace.trim()) ||
				rawWorkspace.trim() === "/"
			) {
				errors.push(`${filePath}: "workspace" must be an absolute guest path (e.g. "/workspace")`);
			} else if (!envWorkspace) {
				guestWorkspace = toPosix(rawWorkspace.trim());
			}
		}
		const rawPackages = obj.packages;
		if (rawPackages !== undefined && rawPackages !== null) {
			if (!Array.isArray(rawPackages)) {
				errors.push(`${filePath}: "packages" must be a YAML array of apk package names`);
			} else {
				for (let i = 0; i < rawPackages.length; i++) {
					const pkg = rawPackages[i];
					if (typeof pkg !== "string" || pkg.trim() === "") {
						errors.push(`${filePath}: packages[${i}]: must be a non-empty apk package name`);
					} else {
						packages.push(pkg.trim());
				}
				}
			}
		}
		const rawImageSize = obj.image_size;
		if (rawImageSize !== undefined && rawImageSize !== null) {
			if (typeof rawImageSize !== "string" || rawImageSize.trim() === "") {
				errors.push(`${filePath}: "image_size" must be a non-empty size string (e.g. "20G")`);
			} else {
				imageSize = rawImageSize.trim();
			}
		}
		const rawImageBase = obj.image_base;
		if (rawImageBase !== undefined && rawImageBase !== null) {
			if (typeof rawImageBase !== "string" || rawImageBase.trim() === "") {
				errors.push(`${filePath}: "image_base" must be a non-empty image selector or asset directory path`);
			} else {
				const value = rawImageBase.trim();
				// Absolute paths and image-store selectors pass through; relative
				// paths resolve against the config file's directory.
				imageBase = path.isAbsolute(value) || !value.includes("/") ? value : path.resolve(path.dirname(filePath), value);
			}
		}
		const rawMemory = obj.memory;
		if (rawMemory !== undefined && rawMemory !== null) {
			if (typeof rawMemory !== "string" || rawMemory.trim() === "") {
				errors.push(`${filePath}: "memory" must be a non-empty size string in qemu syntax (e.g. "4G")`);
			} else {
				vmMemory = rawMemory.trim();
			}
		}
		const rawCpus = obj.cpus;
		if (rawCpus !== undefined && rawCpus !== null) {
			if (typeof rawCpus !== "number" || !Number.isInteger(rawCpus) || rawCpus < 1) {
				errors.push(`${filePath}: "cpus" must be a positive integer`);
			} else {
				vmCpus = rawCpus;
			}
		}
		const rawWorktreeGitMount = obj.worktree_git_mount;
		if (rawWorktreeGitMount !== undefined && rawWorktreeGitMount !== null) {
			if (typeof rawWorktreeGitMount !== "boolean") {
				errors.push(`${filePath}: "worktree_git_mount" must be a boolean`);
			} else {
				worktreeGitMount = rawWorktreeGitMount;
			}
		}
		const rawMounts = obj.mounts;
		if (rawMounts !== undefined && !Array.isArray(rawMounts)) {
			errors.push(`${filePath}: "mounts" must be a YAML array`);
			return { mounts, errors, packages };
		}
		const seenGuests = new Set<string>();
		for (let i = 0; i < (rawMounts ?? []).length; i++) {
			const entry = (rawMounts as unknown[])[i];
			if (typeof entry !== "string") {
				errors.push(`${filePath}: mounts[${i}]: entry must be a string (e.g. "/host/path:/guest/path")`);
				continue;
			}
			// Parse docker-compose-like syntax: host:guest or host:guest:mode
			const parts = entry.split(":");
			if (parts.length < 2 || parts.length > 3) {
				errors.push(
					`${filePath}: mounts[${i}]: "${entry}" — expected format: host_path:guest_path or host_path:guest_path:ro`,
				);
				continue;
			}
			const [hostPath, guestPath, modePart] = parts;
			let mode: "ro" | "rw" = "rw";
			if (modePart !== undefined) {
				if (modePart !== "ro" && modePart !== "rw") {
					errors.push(
						`${filePath}: mounts[${i}]: "${entry}" — mode must be "ro" or "rw", got "${modePart}"`,
					);
					continue;
				}
				mode = modePart;
			}
			if (!path.posix.isAbsolute(guestPath)) {
				errors.push(
					`${filePath}: mounts[${i}]: "${entry}" — guest path must be absolute (e.g. "/mnt/data")`,
				);
				continue;
			}
			if (!path.isAbsolute(hostPath)) {
				errors.push(
					`${filePath}: mounts[${i}]: "${entry}" — host path must be absolute (e.g. "/home/user/data")`,
				);
				continue;
			}
			const overlapsWorkspace = guestPath === guestWorkspace || guestPath.startsWith(guestWorkspace + "/");
			if (overlapsWorkspace && !options.allowOverlap) {
				errors.push(
					`${filePath}: mounts[${i}]: "${entry}" — guest path cannot overlap with ${guestWorkspace}`,
				);
				continue;
			}
			if (overlapsWorkspace) {
				// Default mount already covered by the workspace mount; skip silently.
				continue;
			}
			if (seenGuests.has(guestPath)) {
				errors.push(`${filePath}: mounts[${i}]: "${entry}" — duplicate guest path "${guestPath}"`);
				continue;
			}
			seenGuests.add(guestPath);
			try {
				await fs.access(hostPath);
			} catch {
				errors.push(`${filePath}: mounts[${i}]: "${entry}" — host path "${hostPath}" not accessible`);
			}
			mounts.push({ guestPath: toPosix(guestPath), hostPath, mode });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			errors.push(`${filePath}: ${(err as Error).message}`);
		}
	}
	return {
		mounts,
		errors,
		packages,
		...(image !== undefined ? { image } : {}),
		...(imageSize !== undefined ? { imageSize } : {}),
		...(imageBase !== undefined ? { imageBase } : {}),
		...(worktreeGitMount !== undefined ? { worktreeGitMount } : {}),
		...(vmMemory !== undefined ? { vmMemory } : {}),
		...(vmCpus !== undefined ? { vmCpus } : {}),
	};
}

// Search pi-gondolin-mount-config.yml upwards from the given directory, returning
// the first hit (closest to cwd wins). Returns undefined when there is none.
async function findMountsConfig(startDir: string): Promise<string | undefined> {
	let dir = path.resolve(startDir);
	for (;;) {
		const candidate = path.join(dir, MOUNTS_CONFIG_FILENAME);
		try {
			await fs.access(candidate);
			return candidate;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			// not present here, keep walking
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined; // reached filesystem root
		dir = parent;
	}
}

// Merge the parsed default and local configs into the toolchain spec, or
// undefined when neither config lists packages. Package lists are combined
// (defaults first, deduplicated); image_size and image_base come from the
// local config when set, then the GONDOLIN_BASE_IMAGE env var, then the
// Gondolin default image.
const ENV_IMAGE_BASE = process.env.GONDOLIN_BASE_IMAGE?.trim() || undefined;

function mergeToolchainSpec(
	defaults: ParsedMountsConfig,
	local: ParsedMountsConfig,
): ToolchainSpec | undefined {
	if (defaults.packages.length === 0 && local.packages.length === 0) return undefined;
	const packages = [...new Set([...defaults.packages, ...local.packages])];
	return {
		base: local.imageBase ?? defaults.imageBase ?? ENV_IMAGE_BASE ?? "",
		size: local.imageSize ?? defaults.imageSize ?? "20G",
		packages,
	};
}

// Auto-mount for linked git worktrees and submodules: the workspace's .git is
// a file pointing at the main repository's git directory ("gitdir: <path>",
// under <main>/.git/worktrees/<name> or <main>/.git/modules/<name>). Git
// commands in the guest follow that absolute pointer, so the main git dir is
// mounted at its host-identical guest path (read-write: commits write objects
// and refs there). Returns undefined when the workspace is a plain repository
// or has no .git.
async function detectWorktreeGitMount(localCwd: string): Promise<MountEntry | undefined> {
	const dotGitPath = path.join(localCwd, ".git");
	let content: string;
	try {
		const stat = await fs.lstat(dotGitPath);
		// Plain repository: .git is a directory inside the workspace mount.
		if (stat.isDirectory()) return undefined;
		content = await fs.readFile(dotGitPath, "utf8");
	} catch {
		return undefined;
	}
	// .git file written by git itself: "gitdir: <absolute or cwd-relative path>"
	const match = /^gitdir: (.+)$/.exec(content.trim());
	if (!match) return undefined;
	const gitdir = path.resolve(localCwd, match[1].trim());
	const marker = `${path.sep}.git${path.sep}`;
	const markerIndex = gitdir.lastIndexOf(marker);
	if (markerIndex === -1) return undefined;
	const mainGitDir = gitdir.slice(0, markerIndex + marker.length - 1);
	try {
		await fs.access(mainGitDir);
	} catch {
		return undefined;
	}
	return { guestPath: toPosix(mainGitDir), hostPath: mainGitDir, mode: "rw" };
}

async function loadMountsConfig(
	localCwd: string,
): Promise<{
	mounts: MountEntry[];
	image: string | undefined;
	toolchain: ToolchainSpec | undefined;
	configPath: string;
	worktreeGitMount: boolean;
	vmResources: ToolchainBuildOptions;
	errors: string[];
}> {
	const errors: string[] = [];
	// Defaults first; local config overrides defaults on guest-path collisions.
	const defaults = await parseMountsFile(path.join(os.homedir(), DEFAULT_MOUNTS_FILE), { allowOverlap: true });
	errors.push(...defaults.errors);
	let localConfigPath: string;
	// An explicit config file from the environment wins over the directory
	// search, so wrappers like pig can select a config with a single variable.
	const envConfig = process.env.GONDOLIN_MOUNT_CONFIG?.trim();
	if (envConfig) {
		localConfigPath = path.resolve(localCwd, envConfig);
	} else {
		try {
			localConfigPath = (await findMountsConfig(localCwd)) ?? path.join(localCwd, MOUNTS_CONFIG_FILENAME);
		} catch (err) {
			// e.g. a config file exists but is not readable — surface it instead of
			// silently using a config from further up the tree.
			errors.push(`${localCwd}: error searching for ${MOUNTS_CONFIG_FILENAME}: ${(err as Error).message}`);
			localConfigPath = path.join(localCwd, MOUNTS_CONFIG_FILENAME);
		}
	}
	const local = await parseMountsFile(localConfigPath, {
		allowOverlap: false,
	});
	errors.push(...local.errors);
	const byGuestPath = new Map<string, MountEntry>();
	for (const mount of defaults.mounts) byGuestPath.set(mount.guestPath, mount);
	for (const mount of local.mounts) byGuestPath.set(mount.guestPath, mount);
	const mounts = [...byGuestPath.values()];
	// Sort by longest guest path first so nested mounts match correctly
	mounts.sort((a, b) => b.guestPath.length - a.guestPath.length);
	return {
		mounts,
		image: local.image ?? defaults.image,
		toolchain: mergeToolchainSpec(defaults, local),
		configPath: localConfigPath,
		worktreeGitMount: local.worktreeGitMount ?? defaults.worktreeGitMount ?? true,
		vmResources: {
			...(local.vmMemory ?? defaults.vmMemory ? { memory: local.vmMemory ?? defaults.vmMemory } : {}),
			...(local.vmCpus ?? defaults.vmCpus ? { cpus: local.vmCpus ?? defaults.vmCpus } : {}),
		},
		errors,
	};
}

// Whether the config file at `ref` still resolves to toolchain image `id`.
// Used to garbage-collect images whose referencing configs changed or
// disappeared. Recomputes the spec the same way loadMountsConfig does:
// default config packages merged with the config at `ref`.
async function refIsLive(id: string, ref: string): Promise<boolean> {
	const defaults = await parseMountsFile(path.join(os.homedir(), DEFAULT_MOUNTS_FILE), { allowOverlap: true });
	const local = await parseMountsFile(ref, { allowOverlap: false });
	const spec = mergeToolchainSpec(defaults, local);
	return spec !== undefined && toolchainId(spec) === id;
}

type TextToolResult<TDetails> = {
	content: Array<{ type: "text"; text: string }>;
	details: TDetails | undefined;
};

function stripAtPrefix(value: string): string {
	return value.startsWith("@") ? value.slice(1) : value;
}

function toPosix(value: string): string {
	return value.split(path.sep).join(path.posix.sep);
}

function isInsideHostPath(root: string, value: string): boolean {
	const relativePath = path.relative(root, value);
	return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function hostPathToGuest(hostRoot: string, hostPath: string, guestRoot: string): string {
	const relativePath = path.relative(hostRoot, hostPath);
	if (!isInsideHostPath(hostRoot, hostPath)) return toPosix(hostPath);
	return relativePath ? path.posix.join(guestRoot, toPosix(relativePath)) : guestRoot;
}

function toGuestPath(localCwd: string, inputPath: string): string {
	const trimmed = stripAtPrefix(inputPath.trim());
	if (!trimmed) return guestWorkspace;
	if (path.isAbsolute(trimmed)) {
		if (isInsideHostPath(localCwd, trimmed)) return hostPathToGuest(localCwd, trimmed, guestWorkspace);
		// Check additional mounts (sorted longest-first for correct nested matching)
		for (const mount of additionalMounts) {
			if (isInsideHostPath(mount.hostPath, trimmed)) {
				return hostPathToGuest(mount.hostPath, trimmed, mount.guestPath);
			}
		}
		return path.posix.resolve("/", toPosix(trimmed));
	}
	return path.posix.resolve(guestWorkspace, toPosix(trimmed));
}

function createGondolinReadOps(vm: VM, localCwd: string): ReadOperations {
	return {
		readFile: async (filePath) => vm.fs.readFile(toGuestPath(localCwd, filePath)),
		access: async (filePath) => {
			await vm.fs.access(toGuestPath(localCwd, filePath));
		},
		detectImageMimeType: async (filePath) => {
			const ext = path.posix.extname(toGuestPath(localCwd, filePath)).toLowerCase();
			if (ext === ".png") return "image/png";
			if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
			if (ext === ".gif") return "image/gif";
			if (ext === ".webp") return "image/webp";
			return null;
		},
	};
}

function createGondolinWriteOps(vm: VM, localCwd: string): WriteOperations {
	return {
		writeFile: async (filePath, content) => {
			await vm.fs.writeFile(toGuestPath(localCwd, filePath), content, { encoding: "utf8" });
		},
		mkdir: async (dirPath) => {
			await vm.fs.mkdir(toGuestPath(localCwd, dirPath), { recursive: true });
		},
	};
}

function createGondolinEditOps(vm: VM, localCwd: string): EditOperations {
	const readOps = createGondolinReadOps(vm, localCwd);
	const writeOps = createGondolinWriteOps(vm, localCwd);
	return {
		readFile: readOps.readFile,
		writeFile: writeOps.writeFile,
		access: readOps.access,
	};
}

function createGondolinLsOps(vm: VM, localCwd: string): LsOperations {
	return {
		exists: async (filePath) => {
			try {
				await vm.fs.access(toGuestPath(localCwd, filePath));
				return true;
			} catch {
				return false;
			}
		},
		stat: async (filePath) => vm.fs.stat(toGuestPath(localCwd, filePath)),
		readdir: async (dirPath) => vm.fs.listDir(toGuestPath(localCwd, dirPath)),
	};
}

async function walkGuestFiles(
	vm: VM,
	root: string,
	visit: (guestPath: string, relativePath: string) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<boolean> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const stat = await vm.fs.stat(root, { signal });
	if (!stat.isDirectory()) return visit(root, path.posix.basename(root));

	const walkDirectory = async (dir: string, relativeDir: string): Promise<boolean> => {
		if (signal?.aborted) throw new Error("Operation aborted");
		const entries = await vm.fs.listDir(dir, { signal });
		for (const entry of entries) {
			if (entry === ".git" || entry === "node_modules") continue;
			const guestPath = path.posix.join(dir, entry);
			const relativePath = relativeDir ? path.posix.join(relativeDir, entry) : entry;
			let entryStat: Awaited<ReturnType<VM["fs"]["stat"]>>;
			try {
				entryStat = await vm.fs.stat(guestPath, { signal });
			} catch {
				continue;
			}
			if (entryStat.isDirectory()) {
				if (!(await walkDirectory(guestPath, relativePath))) return false;
			} else if (!(await visit(guestPath, relativePath))) {
				return false;
			}
		}
		return true;
	};

	return walkDirectory(root, "");
}

function matchesToolGlob(relativePath: string, pattern: string): boolean {
	const normalizedPattern = toPosix(pattern);
	if (normalizedPattern.includes("/")) {
		return (
			path.posix.matchesGlob(relativePath, normalizedPattern) ||
			path.posix.matchesGlob(relativePath, `**/${normalizedPattern}`)
		);
	}
	return path.posix.matchesGlob(path.posix.basename(relativePath), normalizedPattern);
}

function createGondolinFindOps(vm: VM, localCwd: string): FindOperations {
	return {
		exists: async (filePath) => {
			try {
				await vm.fs.access(toGuestPath(localCwd, filePath));
				return true;
			} catch {
				return false;
			}
		},
		glob: async (pattern, cwd, options) => {
			const root = toGuestPath(localCwd, cwd);
			const results: string[] = [];
			await walkGuestFiles(vm, root, async (guestPath, relativePath) => {
				if (results.length >= options.limit) return false;
				if (matchesToolGlob(relativePath, pattern)) results.push(guestPath);
				return results.length < options.limit;
			});
			return results;
		},
	};
}

function createLineMatcher(pattern: string, literal: boolean | undefined, ignoreCase: boolean | undefined) {
	if (literal) {
		const needle = ignoreCase ? pattern.toLowerCase() : pattern;
		return (line: string) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
	}
	const regex = new RegExp(pattern, ignoreCase ? "i" : undefined);
	return (line: string) => regex.test(line);
}

function appendGrepBlock(params: {
	outputLines: string[];
	lines: string[];
	relativePath: string;
	lineIndex: number;
	contextLines: number;
}): boolean {
	let linesTruncated = false;
	const start = params.contextLines > 0 ? Math.max(0, params.lineIndex - params.contextLines) : params.lineIndex;
	const end =
		params.contextLines > 0
			? Math.min(params.lines.length - 1, params.lineIndex + params.contextLines)
			: params.lineIndex;

	for (let index = start; index <= end; index++) {
		const rawLine = params.lines[index] ?? "";
		const { text, wasTruncated } = truncateLine(rawLine.replace(/\r/g, ""));
		if (wasTruncated) linesTruncated = true;
		const separator = index === params.lineIndex ? ":" : "-";
		params.outputLines.push(`${params.relativePath}${separator}${index + 1}${separator} ${text}`);
	}
	return linesTruncated;
}

async function executeGondolinGrep(
	vm: VM,
	localCwd: string,
	params: GrepToolInput,
	signal?: AbortSignal,
): Promise<TextToolResult<GrepToolDetails>> {
	const root = toGuestPath(localCwd, params.path ?? ".");
	const rootStat = await vm.fs.stat(root, { signal });
	const rootIsDirectory = rootStat.isDirectory();
	const matcher = createLineMatcher(params.pattern, params.literal, params.ignoreCase);
	const contextLines = params.context && params.context > 0 ? params.context : 0;
	const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
	const outputLines: string[] = [];
	const details: GrepToolDetails = {};
	let matchCount = 0;
	let matchLimitReached = false;
	let linesTruncated = false;

	await walkGuestFiles(
		vm,
		root,
		async (guestPath, relativePath) => {
			if (matchCount >= effectiveLimit) return false;
			if (params.glob && !matchesToolGlob(relativePath, params.glob)) return true;
			let content: string;
			try {
				content = await vm.fs.readFile(guestPath, { encoding: "utf8", signal });
			} catch {
				return true;
			}
			const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
			const displayPath = rootIsDirectory ? relativePath : path.posix.basename(guestPath);
			for (let index = 0; index < lines.length; index++) {
				if (signal?.aborted) throw new Error("Operation aborted");
				if (!matcher(lines[index] ?? "")) continue;
				matchCount++;
				if (appendGrepBlock({ outputLines, lines, relativePath: displayPath, lineIndex: index, contextLines })) {
					linesTruncated = true;
				}
				if (matchCount >= effectiveLimit) {
					matchLimitReached = true;
					return false;
				}
			}
			return true;
		},
		signal,
	);

	if (matchCount === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };

	const rawOutput = outputLines.join("\n");
	const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
	const notices: string[] = [];
	let output = truncation.content;

	if (matchLimitReached) {
		details.matchLimitReached = effectiveLimit;
		notices.push(`${effectiveLimit} matches limit reached`);
	}
	if (linesTruncated) {
		details.linesTruncated = true;
		notices.push("long lines truncated");
	}
	if (truncation.truncated) {
		details.truncation = truncation;
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
	}
	if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

	return {
		content: [{ type: "text", text: output }],
		details: Object.keys(details).length > 0 ? details : undefined,
	};
}

function sanitizeEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> | undefined {
	if (!env) return undefined;
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string") result[key] = value;
	}
	return result;
}

function createGondolinBashOps(vm: VM, localCwd: string, shellPath: string): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			if (signal?.aborted) throw new Error("aborted");
			const guestCwd = toGuestPath(localCwd, cwd);
			const controller = new AbortController();
			const onAbort = () => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });

			let timedOut = false;
			const timer =
				timeout && timeout > 0
					? setTimeout(() => {
							timedOut = true;
							controller.abort();
						}, timeout * 1000)
					: undefined;

			try {
				const proc = vm.exec([shellPath, "-lc", command], {
					cwd: guestCwd,
					env: sanitizeEnv(env),
					signal: controller.signal,
					stdout: "pipe",
					stderr: "pipe",
				});
				for await (const chunk of proc.output()) onData(chunk.data);
				const result = await proc;
				return { exitCode: result.exitCode };
			} catch (error) {
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				throw error;
			} finally {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	};
}

export default function (pi: ExtensionAPI) {
	const localCwd = process.cwd();
	const localRead = createReadTool(localCwd);
	const localWrite = createWriteTool(localCwd);
	const localEdit = createEditTool(localCwd);
	const localBash = createBashTool(localCwd);
	const localGrep = createGrepTool(localCwd);
	const localFind = createFindTool(localCwd);
	const localLs = createLsTool(localCwd);

	let vm: VM | undefined;
	let vmStarting: Promise<VM> | undefined;
	let shellPath = "/bin/sh";

	async function startVm(ctx?: ExtensionContext): Promise<VM> {
		ctx?.ui.setStatus("gondolin", ctx.ui.theme.fg("accent", `Gondolin: starting ${guestWorkspace}`));

		// Load additional mounts + optional custom image from ~/.pi/pi-gondolin-mount-config-default.yml
		// and pi-gondolin-mount-config.yml (host read, masked from guest)
		const {
			mounts: loadedMounts,
			image: configImage,
			toolchain,
			configPath,
			worktreeGitMount,
			vmResources,
			errors: mountErrors,
		} = await loadMountsConfig(localCwd);
		additionalMounts = loadedMounts;
		for (const err of mountErrors) {
			ctx?.ui.notify(`Gondolin mounts config: ${err}`, "warning");
		}

		// Linked worktree or submodule: mount the main repository's git dir so
		// git commands that follow the .git pointer work in the guest. A
		// configured mount with the same guest path wins; set
		// "worktree_git_mount: false" to disable.
		if (worktreeGitMount) {
			const gitMount = await detectWorktreeGitMount(localCwd);
			if (gitMount) {
				const overlapsWorkspace =
					gitMount.guestPath === guestWorkspace || gitMount.guestPath.startsWith(guestWorkspace + "/");
				const alreadyConfigured = additionalMounts.some(
					(mount) =>
						mount.guestPath === gitMount.guestPath || mount.guestPath.startsWith(gitMount.guestPath + "/"),
				);
				if (overlapsWorkspace) {
					ctx?.ui.notify(
						`Gondolin: worktree git dir "${gitMount.hostPath}" overlaps the workspace, not mounting it.`,
						"warning",
					);
				} else if (!alreadyConfigured) {
					additionalMounts.push(gitMount);
					additionalMounts.sort((a, b) => b.guestPath.length - a.guestPath.length);
				}
			}
		}

		// Custom image: config `image` wins, then GONDOLIN_GUEST_DIR env var, else Gondolin's default image
		activeImagePath = configImage ?? process.env.GONDOLIN_GUEST_DIR ?? undefined;
		if (activeImagePath) {
			try {
				await fs.access(path.join(activeImagePath, "manifest.json"));
			} catch {
				ctx?.ui.notify(
					`Gondolin image: "${activeImagePath}" is not a valid build output (no manifest.json). Falling back to the default image.`,
					"warning",
				);
				activeImagePath = undefined;
			}
		}

		// Toolchain image: config `packages` builds a persistent image once and
		// resumes it on a fresh overlay every session. An explicit `image`
		// (asset directory) wins; `packages` together with `image` warns and
		// is ignored.
		let toolchainImage: string | undefined;
		if (toolchain) {
			if (activeImagePath) {
				ctx?.ui.notify(
					`Gondolin config: "packages" is ignored because "image" is set (they are mutually exclusive).`,
					"warning",
				);
			} else {
				const { id, imagePath, existed } = await acquireToolchainImage(toolchain, configPath);
				activeToolchain = { id, spec: toolchain };
				if (!existed) {
					ctx?.ui.notify(
						`Gondolin: no cached image for this package set, building it now (one-time, a few minutes).`,
						"info",
					);
					try {
						await buildToolchainImage(
						toolchain,
						imagePath,
						(line) => ctx?.ui.setStatus("gondolin", ctx.ui.theme.fg("accent", `Gondolin: ${line}`)),
						vmResources,
					);
					} catch (err) {
						activeToolchain = undefined;
						ctx?.ui.notify(
							`Gondolin: toolchain image build failed, falling back to the stock image: ${err instanceof Error ? err.message : err}`,
							"error",
					);
					}
				}
				if (activeToolchain) toolchainImage = imagePath;
			}
		}
		// Drop images no config references anymore (cheap; runs after the
		// current image is registered so it is never a candidate). Runs on
		// every start, not just toolchain sessions, so orphaned images are
		// collected regardless of which project starts next.
		void pruneToolchainImages(refIsLive).catch(() => {});

		// Build mounts object: workspace (masked) + additional directories
		const mounts: Record<string, VirtualProvider> = {
			[guestWorkspace]: new ShadowProvider(new RealFSProvider(localCwd), {
				shouldShadow: createShadowPathPredicate(MASKED_GUEST_FILES),
			}),
		};
		for (const mount of additionalMounts) {
			const provider = new RealFSProvider(mount.hostPath);
			mounts[mount.guestPath] = mount.mode === "ro" ? new ReadonlyProvider(provider) : provider;
		}

		// VM resources from the config (memory/cpus); Gondolin defaults to
		// 1G/2, which is tight for large repositories and toolchain builds.
		const sandbox = {
			...(activeImagePath ? { imagePath: activeImagePath } : {}),
			...vmResources,
		};
		const created = toolchainImage
			? await resumeToolchainImage<VM>(toolchainImage, {
					sessionLabel: `pi ${path.basename(localCwd)}`,
					vfs: { mounts },
					...(Object.keys(sandbox).length > 0 ? { sandbox } : {}),
				})
			: await VM.create({
					sessionLabel: `pi ${path.basename(localCwd)}`,
					vfs: { mounts },
					...(Object.keys(sandbox).length > 0 ? { sandbox } : {}),
				});
		const bashProbe = await created.exec(["/bin/sh", "-lc", "command -v bash || true"]);
		shellPath = bashProbe.stdout.trim() || "/bin/sh";
		vm = created;
		ctx?.ui.setStatus(
			"gondolin",
			ctx.ui.theme.fg("accent", `Gondolin: ${created.id.slice(0, 8)} (${guestWorkspace})`),
		);
		const imageNote = activeImagePath
			? ` Image: ${activeImagePath}.`
			: activeToolchain
				? ` Toolchain image: ${activeToolchain.id} (${activeToolchain.spec.packages.length} packages).`
				: "";
		ctx?.ui.notify(`Gondolin VM ready. ${localCwd} is mounted at ${guestWorkspace}.${imageNote}`, "info");
		return created;
	}

	async function ensureVm(ctx?: ExtensionContext): Promise<VM> {
		if (vm) return vm;
		if (!vmStarting) {
			vmStarting = startVm(ctx).finally(() => {
				vmStarting = undefined;
			});
		}
		return vmStarting;
	}

	pi.on("session_start", async (_event, ctx) => {
		await ensureVm(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const activeVm = vm;
		vm = undefined;
		vmStarting = undefined;
		if (!activeVm) return;
		ctx.ui.setStatus("gondolin", ctx.ui.theme.fg("muted", "Gondolin: stopping"));
		try {
			await activeVm.close();
		} finally {
			ctx.ui.setStatus("gondolin", undefined);
		}
	});

	pi.registerCommand("gondolin", {
		description: "Show Gondolin VM status",
		handler: async (_args, ctx) => {
			const activeVm = await ensureVm(ctx);
			ctx.ui.notify(
				[
					`Gondolin VM: ${activeVm.id}`,
					`Host workspace: ${localCwd}`,
					`Guest workspace: ${guestWorkspace}`,
					`Image: ${activeImagePath ?? "default"}`,
					...(activeToolchain
						? [
								`Toolchain image: ${activeToolchain.id} (${activeToolchain.spec.packages.join(", ")})`,
						]
						: []),
					`Shell: ${shellPath}`,
				].join("\n"),
				"info",
			);
		},
	});

	pi.registerTool({
		...localRead,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createReadTool(guestWorkspace, {
				operations: createGondolinReadOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localWrite,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createWriteTool(guestWorkspace, {
				operations: createGondolinWriteOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localEdit,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createEditTool(guestWorkspace, {
				operations: createGondolinEditOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localBash,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createBashTool(guestWorkspace, {
				operations: createGondolinBashOps(activeVm, localCwd, shellPath),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localLs,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createLsTool(guestWorkspace, {
				operations: createGondolinLsOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localFind,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createFindTool(guestWorkspace, {
				operations: createGondolinFindOps(activeVm, localCwd),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localGrep,
		async execute(_id, params, signal, _onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			return executeGondolinGrep(activeVm, localCwd, params, signal);
		},
	});

	pi.on("user_bash", async (_event, ctx) => {
		const activeVm = await ensureVm(ctx);
		return { operations: createGondolinBashOps(activeVm, localCwd, shellPath) };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		await ensureVm(ctx);
		const localLine = `Current working directory: ${localCwd}`;
		let guestLine = `Current working directory: ${guestWorkspace} (Gondolin VM; host workspace mounted from ${localCwd})`;
		if (additionalMounts.length > 0) {
			const mountDescs = additionalMounts
				.map((m) => `${m.guestPath} (mounted from ${m.hostPath}${m.mode === "ro" ? ", read-only" : ""})`)
				.join(", ");
			guestLine += `. Additional mounts: ${mountDescs}`;
		}
		if (activeToolchain) {
			guestLine += `. Pre-installed packages: ${activeToolchain.spec.packages.join(", ")}`;
		}
		const systemPrompt = event.systemPrompt.includes(localLine)
			? event.systemPrompt.replace(localLine, guestLine)
			: `${event.systemPrompt}\n\n${guestLine}`;
		return { systemPrompt };
	});
}
