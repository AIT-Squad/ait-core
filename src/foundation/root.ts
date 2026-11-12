import path from "node:path";
import fs from "node:fs";

const PROJECT_DOCS_DIR = "project-docs";

export interface ProjectRoot {
  cwd: string;
  root: string;
  docs: string;
  meta: string;
}

export type ProjectRootErrorCode =
  | "NOT_AT_PROJECT_ROOT"
  | "PROJECT_DOCS_MALFORMED"
  | "CWD_INSIDE_PROJECT_DOCS"
  | "READ_FAILED";

export class ProjectRootError extends Error {
  readonly code: ProjectRootErrorCode;
  readonly file?: string;

  constructor(code: ProjectRootErrorCode, message: string, file?: string) {
    super(message);
    this.name = "ProjectRootError";
    this.code = code;
    if (file !== undefined) this.file = file;
  }
}

function normalizeCwd(cwd: string): string {
  let resolved = path.resolve(cwd);
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && /[\\/]$/.test(resolved)) {
    resolved = resolved.slice(0, -1);
  }
  return resolved;
}

function isInsideProjectDocs(cwd: string): boolean {
  return cwd.split(path.sep).some((segment) =>
    process.platform === "win32"
      ? segment.toLowerCase() === PROJECT_DOCS_DIR
      : segment === PROJECT_DOCS_DIR,
  );
}

function inspectDirectory(p: string): "directory" | "absent" | "invalid" {
  try {
    const state = fs.lstatSync(p);
    return state.isDirectory() && !state.isSymbolicLink() ? "directory" : "invalid";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "absent";
    if (code === "ENOTDIR") return "invalid";
    throw new ProjectRootError("READ_FAILED",
      "无法读取项目目录：" + p + "（" + String(code ?? "IO_ERROR") + "）", p);
  }
}

function hasLegalSkeleton(root: string): boolean {
  return (
    inspectDirectory(path.join(root, "docs")) === "directory" &&
    inspectDirectory(path.join(root, ".meta")) === "directory"
  );
}

function verifyCwdAncestry(cwd: string): void {
  const root = path.parse(cwd).root;
  let current = root;
  for (const segment of path.relative(root, cwd).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const state = inspectDirectory(current);
    if (state !== "directory") throw new ProjectRootError(
      state === "absent" ? "NOT_AT_PROJECT_ROOT" : "PROJECT_DOCS_MALFORMED",
      "项目路径必须是实际非链接目录：" + current, current,
    );
  }
}

export function resolveProjectRoot(cwd: string = process.cwd()): ProjectRoot {
  const normalizedCwd = normalizeCwd(cwd);

  if (isInsideProjectDocs(normalizedCwd)) {
    throw new ProjectRootError(
      "CWD_INSIDE_PROJECT_DOCS",
      `当前工作目录位于 ${PROJECT_DOCS_DIR} 内部：${normalizedCwd}`,
    );
  }
  verifyCwdAncestry(normalizedCwd);

  const root = path.join(normalizedCwd, PROJECT_DOCS_DIR);
  const rootState = inspectDirectory(root);
  if (rootState === "absent") {
    throw new ProjectRootError(
      "NOT_AT_PROJECT_ROOT",
      `当前目录下不存在 ${PROJECT_DOCS_DIR}/ 目录：${normalizedCwd}`,
    );
  }
  if (rootState !== "directory") throw new ProjectRootError(
    "PROJECT_DOCS_MALFORMED", PROJECT_DOCS_DIR + " 必须是实际非链接目录：" + root, root,
  );

  if (!hasLegalSkeleton(root)) {
    throw new ProjectRootError(
      "PROJECT_DOCS_MALFORMED",
      `${PROJECT_DOCS_DIR} 骨架非法：docs/ 或 .meta/ 缺失或不是目录（${root}）`,
    );
  }

  return {
    cwd: normalizedCwd,
    root,
    docs: path.join(root, "docs"),
    meta: path.join(root, ".meta"),
  };
}
