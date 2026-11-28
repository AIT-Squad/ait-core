import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import type { CoreApi } from "../src/index.js";

vi.mock("node:worker_threads", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:worker_threads")>(),
  Worker: vi.fn(),
}));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const expectedGroups = {
  project: ["clone", "documentVersion", "getRepositories", "init", "setRepositories"],
  version: ["backfillTags", "commit", "confirm", "create", "inspect", "list", "merge", "revert", "status"],
  prd: ["confirm", "create", "revert"],
  fsd: ["confirm", "create", "decompose", "revert"],
  tdd: ["confirm", "create", "revert"],
  delivery: ["prepare"],
  graph: ["export", "impact", "query", "sync", "validateNewModel"],
  search: ["baselineStats", "baselineSummary", "query"],
  state: ["get", "render", "save"],
  index: ["rebuild"],
  acceptance: ["run", "set", "show"],
  publish: ["push"],
  session: ["get"],
  generation: ["registerReceipt", "status", "verifyReceipts"],
  governance: ["getPolicy"],
  guard: ["evaluate"],
} satisfies { [Group in keyof CoreApi]: readonly (keyof CoreApi[Group])[] };

describe("unit_package_entry", () => {
  it("retains exactly two runtime entries and all47 grouped method identities", async () => {
    const writes = [
      vi.spyOn(fs, "mkdirSync"),
      vi.spyOn(fs, "writeFileSync"),
      vi.spyOn(fs.promises, "mkdir"),
      vi.spyOn(fs.promises, "writeFile"),
    ];
    try {
      const sourceApi = await import("../src/index.js");
      expect(Object.keys(sourceApi).sort()).toEqual(["createCoreApi", "dispatch"]);
      expect(sourceApi.dispatch).toBeTypeOf("function");

      const client: CoreApi = sourceApi.createCoreApi();
      const groups = Object.keys(expectedGroups) as (keyof CoreApi)[];
      expect(Object.keys(client).sort()).toEqual([...groups].sort());
      expect(Object.values(client).reduce((count, group) => count + Object.keys(group).length, 0)).toBe(47);
      for (const group of groups) {
        expect(Object.keys(client[group]).sort()).toEqual(expectedGroups[group]);
        for (const method of Object.values(client[group])) expect(method).toBeTypeOf("function");
      }

      expect(fs.readFileSync(path.join(ROOT, "src/index.ts"), "utf8")).not.toMatch(/export\s*\{[^}]*NextAction|next-action/);
      expect(Worker).not.toHaveBeenCalled();
      for (const write of writes) expect(write).not.toHaveBeenCalled();
    } finally {
      for (const write of writes) write.mockRestore();
    }
  });
});
