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

export interface GitCredentialRequest {
  url: string;
  operation: "read" | "write";
  reason: "missing" | "rejected" | "denied" | "unknown";
  username?: string;
  attempt: number;
  canStore: boolean;
}

export interface GitCredentialResponse {
  username: string;
  password: string;
  /** Explicit informed consent to enable Git's standard plaintext credential store for this remote. */
  storage?: "store";
}

export type GitCredentialHandler = (
  request: GitCredentialRequest,
) =>
  | GitCredentialResponse
  | null
  | Promise<GitCredentialResponse | null>;

export interface GitAuthenticationOptions {
  onCredential?: GitCredentialHandler;
  username?: string;
}
