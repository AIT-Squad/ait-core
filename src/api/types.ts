/** Public, transport-independent contracts. All imports and exports are type-only. */
import type {
  BaselineIndex,
  GenerationReceipt as StoredGenerationReceipt,
  GenerationVerification as StoredGenerationVerification,
  SpecGraph,
  VersionPhase,
} from "../doc-model/schemas.js";
import type { ModelInput } from "../context/sources.js";
import type { Snapshot as ConfigurationSnapshot } from "../foundation/config-types.js";
import type { InitResult as LegacyInitResult } from "../init/init-manager.js";
import type { CloneInput, CloneResult } from "../init/clone-manager.js";
import type { GitCredentialHandler } from "../git/types.js";
import type {
  RepositoriesResult,
  SetRepositoriesInput,
} from "../init/repository-config.js";
import type { GovernanceFinding } from "../new-model/governance.js";
import type {
  ConfirmResult as LegacyLayerConfirmResult,
  DiscussionContextResult as LegacyDiscussionResult,
  WrittenResult as LegacyWrittenResult,
  DecomposeWritten as LegacyDecomposeWrittenResult,
  RevertResult as LegacyLayerRevertResult,
} from "../new-model/model-manager.js";
import type { Violation } from "../new-model/validator.js";
import type { GuardDecision } from "../orchestration/guard-decisions.js";
import type { SessionContext as LegacySessionContext } from "../orchestration/session-context.js";
import type { SearchHit } from "../search/keyword-search.js";
import type { EdgeRel, ViewEdge } from "../specgraph/graph-model.js";
import type { ImpactResult } from "../specgraph/queries.js";
import type { MergeResult as LegacyVersionMergeResult } from "../versioning/merge-engine.js";
import type { PushReport as LegacyPushReport } from "../versioning/publish.js";
import type {
  AcceptanceOutcome as LegacyAcceptanceResult,
  BackfillRevertTagsResult as BackfillTagsResult,
  ConfirmResult as LegacyVersionConfirmResult,
  RevertResult as LegacyVersionRevertResult,
} from "../versioning/version-manager.js";
import type {
  InterfaceReviewContext,
  InterfaceReviewStatus,
  InterfaceReviewSubmission,
} from "../evidence/interface-review.js";

export type {
  BaselineChunkEntry,
  BaselineIndex,
  Edge as StoredEdge,
  Spec,
  SpecGraph,
  VersionPhase,
} from "../doc-model/schemas.js";
export type { ModelInput } from "../context/sources.js";
export type { CloneInput, ClonedRepository, CloneResult } from "../init/clone-manager.js";
export type {
  GitAuthenticationOptions,
  GitCredentialHandler,
  GitCredentialRequest,
  GitCredentialResponse,
} from "../git/types.js";
export type {
  RepositoriesConfig,
  RepositoriesResult,
  RepositoryReference,
  SetRepositoriesInput,
} from "../init/repository-config.js";
export type { GovernanceFinding } from "../new-model/governance.js";
export type {
  EdgeRef,
  SkipContextAudit,
} from "../new-model/model-manager.js";
export type { Violation } from "../new-model/validator.js";
export type { GuardDecision } from "../orchestration/guard-decisions.js";
export type { LayerCounts } from "../orchestration/session-context.js";
export type { SearchHit } from "../search/keyword-search.js";
export type { EdgeRel, ViewEdge } from "../specgraph/graph-model.js";
export type { ImpactResult } from "../specgraph/queries.js";
export type { PushResult } from "../versioning/publish.js";
export type {
  BackfillRevertTagsResult as BackfillTagsResult,
  BackfillSkip,
  BackfillSkipReason,
} from "../versioning/version-manager.js";
export type {
  InterfaceReviewCriterion,
  ReviewScenarioKind,
  ReviewAnchor,
  ReviewScenario,
  InterfaceReviewCheck,
  InterfaceReviewItem,
  InterfaceReviewSubmission,
  InterfaceReviewSource,
  InterfaceReviewTarget,
  InterfaceReviewContext,
  InterfaceReviewStatus,
} from "../evidence/interface-review.js";

export interface FailureIssue {
  code: string;
  message: string;
  chunk_id?: string;
  file?: string;
}

export interface FailureDetails {
  effect: "none" | "rolled_back" | "partial";
  retryable: boolean;
  issues: FailureIssue[];
}

export interface ApiFailure {
  ok: false;
  code: string;
  error: string;
  details?: FailureDetails;
}

/** Runtime validation enforces this reserved code's absence of details. */
export interface TransportResultUnknown {
  ok: false;
  code: "TRANSPORT_RESULT_UNKNOWN";
  error: string;
  details?: never;
}

export type ApiResult<T extends object> =
  | { ok: true; data: T }
  | ApiFailure;

export type R<T extends object> = Promise<ApiResult<T>>;

/** Generic argv result; named API methods retain their precise business DTO. */
export type CoreResult = ApiResult<Record<string, unknown>>;

/** Only the CLI uses this projection; the API always returns the complete DTO. */
export interface CliPresentation {
  format: "yaml" | "json";
  projection: "baseline-items";
}

export type CliDispatchResult =
  | { ok: true; data: Record<string, unknown>; presentation?: CliPresentation }
  | ApiFailure;

export type ProgressStage =
  | "read"
  | "validate"
  | "assemble"
  | "write_bundle"
  | "register_delivery"
  | "acceptance"
  | "git"
  | "persist";

export type ProgressStatus = "started" | "completed" | "failed";

export interface CoreProgressEvent {
  operationId: string;
  operation: string;
  stage: ProgressStage;
  status: ProgressStatus;
}

export interface CoreApiOptions {
  onProgress?: (event: CoreProgressEvent) => void;
  onCredential?: GitCredentialHandler;
  gitUsername?: string;
}

export type Direction = "in" | "out" | "both";
export type LayerScope = "prd" | "fsd" | "tdd";
export type SearchScope = "baseline" | "all";
export type StateFormat = "markdown" | "json";
export type GitAvailability = "committed" | "unavailable";

export interface InitInput {
  name?: string;
  check?: boolean;
  refreshWrapper?: boolean;
}

export interface VersionInput {
  version: string;
}

export interface OptionalVersionInput {
  version?: string;
}

