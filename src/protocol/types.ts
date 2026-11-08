/**
 * Shared package-internal protocol contracts.
 *
 * String aliases describe protocol representations only. Their path, version,
 * timestamp, and digest invariants must still be checked by the owning runtime
 * boundary before the values are trusted.
 */

export type AbsolutePath = string;
export type ProjectPath = string;
export type SpecFile = string;
export type ChunkId = string;
export type VersionId = string;
export type Sha256 = string;
export type Timestamp = string;

export type Layer = "prd" | "fsd" | "tdd";

export type Relation =
  | "derives"
  | "decomposes"
  | "details"
  | "depends_on";

export type Phase =
  | "empty"
  | "prd-creating"
  | "prd-confirm"
  | "fsd-creating"
  | "fsd-confirm"
  | "tdd-creating"
  | "tdd-confirm"
  | "version-confirmed"
  | "merged"
  | "recovery-pending";

export type VersionRef =
  | { kind: "baseline" }
  | { kind: "version"; id: VersionId };

export interface ProjectContext {
  cwd: AbsolutePath;
  docsRoot: AbsolutePath;
  metaRoot: AbsolutePath;
}

export interface Source {
  file: SpecFile;
  chunk: ChunkId;
  version: VersionRef;
  sha256: Sha256;
}

export interface Issue {
  code: string;
  message: string;
  severity: "block" | "warning";
  file?: string;
  chunk?: ChunkId;
  field?: string;
  line?: number;
}

export type ErrorCode =
  | "USAGE_ERROR"
  | "INVALID_PATH"
  | "READ_FAILED"
  | "WRITE_FAILED"
  | "SOURCE_MISSING"
  | "SOURCE_INVALID"
  | "STALE_INPUT"
  | "RECOVERY_PENDING"
  | "PROJECT_NOT_READY"
  | "NO_ACTIVE_VERSION"
  | "ACTIVE_VERSION_EXISTS"
  | "ACTIVE_VERSION_CONFLICT"
  | "VERSION_NOT_FOUND"
  | "PHASE_NOT_OPEN"
  | "SPEC_INVALID"
  | "TARGET_NOT_UNIQUE"
  | "INTERFACE_MISSING"
  | "DEPENDENCY_INVALID"
  | "CONFIG_UNREADABLE"
  | "CONFIG_PATCH_INVALID"
  | "INTERFACE_REVIEW_REQUIRED"
  | "INTERFACE_REVIEW_INVALID"
  | "INTERFACE_REVIEW_STALE"
  | "INTERFACE_REVIEW_BLOCKED"
  | "GRAPH_UNREADABLE"
  | "REPOSITORIES_NOT_FOUND"
  | "REPOSITORIES_INVALID"
  | "COMMIT_EMPTY"
  | "ACCEPTANCE_PLAN_INVALID"
  | "MUTATION_CONFLICT"
  | "CONTEXT_TOKEN_INVALID"
  | "CONTEXT_TOKEN_STALE"
  | "IMPACT_UNRESOLVED"
  | "TDD_NOT_CONFIRMED"
  | "DELIVERY_FAILED"
  | "GENERATION_INVALID"
  | "ACCEPTANCE_FAILED"
  | "CONFIRMATION_REQUIRED"
  | "CONFIRMATION_STALE"
  | "REVERT_PRECHECK_FAILED"
  | "GIT_FAILED"
  | "GIT_AUTH_REQUIRED"
  | "GIT_AUTH_REJECTED"
  | "GIT_REMOTE_ACCESS_DENIED"
  | "GIT_CREDENTIAL_HELPER_REQUIRED"
  | "GIT_AUTH_CANCELLED"
  | "CLONE_CONFLICT"
  | "CLONE_STATE_INVALID"
  | "REMOTE_NOT_CONFIGURED"
  | "PUSH_NO_UPSTREAM"
  | "PUSH_PREREQUISITE_FAILED"
  | "PUSH_CODE_BINDING_UNAVAILABLE"
  | "PUSH_REMOTE_UNVERIFIED"
  | "ACCEPTANCE_PLAN_REQUIRED"
  | "ACCEPTANCE_PLAN_STALE"
  | "MIGRATION_REQUIRED"
  | "MIGRATION_UNSUPPORTED"
  | "MIGRATION_STALE"
  | "MIGRATION_INCOMPLETE"
  | "OPERATION_INVALID"
  | "OPERATION_EXPIRED"
  | "OPERATION_SCOPE_MISMATCH"
  | "INTERNAL_ERROR";

export interface Failure {
  ok: false;
  code: ErrorCode;
  error: string;
  details?: {
    issues: Issue[];
    retryable: boolean;
    effect: "none" | "rolled-back" | "partial";
    recoveryId: string | null;
  };
}

export type Result<T> = { ok: true; data: T } | Failure;

export type AsyncResult<T> = Promise<Result<T>>;

export interface CheckReport {
  passed: boolean;
  issues: Issue[];
  fingerprint: Sha256;
}

export interface Progress {
  operationId: string;
  operation: string;
  stage:
    | "read"
    | "validate"
    | "assemble"
    | "persist"
    | "git"
    | "acceptance"
    | "deliver";
  status: "started" | "completed" | "failed";
}

export type ProgressHandler = (event: Progress) => void;

/**
 * Package-internal nominal key shared by operation issuers and verifiers.
 * The marker and visible operation data are not authorization. Owning runtimes
 * must separately verify a registered, live operation and its approved scope.
 */
export const operationBrand: unique symbol = Symbol(
  "ait-core.protocol.verified-operation",
);

export interface VerifiedOperation {
  readonly [operationBrand]: true;
  readonly operationId: string;
  readonly project: ProjectContext;
  readonly version: VersionRef;
  readonly expectedRevision: Sha256;
  readonly purpose: string;
  readonly allowedPaths: readonly ProjectPath[];
}
