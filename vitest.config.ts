import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { File, Suite, VitestRunner } from "@vitest/runner";
import type { UserConfigFnPromise } from "vitest/config";
import type { VitestTestRunner } from "vitest/runners";

interface CorpusCase {
	file: string;
	selector: string;
	input: string;
	suites: readonly string[];
	test?: string | RegExp;
}

const systemContracts = "tests/system-contracts.test.ts";
const realCorpusCases: readonly CorpusCase[] = [
	...[
		["module_root_real_corpus_migration", "AIT_REAL_CORPUS_INPUTS"],
		["module_root_python_takeover", "AIT_REAL_CORPUS_INPUTS"],
		["module_root_core_takeover", "AIT_REAL_CORPUS_INPUTS"],
		["module_root_f4_retained_corpus", "AIT_F4_INPUT"],
	].map(([selector, input]) => ({ file: systemContracts, selector: selector!, input: input!, suites: [selector!] })),
	{
		file: systemContracts,
		selector: "validates the supplied continuation manifest",
		input: "AIT_REAL_CORPUS_CONTINUATION",
		suites: ["quality_system_contract_tests | v030_continuation_inputs"],
		test: "validates the supplied continuation manifest, retained history, inventory and reviewed keep inputs without launching the corpus",
	},
	{
		file: systemContracts,
		selector: "continues the real Python corpus",
		input: "AIT_CORPUS_DIRS",
		suites: ["legacy Python-project takeover"],
		test: /^continues the real Python corpus .+ without rewriting its original or historical data$/s,
	},
	{
		file: "tests/doc-model.test.ts", selector: "真实语料", input: "AIT_CORPUS_DIRS", suites: ["真实语料"],
	},
	{
		file: "tests/indexing.test.ts",
		selector: "固定项目与显式历史语料",
		input: "AIT_CORPUS_DIRS",
		suites: ["module_specgraph_store_indexing_tests | 固定项目与显式历史语料"],
		test: /^(?:reads every version index from the original corpus: |rebuilds the complete baseline in a bounded corpus copy: )(?!fixed ordinary project$).+$/s,
	},
	{
		file: "tests/init.test.ts",
		selector: "真实语料的只读结构",
		input: "AIT_CORPUS_DIRS",
		suites: ["module_init_init_tests | 真实语料的只读结构"],
	},
	{
		file: "tests/init.test.ts",
		selector: "真实语料的只读结构与历史接手",
		input: "AIT_CORPUS_DIRS",
		suites: ["真实语料的只读结构与历史接手"],
	},
	{
		file: "tests/specgraph.test.ts",
		selector: "显式 legacy-v019 历史图语料",
		input: "AIT_CORPUS_DIRS",
		suites: ["legacy-v019 compatibility | preserved graph-model and query protections", "显式 legacy-v019 历史图语料"],
	},
	{
		file: "tests/versioning.test.ts", selector: "接管 Python 仓库", input: "AIT_CORPUS_DIRS", suites: ["接管 Python 仓库"],
	},
];

const corpusInputs = [...new Set(realCorpusCases.map(({ input }) => input))];

function slash(path: string): string {
	return path.replaceAll("\\", "/");
}