export interface VersionRevertInput extends VersionInput {
  confirm?: boolean;
  rollback?: RollbackScope;
  preview?: boolean;
  expectedFingerprint?: string;
}

export interface VersionCreateInput extends VersionInput {
  migration?: MigrationRequest;
}

export type VersionMutationInput = VersionInput;

export interface InspectVersionInput extends VersionInput {
  includeReviewContext?: boolean;
}

export type VersionInspectInput = InspectVersionInput;

/** Compatibility input; new-profile writers use the controlled branches. */
export interface LegacyDocumentInput {
  id: string;
  parent?: string;
  content?: string;
  action?: "add" | "modify";
  overrides?: string;
  contextToken?: string;
  skipContext?: boolean;
  file?: string;
}

type ControlledInput<T, Request, Apply extends EvolutionApply = OrdinaryEvolutionApply> =
  | (T & { evolution?: never })
  | (Omit<T, "content" | "action" | "overrides" | "skipContext" | "contextToken"> & {
      content?: never;
      action?: never;
      overrides?: never;
      skipContext?: never;
    } & (
      | { evolution: EvolutionAnalyze & Request; contextToken?: never }
      | { evolution: Apply & Request; contextToken: string }
    ));

export type DocumentInput = ControlledInput<LegacyDocumentInput, { userRequest?: never }>;

type TddInput = ControlledInput<LegacyDocumentInput, { userRequest?: never }, EvolutionApply>;

export type PrdInput = ControlledInput<Omit<LegacyDocumentInput, "parent">, {
  userRequest: string;
  originId?: never;
  originResolution?: never;
}>;

export type LegacyDecomposeInput = Omit<LegacyDocumentInput, "id" | "parent"> & {
  parentSplit: string;
  childRootId: string;
};

export type DecomposeInput = ControlledInput<LegacyDecomposeInput, { userRequest?: never }>;

export type LayerRevertInput = Record<string, never>;

export type FsdConfirmInput =
  | { reviewContext: true; contentMode?: "model"; review?: never }
  | { reviewContext?: false; contentMode?: never; review?: InterfaceReviewSubmission };

export type ArtifactOwnerIdentity =
  | { tdd_root: string; owner_chunk_id?: never; owner_file?: never; owner_kind?: never }
  | { tdd_root: string; owner_chunk_id: string; owner_file: string; owner_kind: "tdd-root" }
  | { tdd_root?: never; owner_chunk_id: string; owner_file: string; owner_kind: "fsd-test" | "tdd-test" };

export type GenerationReceipt = ArtifactOwnerIdentity & Pick<
  StoredGenerationReceipt,
  "version" | "target_file" | "bundle_sha256" | "artifact_sha256" | "generated_at"
>;

export interface GenerationVerification extends Pick<StoredGenerationVerification, "enforcement" | "passed"> {
  findings: (ArtifactOwnerIdentity & Pick<
    StoredGenerationVerification["findings"][number],
    "code" | "target_file" | "message"
  >)[];
}

export type TddRootGenerationToken = string & {
  readonly __aitTddRootGenerationToken: unique symbol;
};

export type TddRootDelivery<T extends object> = T & {
  tdd_root: string;
  generation_token: TddRootGenerationToken;
};

export type TddRootGenerationStatus = Omit<GenerationStatus, "items" | "retirements" | "pending_origin_targets"> & {
  items: (GenerationItemStatus & { tdd_root: string })[];
  retirements?: (RetirementStatus & { tdd_root: string })[];
  pending_origin_targets?: (PendingOriginTarget & { tdd_root: string })[];
};

export type ContentMode = "inline" | "references" | "model";

export type DeliveryPrepareInput = (
  | { tddRootId: string; ownerChunkId?: never }
  | { ownerChunkId: string; tddRootId?: never }
) & {
  contentMode?: ContentMode;
  version?: string;
  output?: "memory" | "file";
  artifactAction?: "delete";
};

export interface GraphQueryInput {
  target: string;
  direction?: Direction;
  rels?: EdgeRel[];
  version?: string;
  /** Defaults to false; original edges remain separate from current edges. */
  includePendingOrigins?: boolean;
}

/** This graph-only flag is not accepted by ordinary state/version inputs. */
export interface GraphExportInput {
  version?: string;
  includePendingOrigins?: boolean;
}

export interface GraphImpactInput {
  target: string;
}

export interface SearchInput {
  query: string;
  scope?: SearchScope;
  regexp?: boolean;
}

export interface BaselineSummaryInput {
  scope?: LayerScope;
}

export interface StateSaveInput extends OptionalVersionInput {
  format?: StateFormat;
}

export type AcceptanceSetInput =
  | { command: string; plan?: AcceptancePlan; runner?: never }
  | { runner: NonNullable<ConfigurationSnapshot["testRunner"]>; command?: never; plan?: never };

export interface PushInput {
  dryRun?: boolean;
}

export interface GenerationReceiptInput {
  generationToken: string;
  artifactAction?: "delete";
}

export type GenerationStatusInput = VersionInput & (
  | { tddRootId?: string; ownerChunkId?: never }
  | { ownerChunkId: string; tddRootId?: never }
);

export interface GuardEvaluateInput {
  toolName: string;
  input: unknown;
}

export interface DocumentVersionResult {
  version: string;
}

export interface ProjectCheckResult {
  ok: boolean;
  missing: string[];
  wrapper_issue?: "missing" | "not_executable" | "mismatch";
  project_model?: ProjectModel | null;
  specification_state?: SpecificationState;
}

export type ProjectModel = "legacy-v019" | Profile;
export type SpecificationState = "uninitialized" | "empty" | "populated" | "invalid";

export type InitResult = LegacyInitResult & {
  project_model?: ProjectModel | null;
  specification_state?: SpecificationState;
};

export type InitResponse = InitResult | ProjectCheckResult;

export interface VersionCreateResult {
  version: string;
  created_at: string;
  based_on: string | null;
  graph_schema?: "ait-specgraph/1" | "ait-specgraph/2";
  interface_profile?: Profile;
  migration?: MigrationVersion;
}

export interface VersionCommitResult {
  committed: string[];
  changes: string[];
}

export interface VersionStatus {
  version: string;
  phase: VersionPhase;
  working: string[];
  staged: string[];
  committed: string[];
  by_action: Record<string, number>;
  graph_schema?: "ait-specgraph/1" | "ait-specgraph/2";
  pending_origins?: PendingOriginView[];
}

