import { fork } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deserialize, serialize } from "node:v8";
import type { File, Suite, Task, VitestRunner } from "@vitest/runner";
import type { UserConfigFnPromise } from "vitest/config";
import type { createMethodsRPC, WorkspaceProject } from "vitest/node";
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
	selectFromWorker = false,
) {
	return class CorpusTestRunner extends BaseRunner {
		private readonly inputValues = new Map(corpusInputs.map((input) => [input, process.env[input]]));
		private reportCollected: CollectedHook | undefined;
		private get activeCases(): readonly number[] {
			return selectFromWorker ? selectedCorpusCases(this.config.testNamePattern?.source) : selected;
		}

		private matchesFile(rule: CorpusCase, file: File): boolean {
			return slash(relative(dir ?? this.config.root, file.filepath)) === rule.file;
		}

		override onCollectStart(file: File): void {
			super.onCollectStart(file);
			const activeInputs = new Set<string>();
			for (const index of this.activeCases) {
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
				const activeCases = this.activeCases;
				for (const file of files) {
					excludeCorpusTests(file, realCorpusCases.filter((rule, index) =>
						!activeCases.includes(index) && this.matchesFile(rule, file)));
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

function selectedCorpusCases(pattern: string | RegExp | undefined): number[] {
	return realCorpusCases.flatMap((rule, index) => selectsCorpusCase(rule, pattern) ? [index] : []);
}

function projectConfig(cli: VitestCLI, selectFromWorker = false) {
	const testRoot = resolve(cli?.options.dir || cli?.options.root || process.cwd());
	const selectedCases = selectedCorpusCases(cli?.options.testNamePattern);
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
					export default createCorpusRunner(VitestTestRunner, ${JSON.stringify(runnerDir)}, ${JSON.stringify(selectedCases)}, ${listing}, ${selectFromWorker});
				`;
			},
		}] : [],
		test: {
			include: ["tests/**/*.test.ts"],
			environment: "node" as const,
			...(useCorpusRunner && { runner: runnerFile }),
			// Vitest applies fileParallelism when resolving both global and pool-specific worker counts.
			...(isSingleFileRun(cli, testRoot) && { fileParallelism: false, minWorkers: 1, maxWorkers: 1 }),
		},
	};
}

const configureVitest: UserConfigFnPromise = async () => projectConfig(await readVitestCLI());

export default configureVitest;

type SessionSelection = "file" | { group: string };
type SessionItem = {
	type: "run";
	id: string;
	testChunkId: string;
	file: string;
	select: SessionSelection;
	timeoutMs: number;
};
type SessionRequest = SessionItem | { type: "cancel"; id: string };
type SessionResult = {
	status: "passed" | "failed" | "skipped";
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	count: number;
	reason: string | null;
};
type WorkerRPC = ReturnType<typeof createMethodsRPC>;
type ForkRPC = (methods: WorkerRPC, options: {
	post: (value: Buffer) => void;
	on: (receive: (value: Buffer) => void) => void;
	off: (receive: (value: Buffer) => void) => void;
	serialize: typeof serialize;
	deserialize: typeof deserialize;
}) => { $close(): void };

function parseSessionRequest(line: string): SessionRequest {
	const value = JSON.parse(line) as (Omit<Partial<SessionItem>, "type"> & { type?: string }) | null;
	if (!value || typeof value.id !== "string" || !value.id.trim()) throw new Error("Invalid session item ID");
	if (value.type === "cancel") return { type: "cancel", id: value.id };
	if (value.type !== "run" || typeof value.testChunkId !== "string" || !value.testChunkId.trim() ||
		typeof value.file !== "string" || typeof value.timeoutMs !== "number" || !Number.isSafeInteger(value.timeoutMs) ||
		value.timeoutMs < 1 || value.timeoutMs > 2_147_483_647 ||
		(value.select !== "file" && (!value.select || typeof value.select.group !== "string" || !value.select.group.trim()))) {
		throw new Error("Invalid session run request");
	}
	return value as SessionItem;
}

function sessionMessage(message: { type: string; id: string; select: SessionSelection }): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function errorMessage(error: unknown): string {
	if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message;
	return String(error);
}

function failedSessionResult(reason: string): SessionResult {
	return { status: "failed", exitCode: null, signal: null, count: 0, reason };
}

// Use Vitest's native worker protocol for transformations, snapshots and task updates.
// The dedicated IPC child makes its termination and exit observable per request.
function forkBootstrap(workerURL: string): string {
	return `
process.__tinypool_state__ = { workerId: Number(process.env.TINYPOOL_WORKER_ID) };
const exit = process.exit.bind(process);
const abortWithParent = () => exit(1);
process.once("disconnect", abortWithParent);
process.once("message", async (context) => {
  let reason = null;
  try {
    const { run } = await import(${JSON.stringify(workerURL)});
    await run(context);
  } catch (error) {
    console.error(error);
    reason = error?.message ?? String(error);
    process.exitCode = 1;
  }
  process.send({ type: "complete", reason }, (error) => {
    process.off("disconnect", abortWithParent);
    if (error) process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
});
`;
}

function runSessionItem(
	project: WorkspaceProject,
	entry: string,
	worker: string,
	workerId: number,
	item: SessionItem,
	file: string,
	methods: WorkerRPC,
	connect: ForkRPC,
	stop: AbortSignal,
): Promise<SessionResult> {
	const tasks = new Map<string, Task>();
	const selected = new Set<string>();
	const unhandled: string[] = [];
	let collectionReports = 0;
	let completionReports = 0;
	let fileTask: File | undefined;
	const collect = (task: Task): void => {
		tasks.set(task.id, task);
		if (task.type === "suite") task.tasks.forEach(collect);
		else if (task.mode === "run") selected.add(task.id);
	};
	const serverConfig = project.server.config;
	const mode = serverConfig.isProduction ? "production" : "development";
	const conditions = new Set([mode, ...serverConfig.resolve.conditions.filter((rule) => rule !== "development|production")]);
	const conditionArgs = [...conditions].flatMap((condition) => ["--conditions", condition]);
	const child = fork(entry, [], {
		cwd: process.cwd(),
		env: {
			...process.env, ...project.config.env,
			TEST: "true", VITEST: "true", VITEST_MODE: "RUN", TINYPOOL_WORKER_ID: String(workerId),
		},
		execArgv: [...(project.config.poolOptions?.forks?.execArgv ?? []), ...conditionArgs],
		serialization: "advanced",
		stdio: ["ignore", "pipe", "pipe", "ipc"],
	});
	for (const stream of [child.stdout, child.stderr]) stream?.on("data", (data) => process.stderr.write(data));
	let rpcReceive: (value: Buffer) => void;
	const channel = connect({
		...methods,
		async onCollected(files) {
			collectionReports++;
			const [actualFile] = files;
			if (files.length === 1 && actualFile && slash(actualFile.filepath) === file) {
				fileTask = actualFile;
				collect(actualFile);
			}
		},
		async onTaskUpdate(updates) {
			for (const [id, result] of updates) {
				const task = tasks.get(id);
				if (task) task.result = result;
			}
		},
		onPathsCollected() {},
		onUserConsoleLog({ content }) { process.stderr.write(content); },
		onUnhandledError(error, type) { unhandled.push(`${type}: ${errorMessage(error)}`); },
		onCancel() {},
		getCountOfFailedTests() {
			return [...tasks.values()].filter((task) => task.type !== "suite" && task.result?.state === "fail").length;
		},
	}, {
		post(value) { if (child.connected) child.send(value, () => {}); },
		on(receive) { child.on("message", receiveRPC); rpcReceive = receive; },
		off() { child.off("message", receiveRPC); },
		serialize,
		deserialize,
	});
	function receiveRPC(value: unknown): void {
		if (Buffer.isBuffer(value)) rpcReceive(value);
	}
	function terminate(): void {
		child.kill("SIGKILL");
	}
	return new Promise((done) => {
		let failure: string | null = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cancel = () => {
			failure ??= `Cancelled session item ${item.id}`;
			terminate();
		};
		stop.addEventListener("abort", cancel, { once: true });
		child.on("message", (value) => {
			if (value && typeof value === "object" && "type" in value && value.type === "complete") {
				completionReports++;
				if ("reason" in value && typeof value.reason === "string") failure ??= value.reason;
			}
		});
		child.once("error", (error) => {
			failure ??= errorMessage(error);
			terminate();
		});
		child.once("spawn", () => {
			sessionMessage({ type: "started", id: item.id, select: item.select });
			if (stop.aborted) return cancel();
			timer = setTimeout(() => {
				failure ??= `Session item ${item.id} timed out after ${item.timeoutMs} ms`;
				terminate();
			}, item.timeoutMs);
			const pattern = item.select === "file" ? undefined :
				new RegExp(`(?:^|\\s)${escapePattern(item.select.group)}(?=\\s|$)`);
			child.send({
				pool: "forks", worker, files: [file], invalidates: [], workerId,
				config: { ...project.getSerializableConfig(), testNamePattern: pattern },
				environment: { name: project.config.environment, options: null },
				projectName: project.getName(), providedContext: project.getProvidedContext(),
			}, (error) => {
				if (!error) return;
				failure ??= errorMessage(error);
				terminate();
			});
		});
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			stop.removeEventListener("abort", cancel);
			channel.$close();
			let count = 0;
			for (const id of selected) {
				const result = tasks.get(id)?.result;
				if (result?.startTime !== undefined && (result.state === "pass" || result.state === "fail")) {
					count += (result.repeatCount ?? 0) + 1;
				}
			}
			failure ??= unhandled[0] ?? null;
			const failedTask = [...tasks.values()].find((task) => task.result?.errors?.length);
			if (failedTask) failure ??= errorMessage(failedTask.result!.errors![0]);
			if (signal || code !== 0) failure ??= `Vitest worker exited with ${signal ?? code}`;
			if (collectionReports !== 1 || completionReports !== 1) failure ??= "Incomplete Vitest worker report";
			if (count === 0) failure ??= "No selected Vitest cases executed";
			if ([...selected].some((id) => {
				const task = tasks.get(id);
				return !task || task.type === "suite" || task.result?.state !== "pass" || task.result.startTime === undefined ||
					(task.result.repeatCount ?? 0) !== (task.repeats ?? 0);
			})) {
				failure ??= "Selected Vitest cases did not all pass";
			}
			if (fileTask?.result?.state !== "pass") failure ??= "Vitest file did not report a passing result";
			done({ status: failure === null ? "passed" : "failed", exitCode: failure === null ? 0 : code === 0 ? 1 : code,
				signal, count, reason: failure });
		});
	});
}

function sessionTestPath(rawPath: string): string | undefined {
	const path = slash(rawPath);
	if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.includes("\0")) return;
	const file = slash(resolve(path));
	const local = slash(relative(process.cwd(), file));
	if (!local.startsWith("tests/") || !local.endsWith(".test.ts")) return;
	return file;
}

async function runVitestSession(rawPath: string): Promise<void> {
	const file = sessionTestPath(rawPath);
	if (!file) throw new Error("Invalid project test file for --ait-session");
	const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
	const requests = input[Symbol.asyncIterator]();
	const active = new Map<string, { cancel: AbortController; finished: Promise<void> }>();
	const seen = new Set<string>();
	let workerId = 0;
	let vitest: Awaited<ReturnType<typeof import("vitest/node")["createVitest"]>> | undefined;
	let directory: string | undefined;
	let entry: string | undefined;
	try {
		const { createVitest, createMethodsRPC, distDir } = await import("vitest/node");
		const worker = resolve(distDir, "workers/forks.js");
		// Vitest 2.1.9 bundles its fork RPC codec and does not expose it as a package export.
		const { c: connect }: { c: ForkRPC } = await import(/* @vite-ignore */ pathToFileURL(resolve(distDir, "chunks/index.68735LiX.js")).href);
		vitest = await createVitest("test", { config: false, watch: false, pool: "forks", isolate: true, reporters: [] },
			projectConfig(undefined, true), { stdout: process.stderr, stderr: process.stderr });
		const project = vitest.getCoreWorkspaceProject();
		if (!statSync(file, { throwIfNoEntry: false })?.isFile() || !await project.isTargetFile(file)) {
			throw new Error(`Unknown project test file: ${rawPath}`);
		}
		const methods = createMethodsRPC(project);
		directory = await mkdtemp(resolve(tmpdir(), "ait-vitest-"));
		entry = resolve(directory, "fork.mjs");
		await writeFile(entry, forkBootstrap(pathToFileURL(resolve(distDir, "worker.js")).href));
		for await (const line of requests) {
			let request: SessionRequest;
			try {
				request = parseSessionRequest(line);
				if (request.type === "run" && seen.has(request.id)) throw new Error(`Duplicate session item ${request.id}`);
			} catch (error) {
				process.exitCode = 1;
				process.stderr.write(`${errorMessage(error)}\n`);
				continue;
			}
			if (request.type === "cancel") {
				active.get(request.id)?.cancel.abort();
				continue;
			}
			seen.add(request.id);
			const result = (outcome: SessionResult) => sessionMessage({ type: "result", id: request.id, select: request.select, ...outcome });
			if (sessionTestPath(request.file) !== file) {
				result(failedSessionResult(`Session item file does not match ${rawPath}`));
				continue;
			}
			const cancel = new AbortController();
			const finished = Promise.resolve().then(() => runSessionItem(project, entry!, worker, ++workerId, request, file, methods, connect, cancel.signal))
				.then(result, (error) => result(failedSessionResult(errorMessage(error))))
				.finally(() => { active.delete(request.id); });
			active.set(request.id, { cancel, finished });
		}
		await Promise.all([...active.values()].map(({ finished }) => finished));
	} finally {
		input.close();
		for (const { cancel } of active.values()) cancel.abort();
		await Promise.all([...active.values()].map(({ finished }) => finished));
		try {
			await vitest?.close();
		} finally {
			if (entry) await rm(entry, { force: true });
			if (directory) await rmdir(directory);
		}
	}
}

const [, directEntry, sessionFlag, sessionFile, ...extraArgs] = process.argv;
// vite-node supplies env on the script entry module's import metadata.
if (sessionFlag === "--ait-session" && directEntry && Object.hasOwn(import.meta, "env") &&
	slash(resolve(directEntry)) === slash(fileURLToPath(import.meta.url))) {
	if (!sessionFile || extraArgs.length) {
		process.stderr.write("Expected one file for --ait-session\n");
		process.exitCode = 1;
	} else {
		void runVitestSession(sessionFile).catch((error: unknown) => {
			process.stderr.write(`${errorMessage(error)}\n`);
			process.exitCode = 1;
		});
	}
}
