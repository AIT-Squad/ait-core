import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { beforeAll, describe, expect, it } from "vitest";

import { prepareOfflineNpmInstall } from "./fixtures/lifecycle.js";

type DependencyMap = Record<string, string>;

interface PackageManifest {
  name: string;
  version: string;
  dependencies?: DependencyMap;
  devDependencies?: DependencyMap;
}

interface LockPackage {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  link?: boolean;
  dependencies?: DependencyMap;
  devDependencies?: DependencyMap;
  optionalDependencies?: DependencyMap;
  peerDependencies?: DependencyMap;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

interface PackageLock {
  name?: string;
  version?: string;
  lockfileVersion?: number;
  packages: Record<string, LockPackage>;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8")) as T;
}

function sameDependencyMap(actual: DependencyMap | undefined, expected: DependencyMap | undefined): boolean {
  const normalize = (value: DependencyMap | undefined): Array<[string, string]> =>
    Object.entries(value ?? {}).sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify(normalize(actual)) === JSON.stringify(normalize(expected));
}

function dependencyCandidates(issuer: string, dependency: string): string[] {
  const candidates: string[] = [];
  let current = issuer;
  for (;;) {
    if (path.posix.basename(current) !== "node_modules") {
      candidates.push(current ? `${current}/node_modules/${dependency}` : `node_modules/${dependency}`);
    }
    if (!current) return candidates;
    const parent = path.posix.dirname(current);
    current = parent === "." ? "" : parent;
  }
}

function resolveLockedDependency(
  packages: Record<string, LockPackage>,
  issuer: string,
  dependency: string,
): string | undefined {
  return dependencyCandidates(issuer, dependency).find((candidate) => packages[candidate] !== undefined);
}

function requiredDependencies(entry: LockPackage, includeDev: boolean): string[] {
  const required = new Set(Object.keys(entry.dependencies ?? {}));
  for (const name of Object.keys(entry.optionalDependencies ?? {})) required.add(name);
  if (includeDev) for (const name of Object.keys(entry.devDependencies ?? {})) required.add(name);
  for (const name of Object.keys(entry.peerDependencies ?? {})) {
    if (entry.peerDependenciesMeta?.[name]?.optional !== true) required.add(name);
  }
  return [...required].sort();
}

function hasValidIntegrity(value: string | undefined): boolean {
  if (value === undefined) return false;
  const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (match === null || match[2] === undefined) return false;
  const bytes = Buffer.from(match[2], "base64");
  const expectedBytes = { sha256: 32, sha384: 48, sha512: 64 }[match[1] as "sha256" | "sha384" | "sha512"];
  return bytes.length === expectedBytes && bytes.toString("base64").replace(/=+$/, "") === match[2].replace(/=+$/, "");
}

function hasConcreteVersion(value: string | undefined): boolean {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value);
}

function validateLock(manifest: PackageManifest, lock: PackageLock): string[] {
  const errors: string[] = [];
  const root = lock.packages[""];
  if (root === undefined) return ["lock packages must contain a root entry"];

  if (
    lock.name !== manifest.name ||
    root.version !== manifest.version ||
    lock.version !== manifest.version ||
    root.name !== manifest.name
  ) {
    errors.push("lock root name/version must match package.json");
  }
  if (!sameDependencyMap(root.dependencies, manifest.dependencies)) {
    errors.push("lock root dependencies must match package.json");
  }
  if (!sameDependencyMap(root.devDependencies, manifest.devDependencies)) {
    errors.push("lock root devDependencies must match package.json");
  }

  for (const [packagePath, entry] of Object.entries(lock.packages)) {
    if (packagePath !== "" && entry.link !== true) {
      if (!hasConcreteVersion(entry.version)) {
        errors.push(`${packagePath}: registry package has no concrete version`);
      }
      try {
        if (entry.resolved === undefined || new URL(entry.resolved).protocol !== "https:") {
          errors.push(`${packagePath}: registry package resolved must be https`);
        }
      } catch {
        errors.push(`${packagePath}: registry package resolved must be https`);
      }
      if (!hasValidIntegrity(entry.integrity)) {
        errors.push(`${packagePath}: registry package integrity is invalid`);
      }
    }

    for (const dependency of requiredDependencies(entry, packagePath === "")) {
      const resolved = resolveLockedDependency(lock.packages, packagePath, dependency);
      if (resolved === undefined) errors.push(`${packagePath || "<root>"}: missing ${dependency}`);
    }
  }
  return errors;
}