export type DeliveryMetadata = ArtifactOwnerIdentity & {
  sha256: string;
  bytes: number;
  version: string | null;
  target_file: string;
  source_file: string;
  generation_token: string;
};

export type MemoryDelivery = DeliveryMetadata & {
  content: string;
  target_state: "loaded" | "absent" | "unreadable";
};

/** The model mode exposes the parsed carrier; file delivery retains the same pointer. */
export type ModelMemoryDelivery = DeliveryMetadata & {
  model_input: ModelInput;
  target_state: "loaded" | "absent" | "unreadable";
};

export type DeliveryPointer = DeliveryMetadata & {
  bundle_path: string;
};

export interface DepsResult extends PendingGraphExtension {
  found: boolean;
  target: string;
  direction: Direction;
  edges: ViewEdge[];
}

export interface ValidationReport {
  version: string;
  passed: boolean;
  violations: Violation[];
  policy_violations: GovernanceFinding[];
  warnings: GovernanceFinding[];
  target_file_missing: GovernanceFinding[];
  derives_residue: GovernanceFinding[];
}

export interface SearchResult {
  query: string;
  count: number;
  hits: SearchHit[];
}

export interface BaselineSummaryItem {
  id: string;
  heading: string;
  summary: string | null;
}

export interface BaselineSummary {
  scope: "all" | LayerScope;
  items: BaselineSummaryItem[];
}

export interface BaselineStats {
  docs: { prd: number; fsd: number; tdd: number };
  chunks: number;
  edges: Record<EdgeRel, number>;
  versions: string[];
}

export interface StatePanel {
  version: string;
  title: string | null;
  phase: string;
  prd_locked: boolean;
  impl_locked: boolean;
  merged: boolean;
  working: string[];
  staged: string[];
  committed: string[];
  by_action: Record<string, number>;
  prd_chunks: string[];
  fsd_chunks: string[];
  tdd_chunks: string[];
  pending_origins?: PendingOriginView[];
  counts: {
    working: number;
    staged: number;
    committed: number;
    prd: number;
    fsd: number;
    tdd: number;
  };
}

export interface MarkdownState {
  version: string;
  format: "markdown";
  content: string;
  pending_origins?: PendingOriginView[];
}

export type SessionContext = LegacySessionContext & { pending_origins?: PendingOriginView[] };

export type StateSaveResult = (StatePanel | MarkdownState) & { saved_to: string };

export interface AcceptanceConfigResult {
  command: string | null;
  layered?: AcceptanceStatus;
}

export interface VersionSummary {
  version: string;
  title: string | null;
  phase: VersionPhase;
  merged: boolean;
  created_at: string;
  merged_at: string | null;
  based_on: string | null;
}

export interface VersionListResult {
  versions: VersionSummary[];
}

export interface VersionInspection {
  version: string;
  phase: VersionPhase;
  based_on: string | null;
  confirmation: {
    state: "missing" | "valid" | "stale" | "not_applicable";
    plan_fingerprint: string | null;
    current_fingerprint: string | null;
    planned_operations: number;
  };
  bindings: {
    docs_ref: string | null;
    docs_commit: string | null;
    code_base: string | null;
    code_result: string | null;
    docs_anchor_resolvable: boolean | null;
    host_anchor_resolvable: boolean | null;
  };
  recovery: {
    state: "none" | "recorded";
    phase: "prepared" | "applying" | "compensating" | "recovery_pending" | null;
    diagnostic: string | null;
  };
}

export type GenerationItemStatus = ArtifactOwnerIdentity & {
  target_file: string;
  delivery_present: boolean;
  receipt_present: boolean;
  artifact_state: "loaded" | "absent" | "unreadable";
  artifact_sha256: string | null;
  receipt_artifact_sha256: string | null;
  findings: Array<{ code: string; message: string }>;
};

export interface GenerationStatus {
  version: string;
  enforcement: "report" | "block";
  items: GenerationItemStatus[];
  retirements?: RetirementStatus[];
  /** Unresolved sources are not approved artifact deletion obligations. */
  pending_origin_targets?: PendingOriginTarget[];
}

export interface EffectiveGovernancePolicy {
  generation_receipts: { enforcement: "report" | "block" };
  target_file_existence: { enforcement: "warn" | "block" };
  derives_residue: { enforcement: "warn" | "block" };
  artifact_scopes: Array<{
    prefix: string;
    parent_suffix: string;
    enforcement: "warn" | "block";
    exempt_paths: string[];
    exempt_test_splits: string[];
  }>;
  capabilities?: Capabilities;
  migration?: MigrationPreflight;
}

export type Profile = "spec-evolution/1";

/** Presence of a capability is a verified runtime promise, not version guessing. */
export interface Capabilities {
  spec_evolution: 1;
  structured_graph: 1;
  layered_acceptance: 1;
  scoped_revert: 1;
  failure_details: 1;
  interface_review: 1;
  publication_details: 1;
  legacy_migration: 1;
  chunk_readiness?: 1;
  context_references?: 1;
  model_input?: 1;
  direct_test_artifacts?: 1;
  graph_test_execution?: 1;
  package_version: string;
}

export interface Placement {
  file: string;
  after_chunk: string | null;
}

export interface NodeInput {
  id: string;
  file: string;
  layer: DocLayer;
  containing_chunk: string | null;
  role: "root" | "responsibility" | "test";
}

export type DocLayer = "prd" | "fsd" | "tdd";

export type Decision = { id: string; reason: string } & (
  | { action: "add"; content: string; placement: Placement }
  | { action: "modify"; before_hash?: string; content: string; placement?: Placement }
);

export interface EdgeInput {
  src: string;
  dst: string;
  rel: EdgeRel;
}

export type ArtifactInput = (
  | { tdd_root: string; owner_chunk?: never }
  | { owner_chunk: string; tdd_root?: never }
) & {
  target_file: string;
};

interface TestRunExecution {
  select: "file" | { group: string };
  after?: { test: string; run: string }[];
  prepare?: string[];
  timeoutMs?: number;
}

