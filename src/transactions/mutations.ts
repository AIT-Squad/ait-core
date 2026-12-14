/** [TDD]-mutation_engine - one finite combination of ordinary file writes. */

import * as fs from "node:fs";
import * as path from "node:path";

import {
  atomicWriteBytes,
  commitWriteSet,
  describeWriteSet,
  normalizePath,
  readBytes,
} from "../foundation/io.js";
import type { CommitResult, PathScope, Write, WriteSet } from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";

type OriginalState =
  | { state: "absent" }
  | { state: "loaded"; bytes: Uint8Array; mode: number };

interface OriginalFile {
  scope: PathScope;
  relative: string;
  absolute: string;
  state: OriginalState;
}

interface FileSet {
  writeSet: WriteSet;
  originals: OriginalFile[];
  missingDirectories: string[];
}

function failure(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    issues?: Protocol.Issue[];
    effect?: "none" | "rolled-back" | "partial";
    retryable?: boolean;
    file?: string;
    field?: string;
  } = {},
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: options.issues ?? [{
        code,
        message: error,
        severity: "block",
        ...(options.file === undefined ? {} : { file: options.file }),
        ...(options.field === undefined ? {} : { field: options.field }),
      }],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function issuesFor(value: Protocol.Failure): Protocol.Issue[] {
  return value.details?.issues ?? [{
    code: value.code,
    message: value.error,
    severity: "block",
  }];
}

function pathIdentity(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function contains(root: string, target: string): boolean {
  const relative = path.relative(pathIdentity(root), pathIdentity(target));
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." &&
    !relative.startsWith(`..${path.sep}`));
}

function overlaps(left: string, right: string): boolean {
  return contains(left, right) || contains(right, left);
}

function copyWriteSet(writeSet: WriteSet): WriteSet {
  return {
    scope: {
      root: path.normalize(writeSet.scope.root),
      ...(writeSet.scope.allowRoot === undefined ? {} : { allowRoot: writeSet.scope.allowRoot }),
      ...(writeSet.scope.directoryMode === undefined ? {} : { directoryMode: writeSet.scope.directoryMode }),
    },
    changes: writeSet.changes.map((change): Write => ({
      path: change.path,
      before: change.before.state === "absent"
        ? { state: "absent" }
        : { state: "loaded", sha256: change.before.sha256 },
      ...(change.action === "delete"
        ? { action: "delete" as const }
        : {
            action: "write" as const,
            bytes: new Uint8Array(change.bytes),
            ...(change.afterMode === undefined ? {} : { afterMode: change.afterMode }),
          }),
    })),
  };
}

/** Remember only parents which this call's selected writes may create. */
async function missingParents(root: string, absolute: string): Protocol.AsyncResult<string[]> {
  const missing: string[] = [];
  let directory = path.dirname(absolute);
  while (contains(root, directory)) {
    try {
      const entry = await fs.promises.lstat(directory);
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        return failure("INVALID_PATH", "Write ancestor is not an ordinary directory", { file: directory });
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return failure("READ_FAILED", `Unable to inspect write ancestor: ${errorMessage(error)}`, { file: directory });
      }
      missing.push(directory);
    }
    if (pathIdentity(directory) === pathIdentity(root)) break;
    directory = path.dirname(directory);
  }
  return { ok: true, data: missing };
}

async function captureOriginals(fileSet: FileSet): Protocol.AsyncResult<null> {
  const { writeSet } = fileSet;
  for (const change of writeSet.changes) {
    const target = normalizePath({ scope: writeSet.scope, path: change.path });
    if (!target.ok) return target;
    const read = await readBytes({ scope: writeSet.scope, path: target.data.relative });
    if (!read.ok) return read;
    if (read.data.state === "unreadable") {
      return failure("READ_FAILED", read.data.issue.message, { issues: [read.data.issue] });
    }
    if (change.before.state !== read.data.state ||
        change.before.state === "loaded" && read.data.state === "loaded" &&
        change.before.sha256 !== read.data.sha256) {
      return failure("STALE_INPUT", `Before state changed for ${change.path}`, { file: target.data.absolute });
    }
    let state: OriginalState;
    if (read.data.state === "absent") {
      state = { state: "absent" };
    } else {
      try {
        const entry = await fs.promises.lstat(target.data.absolute);
        if (!entry.isFile() || entry.isSymbolicLink()) {
          return failure("INVALID_PATH", "Write target is not an ordinary file", { file: target.data.absolute });
        }
        state = { state: "loaded", bytes: new Uint8Array(read.data.bytes), mode: entry.mode & 0o7777 };
      } catch (error) {
        return failure("READ_FAILED", `Unable to read file permissions: ${errorMessage(error)}`, { file: target.data.absolute });
      }
    }
    fileSet.originals.push({ scope: writeSet.scope, relative: target.data.relative, absolute: target.data.absolute, state });
    if (change.action === "write" && state.state === "absent") {
      const parents = await missingParents(writeSet.scope.root, target.data.absolute);
      if (!parents.ok) return parents;
      for (const directory of parents.data) fileSet.missingDirectories.push(directory);
    }
  }
  return { ok: true, data: null };
}

