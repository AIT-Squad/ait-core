/** [TDD]-foundation_paths — lexical path normalization and identity. */

import * as path from "node:path";

import type * as Protocol from "../protocol/types.js";
import type { NormalizedPath, PathScope } from "./types.js";

type PathPlatform = "win32" | "posix";

function invalidPath(error: string, field: string): Protocol.Failure {
  const code = "INVALID_PATH";
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [{ code, message: error, severity: "block", field }],
      retryable: false,
      effect: "none",
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isPermissionMode(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0o777;
}

function currentPlatform(): PathPlatform {
  return process.platform === "win32" ? "win32" : "posix";
}

function pathApi(platform: PathPlatform): typeof path.win32 | typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

export function pathIdentity(absolute: string, platform = currentPlatform()): string {
  return platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function normalizeAbsolute(
  value: unknown,
  field: string,
  platform = currentPlatform(),
): Protocol.Result<{ absolute: string; identity: string }> {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    return invalidPath(`${field} must be a non-empty absolute path`, field);
  }
  const api = pathApi(platform);
  if (!api.isAbsolute(value)) {
    return invalidPath(`${field} must be absolute: ${value}`, field);
  }
  if (platform === "win32") {
    const driveAbsolute = /^[A-Za-z]:[\\/]/.test(value);
    const uncAbsolute = /^[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/.test(value);
    const devicePath = /^[\\/]{2}\.([\\/]|$)/.test(value);
    if ((!driveAbsolute && !uncAbsolute) || devicePath) {
      return invalidPath(`${field} must include a drive or UNC share`, field);
    }
  }
  const absolute = api.normalize(value);
  return { ok: true, data: { absolute, identity: pathIdentity(absolute, platform) } };
}

function relativeEscapes(relative: string, platform: PathPlatform): boolean {
  const api = pathApi(platform);
  return api.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${api.sep}`);
}

export function isContainedAbsolute(
  root: string,
  target: string,
  allowRoot: boolean,
  platform = currentPlatform(),
): boolean {
  const relative = pathApi(platform).relative(root, target);
  return relative === "" ? allowRoot : !relativeEscapes(relative, platform);
}

/** Pure lexical normalization relative to an explicit root. */
export function normalizePath(input: {
  scope: PathScope;
  path: string;
  platform?: PathPlatform;
}): Protocol.Result<NormalizedPath> {
  if (!isRecord(input) || !hasOnlyKeys(input, ["scope", "path", "platform"])) {
    return invalidPath("normalizePath requires scope and path", "input");
  }
  const platform = input.platform ?? currentPlatform();
  if (platform !== "win32" && platform !== "posix") {
    return invalidPath(`Unsupported path platform: ${String(platform)}`, "platform");
  }
  if (!isRecord(input.scope) || !hasOnlyKeys(input.scope, ["root", "allowRoot", "directoryMode"])) {
    return invalidPath("scope must contain an absolute root", "scope");
  }
  if (input.scope.allowRoot !== undefined && typeof input.scope.allowRoot !== "boolean") {
    return invalidPath("scope.allowRoot must be boolean", "scope.allowRoot");
  }
  if (input.scope.directoryMode !== undefined && !isPermissionMode(input.scope.directoryMode)) {
    return invalidPath("scope.directoryMode must be an integer from 0 to 0o777", "scope.directoryMode");
  }
  const root = normalizeAbsolute(input.scope.root, "scope.root", platform);
  if (!root.ok) return root;
  if (typeof input.path !== "string" || input.path.includes("\0")) {
    return invalidPath("path must be a relative path without NUL", "path");
  }
  const api = pathApi(platform);
  const driveQualified = platform === "win32" && /^[^\\/]:/.test(input.path);
  if (api.isAbsolute(input.path) || driveQualified) {
    return invalidPath(`path must be relative to scope.root: ${input.path}`, "path");
  }
  const absolute = api.resolve(root.data.absolute, input.path);
  const relative = api.relative(root.data.absolute, absolute);
  if (relativeEscapes(relative, platform)) {
    return invalidPath(`path escapes scope.root: ${input.path}`, "path");
  }
  if (relative === "" && input.scope.allowRoot !== true) {
    return invalidPath("path may not identify scope.root", "path");
  }
  return {
    ok: true,
    data: {
      absolute,
      relative: platform === "win32" ? relative.replace(/\\/g, "/") : relative,
      identity: pathIdentity(absolute, platform),
    },
  };
}