export type TestBinding = {
  test_chunk: string;
  kind: "unit" | "module";
  subjects: string[];
  child_tests: string[];
  unit_targets: string[];
} & (
  | {
      test_tdd_roots: string[];
      runs: { id: string; test_tdd_root: string; scenario_chunk: string | null; execution?: never }[];
    }
  | {
      test_tdd_roots: [];
      runs: { id: string; test_tdd_root?: never; scenario_chunk: string | null; execution?: TestRunExecution }[];
    }
);

export interface InterfaceBinding {
  boundary_chunk: string;
  symbol: string;
  definition_chunk: string;
  implementation_chunk: string;
  project_public?: true;
}

export interface DependencyUse {
  consumer_chunk: string;
  provider_chunk: string;
  symbols: string[];
  boundary_consumer: string;
  boundary_provider: string;
}

export interface GraphChanges {
  nodes: { set: NodeInput[]; remove: string[] };
  add: EdgeInput[];
  remove: EdgeInput[];
  artifacts: { set: ArtifactInput[]; remove: string[] };
  tests: { set: TestBinding[]; remove: string[] };
  interfaces: {
    set: InterfaceBinding[];
    remove: { boundary_chunk: string; symbol: string }[];
  };
  uses: {
    set: DependencyUse[];
    remove: { consumer_chunk: string; provider_chunk: string; symbol: string }[];
  };
}

export interface EvolutionAnalyze {
  protocol: Profile;
  kind: "analyze";
  contentMode?: "inline";
  userRequest?: string;
  includeChunkIds?: string[];
  /** Zero or one frozen unowned artifact path; migration TDD current scope only. */
  includeArtifactPaths?: string[];
  originId?: string;
  originResolution?: never;
  decisions?: never;
  graph?: never;
  migration?: never;
  testInputCorrection?: never;
}

type EvolutionApplyFields = {
  protocol: Profile;
  kind: "apply";
  contentMode?: never;
  userRequest?: string;
  includeChunkIds?: string[];
  /** Must match the original analyze selection and context token. */
  includeArtifactPaths?: string[];
};

type OrdinaryEvolutionApply = EvolutionApplyFields & {
  decisions: Decision[];
  graph: GraphChanges;
  migration?: MigrationDispositions;
  testInputCorrection?: never;
} & (
  | { originId?: never; originResolution?: never }
  | { originId: string; originResolution: OriginResolutionInput }
);

type EmptyGraphChanges = {
  [Section in keyof GraphChanges]: GraphChanges[Section] extends unknown[]
    ? []
    : { [Edit in keyof GraphChanges[Section]]: [] };
};

type TestInputCorrectionApply = EvolutionApplyFields & {
  /** These three strings must be nonempty. Only tdd.create accepts this branch. */
  testInputCorrection: { inputFile: string; testFile: string; reason: string };
  decisions: [];
  graph: EmptyGraphChanges;
  migration?: never;
  originId?: never;
  originResolution?: never;
};

export type EvolutionApply = OrdinaryEvolutionApply | TestInputCorrectionApply;

export interface OriginResolutionInput {
  action: "retain" | "modify" | "delete";
}

export type EvolutionInput = EvolutionAnalyze | EvolutionApply;

export interface SourceItem {
  id: string;
  file: string;
  version: string;
  view: "before" | "current";
  state: "active" | "retiring";
  hash: string;
  content: string;
  roles: ("requirement" | "ancestor" | "target" | "dependency" | "test")[];
  origins: string[];
  projection: "document" | "content" | "public-interface";
  covered_chunks: { id: string; file: string; version: string; hash: string }[];
  continuation?: { origin_id: string; status: "pending-origin" };
}

/** Source identity and byte ranges only; full original text stays in SourceItem. */
export interface PendingOriginView {
  id: string;
  status: "pending-origin";
  version: { kind: "baseline" } | { kind: "version"; id: string };
  source_revision: string;
  slice_id: string;
  root_id: string;
  file: string;
  layer: "fsd" | "tdd";
  document_sha256: string;
  isolation: { kind: "structural" | "dependency"; provider_roots: string[] };
  chunks: {
    id: string;
    file: string;
    document_sha256: string;
    range: { id: string; startByte: number; endByte: number; sha256: string };
  }[];
  artifact: { tdd_root: string; target_file: string } | null;
  caused_by: { base_revision: string; changes_sha256: string; layer: DocLayer };
}

export interface PendingOriginEdge {
  origin_id: string;
  version: { kind: "baseline" } | { kind: "version"; id: string };
  source_revision: string;
  src: string;
  dst: string;
  rel: EdgeRel;
}

/** These optional fields are omitted unless the graph query explicitly asks. */
export interface PendingGraphExtension {
  pending_origins?: PendingOriginView[];
  origin_edges?: PendingOriginEdge[];
}

export type GraphExportResult = SpecGraph & PendingGraphExtension;

export type PendingOriginTarget = ArtifactOwnerIdentity & {
  origin_id: string;
  target_file: string;
  status: "blocked-pending-origin";
};

export interface PendingScope {
  root_id: string;
  file: string;
  layer: DocLayer;
  causes: string[];
  reason: string;
  targets?: {
    id: string;
    state: "ready" | "blocked";
    blocked_by: string[];
    sources: {
      source_id: string;
      confirmation_id: string | null;
      batch_id: string;
    }[];
  }[];
}

export interface EvolutionContext {
  protocol: Profile;
  original_request: string;
  source_revision: string;
  /** Present for ordinary FSD/TDD analysis. An empty array means no related confirmed changes. */
  upstream_changes?: {
    batch_id: string;
    source_id: string;
    source_revision: string;
    revision: string;
    target_ids: string[];
    reasons: string[];
    before: string | null;
    after: string | null;
  }[];
  scope: { root_id: string; file: string; layer: DocLayer };
  required_decisions: { id: string; before_hash: string }[];
  sources: SourceItem[];
  relations: EdgeInput[];
  before_relations: EdgeInput[];
  pending: PendingScope[];
  bindings: { artifacts: ArtifactInput[]; tests: TestBinding[] };
  before_bindings: { artifacts: ArtifactInput[]; tests: TestBinding[] };
  interfaces: InterfaceBinding[];
  dependency_uses: DependencyUse[];
  before_interfaces: InterfaceBinding[];
  before_dependency_uses: DependencyUse[];
  required_test_targets: string[];
  allowed_new_root: string;
  migration?: MigrationContext;
  pending_origins?: PendingOriginView[];
}

