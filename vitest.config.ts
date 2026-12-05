import { statSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import { defineConfig } from "vitest/config";
import { parseCLI } from "vitest/node";

function isSingleFileRun(): boolean {
	const [, entry, ...args] = process.argv;
	if (!entry || !["vitest", "vitest.mjs"].includes(basename(entry))) return false;

	// A leading positional marker keeps the command visible after CLI parsing.
	const { filter: [, first, ...remaining], options } = parseCLI(["vitest", ".", ...args]);
	const [file, ...others] = first === "run" ? remaining : options.run ? [first, ...remaining] : [];
	if (others.length !== 0 || !file?.endsWith(".test.ts")) return false;

	const selected = resolve(file.replaceAll("\\", "/"));
	const root = resolve(options.dir || options.root || process.cwd());
	const testPath = relative(root, selected);
	return testPath.startsWith(`tests${sep}`) && statSync(selected, { throwIfNoEntry: false })?.isFile() === true;
}

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		environment: "node",
		// Vitest applies fileParallelism when resolving both global and pool-specific worker counts.
		...(isSingleFileRun() && { fileParallelism: false, minWorkers: 1, maxWorkers: 1 }),
	},
});
