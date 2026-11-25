import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
import type { ReferencedContext, ReferencedDiscussion, TextRef } from "ait-core";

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
const memory:T.R<T.MemoryDelivery>=api.delivery.prepare({tddRootId:'[TDD]-consumer'});
const file:T.R<T.DeliveryPointer>=api.delivery.prepare({tddRootId:'[TDD]-consumer',output:'file'});
const referencedFile:T.R<T.DeliveryPointer>=api.delivery.prepare({tddRootId:'[TDD]-consumer',output:'file',contentMode:'references'});
const referencedMemory:T.R<T.MemoryDelivery>=api.delivery.prepare({tddRootId:'[TDD]-consumer',output:'memory',contentMode:'references'});
const deletion:T.R<T.DeletionReceipt>=api.generation.registerReceipt({generationToken:'opaque',artifactAction:'delete'});
const written:T.R<T.GenerationReceipt>=api.generation.registerReceipt({generationToken:'opaque'});
const review:T.R<T.InterfaceReviewContext>=api.fsd.confirm({reviewContext:true});
const preview:T.R<T.RollbackPreview>=api.version.revert({version:'v1.0',preview:true});
const execute:T.R<T.VersionRevertResult>=api.version.revert({version:'v1.0',confirm:true});
const ordinary:T.R<T.VersionInspection & T.EvolutionInspection>=api.version.inspect({version:'v1.0'});
const decision:T.ApiResult<T.GuardDecision>=api.guard.evaluate({toolName:'write',input:{path:'src/file.ts'}});
type UpstreamChange = NonNullable<T.EvolutionContext['upstream_changes']>[number];
const upstreamChange = {
  batch_id: 'confirmed-batch', source_id: '[FSD]-consumer:implementation',
  source_revision: 'before-confirmation', revision: 'after-confirmation',
  target_ids: ['[TDD]-consumer'], reasons: ['The confirmed design supplies this file'],
  before: null, after: 'Confirmed design',
} satisfies UpstreamChange;

type Equal<Actual, Expected> = (<Value>() => Value extends Actual ? 1 : 2) extends
  (<Value>() => Value extends Expected ? 1 : 2) ? true : false;
type Assert<Condition extends true> = Condition;
type DiscussionReturns<Document extends object, Decompose extends object> = readonly [
  T.R<Document>, T.R<Document>, T.R<Document>, T.R<Decompose>,
];

function discussionModes(contentMode: 'inline' | 'references'): void {
  const evolution = { protocol: 'spec-evolution/1', kind: 'analyze' } as const;
  const prd = { id: '[PRD]-consumer' };
  const fsd = { id: '[FSD]-consumer' };
  const tdd = { id: '[TDD]-consumer' };
  const child = { parentSplit: '[FSD]-consumer:implementation', childRootId: '[FSD]-consumer-child' };
  const prdEvolution = { ...evolution, userRequest: '补充接口要求' };
  const defaults = [
    api.prd.create({ ...prd, evolution: prdEvolution }), api.fsd.create({ ...fsd, evolution }),
    api.tdd.create({ ...tdd, evolution }), api.fsd.decompose({ ...child, evolution }),
  ] as const;
  const inline = { ...evolution, contentMode: 'inline' } as const;
  const explicitInline = [
    api.prd.create({ ...prd, evolution: { ...prdEvolution, contentMode: 'inline' } }), api.fsd.create({ ...fsd, evolution: inline }),
    api.tdd.create({ ...tdd, evolution: inline }), api.fsd.decompose({ ...child, evolution: inline }),
  ] as const;
  const references = { ...evolution, contentMode: 'references' } as const;
  const explicitReferences = [
    api.prd.create({ ...prd, evolution: { ...prdEvolution, contentMode: 'references' } }), api.fsd.create({ ...fsd, evolution: references }),
    api.tdd.create({ ...tdd, evolution: references }), api.fsd.decompose({ ...child, evolution: references }),
  ] as const;
  const variable = { ...evolution, contentMode };
  const selected = [
    api.prd.create({ ...prd, evolution: { ...prdEvolution, contentMode } }), api.fsd.create({ ...fsd, evolution: variable }),
    api.tdd.create({ ...tdd, evolution: variable }), api.fsd.decompose({ ...child, evolution: variable }),
  ] as const;
  type Inline = DiscussionReturns<T.DocumentResult, T.DecomposeResult>;
  type References = DiscussionReturns<T.ReferencedDiscussion, T.ReferencedDiscussion>;
  type Variable = DiscussionReturns<T.DocumentResult | T.ReferencedDiscussion, T.DecomposeResult | T.ReferencedDiscussion>;
  const asserted: [Assert<Equal<typeof defaults, Inline>>, Assert<Equal<typeof explicitInline, Inline>>,
    Assert<Equal<typeof explicitReferences, References>>, Assert<Equal<typeof selected, Variable>>] = [true, true, true, true];
  void asserted;
}