const manifest = readJson<PackageManifest>("package.json");
const lock = readJson<PackageLock>("package-lock.json");

interface PackagePack {
  filename: string;
  version: string;
  integrity: string;
  files: { path: string }[];
}

interface RoundPackage {
  roundId: string;
  version: string;
  buildFingerprint: string;
  tarball: string;
  packageRoot: string;
  pack: PackagePack;
}

function buildArtifacts(relative = ""): string[] {
  const sources = path.join(ROOT, "src", relative);
  return fs.readdirSync(sources, { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) return buildArtifacts(name);
    if (!entry.isFile() || !name.endsWith(".ts") || name.endsWith(".d.ts")) return [];
    const sourceTime = fs.statSync(path.join(sources, entry.name)).mtimeMs;
    return [".js", ".d.ts"].map((extension) => {
      const artifact = path.join("dist", "src", name.slice(0, -3) + extension);
      const stat = fs.statSync(path.join(ROOT, artifact));
      expect(stat.isFile() && stat.size > 0 && stat.mtimeMs >= sourceTime, artifact).toBe(true);
      return artifact.split(path.sep).join("/");
    });
  });
}

function buildFingerprint(directory: string, artifacts: string[]): string {
  const hash = createHash("sha256");
  for (const artifact of artifacts) {
    const contents = fs.readFileSync(path.join(directory, artifact));
    hash.update(JSON.stringify([artifact, contents.length])).update(contents);
  }
  return hash.digest("hex");
}

function verifyRoundPackage(
  record: RoundPackage,
  directory: string,
  roundId: string,
  fingerprint: string,
  artifacts: string[],
): void {
  expect(record).toMatchObject({ roundId, version: manifest.version, buildFingerprint: fingerprint });
  expect(record.pack).toMatchObject({ filename: `${manifest.name}-${manifest.version}.tgz`, version: manifest.version });
  const fixture = fs.realpathSync(directory);
  for (const artifact of [record.tarball, record.packageRoot]) {
    expect(path.isAbsolute(artifact), artifact).toBe(true);
    const relative = path.relative(fixture, fs.realpathSync(artifact));
    expect(relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), artifact).toBe(true);
  }
  expect(path.basename(record.tarball)).toBe(record.pack.filename);
  expect(path.basename(record.packageRoot)).toBe(manifest.name);
  expect(fs.lstatSync(record.packageRoot).isDirectory()).toBe(true);

  const importEntry = "dist/src/index.js";
  const typesEntry = "dist/src/index.d.ts";
  const binEntry = "dist/src/bin.js";
  const runtimeFiles = [importEntry, typesEntry, binEntry, "dist/src/api/worker.js"];
  const referenceFiles = ["package.json", "README.md", "docs/node-api.md", "docs/cli.md"];
  expect(artifacts).toEqual(expect.arrayContaining(runtimeFiles));

  const packedFiles = new Set(record.pack.files.map((file) => file.path));
  for (const artifact of [...artifacts, ...referenceFiles]) {
    expect(packedFiles.has(artifact), artifact).toBe(true);
  }
  const installedFiles = [...runtimeFiles, ...referenceFiles].map((artifact) => path.join(record.packageRoot, artifact));
  for (const file of [record.tarball, ...installedFiles]) {
    const stat = fs.lstatSync(file);
    expect(stat.isFile() && stat.size > 0, file).toBe(true);
    expect(stat.mode & 0o222, file).toBe(0);
  }
  const integrity = createHash("sha512").update(fs.readFileSync(record.tarball)).digest("base64");
  expect(record.pack.integrity).toBe(`sha512-${integrity}`);
  expect(buildFingerprint(record.packageRoot, artifacts)).toBe(fingerprint);

  for (const artifact of referenceFiles) {
    const bytes = fs.readFileSync(path.join(record.packageRoot, artifact));
    expect(bytes.equals(fs.readFileSync(path.join(ROOT, artifact))), artifact).toBe(true);
  }
  const installed = JSON.parse(fs.readFileSync(path.join(record.packageRoot, "package.json"), "utf8"));
  expect(installed).toMatchObject({
    name: manifest.name,
    version: manifest.version,
    dependencies: manifest.dependencies,
    main: `./${importEntry}`,
    types: `./${typesEntry}`,
    exports: { ".": { types: `./${typesEntry}`, import: `./${importEntry}` } },
    bin: { ait: `./${binEntry}` },
  });
}

