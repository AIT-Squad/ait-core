import { describe, expect, it } from "vitest";
import path from "node:path";
import ts from "typescript";
import { resolveAitDeclarationEntry, withTypeScriptConsumer } from "./fixtures/typescript-consumer.js";

const declarationEntry = resolveAitDeclarationEntry(import.meta.url);

function consumer(source: string): { diagnostics: string[]; methods: string[]; implementationReads: string[] } {
  return withTypeScriptConsumer(declarationEntry, source, ({ program, packageDirectory, diagnostics, implementationReads }) => {
    const tree = program.getSourceFile(path.join(packageDirectory, "api", "types.d.ts"));
    if (tree === undefined) throw new Error("Public declaration closure was not loaded");
    const core = tree.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === "CoreApi");
    if (core === undefined) throw new Error("CoreApi declaration is missing");

    const checker = program.getTypeChecker();
    const methods: string[] = [];
    const coreType = checker.getTypeAtLocation(core);
    for (const group of coreType.getProperties()) {
      const groupType = checker.getTypeOfSymbolAtLocation(group, core);
      for (const method of groupType.getProperties()) {
        if (checker.getTypeOfSymbolAtLocation(method, core).getCallSignatures().length > 0) {
          methods.push(`${group.name}.${method.name}`);
        }
      }
    }
    return { diagnostics, methods: methods.sort(), implementationReads };
  });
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

const projectChecks: T.ProjectCheckResult[] = [
  { ok: true, missing: [] },
  { ok: false, missing: ['project-docs'] },
  { ok: false, missing: ['project-docs/.ait/ait-cli.cmd'], wrapper_issue: 'missing' },
  { ok: false, missing: [], wrapper_issue: 'not_executable' },
  { ok: false, missing: [], wrapper_issue: 'mismatch' },
];
const wrapperIssueType: Assert<Equal<
  T.ProjectCheckResult['wrapper_issue'], 'missing' | 'not_executable' | 'mismatch' | undefined
>> = true;
void projectChecks; void wrapperIssueType;

const acceptanceRunFields: [
  Assert<Equal<T.AcceptanceRun['argv'], string[] | undefined>>,
  Assert<Equal<T.AcceptanceRun['command'], string | undefined>>,
] = [true, true];
const acceptancePlan: T.AcceptancePlan = {
  protocol: 'spec-evolution/1', version: 'current', runs: [
    { id: 'portable', testChunkId: '[TDD]-consumer:TEST', argv: ['node', 'tests/验 收.mjs', 'a&b'] },
    { id: 'legacy', testChunkId: '[TDD]-consumer:TEST', command: 'node tests/legacy.mjs' },
    { id: 'default', testChunkId: '[TDD]-consumer:TEST' },
  ],
};
const configuredAcceptance: T.R<T.AcceptanceConfigResult> = api.acceptance.set({
  command: 'node tests/default.mjs', plan: acceptancePlan,
});
const graphAcceptanceInput = {
  runner: {
    protocol: 'ait-test-runner/1',
    file: ['node', 'tools/test runner.mjs', 'run', '{file}'],
    group: ['node', 'tools/test runner.mjs', 'group', '{file}', '{group}'],
    list: ['node', 'tools/test runner.mjs', 'list', '{file}'],
    prepare: { build: ['node', 'tools/build.mjs'] },
    timeoutMs: 30000,
  },
} satisfies T.AcceptanceSetInput;
const configuredGraphAcceptance: T.R<T.AcceptanceConfigResult> = api.acceptance.set(graphAcceptanceInput);
const sessionAcceptanceInput = {
  runner: { ...graphAcceptanceInput.runner, session: ['node', 'tools/test runner.mjs', 'session', '{file}'] },
} satisfies T.AcceptanceSetInput;
const configuredSessionAcceptance: T.R<T.AcceptanceConfigResult> = api.acceptance.set(sessionAcceptanceInput);
const acceptanceSessionField: Assert<Equal<NonNullable<T.AcceptanceSetInput['runner']>['session'], string[] | undefined>> = true;
void acceptanceRunFields; void configuredAcceptance; void configuredGraphAcceptance;
void configuredSessionAcceptance; void acceptanceSessionField;
const publicRuntimeExports: Assert<Equal<keyof typeof import('ait-core'), 'createCoreApi' | 'dispatch'>> = true;
void publicRuntimeExports;
type DiscussionReturns<Document extends object, Decompose extends object> = readonly [
  T.R<Document>, T.R<Document>, T.R<Document>, T.R<Decompose>,
];