export interface EvolutionApplied {
  protocol: Profile;
  revision: string;
  decisions: { id: string; action: "add" | "modify" }[];
  pending: PendingScope[];
  staged_deletions: string[];
  migration?: MigrationProgress;
  pending_origins?: PendingOriginView[];
}

export interface MigrationRequest {
  protocol: "spec-migration/1";
  baselineFingerprint: string;
}

export interface MigrationVersion {
  protocol: "spec-migration/1";
  baseline_fingerprint: string;
  source_profile: "legacy-v019" | "spec-evolution/1";
  source_graph_schema?: "ait-specgraph/1";
  target_graph_schema?: "ait-specgraph/2";
  target_profile: Profile;
}

export interface MigrationDispositions {
  protocol: "spec-migration/1";
  chunks: {
    source_id: string;
    before_hash: string;
    action: "retain" | "replace" | "retire";
    target_ids: string[];
    reason: string;
  }[];
  artifacts: ({
    source_path: string;
    before_sha256: string;
    action: "reuse" | "regenerate" | "retire";
    reason: string;
  } & (
    | { target_tdd_root: string | null; target_owner_chunk?: never }
    | { target_owner_chunk: string | null; target_tdd_root?: never }
  ))[];
  auxiliary_files: {
    path: string;
    before_sha256: string;
    action: "keep" | "archive";
    reason: string;
  }[];
}

/** Complete original file bytes and source identity, separate from chunk sources. */
export interface MigrationArtifactSource {
  path: string;
  sha256: string;
  byte_length: number;
  mode: number;
  encoding: "utf8" | "base64";
  content: string;
  host_commit: string;
}

export interface MigrationContext extends MigrationVersion {
  sources: { id: string; file: string; layer: DocLayer; content: string; hash: string }[];
  edges: EdgeInput[];
  required_dispositions: { id: string; file: string; layer: DocLayer; hash: string }[];
  artifacts: { path: string; sha256: string; old_tdd_root: string | null }[];
  /** Present only for one valid nonempty includeArtifactPaths selection. */
  artifact_sources?: MigrationArtifactSource[];
  auxiliary_files: { path: string; sha256: string }[];
  dispositions: MigrationDispositions;
}

export interface MigrationProgress {
  protocol: "spec-migration/1";
  baseline_fingerprint: string;
  pending_source_ids: string[];
  pending_artifacts: string[];
  pending_auxiliary_files: string[];
  observation: {
    revision: string;
    host_commit: string;
    docs_commit: string;
    spec_revision: string;
    config_revision: string;
  };
  artifact_states: ({
    source_path: string;
    action: "reuse" | "regenerate" | "retire";
    status: "pending" | "verified" | "stale";
    before_sha256: string;
    current_sha256: string | null;
    evidence_id: string | null;
  } & (
    | { target_tdd_root: string | null; target_owner_chunk?: never }
    | { target_owner_chunk: string | null; target_tdd_root?: never }
  ))[];
}

export interface MigrationPreflight {
  source_profile: "legacy-v019" | "spec-evolution/1";
  source_graph_schema?: "ait-specgraph/1";
  target_graph_schema?: "ait-specgraph/2";
  target_profile: Profile;
  baseline_fingerprint: string;
  eligible: boolean;
  blockers: { code: string; message: string }[];
}

export interface AcceptanceRun {
  id: string;
  testChunkId: string;
  /** Explicit shell command. Omit both command and argv to use the configured default. */
  command?: string;
  /** Tool name followed by literal arguments. Mutually exclusive with command. */
  argv?: string[];
  after?: string[];
  timeoutMs?: number;
}

export interface AcceptancePlan {
  protocol: Profile;
  /** Input templates may use "current". Returned plans record the actual version. */
  version: string;
  runs: AcceptanceRun[];
}

export interface TestEvidence {
  evidence_id: string;
  plan_id: string;
  test_chunk: string;
  run_id: string;
  status: "passed" | "failed" | "not_run" | "skipped" | "stale";
  source_fingerprint: string;
  exit_code: number | null;
  signal: string | null;
  reason: string | null;
  started_at: string | null;
  finished_at: string | null;
  log_ref: string | null;
}

export interface AcceptanceStatus {
  protocol: Profile;
  version: string;
  plan_fingerprint: string | null;
  required_targets: string[];
  uncovered_targets: string[];
  required_runs: {
    id: string;
    test_chunk: string;
    test_tdd_root?: string;
    scenario_chunk: string | null;
    /** Project-relative test file resolved from the graph. */
    file?: string;
    execution?: TestRunExecution;
  }[];
  uncovered_runs: string[];
  plan: AcceptancePlan | null;
  evidence: TestEvidence[];
  complete: boolean;
}

export type AcceptanceResult = LegacyAcceptanceResult & { layered?: AcceptanceStatus };
export type AcceptanceOutcome = AcceptanceResult;
export type VersionConfirmResult = Omit<LegacyVersionConfirmResult, "acceptance" | "generation_receipts"> & {
  acceptance: AcceptanceResult;
  generation_receipts: GenerationVerification;
};

export type VersionMergeResult = Omit<LegacyVersionMergeResult, "generation_receipts"> & {
  generation_receipts: GenerationVerification;
};

export type RollbackScope =
  | { kind: "version"; tddRootIds?: never; ownerChunkIds?: never }
  | { kind: "artifacts"; tddRootIds: string[]; ownerChunkIds?: never }
  | { kind: "artifacts"; ownerChunkIds: string[]; tddRootIds?: never };

export interface RollbackPreview {
  version: string;
  preview: true;
  scope: RollbackScope;
  paths: string[];
  fingerprint: string;
  issues: { code: string; message: string }[];
  repositories: {
    name: "docs" | "host";
    directory: string;
    current_commit: string | null;
    target_commit: string;
    changed_paths: string[];
  }[];
  binding: { docs_commit: string; code_commit: string; docs_ref: string } | null;
}

export interface RollbackResult {
  kind: "version" | "artifacts" | "layer";
  layer?: DocLayer;
  restored_files: string[];
  invalidated_tdds: string[];
  invalidated_tests: string[];
  remote_changed: false;
}

