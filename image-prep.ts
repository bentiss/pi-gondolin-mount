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
 * the same package set share one image.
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


/**
 * Build the toolchain image for `spec` at `imagePath`: boot a VM on a cow
 * overlay of the base image with the requested rootfs size, install the
 * packages, checkpoint. `log` receives progress lines (milestones and apk
 * output). Throws on failure; the VM is closed either way.
 */
export async function buildToolchainImage(
	spec: ToolchainSpec,
	imagePath: string,
	log: (line: string) => void,
): Promise<void> {
	log(`building image: ${spec.packages.length} packages, rootfs ${spec.size} (once per package set)`);
	const vm = await VM.create({
		...(spec.base ? { sandbox: { imagePath: spec.base } } : {}),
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
