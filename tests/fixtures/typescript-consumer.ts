import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import ts from "typescript";

const temporaryPrefix = "ait-api-declarations-";

export interface TypeScriptConsumerResult {
  program: ts.Program;
  directory: string;
  packageDirectory: string;
  filename: string;
  diagnostics: string[];
  implementationReads: string[];
  externalDeclarations: string[];
  dependencyRoots: string[];
}

export function resolveAitDeclarationEntry(from: string | URL): string {
  const packageEntry = createRequire(from).resolve("ait-core");
  return path.join(path.dirname(packageEntry), "index.d.ts");
}

export function isDeclarationFile(filename: string): boolean {
  return /\.d\.[cm]?ts$/i.test(filename);
}

export function isWithinDirectory(directory: string, filename: string): boolean {
  const relative = path.relative(directory, filename);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function installedPackageRoot(entry: string): string {
  for (let directory = path.dirname(entry); ; directory = path.dirname(directory)) {
    const manifest = path.join(directory, "package.json");
    if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, "utf8")).name === "ait-core") {
      return directory;
    }
    if (path.dirname(directory) === directory) {
      throw new Error("The resolved ait-core entry has no owning package");
    }
  }
}

function copyDeclarations(from: string, into: string): void {
  fs.mkdirSync(into, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Linked declaration input: ${entry.name}`);
    if (entry.isDirectory()) {
      copyDeclarations(path.join(from, entry.name), path.join(into, entry.name));
    } else if (entry.isFile() && isDeclarationFile(entry.name)) {
      fs.copyFileSync(path.join(from, entry.name), path.join(into, entry.name));
    }
  }
}

function canonical(filename: string): string {
  return fs.existsSync(filename) ? fs.realpathSync(filename) : path.resolve(filename);
}

/** Inspect the compiled consumer synchronously while its temporary files exist. */
export function withTypeScriptConsumer<T>(
  declarationEntry: string,
  source: string,
  inspect: (result: TypeScriptConsumerResult) => T,
): T {
  const entry = path.resolve(declarationEntry);
  const packageRoot = installedPackageRoot(entry);
  // npm installs dependencies inside the package or beside it in its owning node_modules.
  const dependencyRoots = [path.join(packageRoot, "node_modules")];
  if (path.basename(path.dirname(packageRoot)) === "node_modules") {
    dependencyRoots.push(path.dirname(packageRoot));
  }
  const installedDependencyRoots = dependencyRoots
    .filter((directory) => fs.existsSync(directory) && fs.statSync(directory).isDirectory())
    .map((directory) => fs.realpathSync(directory));
  if (installedDependencyRoots.length === 0) throw new Error("The tested installation has no explicit dependency root");

  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    noEmit: true,
    skipLibCheck: false,
    types: ["node"],
    typeRoots: installedDependencyRoots.map((directory) => path.join(directory, "@types")),
  };
  const tempRoot = os.tmpdir();
  const directory = fs.mkdtempSync(path.join(tempRoot, temporaryPrefix));
  try {
    const packageDirectory = path.join(directory, "node_modules", "ait-core");
    copyDeclarations(path.dirname(entry), packageDirectory);
    fs.writeFileSync(path.join(packageDirectory, "package.json"), JSON.stringify({
      name: "ait-core",
      type: "module",
      exports: { ".": { types: `./${path.basename(entry)}` } },
    }));
    const filename = path.join(directory, "consumer.mts");
    fs.writeFileSync(filename, source);

    const libraryRoot = fs.realpathSync(path.dirname(ts.getDefaultLibFilePath(options)));
    const allowedRoots = [fs.realpathSync(directory), ...installedDependencyRoots, libraryRoot];
    const host = ts.createCompilerHost(options);
    const read = host.readFile.bind(host);
    const exists = host.fileExists.bind(host);
    const directoryExists = host.directoryExists?.bind(host);
    const implementationReads: string[] = [];
    const allowed = (file: string): boolean => allowedRoots.some((root) => isWithinDirectory(root, canonical(file)));
    host.fileExists = (file) => allowed(file) && exists(file);
    host.directoryExists = (folder) => directoryExists?.(folder) === true && allowedRoots.some((root) =>
      isWithinDirectory(root, canonical(folder)) || isWithinDirectory(canonical(folder), root));
    host.readFile = (file) => {
      if (/\.[cm]?tsx?$/i.test(file) && !isDeclarationFile(file) && path.resolve(file) !== path.resolve(filename)) {
        implementationReads.push(file);
        return undefined;
      }
      return allowed(file) ? read(file) : undefined;
    };
    const fromInstalledDependency = (file: string): boolean => installedDependencyRoots.some((root) =>
      isWithinDirectory(root, canonical(file)));
    host.resolveModuleNames = (names, containingFile) => names.map((name) => {
      if (name.startsWith(".") || name === "ait-core") {
        return ts.resolveModuleName(name, containingFile, options, host).resolvedModule;
      }
      const anchor = fromInstalledDependency(containingFile) ? containingFile : path.join(packageRoot, "declaration-consumer.mts");
      const resolved = ts.resolveModuleName(name, anchor, options, host).resolvedModule;
      return resolved !== undefined && fromInstalledDependency(resolved.resolvedFileName) ? resolved : undefined;
    });

    const program = ts.createProgram([filename], options, host);
    const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
      const position = diagnostic.file !== undefined && diagnostic.start !== undefined
        ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
        : null;
      return `${diagnostic.file?.fileName ?? ""}:${position === null ? "" : position.line + 1}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
    });
    const canonicalPackage = canonical(packageDirectory);
    const externalDeclarations = program.getSourceFiles().map((file) => canonical(file.fileName))
      .filter((file) => path.resolve(file) !== path.resolve(filename) &&
        !isWithinDirectory(canonicalPackage, file) && !isWithinDirectory(libraryRoot, file)).sort();
    return inspect({
      program,
      directory,
      packageDirectory,
      filename,
      diagnostics,
      implementationReads,
      externalDeclarations,
      dependencyRoots: installedDependencyRoots,
    });
  } finally {
    const resolvedDirectory = fs.realpathSync(directory);
    if (path.dirname(resolvedDirectory) !== fs.realpathSync(tempRoot) ||
        !path.basename(resolvedDirectory).startsWith(temporaryPrefix)) {
      throw new Error("Unsafe declaration fixture cleanup");
    }
    fs.rmSync(resolvedDirectory, { recursive: true, force: true });
  }
}
