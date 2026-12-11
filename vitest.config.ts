import { statSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, parseCLI, type WorkspaceSpec } from "vitest/node";
import { shuffle } from "vitest/utils";

const realCorpusCases = [
	{ file: "system-contracts.test.ts", selector: "module_root_real_corpus_migration", input: "AIT_REAL_CORPUS_INPUTS" },
	{ file: "system-contracts.test.ts", selector: "module_root_python_takeover", input: "AIT_REAL_CORPUS_INPUTS" },
	{ file: "system-contracts.test.ts", selector: "module_root_core_takeover", input: "AIT_REAL_CORPUS_INPUTS" },
	{ file: "system-contracts.test.ts", selector: "module_root_f4_retained_corpus", input: "AIT_F4_INPUT" },
	{
		file: "system-contracts.test.ts",
		selector: "validates the supplied continuation manifest",
		input: "AIT_REAL_CORPUS_CONTINUATION",
		name: "quality_system_contract_tests \\| v030_continuation_inputs validates the supplied continuation manifest",
	},
	{
		file: "system-contracts.test.ts",
		selector: "continues the real Python corpus",
		input: "AIT_CORPUS_DIRS",
		name: "legacy Python-project takeover continues the real Python corpus",
	},
	{ file: "doc-model.test.ts", selector: "真实语料", input: "AIT_CORPUS_DIRS" },
	{
		file: "indexing.test.ts",
		selector: "固定项目与显式历史语料",
		input: "AIT_CORPUS_DIRS",
		name: "module_specgraph_store_indexing_tests \\| 固定项目与显式历史语料 (?:reads every version index from the original corpus: |rebuilds the complete baseline in a bounded corpus copy: )(?!fixed ordinary project(?:\\s|$))",
	},
	{
		file: "init.test.ts",
		selector: "真实语料的只读结构",
		input: "AIT_CORPUS_DIRS",
		name: "module_init_init_tests \\| 真实语料的只读结构",
	},
	{ file: "init.test.ts", selector: "真实语料的只读结构与历史接手", input: "AIT_CORPUS_DIRS" },
	{ file: "specgraph.test.ts", selector: "显式 legacy-v019 历史图语料", input: "AIT_CORPUS_DIRS" },
	{ file: "versioning.test.ts", selector: "接管 Python 仓库", input: "AIT_CORPUS_DIRS" },
];

function escapePattern(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readVitestCLI() {
	const [, entry, ...args] = process.argv;
	if (!entry || !["vitest", "vitest.mjs"].includes(basename(entry))) return;

	// A leading positional marker keeps the command visible after CLI parsing.
	const { filter: [, first, ...remaining], options } = parseCLI(["vitest", ".", ...args]);
	const command = first === "run" || first === "list" || first === "watch" || first === "dev" ? first : undefined;
	const files = command ? remaining : first ? [first, ...remaining] : [];
	return { command, files, options };
}

const cli = readVitestCLI();

function isSingleFileRun(): boolean {
	if (!cli) return false;
	const { command, files, options } = cli;
	if (command ? command !== "run" : !options.run) return false;
	const [file, ...others] = files;
	if (others.length !== 0 || !file?.endsWith(".test.ts")) return false;

	const selected = resolve(file.replaceAll("\\", "/"));
	const root = resolve(options.dir || options.root || process.cwd());
	const testPath = relative(root, selected);
	return testPath.startsWith(`tests${sep}`) && statSync(selected, { throwIfNoEntry: false })?.isFile() === true;
}

const nameFilter = cli?.options.testNamePattern;
const fileFilters = cli?.files.map((value) => value.replaceAll("\\", "/").replace(/^\.\//, "")) ?? [];
const selectedCases = realCorpusCases.filter(({ file, selector }) => {
	if (typeof nameFilter !== "string") return false;
	const path = `tests/${file}`;
	if (fileFilters.length && !fileFilters.some((value) => path.includes(value) || value.endsWith(`/${path}`))) return false;
	const escaped = escapePattern(selector);
	return nameFilter === escaped || nameFilter === `^${escaped}` || nameFilter === `(?:^|\\s)${escaped}(?=\\s|$)`;
});

for (const { selector, input } of selectedCases) {
	const value = process.env[input] ?? "";
	const hasInput = input === "AIT_CORPUS_DIRS" ? value.split(";").some((item) => item.trim()) : Boolean(value.trim());
	if (cli?.command !== "list" && !hasInput) {
		throw new Error(`Set ${input} to run the ${selector} external corpus tests`);
	}
}

const defaultScope = new RegExp(`^(?!(?:${realCorpusCases
	.filter((test) => !selectedCases.includes(test))
	.map(({ selector, name }) => name ?? `${escapePattern(selector)}(?:\\s|$)`)
	.join("|")}))`);

const activeInputs = new Set(selectedCases.map(({ input }) => input));
const inputs = new Set(realCorpusCases.map(({ input }) => input));
const env = Object.fromEntries([...inputs]
	.filter((input) => !activeInputs.has(input) && process.env[input] !== undefined)
	.map((input) => [input, ""]));
const shuffleOption = cli?.options.sequence?.shuffle;
const shuffleFiles = typeof shuffleOption === "object" ? shuffleOption.files : shuffleOption;
const defaultSeed = Date.now();

class CorpusSequencer extends BaseSequencer {
	override sort(files: WorkspaceSpec[]): Promise<WorkspaceSpec[]> {
		// Vitest gives -t precedence over its config. Preserve that filter inside the project discovery scope.
		const override = this.ctx.configOverride;
		const pattern = override.testNamePattern;
		if (pattern && !pattern.source.startsWith(defaultScope.source)) {
			override.testNamePattern = new RegExp(`${defaultScope.source}(?=[\\s\\S]*(?:${pattern.source}))`, pattern.flags);
		}
		if (shuffleFiles) return Promise.resolve(shuffle(files, this.ctx.config.sequence.seed ?? defaultSeed));
		return super.sort(files);
	}
}

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		environment: "node",
		env,
		testNamePattern: defaultScope,
		sequence: { sequencer: CorpusSequencer },
		// Vitest applies fileParallelism when resolving both global and pool-specific worker counts.
		...(isSingleFileRun() && { fileParallelism: false, minWorkers: 1, maxWorkers: 1 }),
	},
});