export type VersionRevertResult = LegacyVersionRevertResult & { rollback?: RollbackResult };
export type LayerConfirmResult = LegacyLayerConfirmResult & {
  /** IDs of the change batches confirmed by this call. Legacy results may omit this field. */
  confirmed_batches?: string[];
  interface_review?: InterfaceReviewStatus;
};
export type LayerRevertResult = LegacyLayerRevertResult & { rollback?: RollbackResult };
export type TextRef = {
  text_index: number;
  start_byte: number;
  end_byte: number;
};

export type WithContentRef<T> = Omit<T, "content"> & { content_ref: TextRef };

type ChangeSource = NonNullable<EvolutionContext["upstream_changes"]>[number];
type Migration = NonNullable<EvolutionContext["migration"]>;

export type ReferencedContext = Omit<EvolutionContext, "sources" | "upstream_changes" | "migration"> & {
  sources: WithContentRef<SourceItem>[];
  upstream_changes?: (Omit<ChangeSource, "before" | "after"> & {
    before_ref: TextRef | null;
    after_ref: TextRef | null;
  })[];
  migration?: Omit<Migration, "sources" | "artifact_sources"> & {
    sources: WithContentRef<Migration["sources"][number]>[];
    artifact_sources?: WithContentRef<NonNullable<Migration["artifact_sources"]>[number]>[];
  };
};

export type ReferencedDiscussion = Omit<LegacyDiscussionResult, "mode" | "background"> & {
  mode: "discussion-context-references";
  texts: string[];
  background_refs: TextRef[];
  evolution: ReferencedContext;
};

/** A zero-based source index in the model_input returned by the same call. */
export type ModelContentRef = number;
export type WithModelContentRef<T> = Omit<T, "content"> & { content_ref: ModelContentRef };

export type ModelTestArtifact =
  | { target: string; state: "absent" }
  | { target: string; state: "loaded"; sha256: string; content_ref: ModelContentRef };

export type ModelContext = Omit<EvolutionContext, "sources" | "upstream_changes" | "migration"> & {
  sources: WithModelContentRef<SourceItem>[];
  upstream_changes?: (Omit<ChangeSource, "before" | "after"> & {
    before_ref: ModelContentRef | null;
    after_ref: ModelContentRef | null;
  })[];
  migration?: Omit<Migration, "sources" | "artifact_sources"> & {
    sources: WithModelContentRef<Migration["sources"][number]>[];
    artifact_sources?: WithModelContentRef<NonNullable<Migration["artifact_sources"]>[number]>[];
  };
  test_artifact?: ModelTestArtifact;
};

export type ModelDiscussion = Omit<LegacyDiscussionResult, "mode" | "background"> & {
  mode: "discussion-context-model";
  model_input: ModelInput;
  evolution: ModelContext;
};

export type ModelInterfaceReviewContext = Omit<InterfaceReviewContext, "sources"> & {
  sources: WithModelContentRef<InterfaceReviewContext["sources"][number]>[];
  model_input: ModelInput;
};

export type WithAnalysisMode<I, M extends ContentMode> =
  I extends { evolution: infer E extends { kind: "analyze" } }
    ? Omit<I, "evolution"> & { evolution: Omit<E, "contentMode"> & { contentMode: M } }
    : never;

export type DiscussionResult = LegacyDiscussionResult & { evolution?: EvolutionContext };
export type DocumentWrittenResult = LegacyWrittenResult & { evolution?: EvolutionApplied };
export type DecomposeWrittenResult = LegacyDecomposeWrittenResult & { evolution?: EvolutionApplied };
export type DocumentResult = DiscussionResult | DocumentWrittenResult;
export type DecomposeResult = DiscussionResult | DecomposeWrittenResult;

export type EvolutionDiscussionResult = LegacyDiscussionResult & { evolution: EvolutionContext };
export type EvolutionWrittenResult = LegacyWrittenResult & { evolution: EvolutionApplied };
export type EvolutionDecomposeWrittenResult = LegacyDecomposeWrittenResult & { evolution: EvolutionApplied };

export interface EvolutionVersionStatus {
  protocol: Profile;
  original_request: string | null;
  revision: string;
  pending: PendingScope[];
  migration?: MigrationProgress;
  pending_origins?: PendingOriginView[];
}

export interface EvolutionInspection {
  evolution?: EvolutionVersionStatus;
  acceptance?: AcceptanceStatus;
  interface_review?: InterfaceReviewStatus;
  review_context?: InterfaceReviewContext;
  pending_origins?: PendingOriginView[];
}

export type RetirementStatus = ArtifactOwnerIdentity & {
  target_file: string;
  status: "pending" | "prepared" | "deleted";
  before_artifact_sha256: string;
  findings: { code: string; message: string }[];
};

export type DeletionReceipt = ArtifactOwnerIdentity & {
  artifact_action: "delete";
  artifact_state: "absent";
  target_file: string;
  version: string;
  bundle_sha256: string;
  before_artifact_sha256: string;
  deleted_at: string;
};

export type DeletionMemory = MemoryDelivery & {
  artifact_action: "delete";
  before_artifact_sha256: string;
};
export type ModelDeletionMemory = ModelMemoryDelivery & {
  artifact_action: "delete";
  before_artifact_sha256: string;
};
export type DeletionPointer = DeliveryPointer & {
  artifact_action: "delete";
  before_artifact_sha256: string;
};

export interface PublicationReferenceResult {
  kind: "branch" | "tag";
  source: string;
  destination: string;
  status: "pushed" | "nothing" | "failed" | "not-run" | "unknown";
  expectedCommit: string;
  observedCommit: string | null;
  code: string | null;
  error: string | null;
}

export interface PublicationRepositoryResult {
  name: "host" | "docs";
  status: "pushed" | "nothing" | "failed" | "not-applicable" | "not-run" | "partial";
  commit: string | null;
  code: string | null;
  error: string | null;
  dirty: boolean;
  refs: PublicationReferenceResult[];
}

export interface PublicationResult {
  planId: string;
  complete: boolean;
  dryRun: boolean;
  codePrerequisite: {
    state: "unverified" | "verified" | "not-applicable" | "failed";
    code: string | null;
    remoteRef: string | null;
    observedCommit: string | null;
    requiredCommits: string[];
    verifiedAt: string | null;
  };
  repositories: PublicationRepositoryResult[];
}

