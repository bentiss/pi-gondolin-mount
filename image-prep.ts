/**
 * Persistent toolchain images for pi-gondolin-mount.
 *
 * A toolchain image is a qcow2 checkpoint built once by booting a VM on a
 * throwaway copy-on-write overlay over a base image, installing apk
 * packages, and checkpointing the result. Sessions resume it on a fresh
 * overlay: installed packages persist, per-session filesystem changes do
 * not.
 *
 * Images live in ~/.cache/gondolin/prep/, named by a content hash of their
 * spec (base image, rootfs size, sorted package list), so two configs with
 * the same package set share one image. index.json tracks which config
 * files reference which image ("refs"); images whose refs are all stale
 * are deleted on the next startup.
 *
 * Concurrency: the index is read-modify-written without locking. Two pi
 * sessions starting at the same moment may lose each other's ref update;
 * the worst case is an image staying around until the next startup prunes
 * it.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VM, VmCheckpoint } from "@earendil-works/gondolin";

/** What goes into a toolchain image; two specs with the same content share one image. */
export interface ToolchainSpec {
	/** Gondolin image selector to build on; "" is Gondolin's default image. */
	base: string;
	/** Root filesystem size (qcow2 virtual size, sparse), e.g. "20G". */
	size: string;
	/** apk packages to install; order does not matter. */
	packages: string[];
}

/** Options accepted by VmCheckpoint.resume, re-exported for callers. */
export type ResumeOptions = Parameters<VmCheckpoint["resume"]>[0];

const STORE_DIR = path.join(os.homedir(), ".cache", "gondolin", "prep");
const INDEX_PATH = path.join(STORE_DIR, "index.json");

export function toolchainId(spec: ToolchainSpec): string {
	const canonical = JSON.stringify({
		base: spec.base,
		size: spec.size,
		packages: [...spec.packages].sort(),
	});
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function toolchainImagePath(id: string): string {
	return path.join(STORE_DIR, `pi-image-${id}.qcow2`);
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}


/** index.json entry for one toolchain image. */
export interface ToolchainIndexEntry {
	spec: ToolchainSpec;
	createdAt: string;
	lastUsed: string;
	/** Config file paths whose `packages`/`image_size` currently resolve to this image. */
	refs: string[];
}

export type ToolchainIndex = Record<string, ToolchainIndexEntry>;

// index.json is our own cache file; anything unreadable or malformed resets it.
async function readIndex(): Promise<ToolchainIndex> {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(INDEX_PATH, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const index: ToolchainIndex = {};
		for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			index[id] = value as ToolchainIndexEntry;
		}
		return index;
	} catch {
		return {};
	}
}

async function writeIndex(index: ToolchainIndex): Promise<void> {
	await fs.mkdir(STORE_DIR, { recursive: true });
	await fs.writeFile(INDEX_PATH, JSON.stringify(index, null, "\t") + "\n", "utf8");
}

/**
 * Register `ref` (a config file path) as a user of the image for `spec`,
 * creating the index entry if needed, and return the image path. `ref` is
 * removed from any other image first, so a config that changed its package
 * list moves to the new image and stops keeping the old one alive.
 */
export async function acquireToolchainImage(
	spec: ToolchainSpec,
	ref: string,
): Promise<{ id: string; imagePath: string; existed: boolean }> {
	const id = toolchainId(spec);
	const imagePath = toolchainImagePath(id);
	const index = await readIndex();
	for (const entry of Object.values(index)) {
		entry.refs = entry.refs.filter((existing) => existing !== ref);
	}
	const now = new Date().toISOString();
	const entry = index[id] ?? { spec, createdAt: now, lastUsed: now, refs: [] };
	entry.spec = spec;
	entry.lastUsed = now;
	entry.refs.push(ref);
	index[id] = entry;
	await writeIndex(index);
	return { id, imagePath, existed: await fileExists(imagePath) };
}

/**
 * Drop images whose refs are all stale. `isLive(id, ref)` decides whether a
 * ref still resolves to that image (typically by re-reading the config file
 * at `ref`). Non-path refs count as live. Returns the dropped image ids.
 */
export async function pruneToolchainImages(
	isLive: (id: string, ref: string) => Promise<boolean>,
): Promise<string[]> {
	const index = await readIndex();
	const dropped: string[] = [];
	let changed = false;
	for (const [id, entry] of Object.entries(index)) {
		const live: string[] = [];
		for (const ref of entry.refs) {
			if (await isLive(id, ref)) live.push(ref);
		}
		// Drop entries with no refs at all (acquire moved them elsewhere)
		// as well as entries whose refs are all stale.
		if (entry.refs.length > 0 && live.length === entry.refs.length) continue;
		changed = true;
		entry.refs = live;
		if (live.length === 0) {
			delete index[id];
			await fs.rm(toolchainImagePath(id), { force: true });
			dropped.push(id);
		}
	}
	if (changed) await writeIndex(index);
	return dropped;
}

/**
 * Build the toolchain image for `spec` at `imagePath`: boot a VM on a cow
 * overlay of the base image with the requested rootfs size, install the
 * packages, checkpoint. `log` receives progress lines (milestones and apk
 * output). Throws on failure; the VM is closed either way.
 */
/** VM resources for the build; defaults are Gondolin's (1G memory, 2 cpus). */
export interface ToolchainBuildOptions {
	memory?: string;
	cpus?: number;
}

export async function buildToolchainImage(
	spec: ToolchainSpec,
	imagePath: string,
	log: (line: string) => void,
	options?: ToolchainBuildOptions,
): Promise<void> {
	log(`building image: ${spec.packages.length} packages, rootfs ${spec.size} (once per package set)`);
	const vm = await VM.create({
		...(spec.base || options?.memory || options?.cpus
			? {
					sandbox: {
						...(spec.base ? { imagePath: spec.base } : {}),
						...(options?.memory ? { memory: options.memory } : {}),
						...(options?.cpus ? { cpus: options.cpus } : {}),
					},
				}
			: {}),
		rootfs: { mode: "cow", size: spec.size },
	});
	try {
		const proc = vm.exec(`apk update && apk add --no-cache ${spec.packages.join(" ")}`, {
			stdout: "pipe",
			stderr: "pipe",
		});
		for await (const chunk of proc.output()) {
			// OutputChunk.data is a Buffer (gondolin's documented contract)
			const text = chunk.data.toString("utf8");
			for (const line of text.split("\n")) {
				if (line.trim()) log(line.trim());
			}
		}
		const result = await proc;
		if (result.exitCode !== 0) {
			const tail = (result.stderr || result.stdout).trim().split("\n").slice(-15).join("\n");
			throw new Error(`apk exited with ${result.exitCode}:\n${tail}`);
		}

		await fs.mkdir(path.dirname(imagePath), { recursive: true });
		await fs.rm(imagePath, { force: true });
		log("writing checkpoint (stops the build VM)");
		await vm.checkpoint(imagePath);
	} finally {
		await vm.close();
	}
	log("image ready");
}

/** Resume a toolchain image on a fresh copy-on-write overlay. */
export async function resumeToolchainImage<TVm = VM>(
	imagePath: string,
	options: ResumeOptions,
): Promise<TVm> {
	return VmCheckpoint.load(imagePath).resume<TVm>(options);
}
