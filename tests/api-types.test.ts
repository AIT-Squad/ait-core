import { describe, expect, it } from "vitest";
import path from "node:path";
import ts from "typescript";
import type { ReferencedContext, ReferencedDiscussion, TextRef } from "ait-core";
import {
  isDeclarationFile,
  isWithinDirectory,
  resolveAitDeclarationEntry,
  withTypeScriptConsumer,
} from "./fixtures/typescript-consumer.js";

const declarationEntry = resolveAitDeclarationEntry(import.meta.url);

function expectCoreApiDeclaration(program: ts.Program, packageDirectory: string): void {
  const tree = program.getSourceFile(path.join(packageDirectory, "api", "types.d.ts"));
  if (tree === undefined) throw new Error("Public declaration closure was not loaded");
  const core = tree.statements.find((node) => ts.isInterfaceDeclaration(node) && node.name.text === "CoreApi");
  if (core === undefined) throw new Error("CoreApi declaration is missing");
}

describe("quality_api_types_tests", () => {
  it("uses an actual declaration closure without importing implementation sources", () => {
    const source = `
import { createCoreApi } from "ait-core";

const api = createCoreApi();
const delivery = await api.delivery.prepare({ ownerChunkId: "[FSD]-consumer:TEST" });
if (delivery.ok) {
  await api.generation.registerReceipt({ generationToken: delivery.data.generation_token });
}
`;
    withTypeScriptConsumer(declarationEntry, source, (result) => {
      expectCoreApiDeclaration(result.program, result.packageDirectory);
      expect(result.implementationReads).toEqual([]);
      expect(result.diagnostics).toEqual([]);
      expect(result.externalDeclarations.length).toBeGreaterThan(0);
      expect(result.externalDeclarations.every((file) => isDeclarationFile(file) &&
        result.dependencyRoots.some((root) => isWithinDirectory(root, file)))).toBe(true);
    });
  });
  it("recognizes all three declaration suffixes without allowing implementation TypeScript", () => {
    expect(["types.d.ts", "types.d.cts", "types.d.mts"].map(isDeclarationFile)).toEqual([true, true, true]);
    expect(["implementation.ts", "implementation.cts", "implementation.mts", "implementation.tsx"].map(isDeclarationFile))
      .toEqual([false, false, false, false]);
  });
});

describe("module_api_contracts_api_types_tests", () => {
  it("reconstructs ordered UTF-8 references and distinguishes empty text from an absent source", () => {
    const file = "fsd/[FSD]-consumer.md";
    const id = "[FSD]-consumer";
    const shared: TextRef = { text_index: 0, start_byte: 3, end_byte: 13 };
    const empty: TextRef = { text_index: 0, start_byte: 13, end_byte: 13 };
    const source = {
      id, file, version: "v1.0", view: "current", state: "active", hash: "a".repeat(64),
      roles: ["dependency"], origins: ["[PRD]-consumer"], projection: "public-interface", covered_chunks: [],
      content_ref: shared,
    } satisfies ReferencedContext["sources"][number];
    const upstream = {
      batch_id: "first-confirmation-batch", source_id: "[PRD]-consumer", source_revision: "prior-revision",
      revision: "confirmed-revision", target_ids: [id], reasons: ["The interface follows this requirement"],
      before_ref: null, after_ref: shared,
    } satisfies NonNullable<ReferencedContext["upstream_changes"]>[number];
    const discussion: ReferencedDiscussion = {
      mode: "discussion-context-references", version: "v1.0", layer: "fsd", id,
      parent: "[PRD]-consumer", context_token: "discussion-token", texts: ["前规格😀后"],
      background_refs: [{ text_index: 0, start_byte: 0, end_byte: 3 }, shared, shared,
        { text_index: 0, start_byte: 13, end_byte: 16 }],
      evolution: {
        protocol: "spec-evolution/1", original_request: "补充接口要求", source_revision: "confirmed-revision",
        scope: { root_id: id, file, layer: "fsd" }, required_decisions: [], sources: [source],
        relations: [], before_relations: [], pending: [], bindings: { artifacts: [], tests: [] },
        before_bindings: { artifacts: [], tests: [] }, interfaces: [], dependency_uses: [], before_interfaces: [],
        before_dependency_uses: [], required_test_targets: [], allowed_new_root: id,
        upstream_changes: [upstream, { ...upstream, batch_id: "second-confirmation-batch", before_ref: shared, after_ref: empty }],
      },
    };
    const decode = (ref: TextRef): string => {
      const text = discussion.texts[ref.text_index];
      if (text === undefined) throw new RangeError("Unknown discussion text index");
      return Buffer.from(text, "utf8").subarray(ref.start_byte, ref.end_byte).toString("utf8");
    };
    expect(discussion.background_refs.map(decode).join("")).toBe("前规格😀规格😀后");
    expect(discussion.evolution.sources.map(({ content_ref }) => decode(content_ref))).toEqual(["规格😀"]);
    expect(discussion.evolution.upstream_changes?.map(({ before_ref, after_ref }) => [
      before_ref === null ? null : decode(before_ref), after_ref === null ? null : decode(after_ref),
    ])).toEqual([[null, "规格😀"], ["规格😀", ""]]);
  });
});