export type PushReport = LegacyPushReport & { publication?: PublicationResult };

export interface ProjectApi {
  documentVersion(): R<DocumentVersionResult>;
  init(input?: InitInput): R<InitResponse>;
  clone(input: CloneInput): R<CloneResult>;
  getRepositories(): R<RepositoriesResult>;
  setRepositories(input: SetRepositoriesInput): R<RepositoriesResult>;
}

export interface VersionApi {
  create(input: VersionCreateInput): R<VersionCreateResult>;
  commit(input: VersionInput): R<VersionCommitResult>;
  status(input: VersionInput): R<VersionStatus>;
  confirm(input: VersionMutationInput): R<VersionConfirmResult>;
  merge(input: VersionMutationInput): R<VersionMergeResult>;
  revert(input: VersionRevertInput & { preview: true }): R<RollbackPreview>;
  revert(input: VersionRevertInput & { preview?: false }): R<VersionRevertResult>;
  revert(input: VersionRevertInput): R<VersionRevertResult | RollbackPreview>;
  backfillTags(): R<BackfillTagsResult>;
  list(): R<VersionListResult>;
  inspect(input: InspectVersionInput): R<VersionInspection & EvolutionInspection>;
}

type AnalysisResult<M extends ContentMode, InlineResult extends object> =
  M extends "model" ? ModelDiscussion : M extends "references" ? ReferencedDiscussion : InlineResult;

export interface PrdApi {
  create(input: WithAnalysisMode<PrdInput, "model">): R<ModelDiscussion>;
  create(input: WithAnalysisMode<PrdInput, "references">): R<ReferencedDiscussion>;
  create(input: PrdInput): R<DocumentResult>;
  create(
    input: PrdInput | WithAnalysisMode<PrdInput, "inline" | "references">,
  ): R<DocumentResult | ReferencedDiscussion>;
  create<M extends ContentMode>(input: WithAnalysisMode<PrdInput, M>): R<AnalysisResult<M, DocumentResult>>;
  create(input: PrdInput | WithAnalysisMode<PrdInput, ContentMode>): R<DocumentResult | ReferencedDiscussion | ModelDiscussion>;
  confirm(): R<LayerConfirmResult>;
  revert(input?: LayerRevertInput): R<LayerRevertResult>;
}

export interface FsdApi {
  create(input: WithAnalysisMode<DocumentInput, "model">): R<ModelDiscussion>;
  create(input: WithAnalysisMode<DocumentInput, "references">): R<ReferencedDiscussion>;
  create(input: DocumentInput): R<DocumentResult>;
  create(
    input: DocumentInput | WithAnalysisMode<DocumentInput, "inline" | "references">,
  ): R<DocumentResult | ReferencedDiscussion>;
  create<M extends ContentMode>(input: WithAnalysisMode<DocumentInput, M>): R<AnalysisResult<M, DocumentResult>>;
  create(input: DocumentInput | WithAnalysisMode<DocumentInput, ContentMode>): R<DocumentResult | ReferencedDiscussion | ModelDiscussion>;
  confirm(input: { reviewContext: true; contentMode: "model"; review?: never }): R<ModelInterfaceReviewContext>;
  confirm(input: { reviewContext: true; contentMode?: never; review?: never }): R<InterfaceReviewContext>;
  confirm(input: { reviewContext: true; contentMode?: "model"; review?: never }): R<InterfaceReviewContext | ModelInterfaceReviewContext>;
  confirm(input?: { reviewContext?: false; contentMode?: never; review?: InterfaceReviewSubmission }): R<LayerConfirmResult>;
  confirm(input: FsdConfirmInput): R<LayerConfirmResult | InterfaceReviewContext | ModelInterfaceReviewContext>;
  revert(input?: LayerRevertInput): R<LayerRevertResult>;
  decompose(input: WithAnalysisMode<DecomposeInput, "model">): R<ModelDiscussion>;
  decompose(input: WithAnalysisMode<DecomposeInput, "references">): R<ReferencedDiscussion>;
  decompose(input: DecomposeInput): R<DecomposeResult>;
  decompose(
    input: DecomposeInput | WithAnalysisMode<DecomposeInput, "inline" | "references">,
  ): R<DecomposeResult | ReferencedDiscussion>;
  decompose<M extends ContentMode>(input: WithAnalysisMode<DecomposeInput, M>): R<AnalysisResult<M, DecomposeResult>>;
  decompose(input: DecomposeInput | WithAnalysisMode<DecomposeInput, ContentMode>): R<DecomposeResult | ReferencedDiscussion | ModelDiscussion>;
}

export interface TddApi {
  create(input: WithAnalysisMode<DocumentInput, "model">): R<ModelDiscussion>;
  create(input: WithAnalysisMode<DocumentInput, "references">): R<ReferencedDiscussion>;
  create(input: DocumentInput): R<DocumentResult>;
  create(input: TddInput): R<DocumentResult>;
  create(
    input: DocumentInput | WithAnalysisMode<DocumentInput, "inline" | "references">,
  ): R<DocumentResult | ReferencedDiscussion>;
  create(
    input: TddInput | WithAnalysisMode<DocumentInput, "inline" | "references">,
  ): R<DocumentResult | ReferencedDiscussion>;
  create<M extends ContentMode>(input: WithAnalysisMode<DocumentInput, M>): R<AnalysisResult<M, DocumentResult>>;
  create(input: TddInput | WithAnalysisMode<DocumentInput, ContentMode>): R<DocumentResult | ReferencedDiscussion | ModelDiscussion>;
  confirm(): R<LayerConfirmResult>;
  revert(input?: LayerRevertInput): R<LayerRevertResult>;
}

type LegacyDeliveryInput = DeliveryPrepareInput & { contentMode?: "inline" | "references" };