async function readReferenceDiscussion(): Promise<void> {
  const result = await api.tdd.create({ id: '[TDD]-consumer', evolution: {
    protocol: 'spec-evolution/1', kind: 'analyze', contentMode: 'references',
  } });
  if (!result.ok) return;
  const { texts, background_refs, context_token, evolution } = result.data;
  const resolve = ({text_index, start_byte, end_byte}: T.TextRef): string => {
    const text = texts[text_index];
    if (text === undefined) throw new RangeError('Unknown discussion text index');
    return Buffer.from(text, 'utf8').subarray(start_byte, end_byte).toString('utf8');
  };
  const background: string = background_refs.map(resolve).join('');
  const sources: string[] = evolution.sources.map(({ content_ref }) => resolve(content_ref));
  const changes: Array<{ before: string | null; after: string | null }> = (evolution.upstream_changes ?? []).map((change) => ({
    before: change.before_ref === null ? null : resolve(change.before_ref),
    after: change.after_ref === null ? null : resolve(change.after_ref),
  }));
  const originals: string[] = (evolution.migration?.sources ?? []).map(({ content_ref }) => resolve(content_ref));
  const artifactSources: Buffer[] = (evolution.migration?.artifact_sources ?? []).map(({ content_ref, encoding }) =>
    Buffer.from(resolve(content_ref), encoding));
  const token: string = context_token;
  void background; void sources; void changes; void originals; void artifactSources; void token;
}

async function readLowerLayerChanges(): Promise<void> {
  const evolution = { protocol: 'spec-evolution/1', kind: 'analyze' } as const;
  const fsd = await api.fsd.create({ id: '[FSD]-consumer', evolution });
  const child = await api.fsd.decompose({
    parentSplit: '[FSD]-consumer:implementation', childRootId: '[FSD]-consumer-child', evolution,
  });
  const tdd = await api.tdd.create({ id: '[TDD]-consumer', evolution });
  for (const result of [fsd, child, tdd]) {
    if (!result.ok || result.data.mode !== 'discussion-context') continue;
    const background: string = result.data.background;
    const sources: string[] = (result.data.evolution?.sources ?? []).map(({ content }) => content);
    void background; void sources;
    for (const change of result.data.evolution?.upstream_changes ?? []) {
      const batchId: string = change.batch_id;
      const sourceId: string = change.source_id;
      const sourceRevision: string = change.source_revision;
      const revision: string = change.revision;
      const targetIds: string[] = change.target_ids;
      const reasons: string[] = change.reasons;
      const before: string | null = change.before;
      const after: string | null = change.after;
      void batchId; void sourceId; void sourceRevision; void revision;
      void targetIds; void reasons; void before; void after;
    }
  }
}

async function readConfirmedBatches(): Promise<void> {
  const prd = await api.prd.confirm();
  const fsd = await api.fsd.confirm();
  const tdd = await api.tdd.confirm();
  for (const result of [prd, fsd, tdd]) {
    if (result.ok) {
      const batchIds: string[] | undefined = result.data.confirmed_batches;
      void batchIds;
    }
  }
}

