import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
const packageEntry = require.resolve("ait-core");
const declarations = path.dirname(packageEntry);
const isDeclarationFile = (file: string): boolean => /\.d\.[cm]?ts$/i.test(file);

function installedPackageRoot(entry: string): string {
  for (let directory = path.dirname(entry); ; directory = path.dirname(directory)) {
    const manifest = path.join(directory, "package.json");
    if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, "utf8")).name === "ait-core") return directory;
    if (path.dirname(directory) === directory) throw new Error("The resolved ait-core entry has no owning package");
  }
}

function within(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const packageRoot = installedPackageRoot(packageEntry);
// npm may install dependencies inside this package or beside it in its owning
// node_modules. No ancestor/user-global node_modules is an implicit fallback.
const dependencyRoots = [path.join(packageRoot, "node_modules"),
  ...(path.basename(path.dirname(packageRoot)) === "node_modules" ? [path.dirname(packageRoot)] : [])]
  .filter((directory) => fs.existsSync(directory) && fs.statSync(directory).isDirectory())
  .map((directory) => fs.realpathSync(directory));
if (dependencyRoots.length === 0) throw new Error("The tested installation has no explicit dependency root");
const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  noEmit: true,
  skipLibCheck: false,
  types: ["node"],
  typeRoots: dependencyRoots.map((directory) => path.join(directory, "@types")),
};

