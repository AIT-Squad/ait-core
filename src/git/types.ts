import type { AbsolutePath, ProjectPath } from "../protocol/types.js";

export interface GitResult {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error?: {
    message: string;
    code?: string;
  };
}

export interface GitRemote {
  url: string;
  operation: "read" | "write";
}

export interface GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
  /** Absolute path to a caller-created temporary Git index for this invocation. */
  indexFile?: string;
  sensitive?: boolean;
  config?: string[];
  timeoutMs?: number;
  remote?: GitRemote;
}

export interface GitRequest {
  cwd: string;
  args: string[];
  options: GitOptions;
}

export type GitNormalRequest = GitRequest;

export type Purpose = "local" | "read" | "write";

export interface CredentialRequest {
  url: string;
  operation: "read" | "write";
  reason: "missing" | "rejected" | "denied" | "unknown";
  username?: string;
  attempt: number;
  canStore: boolean;
}

export interface CredentialResponse {
  username: string;
  password: string;
  /** Explicit informed consent to enable Git's standard plaintext credential store for this remote. */
  storage?: "store";
}

export type CredentialHandler = (
  request: CredentialRequest,
) =>
  | CredentialResponse
  | null
  | Promise<CredentialResponse | null>;

export interface RemoteContext {
  originalUrl: string;
  effectiveUrl: string;
  transport: "local" | "ssh" | "http";
  purpose: "read" | "write";
  username: string | null;
  useHttpPath: boolean;
}

export type RepositoryState =
  | {
      available: false;
      directory: AbsolutePath;
    }
  | {
      available: true;
      directory: AbsolutePath;
      head: string | null;
      branch: string | null;
      upstream: string | null;
      staged: ProjectPath[];
      modified: ProjectPath[];
      untracked: ProjectPath[];
    };

export interface Execution {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  failureKind:
    | "none"
    | "authentication"
    | "permission"
    | "transport"
    | "timeout"
    | "unknown";
}

export interface GitCommand {
  args: readonly string[];
  purpose: Purpose;
  remote?: string;
  stdin?: string;
  timeoutMs?: number;
  config?: Readonly<Record<string, string>>;
}

export type GitCredentialRequest = CredentialRequest;
export type GitCredentialResponse = CredentialResponse;
export type GitCredentialHandler = CredentialHandler;

export interface GitAuthenticationOptions {
  onCredential?: GitCredentialHandler;
  username?: string;
}