const legacyConfirmation: T.LayerConfirmResult = {
  version: 'v1.0', confirmed: ['[FSD]-consumer'], phase: 'fsd-confirm',
};
const confirmationWithBatches: T.LayerConfirmResult = {
  ...legacyConfirmation, confirmed_batches: [upstreamChange.batch_id],
};
const confirmationWithoutBatches: T.LayerConfirmResult = { ...legacyConfirmation, confirmed_batches: [] };

const legacyDiscussion: T.DiscussionResult = {
  mode: 'discussion-context', version: 'v1.0', layer: 'fsd', id: '[FSD]-consumer',
  parent: '[PRD]-consumer', background: 'Existing module design', context_token: 'opaque',
};
const oldEvolutionContext: T.EvolutionContext = {
  protocol: 'spec-evolution/1', original_request: 'Explain how failed reviews are handled.',
  source_revision: 'before-confirmation',
  scope: { root_id: '[PRD]-consumer', file: 'prd/[PRD]-consumer.md', layer: 'prd' },
  required_decisions: [], sources: [], relations: [], before_relations: [], pending: [],
  bindings: { artifacts: [], tests: [] }, before_bindings: { artifacts: [], tests: [] },
  interfaces: [], dependency_uses: [], before_interfaces: [], before_dependency_uses: [],
  required_test_targets: [], allowed_new_root: '[PRD]-consumer',
};
const prdDiscussion: T.EvolutionDiscussionResult = {
  ...legacyDiscussion, layer: 'prd', id: '[PRD]-consumer', parent: null, evolution: oldEvolutionContext,
};
const compatibilityDiscussion: T.EvolutionDiscussionResult = {
  ...legacyDiscussion,
  evolution: {
    ...oldEvolutionContext,
    scope: { root_id: '[FSD]-consumer', file: 'fsd/[FSD]-consumer.md', layer: 'fsd' },
    allowed_new_root: '[FSD]-consumer',
  },
};
const noRelatedChanges: T.EvolutionContext = { ...compatibilityDiscussion.evolution, upstream_changes: [] };
const contextWithChange: T.EvolutionContext = {
  ...compatibilityDiscussion.evolution,
  upstream_changes: [
    upstreamChange,
    { ...upstreamChange, source_id: '[FSD]-consumer:previous_design', before: 'Previous design', after: null },
  ],
};

type PendingTarget = NonNullable<T.PendingScope['targets']>[number];
const ready = {
  id: '[FSD]-consumer:implementation', state: 'ready', blocked_by: [],
  sources: [{ source_id: '[PRD]-consumer:design', confirmation_id: 'design-confirmation', batch_id: 'design-batch' }],
} satisfies PendingTarget;
const blocked = {
  id: '[FSD]-consumer:verification', state: 'blocked', blocked_by: [ready.id],
  sources: [{ source_id: '[PRD]-consumer:verification', confirmation_id: null, batch_id: 'verification-batch' }],
} satisfies PendingTarget;
const oldScope: T.PendingScope = {
  ...compatibilityDiscussion.evolution.scope, causes: [ready.id, blocked.id], reason: 'Review both responsibilities',
};
const pending: T.PendingScope = { ...oldScope, targets: [ready, blocked] };
const currentContext: T.EvolutionContext = { ...contextWithChange, pending: [pending] };
const oldCapabilities: T.Capabilities = {
  spec_evolution: 1, structured_graph: 1, layered_acceptance: 1, scoped_revert: 1, failure_details: 1,
  interface_review: 1, publication_details: 1, legacy_migration: 1, package_version: '0.4.3',
};
const currentCapabilities: T.Capabilities = { ...oldCapabilities, chunk_readiness: 1, context_references: 1 };

async function readCapabilities(): Promise<void> {
  const result = await api.governance.getPolicy();
  if (result.ok) {
    const readiness: 1 | undefined = result.data.capabilities?.chunk_readiness;
    const references: 1 | undefined = result.data.capabilities?.context_references;
    void readiness; void references;
  }
}