/** Restore this call's finite memory copies; no state survives the call. */
async function restoreFileSets(fileSets: readonly FileSet[]): Promise<{
  changed: boolean;
  issues: Protocol.Issue[];
}> {
  const issues: Protocol.Issue[] = [];
  let changed = false;
  for (const fileSet of [...fileSets].reverse()) {
    for (const original of [...fileSet.originals].reverse()) {
      try {
        const current = await readBytes({ scope: original.scope, path: original.relative });
        if (current.ok && current.data.state === "absent" && original.state.state === "absent") continue;
        if (current.ok && current.data.state === "loaded" && original.state.state === "loaded" &&
            Buffer.from(current.data.bytes).equals(Buffer.from(original.state.bytes))) {
          const entry = await fs.promises.lstat(original.absolute);
          if (entry.isFile() && !entry.isSymbolicLink()) {
            if ((entry.mode & 0o7777) !== original.state.mode) {
              changed = true;
              await fs.promises.chmod(original.absolute, original.state.mode);
            }
            continue;
          }
        }
        changed = true;
        if (original.state.state === "absent") {
          let readonlyMode: number | undefined;
          if (process.platform === "win32") {
            try {
              const entry = await fs.promises.lstat(original.absolute);
              if (entry.isFile() && !entry.isSymbolicLink() && (entry.mode & fs.constants.S_IWUSR) === 0) {
                readonlyMode = entry.mode & 0o7777;
                await fs.promises.chmod(original.absolute, readonlyMode | fs.constants.S_IWUSR);
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
          try { await fs.promises.unlink(original.absolute); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              if (readonlyMode !== undefined) {
                try { await fs.promises.chmod(original.absolute, readonlyMode); }
                catch (modeError) {
                  throw new Error(`${errorMessage(error)}; unable to restore file permissions: ${errorMessage(modeError)}`);
                }
              }
              throw error;
            }
          }
        } else {
          if (process.platform === "win32") {
            try {
              const entry = await fs.promises.lstat(original.absolute);
              if (entry.isFile() && !entry.isSymbolicLink() && (entry.mode & fs.constants.S_IWUSR) === 0) {
                await fs.promises.chmod(original.absolute, entry.mode | fs.constants.S_IWUSR);
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
          try { atomicWriteBytes(original.absolute, original.state.bytes); }
          catch (error) {
            try { await fs.promises.chmod(original.absolute, original.state.mode); }
            catch (modeError) {
              throw new Error(`${errorMessage(error)}; unable to restore original permissions: ${errorMessage(modeError)}`);
            }
            throw error;
          }
          await fs.promises.chmod(original.absolute, original.state.mode);
        }
      } catch (error) {
        issues.push({ code: "WRITE_FAILED", severity: "block", file: original.absolute,
          message: `Unable to restore file from this call: ${errorMessage(error)}` });
      }
    }
  }
  const directories = new Map<string, string>();
  for (const fileSet of fileSets) for (const directory of fileSet.missingDirectories) {
    directories.set(pathIdentity(directory), directory);
  }
  const ordered = [...directories.values()].sort((left, right) =>
    right.split(path.sep).length - left.split(path.sep).length || (left < right ? -1 : left > right ? 1 : 0));
  for (const directory of ordered) {
    try { await fs.promises.rmdir(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      issues.push({ code: "WRITE_FAILED", severity: "block", file: directory,
        message: `Unable to remove an empty directory created by this call: ${errorMessage(error)}` });
    }
  }
  return { changed, issues };
}

/** Match inner recovery issues against the files, directories and temporary paths of this set. */
async function innerRecoveryComplete(fileSet: FileSet, issues: readonly Protocol.Issue[]): Promise<boolean> {
  const [primary, ...recoveryIssues] = issues;
  if (primary?.code !== "WRITE_FAILED" || recoveryIssues.length === 0) return false;

  const files = new Set(fileSet.originals.map(({ absolute }) => pathIdentity(absolute)));
  const directories = new Set(fileSet.missingDirectories.map(pathIdentity));
  const parents = new Set(fileSet.originals.map(({ absolute }) => pathIdentity(path.dirname(absolute))));
  for (const issue of recoveryIssues) {
    if (issue.file === undefined) return false;
    const target = normalizePath({ scope: fileSet.writeSet.scope, path: issue.file });
    if (!target.ok) return false;
    const { absolute } = target.data;
    const identity = pathIdentity(absolute);
    switch (issue.code) {
      case "FILE_RESTORE_FAILED":
        if (!files.has(identity)) return false;
        break;
      case "DIRECTORY_REMOVE_FAILED":
      case "DIRECTORY_RESTORE_FAILED":
        if (!directories.has(identity)) return false;
        break;
      case "TEMP_REMOVE_FAILED":
        if (!parents.has(pathIdentity(path.dirname(absolute)))) return false;
        try {
          await fs.promises.lstat(absolute);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
        }
        break;
      default:
        return false;
    }
  }
  return true;
}

/** Apply explicit file sets in order, with consistency limited to this call. */
export async function applyFileSets(input: {
  fileSets: WriteSet[];
}): Protocol.AsyncResult<{ changed: Protocol.AbsolutePath[] }> {
  const fileSets: FileSet[] = [];
  const targets: string[] = [];
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some((key) => key !== "fileSets") || !Array.isArray(input.fileSets)) {
      return failure("USAGE_ERROR", "applyFileSets requires only a fileSets array", { field: "fileSets" });
    }
    for (const candidate of input.fileSets) {
      const described = describeWriteSet({ writeSet: candidate });
      if (!described.ok) return described;
      const writeSet = copyWriteSet(candidate);
      for (const change of writeSet.changes) {
        const normalized = normalizePath({ scope: writeSet.scope, path: change.path });
        if (!normalized.ok) return normalized;
        if (targets.some((other) => overlaps(other, normalized.data.absolute))) {
          return failure("INVALID_PATH", "File-set targets duplicate or overlap", { file: normalized.data.absolute });
        }
        targets.push(normalized.data.absolute);
      }
      fileSets.push({ writeSet, originals: [], missingDirectories: [] });
    }
  } catch (error) {
    return failure("USAGE_ERROR", `Invalid file sets: ${errorMessage(error)}`, { field: "fileSets" });
  }
  try {
    for (const fileSet of fileSets) {
      const captured = await captureOriginals(fileSet);
      if (!captured.ok) return captured;
    }
  } catch (error) {
    return failure("READ_FAILED", `Unable to capture selected file state: ${errorMessage(error)}`);
  }
  const attempted: FileSet[] = [];
  const changed: string[] = [];
  for (const fileSet of fileSets) {
    attempted.push(fileSet);
    let result: Protocol.Result<CommitResult>;
    try { result = await commitWriteSet({ writeSet: fileSet.writeSet }); }
    catch (error) { result = failure("WRITE_FAILED", `Unable to apply file set: ${errorMessage(error)}`, { effect: "partial" }); }
    if (!result.ok) {
      if (result.details?.effect === "none" || result.details?.effect === "rolled-back") attempted.pop();
      const restored = await restoreFileSets(attempted);
      const issues = issuesFor(result);
      const incomplete = restored.issues.length > 0 ||
        (result.details?.effect === "partial" && !(await innerRecoveryComplete(fileSet, issues)));
      const effected = changed.length > 0 || restored.changed || result.details?.effect === "rolled-back" || result.details?.effect === "partial";
      return failure(result.code, result.error, {
        issues: [...issues, ...restored.issues],
        effect: incomplete ? "partial" : effected ? "rolled-back" : "none",
        retryable: result.details?.retryable ?? false,
      });
    }
    for (const relative of result.data.changed) changed.push(path.resolve(fileSet.writeSet.scope.root, relative));
  }
  return { ok: true, data: { changed: [...new Set(changed)].sort() } };
}