function discussionModes(contentMode: 'inline' | 'references', anyMode: T.ContentMode): void {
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
  const model = { ...evolution, contentMode: 'model' } as const;
  const explicitModel = [
    api.prd.create({ ...prd, evolution: { ...prdEvolution, contentMode: 'model' } }), api.fsd.create({ ...fsd, evolution: model }),
    api.tdd.create({ ...tdd, evolution: model }), api.fsd.decompose({ ...child, evolution: model }),
  ] as const;
  const variableAnyMode = { ...evolution, contentMode: anyMode };
  const selectedAnyMode = [
    api.prd.create({ ...prd, evolution: { ...prdEvolution, contentMode: anyMode } }), api.fsd.create({ ...fsd, evolution: variableAnyMode }),
    api.tdd.create({ ...tdd, evolution: variableAnyMode }), api.fsd.decompose({ ...child, evolution: variableAnyMode }),
  ] as const;
  type Inline = DiscussionReturns<T.DocumentResult, T.DecomposeResult>;
  type References = DiscussionReturns<T.ReferencedDiscussion, T.ReferencedDiscussion>;
  type Model = DiscussionReturns<T.ModelDiscussion, T.ModelDiscussion>;
  type Variable = DiscussionReturns<T.DocumentResult | T.ReferencedDiscussion, T.DecomposeResult | T.ReferencedDiscussion>;
  type AnyMode = DiscussionReturns<
    T.DocumentResult | T.ReferencedDiscussion | T.ModelDiscussion,
    T.DecomposeResult | T.ReferencedDiscussion | T.ModelDiscussion
  >;
  const asserted: [
    Assert<Equal<typeof defaults, Inline>>, Assert<Equal<typeof explicitInline, Inline>>,
    Assert<Equal<typeof explicitReferences, References>>, Assert<Equal<typeof explicitModel, Model>>,
    Assert<Equal<typeof selected, Variable>>, Assert<Equal<typeof selectedAnyMode, AnyMode>>,
  ] = [true, true, true, true, true, true];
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

function readModelSource(input: T.ModelInput, sourceIndex: number): string {
  const mode: 'model-input' = input.mode;
  const text: string = input.text;
  const source = input.sources[sourceIndex];
  if (source === undefined) throw new RangeError('Unknown model source index');
  const identity: [string, 'before' | 'current', string[]] = [source.id, source.view, source.roles];
  const ranges: [number, number][] = source.ranges;
  const bytes = Buffer.from(text, 'utf8');
  void mode; void identity;
  return ranges.map(([start, end]) => bytes.subarray(start, end).toString('utf8')).join('');
}

async function readModelDiscussion(): Promise<void> {
  const result = await api.tdd.create({ id: '[TDD]-consumer', evolution: {
    protocol: 'spec-evolution/1', kind: 'analyze', contentMode: 'model',
  } });
  if (!result.ok) return;
  const { model_input, context_token, evolution } = result.data;
  const mode: 'discussion-context-model' = result.data.mode;
  const sources: string[] = evolution.sources.map((source) => readModelSource(model_input, source.content_ref));
  const changes = (evolution.upstream_changes ?? []).map(({ before_ref, after_ref }) => ({
    before: before_ref === null ? null : readModelSource(model_input, before_ref),
    after: after_ref === null ? null : readModelSource(model_input, after_ref),
  }));
  const artifact = evolution.test_artifact;
  if (artifact?.state === 'loaded') {
    const testContent: string = readModelSource(model_input, artifact.content_ref);
    void testContent;
  }
  const applied = await api.tdd.create({ id: result.data.id, contextToken: context_token, evolution: {
    protocol: 'spec-evolution/1', kind: 'apply', decisions: [], graph,
  } });
  if (applied.ok && applied.data.mode === 'written') {
    const decisions: T.EvolutionApplied['decisions'] | undefined = applied.data.evolution?.decisions;
    void decisions;
  }
  void mode; void sources; void changes;
}

async function readModelReview(): Promise<void> {
  const selected = api.fsd.confirm({ reviewContext: true, contentMode: 'model' });
  const asserted: [
    Assert<Equal<typeof selected, T.R<T.ModelInterfaceReviewContext>>>,
    Assert<Equal<typeof review, T.R<T.InterfaceReviewContext>>>,
  ] = [true, true];
  const current = await selected;
  if (current.ok) {
    const { model_input, request_fingerprint, targets, sources } = current.data;
    const fingerprint: string = request_fingerprint;
    const criteria: T.InterfaceReviewCriterion[][] = targets.map((target) => target.criteria);
    const scenarios: T.ReviewScenarioKind[][] = targets.map((target) => target.required_scenario_kinds);
    const sourceTexts: string[] = sources.map((source) => readModelSource(model_input, source.content_ref));
    void fingerprint; void criteria; void scenarios; void sourceTexts;
  }
  const legacy = await review;
  if (legacy.ok) {
    const sourceTexts: string[] = legacy.data.sources.map((source) => source.content);
    void sourceTexts;
  }
  void asserted;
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
const internalInterface = {
  boundary_chunk: '[FSD]-consumer:implementation', symbol: 'Internal.Consumer',
  definition_chunk: '[FSD]-consumer:implementation', implementation_chunk: '[FSD]-consumer:implementation',
} satisfies T.InterfaceBinding;
const projectInterface = { ...internalInterface, symbol: 'Public.Consumer', project_public: true } satisfies T.InterfaceBinding;
const interfaceGraph = {
  ...graph, interfaces: { set: [internalInterface, projectInterface], remove: [] },
} satisfies T.GraphChanges;
const appliedInterfaces: T.R<T.DocumentResult> = api.fsd.create({
  id: '[FSD]-consumer', contextToken: 'opaque',
  evolution: { protocol: 'spec-evolution/1', kind: 'apply', decisions: [], graph: interfaceGraph },
});
void appliedInterfaces;

function readInterfaceRegistrations(context: T.EvolutionContext): void {
  for (const registration of [...context.interfaces, ...context.before_interfaces]) {
    const visibility: true | undefined = registration.project_public;
    void visibility;
  }
}
void readInterfaceRegistrations;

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
const currentCapabilities: T.Capabilities = {
  ...oldCapabilities, chunk_readiness: 1, context_references: 1, model_input: 1, graph_test_execution: 1,
};

async function readCapabilities(): Promise<void> {
  const result = await api.governance.getPolicy();
  if (result.ok) {
    const readiness: 1 | undefined = result.data.capabilities?.chunk_readiness;
    const references: 1 | undefined = result.data.capabilities?.context_references;
    const modelInput: 1 | undefined = result.data.capabilities?.model_input;
    const graphTestExecution: 1 | undefined = result.data.capabilities?.graph_test_execution;
    void readiness; void references; void modelInput; void graphTestExecution;
  }
}

async function applyPrdDifference(proposal: 'add' | 'modify' | 'modify-with-digest' | 'empty'): Promise<void> {
  const id = '[PRD]-consumer';
  const userRequest = 'The existing requirement should explain what to do when a review fails.';
  const discussion = await api.prd.create({
    id, evolution: { protocol: 'spec-evolution/1', kind: 'analyze', userRequest },
  });
  if (!discussion.ok || discussion.data.mode !== 'discussion-context') return;
  const background: string = discussion.data.background;
  void background;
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

const artifactBindings = [
  { owner_chunk: tddRootId, target_file: 'src/consumer.ts' },
  { owner_chunk: tddTestId, target_file: 'tests/consumer.unit.test.ts' },
] satisfies T.GraphChanges['artifacts']['set'];
void artifactBindings;

const testInputCorrectionApply = {
  protocol: 'spec-evolution/1',
  kind: 'apply',
  testInputCorrection: {
    inputFile: 'tests/fixtures/consumer-input.ts',
    testFile: 'tests/consumer.unit.test.ts',
    reason: 'The fixture is an input to the registered test',
  },
  decisions: [],
  graph: {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] },
    interfaces: { set: [], remove: [] },
    uses: { set: [], remove: [] },
  },
} satisfies Extract<T.EvolutionApply, { testInputCorrection: object }>;
const correctionRequest = { id: tddRootId, contextToken: 'opaque', evolution: testInputCorrectionApply };
const correctedTestInput: T.R<T.DocumentResult> = api.tdd.create(correctionRequest);
void correctedTestInput;

type GraphTestBinding = T.GraphChanges['tests']['set'][number];
type RequiredAcceptanceRun = T.AcceptanceStatus['required_runs'][number];
type GraphRunExecution = NonNullable<RequiredAcceptanceRun['execution']>;
const groupedExecution = {
  select: { group: 'unit_consumer' },
  after: [{ test: tddTestId, run: 'whole-file' }],
  prepare: ['build'],
  timeoutMs: 12000,
} satisfies GraphRunExecution;
const groupedRun = { id: 'grouped', scenario_chunk: null, execution: groupedExecution };
const directTestBinding = {
  test_chunk: tddTestId, kind: 'unit', subjects: [tddRootId], child_tests: [],
  unit_targets: [], test_tdd_roots: [],
  runs: [
    { id: 'whole-file', scenario_chunk: null, execution: { select: 'file' } },
    groupedRun,
  ],
} satisfies GraphTestBinding;
const legacyRun = { id: 'legacy', test_tdd_root: '[TDD]-consumer-test', scenario_chunk: null };
const legacyTestBinding = {
  test_chunk: tddTestId, kind: 'unit', subjects: [tddRootId], child_tests: [], unit_targets: [],
  test_tdd_roots: ['[TDD]-consumer-test'],
  runs: [legacyRun],
} satisfies GraphTestBinding;
const historicalRequiredRun: RequiredAcceptanceRun = {
  ...legacyRun, test_chunk: tddTestId,
};
const graphRequiredRun: RequiredAcceptanceRun = {
  ...groupedRun, test_chunk: tddTestId, file: 'tests/consumer.unit.test.ts',
};

async function readAcceptanceRuns(): Promise<void> {
  const result = await api.acceptance.show();
  if (!result.ok || !result.data.layered) return;
  for (const run of result.data.layered.required_runs) {
    const testFile: string | undefined = run.file;
    const selection: 'file' | { group: string } | undefined = run.execution?.select;
    const after: { test: string; run: string }[] | undefined = run.execution?.after;
    const prepare: string[] | undefined = run.execution?.prepare;
    const timeoutMs: number | undefined = run.execution?.timeoutMs;
    if (selection && selection !== 'file') {
      const group: string = selection.group;
      void group;
    }
    void testFile; void after; void prepare; void timeoutMs;
  }
}
void directTestBinding; void legacyTestBinding; void historicalRequiredRun; void graphRequiredRun; void readAcceptanceRuns;

async function readKnownRootDeliveries(
  version: string, output: 'memory' | 'file', action: 'write' | 'delete', useModel: boolean,
): Promise<void> {
  const prepareLegacy = {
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
  const prepareModel = {
    write: {
      memory: () => api.delivery.prepare({ version, tddRootId, contentMode: 'model' }),
      file: () => api.delivery.prepare({ version, tddRootId, output: 'file', contentMode: 'model' }),
    },
    delete: {
      memory: () => api.delivery.prepare({ version, tddRootId, artifactAction: 'delete', output: 'memory', contentMode: 'model' }),
      file: () => api.delivery.prepare({ version, tddRootId, artifactAction: 'delete', output: 'file', contentMode: 'model' }),
    },
  } satisfies {
    write: {
      memory: () => T.R<T.TddRootDelivery<T.ModelMemoryDelivery>>;
      file: () => T.R<T.TddRootDelivery<T.DeliveryPointer>>;
    };
    delete: {
      memory: () => T.R<T.TddRootDelivery<T.ModelDeletionMemory>>;
      file: () => T.R<T.TddRootDelivery<T.DeletionPointer>>;
    };
  };
  const prepare = useModel ? prepareModel : prepareLegacy;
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

async function readTestModelDeliveries(version: string): Promise<void> {
  for (const ownerChunkId of [fsdTestId, tddTestId]) {
    const memory = api.delivery.prepare({ version, ownerChunkId, output: 'memory', contentMode: 'model' });
    const file = api.delivery.prepare({ version, ownerChunkId, output: 'file', contentMode: 'model' });
    const asserted: [
      Assert<Equal<typeof memory, T.R<T.ModelMemoryDelivery>>>,
      Assert<Equal<typeof file, T.R<T.DeliveryPointer>>>,
    ] = [true, true];
    for (const delivery of [await memory, await file]) {
      if (!delivery.ok) continue;
      const data = delivery.data;
      if (data.owner_kind === 'fsd-test' || data.owner_kind === 'tdd-test') {
        const owner: [string, string, string, undefined] = [data.owner_chunk_id, data.owner_file, data.target_file, data.tdd_root];
        void owner;
      }
      if ('bundle_path' in data) {
        const bundlePath: string = data.bundle_path;
        void bundlePath;
      } else {
        const text: string = data.model_input.text;
        const sourceTexts: string[] = data.model_input.sources.map((_, index) => readModelSource(data.model_input, index));
        void text; void sourceTexts;
      }
      const receipt = await api.generation.registerReceipt({ generationToken: data.generation_token });
      if (receipt.ok) {
        // @ts-expect-error an owner selector yields a generic receipt token
        const root: string = receipt.data.tdd_root;
        readArtifactOwner(receipt.data);
        void root;
      }
    }
    void asserted;
  }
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
void readKnownRootDeliveries; void readTestModelDeliveries; void readGenericDeliveriesAndFindings;
void currentFindings; void legacyFinding;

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
void discussionModes; void readReferenceDiscussion; void readModelDiscussion; void readModelReview;
void referencedFile; void referencedMemory;
void currentContext; void currentCapabilities; void readCapabilities;
`;

describe("unit_api_types", () => {
  it("retains all 47 named methods and precise delivery, review, revert, inspection and guard results", async () => {
    const result = consumer(positive);
    expect(result.implementationReads).toEqual([]);
    expect(Object.keys(await import("ait-core")).sort()).toEqual(["createCoreApi", "dispatch"]);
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
// @ts-expect-error registration only accepts the literal true when visibility is declared
const falseVisibility = { ...internalInterface, project_public: false } satisfies T.InterfaceBinding;
// @ts-expect-error registration rejects strings even when they spell true
const stringVisibility = { ...internalInterface, project_public: 'true' } satisfies T.InterfaceBinding;
void falseVisibility; void stringVisibility;

// @ts-expect-error only the three declared wrapper issue reasons can be supplied
const unknownWrapperIssue: T.ProjectCheckResult = { ok: false, missing: [], wrapper_issue: 'unknown' };
// @ts-expect-error a wrapper issue cannot be null
const nullWrapperIssue: T.ProjectCheckResult = { ok: false, missing: [], wrapper_issue: null };
// @ts-expect-error compatibility is expressed by omitting the field
const undefinedWrapperIssue: T.ProjectCheckResult = { ok: false, missing: [], wrapper_issue: undefined };
void unknownWrapperIssue; void nullWrapperIssue; void undefinedWrapperIssue;

const runIdentity = { id: 'invalid', testChunkId: '[TDD]-consumer:TEST' };
// @ts-expect-error argv is an array of arguments, not a shell command string
const scalarArgv: T.AcceptanceRun = { ...runIdentity, argv: 'node tests/portable.mjs' };
// @ts-expect-error every argv element must be a string
const numericArgv: T.AcceptanceRun = { ...runIdentity, argv: ['node', 42] };
void scalarArgv; void numericArgv;
// @ts-expect-error a graph runner cannot be combined with a legacy command
api.acceptance.set({ ...graphAcceptanceInput, command: 'node tests/default.mjs' });
// @ts-expect-error every session argument must be a string
api.acceptance.set({ runner: { ...graphAcceptanceInput.runner, session: ['node', 42] } });
// @ts-expect-error a graph runner with a session cannot be combined with a legacy command
api.acceptance.set({ ...sessionAcceptanceInput, command: 'node tests/default.mjs' });
// @ts-expect-error a graph runner cannot be combined with a legacy plan
api.acceptance.set({ ...graphAcceptanceInput, plan: acceptancePlan });
// @ts-expect-error a plan on its own does not configure the legacy runner
api.acceptance.set({ plan: acceptancePlan });
// @ts-expect-error legacy graph runs with a test TDD root cannot use direct execution
const legacyWithExecution: T.TestBinding = { ...legacyTestBinding, runs: [{ ...legacyRun, execution: groupedExecution }] };
// @ts-expect-error a direct run does not take a legacy test TDD root alongside execution
const directWithTestRoot: T.TestBinding = { ...directTestBinding, runs: [{ ...groupedRun, test_tdd_root: legacyRun.test_tdd_root }] };
// @ts-expect-error group selection requires an object with the group name
const invalidGroupSelection: GraphRunExecution = { select: 'unit_consumer' };
// @ts-expect-error prerequisites use a test and run pair, not an unqualified run ID
const invalidAfter: GraphRunExecution = { ...groupedExecution, after: ['whole-file'] };
void legacyWithExecution; void directWithTestRoot; void invalidGroupSelection; void invalidAfter;
const id = '[PRD]-consumer';
const apply = { protocol: 'spec-evolution/1', kind: 'apply', decisions: [], graph } satisfies T.EvolutionApply;
// @ts-expect-error even explicit inline is restricted to analysis
api.prd.create({ id, contextToken: 'opaque', evolution: { ...apply, userRequest: 'change', contentMode: 'inline' } });
// @ts-expect-error references is restricted to analysis for document creates
api.fsd.create({ id: '[FSD]-consumer', contextToken: 'opaque', evolution: { ...apply, contentMode: 'references' } });
// @ts-expect-error references is restricted to analysis for decomposition
api.fsd.decompose({ parentSplit: ready.id, childRootId: '[FSD]-consumer-child', contextToken: 'opaque', evolution: { ...apply, contentMode: 'references' } });
// @ts-expect-error model input is restricted to analysis for PRD create
api.prd.create({ id, contextToken: 'opaque', evolution: { ...apply, userRequest: 'change', contentMode: 'model' } });
// @ts-expect-error model input is restricted to analysis for FSD create
api.fsd.create({ id: '[FSD]-consumer', contextToken: 'opaque', evolution: { ...apply, contentMode: 'model' } });
// @ts-expect-error model input is restricted to analysis for TDD create
api.tdd.create({ id: '[TDD]-consumer', contextToken: 'opaque', evolution: { ...apply, contentMode: 'model' } });
// @ts-expect-error model input is restricted to analysis for decomposition
api.fsd.decompose({ parentSplit: ready.id, childRootId: '[FSD]-consumer-child', contextToken: 'opaque', evolution: { ...apply, contentMode: 'model' } });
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
// @ts-expect-error the model capability is 1 when present
const wrongModelCapability: T.Capabilities = { ...oldCapabilities, model_input: 0 };
// @ts-expect-error graph execution is advertised as 1 when present
const wrongGraphCapability: T.Capabilities = { ...oldCapabilities, graph_test_execution: 0 };
const modelSource = { id: 'source', view: 'before', roles: ['ancestor'], ranges: [] } satisfies T.ModelInput['sources'][number];
// @ts-expect-error a model source range contains two numeric byte offsets
const wrongModelRange: T.ModelInput['sources'][number] = { ...modelSource, ranges: [[1, '4']] };
void missingTarget; void invalidBlockers; void missingBatch; void wrongCapability; void wrongTextRef;
void wrongModelCapability; void wrongGraphCapability; void wrongModelRange;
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

// @ts-expect-error PRD create cannot apply a test input correction
api.prd.create({ ...correctionRequest, id, evolution: { ...testInputCorrectionApply, userRequest: 'change' } });
// @ts-expect-error FSD create cannot apply a test input correction
api.fsd.create({ ...correctionRequest, id: '[FSD]-consumer' });
// @ts-expect-error FSD decomposition cannot apply a test input correction
api.fsd.decompose({ parentSplit: ready.id, childRootId: '[FSD]-consumer-child', contextToken: correctionRequest.contextToken, evolution: testInputCorrectionApply });

const correctionAnalysis = {
  protocol: 'spec-evolution/1', kind: 'analyze', testInputCorrection: testInputCorrectionApply.testInputCorrection,
} as const;
// @ts-expect-error TDD analysis cannot carry a test input correction
api.tdd.create({ id: tddRootId, evolution: correctionAnalysis });

const correctionMigration = {
  protocol: 'spec-migration/1', chunks: [boundMigration], artifacts: [], auxiliary_files: [],
} satisfies T.MigrationDispositions;
// @ts-expect-error a test input correction cannot include migration dispositions
api.tdd.create({ ...correctionRequest, evolution: { ...testInputCorrectionApply, migration: correctionMigration } });
// @ts-expect-error a test input correction cannot resolve a pending origin
api.tdd.create({ ...correctionRequest, evolution: { ...testInputCorrectionApply, originId: 'pending-origin', originResolution } });

const correctionDecision = {
  id: tddRootId, action: 'modify', content: 'Revised test design', reason: 'Update the design',
} satisfies T.Decision;
// @ts-expect-error a test input correction requires an empty decisions tuple
api.tdd.create({ ...correctionRequest, evolution: { ...testInputCorrectionApply, decisions: [correctionDecision] } });
const correctionGraphEdit = {
  ...testInputCorrectionApply.graph, artifacts: { set: artifactBindings, remove: [] },
} satisfies T.GraphChanges;
// @ts-expect-error a test input correction requires empty graph edits
api.tdd.create({ ...correctionRequest, evolution: { ...testInputCorrectionApply, graph: correctionGraphEdit } });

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
const reviewSubmission: T.InterfaceReviewSubmission = {
  protocol: 'interface-review/1', mutationId: 'review', requestFingerprint: 'fingerprint',
  reviewer: { kind: 'human', identity: 'reviewer' }, items: [],
};
// @ts-expect-error selecting model input requires a read-only review request
api.fsd.confirm({ contentMode: 'model' });
// @ts-expect-error a review submission cannot select a model carrier
api.fsd.confirm({ reviewContext: false, review: reviewSubmission, contentMode: 'model' });
// @ts-expect-error a model review request cannot carry a submission
api.fsd.confirm({ reviewContext: true, review: reviewSubmission, contentMode: 'model' });
// @ts-expect-error read-only interface review supports model or the default carrier
api.fsd.confirm({ reviewContext: true, contentMode: 'references' });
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
// @ts-expect-error model delivery still requires a single selector
api.delivery.prepare({ tddRootId, ownerChunkId: tddTestId, contentMode: 'model' });
// @ts-expect-error the two status selectors are mutually exclusive
api.generation.status({ version: 'v1.0', tddRootId, ownerChunkId: tddTestId });
// @ts-expect-error a verification finding for a TEST cannot carry a TDD root field
const testFindingWithRoot: T.GenerationVerification['findings'][number] = { ...fsdTestFinding, tdd_root: tddRootId };
void testFindingWithRoot;

// @ts-expect-error one target binding accepts a single owner selector
const conflictingBinding: T.ArtifactInput = { owner_chunk: tddTestId, tdd_root: tddRootId, target_file: 'tests/consumer.unit.test.ts' };
void conflictingBinding;
// @ts-expect-error ordinary confirmation accepts only its business version
api.version.confirm({ version: 'v1.0', mutationId: 'legacy-mutation' });
// @ts-expect-error inspection accepts the business version and review selection
api.version.inspect({ version: 'v1.0', recoveryId: 'legacy-recovery' });

async function readDynamicDiscussion(contentMode: T.ContentMode): Promise<void> {
  const result = await api.prd.create({ id, evolution: {
    protocol: 'spec-evolution/1', kind: 'analyze', userRequest: 'change', contentMode,
  } });
  if (!result.ok) return;
  // @ts-expect-error a dynamic result needs narrowing before reading inline text
  const prematureBackground: string = result.data.background;
  // @ts-expect-error a dynamic result needs narrowing before reading the reference table
  const prematureTexts: string[] = result.data.texts;
  // @ts-expect-error a dynamic result needs narrowing before reading model input
  const prematureModel: T.ModelInput = result.data.model_input;
  if (result.data.mode === 'discussion-context') {
    const background: string = result.data.background;
    void background;
  } else if (result.data.mode === 'discussion-context-references') {
    const texts: string[] = result.data.texts;
    void texts;
  } else if (result.data.mode === 'discussion-context-model') {
    const modelText: string = result.data.model_input.text;
    void modelText;
  }
  void prematureBackground;
  void prematureTexts;
  void prematureModel;
}
void readDynamicDiscussion;

async function misuseModelDelivery(): Promise<void> {
  const memory = await api.delivery.prepare({ ownerChunkId: tddTestId, contentMode: 'model' });
  if (memory.ok) {
    // @ts-expect-error bundle paths are exclusive to file delivery
    void memory.data.bundle_path;
  }
  const file = await api.delivery.prepare({ ownerChunkId: fsdTestId, output: 'file', contentMode: 'model' });
  if (file.ok) {
    // @ts-expect-error the model carrier for file delivery is read from the bundle path
    void file.data.model_input;
  }
}
void misuseModelDelivery;

async function misusePreview(): Promise<void> {
  const result = await api.version.revert({ version: 'v1.0', preview: true });
  if (result.ok) {
    // @ts-expect-error a preview result cannot be consumed as an executed rollback
    const executed: T.VersionRevertResult = result.data;
    void executed;
  }
}
async function misuseExecution(): Promise<void> {
  const result = await api.version.revert({ version: 'v1.0', confirm: true });
  if (result.ok) {
    // @ts-expect-error an executed rollback has no preview projection
    const previewResult: T.RollbackPreview = result.data;
    void previewResult;
  }
}
void misusePreview;
void misuseExecution;

// @ts-expect-error only delivery.prepare issues generation tokens through the package root
import { issueGenerationToken } from 'ait-core';
// @ts-expect-error repository checkpoint execution is internal
import { commitSpecificationCheckpoint } from 'ait-core';
// @ts-expect-error callers consume the opaque token and its public delivery identity
import type { GenerationTokenPayload } from 'ait-core';
// @ts-expect-error receipt storage and public receipt results are distinct contracts
import type { StoredGenerationReceipt } from 'ait-core';
// @ts-expect-error persisted transaction records are internal
import type { RecoveryJournal } from 'ait-core';
void issueGenerationToken;
void commitSpecificationCheckpoint;
`);
    expect(result.implementationReads).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });
});
