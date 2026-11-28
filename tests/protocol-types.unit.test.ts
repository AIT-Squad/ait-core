import { describe, expect, it } from "vitest";

import type {
  CheckReport,
  Failure,
  Progress,
  ProgressHandler,
  Result,
  Source,
  VersionRef,
} from "../src/protocol/types.js";

describe("unit_protocol_types", () => {
  it("preserves exact source, result, effect, and progress value shapes", () => {
    const baseline: VersionRef = { kind: "baseline" };
    const source: Source = {
      file: "tdd/[TDD]-protocol_types.md",
      chunk: "[TDD]-protocol_types",
      version: { kind: "version", id: "v0.22" },
      sha256:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    };
    const report: CheckReport = {
      passed: false,
      issues: [
        {
          code: "SOURCE_STALE",
          message: "source revision changed",
          severity: "block",
          file: "tdd/[TDD]-protocol_types.md",
          chunk: "[TDD]-protocol_types",
          field: "source.sha256",
          line: 7,
        },
      ],
      fingerprint:
        "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    };
    const success: Result<{ source: Source; report: CheckReport }> = {
      ok: true,
      data: { source, report },
    };
    const failures: Failure[] = [
      {
        ok: false,
        code: "READ_FAILED",
        error: "read failed",
        details: {
          issues: [],
          retryable: true,
          effect: "none",
        },
      },
      {
        ok: false,
        code: "WRITE_FAILED",
        error: "write rolled back",
        details: {
          issues: [],
          retryable: true,
          effect: "rolled-back",
        },
      },
      {
        ok: false,
        code: "WRITE_FAILED",
        error: "write failed after partial changes",
        details: {
          issues: [],
          retryable: false,
          effect: "partial",
        },
      },
    ];
    const progress: Progress[] = [
      {
        operationId: "operation-22",
        operation: "codegen",
        stage: "read",
        status: "started",
      },
      {
        operationId: "operation-22",
        operation: "codegen",
        stage: "deliver",
        status: "completed",
      },
    ];

    type Effect = NonNullable<Failure["details"]>["effect"];
    const effectToPublic = {
      none: "none",
      "rolled-back": "rolled_back",
      partial: "partial",
    } as const satisfies Record<Effect, "none" | "rolled_back" | "partial">;

    const observedProgress: string[] = [];
    const handler: ProgressHandler = (event) => {
      observedProgress.push(
        `${event.operationId}:${event.operation}:${event.stage}:${event.status}`,
      );
    };
    for (const event of progress) {
      handler(event);
    }

    expect(JSON.stringify(baseline)).toBe('{"kind":"baseline"}');
    expect(JSON.stringify(source)).toBe(
      '{"file":"tdd/[TDD]-protocol_types.md","chunk":"[TDD]-protocol_types","version":{"kind":"version","id":"v0.22"},"sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}',
    );
    expect(success.ok && success.data.report.passed).toBe(false);
    expect(failures.map((failure) => failure.details?.effect)).toEqual([
      "none",
      "rolled-back",
      "partial",
    ]);
    expect(effectToPublic).toEqual({
      none: "none",
      "rolled-back": "rolled_back",
      partial: "partial",
    });
    expect(observedProgress).toEqual([
      "operation-22:codegen:read:started",
      "operation-22:codegen:deliver:completed",
    ]);
  });

  it("narrows success and failure without treating outer success as a passed check", () => {
    const summarize = (result: Result<CheckReport>): string => {
      if (!result.ok) {
        return `${result.code}:${result.details?.effect ?? "none"}`;
      }
      return result.data.passed
        ? `passed:${result.data.fingerprint}`
        : `blocked:${result.data.issues.length}`;
    };

    expect(
      summarize({
        ok: true,
        data: {
          passed: false,
          issues: [
            {
              code: "INTERFACE_MISSING",
              message: "interface section is missing",
              severity: "block",
            },
          ],
          fingerprint: "report-fingerprint",
        },
      }),
    ).toBe("blocked:1");
    expect(
      summarize({
        ok: false,
        code: "SOURCE_INVALID",
        error: "invalid source",
        details: {
          issues: [],
          retryable: false,
          effect: "none",
        },
      }),
    ).toBe("SOURCE_INVALID:none");
  });
});