async function applyPrdDifference(proposal: 'add' | 'modify' | 'modify-with-digest' | 'empty'): Promise<void> {
  const id = '[PRD]-consumer';
  const userRequest = 'The existing requirement should explain what to do when a review fails.';
  const discussion = await api.prd.create({
    id, evolution: { protocol: 'spec-evolution/1', kind: 'analyze', userRequest },
  });
  if (!discussion.ok || discussion.data.mode !== 'discussion-context') return;
  const context = discussion.data.evolution;
  const source = context?.required_decisions[0];
  if (context === undefined || source === undefined) return;

  const addId = id + ':new_requirement';
  const file = context.scope.file;
  const addition = {
    id: addId,
    action: 'add',
    content: '<!-- @id:' + addId + ' -->\\n## New requirement',
    placement: { file, after_chunk: source.id },
    reason: 'Cover the related requirement',
  } satisfies T.Decision;
  const modification = {
    id: source.id,
    action: 'modify',
    content: '<!-- @id:' + source.id + ' -->\\n## Revised requirement',
    reason: 'Update the existing requirement',
  } satisfies T.Decision;
  const oldDigest: string = source.before_hash;
  const proposals = {
    add: {
      decisions: [addition],
      graph: {
        ...graph,
        nodes: { set: [{ id: addId, file, layer: 'prd', containing_chunk: id, role: 'responsibility' }], remove: [] },
      },
    },
    modify: { decisions: [modification], graph },
    'modify-with-digest': { decisions: [{ ...modification, before_hash: oldDigest }], graph },
    empty: { decisions: [], graph },
  } satisfies Record<typeof proposal, Pick<T.EvolutionApply, 'decisions' | 'graph'>>;

  const applied = await api.prd.create({
    id, contextToken: discussion.data.context_token,
    evolution: { protocol: 'spec-evolution/1', kind: 'apply', userRequest, ...proposals[proposal] },
  });
  if (!applied.ok) {
    const code: string = applied.code;
    const effect: T.FailureDetails['effect'] | undefined = applied.details?.effect;
    void code;
    void effect;
    return;
  }
  if (applied.data.mode === 'written') {
    for (const appliedDecision of applied.data.evolution?.decisions ?? []) {
      const action: 'add' | 'modify' = appliedDecision.action;
      void action;
    }
  }
}

function retireMigrationSource(source: T.MigrationContext['required_dispositions'][number]): T.MigrationDispositions {
  return {
    protocol: 'spec-migration/1',
    chunks: [{
      source_id: source.id, before_hash: source.hash, action: 'retire',
      target_ids: [], reason: 'Retire the legacy chunk during migration',
    }],
    artifacts: [],
    auxiliary_files: [],
  };
}

const originResolution: T.OriginResolutionInput = { action: 'delete' };

const historicalEvidence: T.TestEvidence = {
  evidence_id: 'previous-evidence', plan_id: 'previous-plan', test_chunk: '[FSD]-consumer:TEST',
  run_id: 'consumer-test', status: 'passed', source_fingerprint: 'previous-source',
  exit_code: 0, signal: null, reason: null,
  started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T00:00:01Z',
  log_ref: 'logs/previous-test.log',
};
const evidenceWithoutLog: T.TestEvidence = { ...historicalEvidence, log_ref: null };

const tddRootId = '[TDD]-consumer';
const fsdTestId = '[FSD]-consumer:TEST';
const tddTestId = '[TDD]-consumer:TEST';