export interface DeliveryApi {
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction: "delete";
    output: "file";
  }): R<TddRootDelivery<DeletionPointer>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction: "delete";
    output?: "memory";
    contentMode: "model";
  }): R<TddRootDelivery<ModelDeletionMemory>>;
  prepare(input: LegacyDeliveryInput & {
    tddRootId: string;
    artifactAction: "delete";
    output?: "memory";
  }): R<TddRootDelivery<DeletionMemory>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction: "delete";
    output?: "memory";
  }): R<TddRootDelivery<DeletionMemory | ModelDeletionMemory>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction?: never;
    output: "file";
  }): R<TddRootDelivery<DeliveryPointer>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction?: never;
    output?: "memory";
    contentMode: "model";
  }): R<TddRootDelivery<ModelMemoryDelivery>>;
  prepare(input: LegacyDeliveryInput & {
    tddRootId: string;
    artifactAction?: never;
    output?: "memory";
  }): R<TddRootDelivery<MemoryDelivery>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction?: never;
    output?: "memory";
  }): R<TddRootDelivery<MemoryDelivery | ModelMemoryDelivery>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    output: "file";
  }): R<TddRootDelivery<DeliveryPointer | DeletionPointer>>;
  prepare(input: LegacyDeliveryInput & {
    tddRootId: string;
  }): R<TddRootDelivery<MemoryDelivery | DeliveryPointer | DeletionMemory | DeletionPointer>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    contentMode: "model";
  }): R<TddRootDelivery<ModelMemoryDelivery | DeliveryPointer | ModelDeletionMemory | DeletionPointer>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
  }): R<TddRootDelivery<MemoryDelivery | ModelMemoryDelivery | DeliveryPointer | DeletionMemory | ModelDeletionMemory | DeletionPointer>>;
  prepare(input: DeliveryPrepareInput & { artifactAction: "delete"; output: "file" }): R<DeletionPointer>;
  prepare(input: DeliveryPrepareInput & {
    artifactAction: "delete";
    output?: "memory";
    contentMode: "model";
  }): R<ModelDeletionMemory>;
  prepare(input: LegacyDeliveryInput & { artifactAction: "delete"; output?: "memory" }): R<DeletionMemory>;
  prepare(input: DeliveryPrepareInput & {
    artifactAction: "delete";
    output?: "memory";
  }): R<DeletionMemory | ModelDeletionMemory>;
  prepare(input: DeliveryPrepareInput & { artifactAction?: never; output: "file" }): R<DeliveryPointer>;
  prepare(input: DeliveryPrepareInput & {
    artifactAction?: never;
    output?: "memory";
    contentMode: "model";
  }): R<ModelMemoryDelivery>;
  prepare(input: LegacyDeliveryInput & { artifactAction?: never; output?: "memory" }): R<MemoryDelivery>;
  prepare(input: DeliveryPrepareInput & { artifactAction?: never; output?: "memory" }): R<MemoryDelivery | ModelMemoryDelivery>;
  prepare(input: DeliveryPrepareInput & { output: "file" }): R<DeliveryPointer | DeletionPointer>;
  prepare(input: LegacyDeliveryInput): R<MemoryDelivery | DeliveryPointer | DeletionMemory | DeletionPointer>;
  prepare(input: DeliveryPrepareInput & {
    contentMode: "model";
  }): R<ModelMemoryDelivery | DeliveryPointer | ModelDeletionMemory | DeletionPointer>;
  prepare(input: DeliveryPrepareInput): R<MemoryDelivery | ModelMemoryDelivery | DeliveryPointer | DeletionMemory | ModelDeletionMemory | DeletionPointer>;
}

export interface GraphApi {
  query(input: GraphQueryInput): R<DepsResult>;
  impact(input: GraphImpactInput): R<ImpactResult>;
  sync(): R<SpecGraph>;
  export(input?: GraphExportInput & { includePendingOrigins?: false }): R<SpecGraph>;
  export(input: GraphExportInput): R<GraphExportResult>;
  validateNewModel(input?: OptionalVersionInput): R<ValidationReport>;
}

export interface SearchApi {
  query(input: SearchInput): R<SearchResult>;
  baselineSummary(input?: BaselineSummaryInput): R<BaselineSummary>;
  baselineStats(): R<BaselineStats>;
}

export interface StateApi {
  get(input?: OptionalVersionInput): R<StatePanel>;
  render(input?: OptionalVersionInput): R<MarkdownState>;
  save(input?: StateSaveInput): R<StateSaveResult>;
}

export interface IndexApi {
  rebuild(): R<BaselineIndex>;
}

export interface AcceptanceApi {
  set(input: AcceptanceSetInput): R<AcceptanceConfigResult>;
  show(): R<AcceptanceConfigResult>;
  run(): R<AcceptanceResult>;
}

export interface PublishApi {
  push(input?: PushInput): R<PushReport>;
}

export interface SessionApi {
  get(): R<SessionContext>;
}

export interface GenerationApi {
  registerReceipt(input: GenerationReceiptInput & {
    generationToken: TddRootGenerationToken;
    artifactAction: "delete";
  }): R<DeletionReceipt & { tdd_root: string }>;
  registerReceipt(input: GenerationReceiptInput & {
    generationToken: TddRootGenerationToken;
    artifactAction?: never;
  }): R<GenerationReceipt & { tdd_root: string }>;
  registerReceipt(input: GenerationReceiptInput & {
    generationToken: TddRootGenerationToken;
  }): R<(GenerationReceipt | DeletionReceipt) & { tdd_root: string }>;
  registerReceipt(input: GenerationReceiptInput & { artifactAction: "delete" }): R<DeletionReceipt>;
  registerReceipt(input: GenerationReceiptInput & { artifactAction?: never }): R<GenerationReceipt>;
  registerReceipt(input: GenerationReceiptInput): R<GenerationReceipt | DeletionReceipt>;
  verifyReceipts(input: VersionInput): R<GenerationVerification>;
  status(input: GenerationStatusInput & { tddRootId: string }): R<TddRootGenerationStatus>;
  status(input: GenerationStatusInput): R<GenerationStatus>;
}

export interface GovernanceApi {
  getPolicy(): R<EffectiveGovernancePolicy>;
}

export interface GuardApi {
  evaluate(input: GuardEvaluateInput): ApiResult<GuardDecision>;
}

export interface CoreApi {
  project: ProjectApi;
  version: VersionApi;
  prd: PrdApi;
  fsd: FsdApi;
  tdd: TddApi;
  delivery: DeliveryApi;
  graph: GraphApi;
  search: SearchApi;
  state: StateApi;
  index: IndexApi;
  acceptance: AcceptanceApi;
  publish: PublishApi;
  session: SessionApi;
  generation: GenerationApi;
  governance: GovernanceApi;
  guard: GuardApi;
}