function consumer(source: string): { diagnostics: string[]; methods: string[]; implementationReads: string[]; externalDeclarations: string[] } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ait-api-declarations-"));
  const packageDirectory = path.join(directory, "node_modules", "ait-core");
  const implementationReads: string[] = [];
  try {
    fs.mkdirSync(packageDirectory, { recursive: true });
    const copyDeclarations = (from: string, into: string): void => {
      fs.mkdirSync(into, { recursive: true });
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) throw new Error(`Linked declaration input: ${entry.name}`);
        if (entry.isDirectory()) copyDeclarations(path.join(from, entry.name), path.join(into, entry.name));
        else if (entry.isFile() && isDeclarationFile(entry.name)) fs.copyFileSync(path.join(from, entry.name), path.join(into, entry.name));
      }
    };
    copyDeclarations(declarations, packageDirectory);
    fs.writeFileSync(path.join(packageDirectory, "package.json"), JSON.stringify({ name: "ait-core", type: "module", exports: { ".": { types: "./index.d.ts" } } }));
    const filename = path.join(directory, "consumer.mts");
    fs.writeFileSync(filename, source);
    const host = ts.createCompilerHost(options), read = host.readFile.bind(host);
    const exists = host.fileExists.bind(host), directoryExists = host.directoryExists?.bind(host);
    const allowedRoots = [fs.realpathSync(directory), ...dependencyRoots,
      fs.realpathSync(path.dirname(ts.getDefaultLibFilePath(options)))];
    const canonical = (file: string): string => fs.existsSync(file) ? fs.realpathSync(file) : path.resolve(file);
    const allowed = (file: string): boolean => allowedRoots.some((root) => within(root, canonical(file)));
    host.fileExists = (file) => allowed(file) && exists(file);
    host.directoryExists = (file) => directoryExists?.(file) === true && allowedRoots.some((root) =>
      within(root, canonical(file)) || within(canonical(file), root));
    host.readFile = (file) => {
      if (/\.[cm]?tsx?$/i.test(file) && !isDeclarationFile(file) && path.resolve(file) !== path.resolve(filename)) {
        implementationReads.push(file);
        return undefined;
      }
      return allowed(file) ? read(file) : undefined;
    };
    host.resolveModuleNames = (names, containingFile) => names.map((name) => {
      if (name.startsWith(".") || name === "ait-core") return ts.resolveModuleName(name, containingFile, options, host).resolvedModule;
      const installedDependency = dependencyRoots.some((root) => within(root, canonical(containingFile)));
      const anchor = installedDependency ? containingFile : path.join(packageRoot, "declaration-consumer.mts");
      const resolved = ts.resolveModuleName(name, anchor, options, host).resolvedModule;
      return resolved !== undefined && dependencyRoots.some((root) => within(root, canonical(resolved.resolvedFileName))) ? resolved : undefined;
    });
    const program = ts.createProgram([filename], options, host);
    const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
      const position = diagnostic.file !== undefined && diagnostic.start !== undefined ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start) : null;
      return `${diagnostic.file?.fileName ?? ""}:${position === null ? "" : position.line + 1}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
    });
    const checker = program.getTypeChecker(), methods: string[] = [];
    const tree = program.getSourceFile(path.join(packageDirectory, "api", "types.d.ts"));
    if (tree === undefined) throw new Error("Public declaration closure was not loaded");
    const core = tree.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === "CoreApi");
    if (core === undefined) throw new Error("CoreApi declaration is missing");
    const coreType = checker.getTypeAtLocation(core);
    for (const group of coreType.getProperties()) {
      const groupType = checker.getTypeOfSymbolAtLocation(group, core);
      for (const method of groupType.getProperties()) if (checker.getTypeOfSymbolAtLocation(method, core).getCallSignatures().length > 0)
        methods.push(`${group.name}.${method.name}`);
    }
    const libraryRoot = path.dirname(ts.getDefaultLibFilePath(options));
    const externalDeclarations = program.getSourceFiles().map((file) => canonical(file.fileName))
      .filter((file) => path.resolve(file) !== path.resolve(filename) &&
        !within(canonical(packageDirectory), file) && !within(canonical(libraryRoot), file)).sort();
    return { diagnostics, methods: methods.sort(), implementationReads, externalDeclarations };
  } finally {
    if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith("ait-api-declarations-")) throw new Error("Unsafe declaration fixture cleanup");
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const positive = `
import { createCoreApi } from 'ait-core';
import type * as T from 'ait-core';
const api = createCoreApi({onProgress:event=>{const stage:T.ProgressStage=event.stage;void stage;},onCredential:async request=>request.canStore?{username:'alice',password:'secret',storage:'store'}:null});
const graph:T.GraphChanges={nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};
api.prd.create({id:'[PRD]-consumer',evolution:{protocol:'spec-evolution/1',kind:'analyze',userRequest:'evolve existing requirement'}});
api.prd.create({id:'[PRD]-consumer',contextToken:'opaque',evolution:{protocol:'spec-evolution/1',kind:'apply',userRequest:'evolve existing requirement',decisions:[],graph}});
api.fsd.create({id:'[FSD]-consumer',evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
const memory:T.R<T.MemoryDelivery>=api.delivery.prepare({tddRootId:'[TDD]-consumer'});
const file:T.R<T.DeliveryPointer>=api.delivery.prepare({tddRootId:'[TDD]-consumer',output:'file'});
const deletion:T.R<T.DeletionReceipt>=api.generation.registerReceipt({generationToken:'opaque',artifactAction:'delete'});
const written:T.R<T.GenerationReceipt>=api.generation.registerReceipt({generationToken:'opaque'});
const review:T.R<T.InterfaceReviewContext>=api.fsd.confirm({reviewContext:true});
const preview:T.R<T.RollbackPreview>=api.version.revert({version:'v1.0',preview:true});
const execute:T.R<T.VersionRevertResult>=api.version.revert({version:'v1.0',confirm:true});
const ordinary:T.R<T.VersionInspection & T.EvolutionInspection>=api.version.inspect({version:'v1.0'});
const decision:T.ApiResult<T.GuardDecision>=api.guard.evaluate({toolName:'write',input:{path:'src/file.ts'}});
async function applyEdits(): Promise<void> {
  const id = '[PRD]-consumer';
  const userRequest = 'Update one requirement and add a related requirement';
  const discussion = await api.prd.create({
    id, evolution: { protocol: 'spec-evolution/1', kind: 'analyze', userRequest },
  });
  if (!discussion.ok || discussion.data.mode !== 'discussion-context') return;
  const source = discussion.data.evolution?.required_decisions[0];
  if (source === undefined) return;

  const addition: T.Decision = {
    id: '[PRD]-consumer:new_requirement',
    action: 'add',
    content: '<!-- @id:[PRD]-consumer:new_requirement -->\\n## New requirement',
    placement: { file: 'prd/[PRD]-consumer.md', after_chunk: source.id },
    reason: 'Cover the related requirement',
  };
  const modification: T.Decision = {
    id: source.id,
    action: 'modify',
    before_hash: source.before_hash,
    content: '<!-- @id:' + source.id + ' -->\\n## Revised requirement',
    reason: 'Update the existing requirement',
  };
  const applied = await api.prd.create({
    id, contextToken: discussion.data.context_token,
    evolution: { protocol: 'spec-evolution/1', kind: 'apply', userRequest, decisions: [addition, modification], graph },
  });
  if (applied.ok && applied.data.mode === 'written') {
    for (const appliedDecision of applied.data.evolution?.decisions ?? []) {
      const action: 'add' | 'modify' = appliedDecision.action;
      void action;
    }
  }
}

const historicalEvidence: T.TestEvidence = {
  evidence_id: 'previous-evidence', plan_id: 'previous-plan', test_chunk: '[FSD]-consumer:TEST',
  run_id: 'consumer-test', status: 'passed', source_fingerprint: 'previous-source',
  exit_code: 0, signal: null, reason: null,
  started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T00:00:01Z',
  log_ref: 'logs/previous-test.log',
};
const evidenceWithoutLog: T.TestEvidence = { ...historicalEvidence, log_ref: null };

async function inspect(): Promise<void> {
  const response = await ordinary;
  if (!response.ok) {
    const code: string = response.code;
    const effect: T.FailureDetails['effect'] | undefined = response.details?.effect;
    void code;
    void effect;
    return;
  }

  const version: string = response.data.version;
  const evidence: T.TestEvidence[] | undefined = response.data.acceptance?.evidence;
  for (const item of evidence ?? []) {
    const logRef: string | null = item.log_ref;
    const exitCode: number | null = item.exit_code;
    void logRef;
    void exitCode;
  }
  const status = await api.version.status({ version });
  if (status.ok) {
    const retained: number | undefined = status.data.by_action['keep'];
    const removed: number | undefined = status.data.by_action['delete'];
    void retained;
    void removed;
  }
}
void memory;void file;void deletion;void written;void review;void preview;void execute;void ordinary;void decision;
void applyEdits;void evidenceWithoutLog;void inspect;
`;

describe("quality_api_types_tests", () => {
  it("uses an actual declaration closure without importing implementation sources", () => {
    const result = consumer(positive);
    expect(result.implementationReads).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(result.externalDeclarations.length).toBeGreaterThan(0);
    expect(result.externalDeclarations.every((file) => isDeclarationFile(file) &&
      dependencyRoots.some((root) => within(root, file)))).toBe(true);
  });
  it("recognizes all three declaration suffixes without allowing implementation TypeScript", () => {
    expect(["types.d.ts", "types.d.cts", "types.d.mts"].map(isDeclarationFile)).toEqual([true, true, true]);
    expect(["implementation.ts", "implementation.cts", "implementation.mts", "implementation.tsx"].map(isDeclarationFile))
      .toEqual([false, false, false, false]);
  });
});

describe("unit_api_types", () => {
  it("retains all 47 named methods and precise delivery, review, revert, inspection and guard results", () => {
    const result = consumer(positive);
    expect(result.diagnostics).toEqual([]);
    expect(result.methods).toEqual([
      "acceptance.run", "acceptance.set", "acceptance.show",
      "delivery.prepare",
      "fsd.confirm", "fsd.create", "fsd.decompose", "fsd.revert",
      "generation.registerReceipt", "generation.status", "generation.verifyReceipts",
      "governance.getPolicy",
      "graph.export", "graph.impact", "graph.query", "graph.sync", "graph.validateNewModel",
      "guard.evaluate",
      "index.rebuild",
      "prd.confirm", "prd.create", "prd.revert",
      "project.clone", "project.documentVersion", "project.getRepositories", "project.init", "project.setRepositories",
      "publish.push",
      "search.baselineStats", "search.baselineSummary", "search.query",
      "session.get",
      "state.get", "state.render", "state.save",
      "tdd.confirm", "tdd.create", "tdd.revert",
      "version.backfillTags", "version.commit", "version.confirm", "version.create", "version.inspect",
      "version.list", "version.merge", "version.revert", "version.status",
    ]);
  });
  it("rejects illegal control branches and unsupported public inputs", () => {
    const result = consumer(`${positive}
const historicalDecision = { id: '[PRD]-consumer', before_hash: 'prior-content', reason: 'Old action' };
// @ts-expect-error keep is a historical action and is excluded from the write union
const keep: T.Decision = { ...historicalDecision, action: 'keep' };
// @ts-expect-error delete is a historical action and is excluded from the write union
const remove: T.Decision = { ...historicalDecision, action: 'delete' };
function readLog(evidence: T.TestEvidence): string {
  // @ts-expect-error callers must handle a missing log reference
  return evidence.log_ref;
}
void keep;void remove;void readLog;
// @ts-expect-error controlled apply requires a context token
api.prd.create({id:'[PRD]-consumer',evolution:{protocol:'spec-evolution/1',kind:'apply',userRequest:'change',decisions:[],graph}});
// @ts-expect-error legacy content and controlled evolution cannot mix
api.prd.create({id:'[PRD]-consumer',content:'legacy',evolution:{protocol:'spec-evolution/1',kind:'analyze',userRequest:'change'}});
// @ts-expect-error lower layers cannot replace the PRD user request
api.fsd.create({id:'[FSD]-consumer',evolution:{protocol:'spec-evolution/1',kind:'analyze',userRequest:'replacement'}});
// @ts-expect-error PRD analysis requires the original user request
api.prd.create({id:'[PRD]-consumer',evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
// @ts-expect-error ordinary inspection requires a version
api.version.inspect({});
// @ts-expect-error context request and submission are mutually exclusive
api.fsd.confirm({reviewContext:true,review:{}});
// @ts-expect-error explicit extra version tag parameters are unsupported
api.version.create({version:'v1.0',tag:'other'});
// @ts-expect-error cancellation is not an approved API option
createCoreApi({signal:new AbortController().signal});
// @ts-expect-error storage is the exact informed-consent enum
const credential:T.GitCredentialResponse={username:'alice',password:'secret',storage:'memory'};
// @ts-expect-error reserved unknown transport result cannot claim a domain effect
const unknown:T.TransportResultUnknown={ok:false,code:'TRANSPORT_RESULT_UNKNOWN',error:'unknown',details:{effect:'none',retryable:false,issues:[]}};
void credential;void unknown;
`);
    expect(result.implementationReads).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("module_api_contracts_api_types_tests", () => {
  it("reports incorrect preview and execution result use as separate compile errors", () => {
    const result = consumer(`${positive}
async function misuse():Promise<void>{const result=await api.version.revert({version:'v1.0',preview:true});if(result.ok){
// @ts-expect-error preview does not have the executed rollback projection
const executed:T.VersionRevertResult=result.data;void executed;}}
async function misuseExecution(): Promise<void> {
  const result = await api.version.revert({ version: 'v1.0', confirm: true });
  if (result.ok) {
    // @ts-expect-error an executed rollback has no preview projection
    const previewResult: T.RollbackPreview = result.data;
    void previewResult;
  }
}
void misuse;void misuseExecution;
`);
    expect(result.diagnostics).toEqual([]);
    expect(result.implementationReads).toEqual([]);
  });
});