function escapePattern(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function readVitestCLI() {
	const [, entry, ...args] = process.argv;
	if (!entry || !["vitest", "vitest.mjs"].includes(basename(entry))) return;

	// The leading marker keeps the command among the parsed positionals.
	const { parseCLI } = await import("vitest/node");
	const { filter: [, first, ...remaining], options } = parseCLI(["vitest", ".", ...args]);
	const command = first && ["run", "list", "watch", "dev", "bench", "related"].includes(first) ? first : undefined;
	const files = command ? remaining : first ? [first, ...remaining] : [];
	return { command, files, options };
}

type VitestCLI = Awaited<ReturnType<typeof readVitestCLI>>;

function isSingleFileRun(cli: VitestCLI, testRoot: string): boolean {
	if (!cli || cli.options.watch || (cli.command ? cli.command !== "run" : !cli.options.run)) return false;
	const [file, ...others] = cli.files;
	if (others.length !== 0 || !file?.endsWith(".test.ts")) return false;

	const selected = resolve(slash(file));
	const testPath = slash(relative(testRoot, selected));
	return testPath.startsWith("tests/") && statSync(selected, { throwIfNoEntry: false })?.isFile() === true;
}

function selectsCorpusCase(rule: CorpusCase, nameFilter: string | RegExp | undefined): boolean {
	if (typeof nameFilter !== "string") return false;
	const fullName = [...rule.suites, ...(typeof rule.test === "string" ? [rule.test] : [])].join(" ");
	const selectors = rule.test && typeof rule.test !== "string" ? [rule.selector] : [rule.selector, fullName];
	return selectors.some((selector) => {
		const escaped = escapePattern(selector);
		return nameFilter === escaped || nameFilter === `^${escaped}` || nameFilter === `(?:^|\\s)${escaped}(?=\\s|$)`;
	});
}

function fileMatchesCLI(cli: NonNullable<VitestCLI>, testRoot: string, file: string): boolean {
	if (!cli.files.length || cli.command === "related") return true;
	const absolute = slash(resolve(testRoot, file));
	return cli.files.some((rawFilter) => {
		const filter = slash(rawFilter);
		const relativeFilter = slash(relative(testRoot, filter));
		return (isAbsolute(filter) && absolute.startsWith(filter)) || file.toLocaleLowerCase().includes(filter.toLocaleLowerCase()) ||
			(Boolean(relativeFilter) && file.toLocaleLowerCase().includes(relativeFilter.toLocaleLowerCase()));
	});
}

function hasCorpusInput(input: string, value = ""): boolean {
	return input === "AIT_CORPUS_DIRS" ? value.split(";").some((item) => item.trim()) : Boolean(value.trim());
}

function requireCorpusInput(rule: CorpusCase, value: string | undefined): void {
	if (!hasCorpusInput(rule.input, value)) {
		throw new Error(`Set ${rule.input} to run the ${rule.selector} external corpus tests (${rule.file})`);
	}
}

function excludeCorpusTests(suite: Suite, rules: readonly CorpusCase[], depth = 0, skip = false): void {
	if (!rules.length && !skip) return;
	skip ||= rules.some((rule) => rule.suites.length === depth && rule.test === undefined);
	for (const task of suite.tasks) {
		if (task.type === "suite") {
			excludeCorpusTests(task, rules.filter((rule) => rule.suites[depth] === task.name), depth + 1, skip);
		} else if (skip || rules.some(({ suites, test }) => suites.length === depth &&
			(typeof test === "string" ? test === task.name : test?.test(task.name)))) {
			task.mode = "skip";
		}
	}
	if (skip || (suite.mode === "run" && suite.tasks.length && suite.tasks.every((task) => task.mode !== "run"))) {
		suite.mode = "skip";
	}
}

type CollectedHook = NonNullable<VitestRunner["onCollected"]>;

export function createCorpusRunner(
	BaseRunner: typeof VitestTestRunner,
	dir: string | undefined,
	selected: readonly number[],
	listing: boolean,
) {
	return class CorpusTestRunner extends BaseRunner {
		private readonly inputValues = new Map(corpusInputs.map((input) => [input, process.env[input]]));
		private reportCollected: CollectedHook | undefined;

		private matchesFile(rule: CorpusCase, file: File): boolean {
			return slash(relative(dir ?? this.config.root, file.filepath)) === rule.file;
		}

		override onCollectStart(file: File): void {
			super.onCollectStart(file);
			const activeInputs = new Set<string>();
			for (const index of selected) {
				const rule = realCorpusCases[index]!;
				if (!this.matchesFile(rule, file)) continue;
				if (!listing) requireCorpusInput(rule, this.inputValues.get(rule.input));
				activeInputs.add(rule.input);
			}
			for (const [input, value] of this.inputValues) {
				if (value !== undefined) process.env[input] = activeInputs.has(input) ? value : "";
			}
		}

		get onCollected(): CollectedHook | undefined {
			return this.reportCollected;
		}

		set onCollected(report: CollectedHook | undefined) {
			// Vitest installs its worker reporting hook on this property. Scope the collected tree before it is reported.
			this.reportCollected = report && ((files) => {
				for (const file of files) {
					excludeCorpusTests(file, realCorpusCases.filter((rule, index) =>
						!selected.includes(index) && this.matchesFile(rule, file)));
				}
				if (listing) this.restoreInputs();
				return report(files);
			});
		}

		override onAfterRunFiles(): void {
			super.onAfterRunFiles();
			this.restoreInputs();
		}

		private restoreInputs(): void {
			for (const [input, value] of this.inputValues) {
				if (value === undefined) delete process.env[input];
				else process.env[input] = value;
			}
		}
	};
}

const configureVitest: UserConfigFnPromise = async () => {
	const cli = await readVitestCLI();
	const testRoot = resolve(cli?.options.dir || cli?.options.root || process.cwd());

	const selectedCases = realCorpusCases.map((rule, index) =>
		selectsCorpusCase(rule, cli?.options.testNamePattern) ? index : -1).filter((index) => index >= 0);
	const listing = cli?.command === "list";

	if (cli && !listing && !cli.options.exclude && !cli.options.changed && !cli.options.related && cli.command !== "related") {
		for (const index of selectedCases) {
			const rule = realCorpusCases[index]!;
			if (fileMatchesCLI(cli, testRoot, rule.file) && statSync(resolve(testRoot, rule.file), { throwIfNoEntry: false })?.isFile()) {
				requireCorpusInput(rule, process.env[rule.input]);
			}
		}
	}

	const configFile = slash(fileURLToPath(import.meta.url));
	const vitestRunnerFile = slash(createRequire(import.meta.url).resolve("vitest/runners"));
	const runnerFile = `${configFile}.corpus-runner.js`;
	const runnerId = "\0ait-corpus-runner";
	const runnerDir = cli?.options.dir === undefined ? undefined : testRoot;
	const useCorpusRunner = cli?.command !== "bench";

	return {
		plugins: useCorpusRunner ? [{
			name: "ait-corpus-runner",
			resolveId(id: string) {
				if (id === runnerFile || id === `/@fs/${runnerFile}`) return runnerId;
			},
			load(id: string) {
				if (id !== runnerId) return;
				return `
					import { VitestTestRunner } from ${JSON.stringify(`/@fs/${vitestRunnerFile}`)};
					import { createCorpusRunner } from ${JSON.stringify(`/@fs/${configFile}`)};
					export default createCorpusRunner(VitestTestRunner, ${JSON.stringify(runnerDir)}, ${JSON.stringify(selectedCases)}, ${listing});
				`;
			},
		}] : [],
		test: {
			include: ["tests/**/*.test.ts"],
			environment: "node",
			...(useCorpusRunner && { runner: runnerFile }),
			// Vitest applies fileParallelism when resolving both global and pool-specific worker counts.
			...(isSingleFileRun(cli, testRoot) && { fileParallelism: false, minWorkers: 1, maxWorkers: 1 }),
		},
	};
};

export default configureVitest;
