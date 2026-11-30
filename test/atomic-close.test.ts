import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { archiveConfigPath, saveArchivePolicy } from "../archive-config.js";
import { ArchiveVaultFiles, type VaultReady } from "../archive-vault-files.js";
import { memoryConfigPath, saveMemoryPolicy } from "../memory-config.js";
import { getNoodleConfigPath, saveNoodleThinkingSelectionSetting } from "../noodle-config.js";

function fixture(kind: string, root: string): [string, () => void] {
	const cwd = join(root, "project"), agent = join(root, "agent");
	if (kind === "vault") {
		const files = new ArchiveVaultFiles(agent);
		const save = () => files.withLock(lock => lock.write({
			format: "pi-jarvis-archive-vault", version: 1, phase: "ready", revision: randomUUID(),
			active: { id: "legacy", envelope: null }, startup: "manual", retired: [],
		} satisfies VaultReady));
		save();
		return [files.statePath, save];
	}
	if (kind === "archive") return [archiveConfigPath(cwd, agent, "project"), () => saveArchivePolicy(cwd, agent, "project", { capture: false })];
	if (kind === "memory") return [memoryConfigPath(cwd, agent, "project"), () => saveMemoryPolicy(cwd, agent, "project", { capture: false })];
	return [getNoodleConfigPath(cwd, "project", agent), () => saveNoodleThinkingSelectionSetting(cwd, "project", { mode: "auto" }, agent)];
}

for (const kind of ["archive", "memory", "model/thinking", "vault"]) {
	test(`${kind}: a failed temporary-file close is not retried or published`, t => {
		const root = fs.mkdtempSync(join(tmpdir(), "noodle-close-"));
		t.after(() => fs.rmSync(root, { force: true, recursive: true }));
		const [path, write] = fixture(kind, root);
		if (kind !== "vault") {
			fs.mkdirSync(dirname(path), { recursive: true });
			fs.writeFileSync(path, '{ "unrelated": true }\n', { mode: 0o600 });
		}
		const before = fs.readFileSync(path);
		const open = fs.openSync, close = fs.closeSync;
		let temp: number | undefined, attempts = 0;
		try {
			fs.openSync = (path, flags, mode) => {
				const fd = open(path, flags, mode);
				if (String(path).endsWith(".tmp")) temp = fd;
				return fd;
			};
			fs.closeSync = fd => {
				if (fd !== temp) return close(fd);
				// Hold this fixture descriptor until teardown to avoid relying on OS reuse.
				attempts++;
				throw Object.assign(new Error("fixture close failure"), { code: "EIO" });
			};
			syncBuiltinESMExports();
			assert.throws(write);
		} finally {
			fs.openSync = open; fs.closeSync = close; syncBuiltinESMExports();
			if (temp !== undefined) close(temp);
		}
		assert.equal(attempts, 1, "must relinquish the descriptor before attempting close");
		assert.deepEqual(fs.readFileSync(path), before);
		assert.deepEqual(fs.readdirSync(dirname(path)), [basename(path)]);
	});
}