async function readKnownRootDeliveries(version: string, output: 'memory' | 'file', action: 'write' | 'delete'): Promise<void> {
  const prepare = {
    write: {
      memory: () => api.delivery.prepare({ version, tddRootId }),
      file: () => api.delivery.prepare({ version, tddRootId, output: 'file' }),
    },
    delete: {
      memory: () => api.delivery.prepare({ version, tddRootId, artifactAction: 'delete', output: 'memory' }),
      file: () => api.delivery.prepare({ version, tddRootId, artifactAction: 'delete', output: 'file' }),
    },
  } satisfies {
    write: { memory: () => T.R<T.TddRootDelivery<T.MemoryDelivery>>; file: () => T.R<T.TddRootDelivery<T.DeliveryPointer>> };
    delete: { memory: () => T.R<T.TddRootDelivery<T.DeletionMemory>>; file: () => T.R<T.TddRootDelivery<T.DeletionPointer>> };
  };
  if (action === 'write') {
    const delivery = await prepare.write[output]();
    if (!delivery.ok) return;
    const root: string = delivery.data.tdd_root;
    const receipt = await api.generation.registerReceipt({ generationToken: delivery.data.generation_token });
    if (receipt.ok) {
      const written: [string, string] = [receipt.data.tdd_root, receipt.data.artifact_sha256];
      void written;
    }
    const generationToken: string = delivery.data.generation_token;
    const generic = await api.generation.registerReceipt({ generationToken });
    if (generic.ok) {
      // @ts-expect-error a plain string token does not imply a TDD root receipt
      const genericRoot: string = generic.data.tdd_root;
      readArtifactOwner(generic.data);
      void genericRoot;
    }
    void root;
    return;
  }

  const delivery = await prepare.delete[output]();
  if (!delivery.ok) return;
  const preparedDeletion: [string, 'delete', string] = [
    delivery.data.tdd_root, delivery.data.artifact_action, delivery.data.before_artifact_sha256,
  ];
  const receipt = await api.generation.registerReceipt({ generationToken: delivery.data.generation_token, artifactAction: 'delete' });
  if (receipt.ok) {
    const deleted: [string, 'absent'] = [receipt.data.tdd_root, receipt.data.artifact_state];
    void deleted;
  }
  const generationToken: string = delivery.data.generation_token;
  const generic = await api.generation.registerReceipt({ generationToken, artifactAction: 'delete' });
  if (generic.ok) {
    // @ts-expect-error a plain string token does not imply a TDD root deletion receipt
    const genericRoot: string = generic.data.tdd_root;
    readArtifactOwner(generic.data);
    void genericRoot;
  }
  void preparedDeletion;
}

function readArtifactOwner(owner: T.ArtifactOwnerIdentity): string {
  if (owner.owner_kind === undefined) {
    const legacyRoot: string = owner.tdd_root;
    return legacyRoot;
  }
  const owned: [string, string] = [owner.owner_chunk_id, owner.owner_file];
  if (owner.owner_kind === 'tdd-root') {
    const root: string = owner.tdd_root;
    return root;
  }
  const kind: 'fsd-test' | 'tdd-test' = owner.owner_kind;
  const root: undefined = owner.tdd_root;
  void kind; void root;
  return owned[0];
}

async function readGenericDeliveriesAndFindings(version: string): Promise<void> {
  for (const ownerChunkId of [tddRootId, fsdTestId, tddTestId]) {
    const memory = await api.delivery.prepare({ version, ownerChunkId });
    if (memory.ok) {
      // @ts-expect-error a generic owner selector may return a TEST delivery
      const root: string = memory.data.tdd_root;
      const content: string = memory.data.content;
      readArtifactOwner(memory.data);
      const decodedToken: unknown = JSON.parse(JSON.stringify(memory.data.generation_token));
      if (typeof decodedToken === 'string') {
        const receipt = await api.generation.registerReceipt({ generationToken: decodedToken });
        if (receipt.ok) readArtifactOwner(receipt.data);
      }
      void root; void content;
    }
    const file = await api.delivery.prepare({ version, ownerChunkId, output: 'file' });
    if (file.ok) {
      // @ts-expect-error file output preserves the generic owner identity
      const root: string = file.data.tdd_root;
      const bundlePath: string = file.data.bundle_path;
      readArtifactOwner(file.data);
      void root; void bundlePath;
    }
    const filtered = await api.generation.status({ version, ownerChunkId });
    if (filtered.ok) {
      for (const item of filtered.data.items) {
        // @ts-expect-error a generic owner filter does not imply a TDD root status entry
        const root: string = item.tdd_root;
        readArtifactOwner(item);
        void root;
      }
    }
  }
  const known = await api.generation.status({ version, tddRootId });
  if (known.ok) {
    const roots: string[] = [
      ...known.data.items, ...(known.data.retirements ?? []), ...(known.data.pending_origin_targets ?? []),
    ].map((item) => item.tdd_root);
    void roots;
  }
  const all = await api.generation.status({ version });
  if (all.ok) {
    for (const item of all.data.items) {
      // @ts-expect-error the whole version can contain TEST status entries
      const root: string = item.tdd_root;
      readArtifactOwner(item);
      void root;
    }
  }
  const verified = await api.generation.verifyReceipts({ version });
  if (verified.ok) {
    for (const finding of verified.data.findings) {
      // @ts-expect-error a whole-version finding can identify a TEST instead of a TDD root
      const root: string = finding.tdd_root;
      const diagnostic: [string, string, string] = [finding.target_file, finding.code, finding.message];
      readArtifactOwner(finding);
      void root; void diagnostic;
    }
  }
}

