import type {
  ChunkId,
  ProjectContext,
  ProjectPath,
  Sha256,
} from "../protocol/types.js";
import type { JsonValue, WriteSet } from "./types.js";

export type Profile = "legacy-v019" | "spec-evolution/1";

export interface Layer {
  file: ProjectPath;
  state: "absent" | "loaded";
  sha256: Sha256 | null;
  values: Readonly<Record<string, JsonValue>>;
}

export interface ArtifactScope {
  prefix: ProjectPath;
  parentSuffix: string;
  enforcement: "warn" | "block";
  exemptPaths: ProjectPath[];
  exemptTestSplits: ChunkId[];
}

export interface Policy {
  generationReceipts: "report" | "block";
  targetFileExistence: "warn" | "block";
  derivesResidue: "warn" | "block";
  artifactScopes: ArtifactScope[];
  graphTestExecution?: true;
}

export interface Snapshot {
  project: ProjectContext;
  profile: Profile;
  shared: Layer;
  local: Layer;
  effective: Readonly<Record<string, JsonValue>>;
  acceptanceCommand: string | null;
  testRunner?: {
    protocol: "ait-test-runner/1";
    file: string[];
    group?: string[];
    list?: string[];
    session?: string[];
    prepare?: Record<string, string[]>;
    timeoutMs?: number;
  };
  acceptanceSource: "shared" | "local" | null;
  configuredPolicy: Policy;
  strictCore: boolean;
  fingerprint: Sha256;
}

export interface LocalPatch {
  acceptance_command?: string | null;
  acceptanceCommand?: string | null;
  skillDir?: string;
  cliPath?: string;
  wrapperPath?: string;
}

export interface Proposal {
  beforeFingerprint: Sha256;
  after: Snapshot;
  writes: WriteSet;
  changedKeys: string[];
}