function setPackageWritable(file: string, writable: boolean): void {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) return;
  const mode = writable ? stat.mode | 0o200 : stat.mode & ~0o222;
  if (writable) fs.chmodSync(file, mode);
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(file)) setPackageWritable(path.join(file, child), writable);
  }
  if (!writable) fs.chmodSync(file, mode);
}

function removePackageBuild(directory: string, name: string): void {
  if (!/^build-[a-zA-Z0-9]{6}$/.test(name)) throw new Error(`Unexpected package fixture name: ${name}`);
  const build = path.join(directory, name);
  if (!fs.lstatSync(build).isDirectory() || path.dirname(fs.realpathSync(build)) !== fs.realpathSync(directory)) {
    throw new Error(`Package fixture must be a direct directory under ${directory}`);
  }
  setPackageWritable(build, true);
  fs.rmSync(build, { recursive: true, force: true, maxRetries: 3 });
}

async function publishRoundPackage(): Promise<void> {
  const requestedRound = process.env.AIT_ACCEPTANCE_ROUND_ID;
  const requestedDirectory = process.env.AIT_ACCEPTANCE_PACKAGE_DIR;
  const explicit = requestedRound !== undefined || requestedDirectory !== undefined;
  if (explicit && (!requestedRound || !requestedDirectory || !path.isAbsolute(requestedDirectory))) {
    throw new Error("The acceptance package requires a round ID and an absolute package directory");
  }
  const npm = process.env.npm_execpath;
  const fromBuild = npm && process.env.npm_lifecycle_event === "test" && process.env.npm_config_ignore_scripts !== "true";
  if (!fromBuild) {
    if (!explicit) return;
    throw new Error("The acceptance package must be prepared by the build-backed npm test command");
  }
  const directory = requestedDirectory ?? path.join(ROOT, "dist", ".ait-acceptance-package");
  const roundId = requestedRound ?? `round-${randomUUID()}`;

  const artifacts = buildArtifacts().sort();
  const fingerprint = buildFingerprint(ROOT, artifacts);
  const readyFile = path.join(directory, "package.json");
  if (explicit && fs.existsSync(readyFile)) {
    const existing = JSON.parse(fs.readFileSync(readyFile, "utf8")) as RoundPackage;
    verifyRoundPackage(existing, directory, roundId, fingerprint, artifacts);
    return;
  }

  fs.mkdirSync(directory, { recursive: true });
  if (!fs.lstatSync(directory).isDirectory()) throw new Error(`Package fixture root is not a directory: ${directory}`);
  const tmpRoot = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tmpRoot, "ait-package-build-"));
  const cacheDir = path.join(home, "cache");
  const env = { ...process.env };
  const npmSettings = ["npm_config_cache", "npm_config_userconfig", "npm_config_globalconfig", "npm_config_prefix"];
  for (const name of Object.keys(env)) {
    if (npmSettings.includes(name.toLowerCase())) delete env[name];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, "xdg"),
    npm_config_cache: cacheDir,
    npm_config_userconfig: path.join(home, "user.npmrc"),
    npm_config_globalconfig: path.join(home, "global.npmrc"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
  });
  const runNpm = promisify(execFile);
  const offlineFlags = ["--offline", "--no-audit", "--no-fund", "--no-update-notifier"];
  let contents: string | undefined;
  let published = false;
  try {
    contents = fs.mkdtempSync(path.join(directory, "build-"));
    const installation = path.join(contents, "install");
    fs.mkdirSync(installation);
    fs.writeFileSync(path.join(installation, "package.json"), '{"private":true,"type":"module"}\n');
    const { stdout } = await runNpm(
      process.execPath, [npm, ...offlineFlags, "pack", "--ignore-scripts", "--json", "--pack-destination", contents],
      { cwd: ROOT, env, encoding: "utf8", windowsHide: true },
    );
    const packs = JSON.parse(stdout) as PackagePack[];
    expect(packs).toHaveLength(1);
    const pack = packs[0]!;
    expect(pack.version).toBe(manifest.version);
    expect(pack.filename).toBe(`${manifest.name}-${manifest.version}.tgz`);
    const tarball = path.join(contents, pack.filename);
    await prepareOfflineNpmInstall({ projectRoot: ROOT, cacheDir, consumer: { directory: installation, tarball } });
    await runNpm(process.execPath, [npm, ...offlineFlags, "install", tarball], {
      cwd: installation, env, encoding: "utf8", windowsHide: true,
    });

    const modules = path.join(installation, "node_modules");
    const packageRoot = path.join(modules, manifest.name);
    setPackageWritable(modules, false);
    setPackageWritable(tarball, false);

    const record: RoundPackage = { roundId, version: manifest.version, buildFingerprint: fingerprint, tarball, packageRoot, pack };
    verifyRoundPackage(record, directory, roundId, fingerprint, artifacts);
    const ready = path.join(contents, "package.json");
    // Keep the default marker replaceable on Windows. The tarball and installed files are read-only.
    fs.writeFileSync(ready, JSON.stringify(record) + "\n", { mode: explicit ? 0o444 : 0o644 });
    fs.renameSync(ready, readyFile);
    published = true;
    if (!explicit) {
      const current = path.basename(contents);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name !== current && entry.isDirectory() && /^build-[a-zA-Z0-9]{6}$/.test(entry.name)) {
          removePackageBuild(directory, entry.name);
        }
      }
    }
  } finally {
    try {
      if (!published && contents !== undefined) removePackageBuild(directory, path.basename(contents));
    } finally {
      if (path.dirname(fs.realpathSync(home)) === tmpRoot && path.basename(home).startsWith("ait-package-build-")) {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

describe("quality_dependency_lock_tests", () => {
  beforeAll(publishRoundPackage, 180_000);

  it("isolates destructive in-memory fixtures without changing source manifest or lock bytes", () => {
    const manifestBytes = fs.readFileSync(path.join(ROOT, "package.json"));
    const lockBytes = fs.readFileSync(path.join(ROOT, "package-lock.json"));
    const original = JSON.stringify({ manifest, lock });
    const fixture = structuredClone({ manifest, lock });
    const sibling = structuredClone({ manifest, lock });

    try {
      expect(fixture.manifest).not.toBe(manifest);
      expect(fixture.lock.packages).not.toBe(lock.packages);
      expect(fixture.lock.packages[""]).not.toBe(lock.packages[""]);
      expect(fixture.lock.packages["node_modules/esbuild"]).toBeDefined();
      fixture.manifest.version = "0.0.0-fixture";
      fixture.manifest.dependencies = { ...fixture.manifest.dependencies, fixtureOnly: "1.0.0" };
      fixture.lock.packages[""]!.version = "0.0.0-fixture";
      delete fixture.lock.packages["node_modules/esbuild"];

      expect(fixture).not.toEqual(sibling);
      expect(sibling).toEqual({ manifest, lock });
      expect(JSON.stringify({ manifest, lock })).toBe(original);
      expect(lock.packages["node_modules/esbuild"]).toBeDefined();
    } finally {
      expect(fs.readFileSync(path.join(ROOT, "package.json"))).toEqual(manifestBytes);
      expect(fs.readFileSync(path.join(ROOT, "package-lock.json"))).toEqual(lockBytes);
    }
  });

  it("collects three distinct nonempty suites with runnable quality cases", async ({ task }) => {
    const file = task.suite?.file;
    const lockTestFile = "tests/dependency-lock.test.ts";
    if (file === undefined) throw new Error("Dependency-lock suites were not collected in a test file");
    expect(path.relative(ROOT, file.filepath).split(path.sep).join("/")).toBe(lockTestFile);

    const localSuites = [
      ["quality_dependency_lock_tests", 2],
      ["unit_package_lock", 6],
    ] as const;
    expect(file.tasks.map((group) => group.name)).toEqual(localSuites.map(([name]) => name));

    const localGroups = localSuites.map(([name, count]) => {
      const group = file.tasks.find((candidate) => candidate.name === name);
      if (group?.type !== "suite") throw new Error(`Missing collected dependency-lock suite: ${name}`);
      expect(group.tasks, name).toHaveLength(count);
      expect(group.tasks.every((child) => child.type === "test"), name).toBe(true);
      expect(new Set(group.tasks.map((child) => child.id)).size, name).toBe(count);
      if (name === "quality_dependency_lock_tests") {
        expect(group.tasks.map((child) => child.mode)).toEqual(["run", "run"]);
      }
      return { testFile: lockTestFile, suite: name, cases: group.tasks.map((child) => child.name) };
    });

    const groups = [
      ...localGroups,
      {
        testFile: "tests/distribution.test.ts",
        suite: "module_delivery_dependency_lock_tests",
        cases: ["binds the actual package and lock to one ESM, Node and published-entry contract"],
      },
    ];
    const testFiles = [...new Set(groups.map(({ testFile }) => testFile))];
    const selector = "^(?:" + groups.map(({ suite }) => suite).join("|") + ")\\b";
    const vitest = path.join(ROOT, "node_modules/vitest/vitest.mjs");
    // List reports runnable cases without invoking their callbacks.
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [vitest, "list", ...testFiles, "-t", selector, "--maxWorkers=1", "--minWorkers=1", "--json"],
      { cwd: ROOT, encoding: "utf8", timeout: 30_000, windowsHide: true },
    );
    const collected = JSON.parse(stdout) as Array<{ file: string; name: string }>;
    const identities = collected.map(({ file: testPath, name }) => ({
      file: path.relative(ROOT, testPath).split(path.sep).join("/"),
      name,
    }));
    expect(identities).toHaveLength(9);
    expect(new Set(identities.map((identity) => JSON.stringify(identity))).size).toBe(9);
    for (const { testFile, suite, cases } of groups) {
      const prefix = suite + " > ";
      const names = identities
        .filter(({ file, name }) => file === testFile && name.startsWith(prefix))
        .map(({ name }) => name);
      expect(names.sort(), suite).toEqual(cases.map((name) => prefix + name).sort());
    }
  }, 35_000);
});

describe("unit_package_lock", () => {
  it("matches the root manifest and contains a valid complete dependency closure", () => {
    expect(lock.lockfileVersion).toBe(3);
    expect(validateLock(manifest, lock)).toEqual([]);
  });

  it("resolves hoisted, nested, and scoped packages with Node ancestor lookup", () => {
    const packages: Record<string, LockPackage> = {
      "": {},
      "node_modules/hoisted": {},
      "node_modules/@scope/consumer": {},
      "node_modules/@scope/consumer/node_modules/nested": {},
      "node_modules/@scope/tool": {},
      "node_modules/shared": {},
      "node_modules/@scope/consumer/node_modules/shared": {},
    };

    expect(resolveLockedDependency(packages, "node_modules/@scope/consumer", "hoisted")).toBe(
      "node_modules/hoisted",
    );
    expect(resolveLockedDependency(packages, "node_modules/@scope/consumer", "nested")).toBe(
      "node_modules/@scope/consumer/node_modules/nested",
    );
    expect(resolveLockedDependency(packages, "node_modules/@scope/consumer", "@scope/tool")).toBe(
      "node_modules/@scope/tool",
    );
    expect(resolveLockedDependency(packages, "node_modules/@scope/consumer", "shared")).toBe(
      "node_modules/@scope/consumer/node_modules/shared",
    );
    expect(resolveLockedDependency(packages, "node_modules/@scope/consumer", "missing")).toBeUndefined();
  });

  it("detects a missing native optional dependency in an in-memory copy", () => {
    const broken = structuredClone(lock);
    const native = resolveLockedDependency(lock.packages, "node_modules/esbuild", "@esbuild/win32-x64");
    expect(native).toBeDefined();
    delete broken.packages[native!];
    expect(validateLock(manifest, broken)).toContain("node_modules/esbuild: missing @esbuild/win32-x64");
  });

  it("rejects an empty registry placeholder in an in-memory copy", () => {
    const broken = structuredClone(lock);
    const native = resolveLockedDependency(lock.packages, "node_modules/esbuild", "@esbuild/win32-x64");
    expect(native).toBeDefined();
    broken.packages[native!] = { optional: true } as LockPackage;
    const errors = validateLock(manifest, broken);
    expect(errors).toContain(`${native}: registry package has no concrete version`);
    expect(errors).toContain(`${native}: registry package resolved must be https`);
    expect(errors).toContain(`${native}: registry package integrity is invalid`);
  });

  it("requires optional dependencies but permits explicitly optional peers", () => {
    expect(requiredDependencies({ dependencies: { shared: "1" }, optionalDependencies: { shared: "2", native: "1" } }, false)).toEqual([
      "native",
      "shared",
    ]);
    expect(
      requiredDependencies(
        {
          peerDependencies: { requiredPeer: "1", optionalPeer: "1" },
          peerDependenciesMeta: { optionalPeer: { optional: true } },
        },
        false,
      ),
    ).toEqual(["requiredPeer"]);
  });

  it("reports missing dependency, optional and required peer records while permitting an absent optional peer", () => {
    const fixtureManifest: PackageManifest = {
      name: "dependency-fixture",
      version: "1.0.0",
      dependencies: { consumer: "1.0.0" },
    };
    const registry: LockPackage = {
      version: "1.0.0",
      resolved: "https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz",
      integrity: "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    };
    const fixtureLock: PackageLock = {
      name: "dependency-fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": structuredClone(fixtureManifest),
        "node_modules/consumer": {
          ...registry,
          dependencies: { child: "1.0.0", shared: "1.0.0" },
          optionalDependencies: { shared: "2.0.0", native: "1.0.0" },
          peerDependencies: { requiredPeer: "1.0.0", optionalPeer: "1.0.0" },
          peerDependenciesMeta: { optionalPeer: { optional: true } },
        },
        "node_modules/shared": { ...registry, version: "2.0.0" },
      },
    };

    expect(validateLock(fixtureManifest, fixtureLock)).toEqual([
      "node_modules/consumer: missing child",
      "node_modules/consumer: missing native",
      "node_modules/consumer: missing requiredPeer",
    ]);
    fixtureLock.packages["node_modules/child"] = { ...registry };
    fixtureLock.packages["node_modules/native"] = { ...registry };
    fixtureLock.packages["node_modules/requiredPeer"] = { ...registry };
    expect(validateLock(fixtureManifest, fixtureLock)).toEqual([]);
  });
});