const missingArtifact = { code: 'GENERATION_ARTIFACT_MISSING', message: 'The artifact is missing' };
const fsdTestFinding = {
  ...missingArtifact, owner_kind: 'fsd-test', owner_chunk_id: fsdTestId,
  owner_file: 'fsd/[FSD]-consumer.md', target_file: 'tests/consumer.module.test.ts',
} satisfies T.GenerationVerification['findings'][number];
const currentFindings = [
  { ...missingArtifact, owner_kind: 'tdd-root', owner_chunk_id: tddRootId, tdd_root: tddRootId,
    owner_file: 'tdd/[TDD]-consumer.md', target_file: 'src/consumer.ts' },
  fsdTestFinding,
  { ...missingArtifact, owner_kind: 'tdd-test', owner_chunk_id: tddTestId,
    owner_file: 'tdd/[TDD]-consumer.md', target_file: 'tests/consumer.unit.test.ts' },
] satisfies T.GenerationVerification['findings'];
const legacyFinding = {
  ...missingArtifact, tdd_root: '[TDD]-consumer-test', target_file: 'tests/legacy-consumer.test.ts',
} satisfies T.GenerationVerification['findings'][number];
void readKnownRootDeliveries; void readGenericDeliveriesAndFindings; void currentFindings; void legacyFinding;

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
  for (const scope of response.data.evolution?.pending ?? []) {
    for (const target of scope.targets ?? []) {
      const state: 'ready' | 'blocked' = target.state;
      const providers: string[] = target.blocked_by;
      for (const source of target.sources) {
        const identity: [string, string | null, string] = [source.source_id, source.confirmation_id, source.batch_id];
        void identity;
      }
      void state; void providers;
    }
  }
  const status = await api.version.status({ version });
  if (status.ok && status.data.graph_schema === 'ait-specgraph/1') {
    const retained: number | undefined = status.data.by_action['keep'];
    const removed: number | undefined = status.data.by_action['delete'];
    void retained;
    void removed;
  }
}
void memory;void file;void deletion;void written;void review;void preview;void execute;void ordinary;void decision;
void applyPrdDifference;void retireMigrationSource;void originResolution;void evidenceWithoutLog;void inspect;
void readLowerLayerChanges; void readConfirmedBatches;
void confirmationWithBatches; void confirmationWithoutBatches;
void prdDiscussion; void noRelatedChanges; void contextWithChange;
void discussionModes; void readReferenceDiscussion; void referencedFile; void referencedMemory;
void currentContext; void currentCapabilities; void readCapabilities;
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
const id = '[PRD]-consumer';
const apply = { protocol: 'spec-evolution/1', kind: 'apply', decisions: [], graph } satisfies T.EvolutionApply;
// @ts-expect-error even explicit inline is restricted to analysis
api.prd.create({ id, contextToken: 'opaque', evolution: { ...apply, userRequest: 'change', contentMode: 'inline' } });
// @ts-expect-error references is restricted to analysis for document creates
api.fsd.create({ id: '[FSD]-consumer', contextToken: 'opaque', evolution: { ...apply, contentMode: 'references' } });
// @ts-expect-error references is restricted to analysis for decomposition
api.fsd.decompose({ parentSplit: ready.id, childRootId: '[FSD]-consumer-child', contextToken: 'opaque', evolution: { ...apply, contentMode: 'references' } });
// @ts-expect-error unknown content modes cannot select a fallback overload
api.tdd.create({ id: '[TDD]-consumer', evolution: { protocol: 'spec-evolution/1', kind: 'analyze', contentMode: 'auto' } });
// @ts-expect-error a pending target requires its own ID
const missingTarget: PendingTarget = { state: 'ready', blocked_by: [], sources: ready.sources };
// @ts-expect-error blockers are chunk IDs rather than a boolean
const invalidBlockers: PendingTarget = { ...blocked, blocked_by: [true] };
// @ts-expect-error a source requires its batch ID even when the confirmation is null
const missingBatch: PendingTarget['sources'][number] = { source_id: id, confirmation_id: null };
// @ts-expect-error capability levels are the literal 1 when present
const wrongCapability: T.Capabilities = { ...oldCapabilities, chunk_readiness: 0 };
// @ts-expect-error byte offsets are numbers
const wrongTextRef: T.TextRef = { text_index: 0, start_byte: '1', end_byte: 4 };
void missingTarget; void invalidBlockers; void missingBatch; void wrongCapability; void wrongTextRef;
const historicalDecision = { id, before_hash: 'a'.repeat(64), reason: 'Old action' };
// @ts-expect-error keep is a historical action and is excluded from the write union
const keep: T.Decision = { ...historicalDecision, action: 'keep' };
// @ts-expect-error delete is a historical action and is excluded from the write union
const remove: T.Decision = { ...historicalDecision, action: 'delete' };
const edit = { id, content: 'Revised requirement', reason: 'Update the requirement' };
// @ts-expect-error a supplied modify digest must be a string
const invalidDigest: T.Decision = { ...edit, action: 'modify', before_hash: 17 };
// @ts-expect-error optional modify digest may be omitted, but cannot be explicitly undefined
const undefinedDigest: T.Decision = { ...edit, action: 'modify', before_hash: undefined };
// @ts-expect-error add requires placement
const missingPlacement: T.Decision = { ...edit, action: 'add' };
// @ts-expect-error add does not accept an old digest
const addWithDigest: T.Decision = { ...edit, action: 'add', placement: { file: 'prd/[PRD]-consumer.md', after_chunk: null }, before_hash: historicalDecision.before_hash };
// @ts-expect-error a discussion source still includes its old digest
const unboundSource: T.EvolutionContext['required_decisions'][number] = { id };
// @ts-expect-error the source revision must be a string
const invalidSourceRevision: UpstreamChange = { ...upstreamChange, source_revision: 17 };
// @ts-expect-error the confirmed revision must be a string
const invalidConfirmedRevision: UpstreamChange = { ...upstreamChange, revision: 17 };
const { source_id: omittedSourceId, ...changeWithoutSourceId } = upstreamChange;
// @ts-expect-error an upstream change must identify the source chunk
const unboundUpstreamChange: UpstreamChange = changeWithoutSourceId;
// @ts-expect-error confirmed batch IDs are strings
const invalidConfirmedBatches: T.LayerConfirmResult = { ...legacyConfirmation, confirmed_batches: [17] };
// @ts-expect-error callers cannot supply their own list of upstream changes
api.fsd.create({ id: '[FSD]-consumer', evolution: { protocol: 'spec-evolution/1', kind: 'analyze', upstream_changes: [] } });
// @ts-expect-error callers cannot select the batch IDs reported by confirmation
api.fsd.confirm({ confirmed_batches: [] });
void invalidSourceRevision; void invalidConfirmedRevision; void omittedSourceId; void unboundUpstreamChange; void invalidConfirmedBatches;
const migrationChoice = { source_id: id, action: 'retire', reason: 'Retire old source' } as const;
// @ts-expect-error a migration disposition still requires the original digest
const unboundMigration: T.MigrationDispositions['chunks'][number] = { ...migrationChoice, target_ids: [] };
const boundMigration: T.MigrationDispositions['chunks'][number] = {
  ...migrationChoice, target_ids: [], before_hash: historicalDecision.before_hash,
};
// @ts-expect-error a migration source disposition cannot be submitted as an ordinary decision
api.prd.create({id,contextToken:'opaque',evolution:{protocol:'spec-evolution/1',kind:'apply',userRequest:'change',decisions:[boundMigration],graph}});
function readLog(evidence: T.TestEvidence): string {
  // @ts-expect-error callers must handle a missing log reference
  return evidence.log_ref;
}
void keep;void remove;void invalidDigest;void undefinedDigest;void missingPlacement;void addWithDigest;
void unboundSource;void unboundMigration;void readLog;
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
// @ts-expect-error prepare requires a root or owner selector
api.delivery.prepare({ version: 'v1.0' });
// @ts-expect-error the two prepare selectors are mutually exclusive
api.delivery.prepare({ tddRootId, ownerChunkId: fsdTestId, output: 'file' });
// @ts-expect-error the two status selectors are mutually exclusive
api.generation.status({ version: 'v1.0', tddRootId, ownerChunkId: tddTestId });
// @ts-expect-error a verification finding for a TEST cannot carry a TDD root field
const testFindingWithRoot: T.GenerationVerification['findings'][number] = { ...fsdTestFinding, tdd_root: tddRootId };
void testFindingWithRoot;
`);
    expect(result.implementationReads).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("module_api_contracts_api_types_tests", () => {
  it("reconstructs ordered UTF-8 references and distinguishes empty text from an absent source", () => {
    const file = "fsd/[FSD]-consumer.md";
    const id = "[FSD]-consumer";
    const shared: TextRef = { text_index: 0, start_byte: 3, end_byte: 13 };
    const empty: TextRef = { text_index: 0, start_byte: 13, end_byte: 13 };
    const source = {
      id, file, version: "v1.0", view: "current", state: "active", hash: "a".repeat(64),
      roles: ["dependency"], origins: ["[PRD]-consumer"], projection: "public-interface", covered_chunks: [],
      content_ref: shared,
    } satisfies ReferencedContext["sources"][number];
    const upstream = {
      batch_id: "first-confirmation-batch", source_id: "[PRD]-consumer", source_revision: "prior-revision",
      revision: "confirmed-revision", target_ids: [id], reasons: ["The interface follows this requirement"],
      before_ref: null, after_ref: shared,
    } satisfies NonNullable<ReferencedContext["upstream_changes"]>[number];
    const discussion: ReferencedDiscussion = {
      mode: "discussion-context-references", version: "v1.0", layer: "fsd", id,
      parent: "[PRD]-consumer", context_token: "discussion-token", texts: ["前规格😀后"],
      background_refs: [{ text_index: 0, start_byte: 0, end_byte: 3 }, shared, shared,
        { text_index: 0, start_byte: 13, end_byte: 16 }],
      evolution: {
        protocol: "spec-evolution/1", original_request: "补充接口要求", source_revision: "confirmed-revision",
        scope: { root_id: id, file, layer: "fsd" }, required_decisions: [], sources: [source],
        relations: [], before_relations: [], pending: [], bindings: { artifacts: [], tests: [] },
        before_bindings: { artifacts: [], tests: [] }, interfaces: [], dependency_uses: [], before_interfaces: [],
        before_dependency_uses: [], required_test_targets: [], allowed_new_root: id,
        upstream_changes: [upstream, { ...upstream, batch_id: "second-confirmation-batch", before_ref: shared, after_ref: empty }],
      },
    };
    const decode = (ref: TextRef): string => {
      const text = discussion.texts[ref.text_index];
      if (text === undefined) throw new RangeError("Unknown discussion text index");
      return Buffer.from(text, "utf8").subarray(ref.start_byte, ref.end_byte).toString("utf8");
    };
    expect(discussion.background_refs.map(decode).join("")).toBe("前规格😀规格😀后");
    expect(discussion.evolution.sources.map(({ content_ref }) => decode(content_ref))).toEqual(["规格😀"]);
    expect(discussion.evolution.upstream_changes?.map(({ before_ref, after_ref }) => [
      before_ref === null ? null : decode(before_ref), after_ref === null ? null : decode(after_ref),
    ])).toEqual([[null, "规格😀"], ["规格😀", ""]]);
  });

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
