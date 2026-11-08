import type {
  AbsolutePath,
  Issue,
  ProjectContext,
  ProjectPath,
  Sha256,
  VersionRef,
} from "../protocol/types.js";

/**
 * Lexical path scope for foundation resource operations.
 * Runtime boundaries remain responsible for validating the root and containment.
 */
export interface PathScope {
  root: AbsolutePath;
  allowRoot?: boolean;
  directoryMode?: number;
}

/**
 * A path normalized relative to an explicit scope.
 * These values do not prove that later filesystem traversal remains in scope.
 */
export interface NormalizedPath {
  absolute: AbsolutePath;
  relative: ProjectPath;
  identity: string;
}

export type FileState =
  | { state: "loaded"; bytes: Uint8Array; sha256: Sha256 }
  | { state: "absent" }
  | { state: "unreadable"; issue: Issue };

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type OperationEffect =
  | "file.write"
  | "file.delete"
  | "repository.commit"
  | "repository.restore"
  | "repository.refs"
  | "process.acceptance"
  | "transaction.execute"
  | "restore.plan";

export interface OperationGrant {
  readonly root: AbsolutePath;
  readonly paths: readonly ProjectPath[];
  readonly effect: OperationEffect;
  readonly requestFingerprint: Sha256;
}

export interface OperationApproval {
  readonly project: ProjectContext;
  readonly version: VersionRef;
  readonly purpose: string;
  readonly expectedRevision: Sha256;
  readonly grants: readonly OperationGrant[];
}

export interface OperationUse {
  readonly project: ProjectContext;
  readonly version: VersionRef;
  readonly purpose: string;
  readonly grant: OperationGrant;
}

export type Before =
  | { state: "absent" }
  | { state: "loaded"; sha256: Sha256 };

export type Write = { path: ProjectPath; before: Before } &
  (
    | { action: "write"; bytes: Uint8Array; afterMode?: number }
    | { action: "delete" }
  );

export interface WriteSet {
  scope: PathScope;
  changes: Write[];
}

export interface WriteRecoveryFile {
  path: ProjectPath;
  before: Before;
  after: Before;
  backupFile: ProjectPath | null;
  mode: number | null;
  afterMode?: number | null;
  stagePath: ProjectPath;
  restorePath: ProjectPath;
}

export interface WriteRecovery {
  schema: "ait-file-recovery/1";
  recoveryId: string;
  project: ProjectContext;
  intent: {
    version: VersionRef;
    purpose: string;
    sourceRevision: Sha256;
  };
  recordDirectory: AbsolutePath;
  manifestFile: ProjectPath;
  manifestSha256: Sha256;
  setIndex: number;
  setFingerprint: Sha256;
  files: WriteRecoveryFile[];
  createdDirectories: ProjectPath[];
}

export interface CommitResult {
  changed: ProjectPath[];
  recoveryId: string;
  afterFingerprint: Sha256;
}
