import type {
  AbsolutePath,
  Issue,
  ProjectPath,
  Sha256,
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

export interface CommitResult {
  changed: ProjectPath[];
  afterFingerprint: Sha256;
}
