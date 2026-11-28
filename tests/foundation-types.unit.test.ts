import { resolve } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { describeWriteSet } from "../src/foundation/io.js";
import type { Before, FileState, Write, WriteSet } from "../src/foundation/types.js";
import type { Issue, ProjectPath, Sha256 } from "../src/protocol/types.js";

describe("unit_foundation_types", () => {
  it("keeps empty loaded bytes, absent and unreadable values distinct", () => {
    const values: FileState[] = [
      { state: "loaded", bytes: new Uint8Array(), sha256: "0".repeat(64) },
      { state: "absent" },
      { state: "unreadable", issue: { code: "READ_FAILED", message: "access denied", severity: "block" } },
    ];
    expect(values.map(value => value.state === "loaded" ? value.bytes.length : value.state)).toEqual([0, "absent", "unreadable"]);
    expect(values[1]).not.toHaveProperty("bytes");
    expect(values[2]).not.toHaveProperty("bytes");

    expectTypeOf<FileState>().extract<{ state: "loaded" }>()
      .toEqualTypeOf<{ state: "loaded"; bytes: Uint8Array; sha256: Sha256 }>();
    expectTypeOf<FileState>().extract<{ state: "absent" }>()
      .toEqualTypeOf<{ state: "absent" }>();
    expectTypeOf<FileState>().extract<{ state: "unreadable" }>()
      .toEqualTypeOf<{ state: "unreadable"; issue: Issue }>();
    // @ts-expect-error Loaded bytes require a digest.
    expectTypeOf<FileState>({ state: "loaded", bytes: new Uint8Array() });
    // @ts-expect-error The absent branch carries no bytes.
    expectTypeOf<FileState>({ state: "absent", bytes: new Uint8Array() });

    const previousHash = "1".repeat(64);
    const writeSet: WriteSet = {
      scope: { root: resolve("foundation-types-test") },
      changes: [
        { path: "new.md", before: { state: "absent" }, action: "write", bytes: new Uint8Array([1]), afterMode: 0o600 },
        { path: "old.md", before: { state: "loaded", sha256: previousHash }, action: "delete" },
      ],
    };
    expectTypeOf<Write["path"]>().toEqualTypeOf<ProjectPath>();
    expect(writeSet.changes.map(({ before }) => before.state === "loaded" ? before.sha256 : before.state))
      .toEqual(["absent", previousHash]);
    expect(writeSet.changes.map(change => change.action === "write" ? change.bytes.byteLength : change.action))
      .toEqual([1, "delete"]);
    expect(describeWriteSet({ writeSet })).toMatchObject({
      ok: true,
      data: { paths: ["new.md", "old.md"], fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });

    const { scope } = writeSet;
    const outside: Write = { path: "../outside.md", before: { state: "absent" }, action: "delete" };
    expect(describeWriteSet({ writeSet: { scope, changes: [outside] } }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });

    // @ts-expect-error A loaded precondition requires the previous digest.
    const missingBeforeHash: Before = { state: "loaded" };
    expect(describeWriteSet({ writeSet: { scope, changes: [
      { path: "old.md", before: missingBeforeHash, action: "delete" },
    ] } })).toMatchObject({ ok: false, code: "USAGE_ERROR" });

    // @ts-expect-error Delete operations cannot carry replacement bytes.
    const deletionWithBytes: Write = { path: "old.md", before: { state: "absent" }, action: "delete", bytes: new Uint8Array() };
    expect(describeWriteSet({ writeSet: { scope, changes: [deletionWithBytes] } }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });
});
