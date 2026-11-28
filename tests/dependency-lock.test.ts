import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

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

describe("quality_dependency_lock_tests", () => {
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
