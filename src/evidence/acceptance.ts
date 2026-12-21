/** [TDD]-acceptance_engine: real graph-bound TEST execution and process results. */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

import type * as Protocol from "../protocol/types.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { readVersionHeader } from "../versioning/version-manager.js";
import {
  DEFAULT_TIMEOUT, GRAPH_RUNNER_SOURCE, buildRunManifests, bytes, commandSchema, fail, inputObject, issue, materialFingerprints,
  parsedPlan, projectCheck, readAcceptanceMetadata, safeData, same, sha, strictJson, success,
  type Command, type Evidence, type ExecutionSources, type IndexedRunSource, type Plan, type PlannedPreparation, type TestRun,
} from "./acceptance-planning.js";
import {
  manifestWithRound, readCurrentAcceptanceFacts, readIndexedAcceptanceFacts, selectRound, verifyAcceptance,
  type AcceptancePurpose, type CurrentAcceptanceFacts, type IndexedAcceptanceFacts, type LedgerPayload, type RoundIdentity,
} from "./acceptance-results.js";
import * as Registry from "./registry.js";

export {
  acceptanceEnvironmentKeys, configureAcceptance, planAcceptance, readAcceptanceConfiguration, readAcceptanceSources,
} from "./acceptance-planning.js";
export type {
  Command, Configuration, Evidence, ExecutionSources, NormalizedPublicAcceptancePlan, Plan, PublicAcceptancePlan, TestRun,
} from "./acceptance-planning.js";
export {
  proposeAcceptanceInvalidation, readAcceptanceRecords, readAcceptanceView, readCurrentAcceptanceFacts,
  roundIdentityForRecord, verifyAcceptance,
} from "./acceptance-results.js";
export type {
  AcceptancePurpose, AcceptanceView, CurrentAcceptanceFacts, Records, RoundIdentity,
} from "./acceptance-results.js";

export interface Outcome { ran: boolean; passed: boolean; exitCode: number | null;
  evidence: Evidence[]; changedFiles: Protocol.ProjectPath[]; issues: Protocol.Issue[]; }

const MAX_REPORT_CHARS = 16 * 1024 * 1024;

function inspectJsonReport(value: unknown): { status: "passed" | "failed" | "skipped"; reason: string | null } {
  const invalid = (reason: string) => ({ status: "failed" as const, reason: `Structured runner output ${reason}` });
  if (!safeData(value) || value === null || typeof value !== "object" || Array.isArray(value)) return invalid("is not a report object");
  const report = value as Record<string, unknown>;
  const counters = ["numTotalTestSuites", "numPassedTestSuites", "numFailedTestSuites", "numPendingTestSuites",
    "numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests", "numTodoTests"] as const;
  for (const key of counters) if (typeof report[key] !== "number" || !Number.isSafeInteger(report[key]) || report[key] < 0)
    return invalid(`has a missing or invalid nonnegative integer statistic ${key}`);
  const count = (key: typeof counters[number]): number => report[key] as number;
  if (report.numRuntimeErrorTestSuites !== undefined && (typeof report.numRuntimeErrorTestSuites !== "number" ||
    !Number.isSafeInteger(report.numRuntimeErrorTestSuites) || report.numRuntimeErrorTestSuites < 0)) return invalid("has an invalid runtime-error suite statistic");
  if (typeof report.success !== "boolean" || !Array.isArray(report.testResults) || report.testResults.length === 0)
    return invalid("lacks a success discriminator or actual test result collection");
  if (count("numTotalTests") === 0 || count("numTotalTestSuites") === 0) return invalid("reported zero collected tests or suites");
  if (count("numPassedTests") + count("numFailedTests") + count("numPendingTests") + count("numTodoTests") !== count("numTotalTests") ||
    count("numPassedTestSuites") + count("numFailedTestSuites") + count("numPendingTestSuites") !== count("numTotalTestSuites"))
    return invalid("has inconsistent total, passed, failed, pending or todo statistics");
  const actual = { passed: 0, failed: 0, pending: 0, todo: 0 }; let failedSuites = 0; let pendingSuites = 0;
  const names = new Set<string>();
  for (const result of report.testResults) {
    if (result === null || typeof result !== "object" || Array.isArray(result)) return invalid("contains an invalid suite result");
    const suite = result as Record<string, unknown>;
    if (typeof suite.name !== "string" || suite.name.trim() === "" || names.has(suite.name) || !Array.isArray(suite.assertionResults) ||
      !["passed", "failed", "pending", "skipped", "todo"].includes(String(suite.status))) return invalid("contains a missing, duplicate or invalid suite identity/result");
    names.add(suite.name);
    if (suite.status === "failed") failedSuites += 1;
    if (["pending", "skipped", "todo"].includes(String(suite.status))) pendingSuites += 1;
    for (const result of suite.assertionResults) {
      if (result === null || typeof result !== "object" || Array.isArray(result)) return invalid("contains an invalid assertion result");
      const assertion = result as Record<string, unknown>;
      if (typeof assertion.fullName !== "string" || assertion.fullName.trim() === "" || typeof assertion.status !== "string")
        return invalid("contains an assertion without its actual identity or status");
      if (assertion.status === "passed") actual.passed += 1;
      else if (assertion.status === "failed") actual.failed += 1;
      else if (assertion.status === "pending" || assertion.status === "skipped" || assertion.status === "disabled") actual.pending += 1;
      else if (assertion.status === "todo") actual.todo += 1;
      else return invalid("contains an unknown assertion status");
    }
  }
  if (actual.passed + actual.failed + actual.pending + actual.todo !== count("numTotalTests") || actual.passed !== count("numPassedTests") ||
    actual.failed !== count("numFailedTests") || actual.pending !== count("numPendingTests") || actual.todo !== count("numTodoTests"))
    return invalid("statistics do not match the actual assertion result collection");
  const failed = actual.failed > 0 || failedSuites > 0 || count("numFailedTestSuites") > 0 ||
    Number(report.numRuntimeErrorTestSuites ?? 0) > 0 || report.wasInterrupted === true;
  if (failed || report.success !== true) return invalid("explicitly reports failed or interrupted tests");
  if (actual.pending > 0 || actual.todo > 0 || pendingSuites > 0 || count("numPendingTestSuites") > 0)
    return { status: "skipped", reason: "The structured runner report explicitly includes skipped, pending or todo tests" };
  return { status: "passed", reason: null };
}
function jsonReporterDeclared(args: readonly string[]): boolean {
  return args.some((arg, index) => arg === "--reporter=json" || arg === "--reporter" && args[index + 1] === "json" ||
    /(?:^|\s)--reporter(?:=|\s+)json(?:\s|$)/.test(arg));
}
function progress(handler: Protocol.ProgressHandler | undefined, operationId: string, operation: string,
  status: "started" | "completed" | "failed"): void {
  try { handler?.({ operationId, operation, stage: "acceptance", status }); } catch { /* Observers cannot change execution facts. */ }
}
function resultIds(existing: Evidence[], count: number): string[] {
  const millis = String(Date.now()).padStart(13, "0"); const prefix = "ar-" + millis + "-";
  const sequence = existing.reduce((max, item) => item.id.startsWith(prefix) ? Math.max(max, Number(item.id.slice(prefix.length, prefix.length + 6)) || 0) : max, 0) + 1;
  return Array.from({ length: count }, (_, index) => prefix + String(sequence + index).padStart(6, "0") + "-" + randomUUID());
}
function redactProcessMessage(value: string): string {
  let redacted = value.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
  for (const [name, secret] of Object.entries(process.env)) {
    if (secret && /(?:PASSWORD|TOKEN|SECRET|CREDENTIAL|PRIVATE_KEY|AUTH)/i.test(name))
      redacted = redacted.replaceAll(secret, "[redacted]");
  }
  return redacted.replace(/((?:password|token|secret|credential|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500);
}
type ProcessExecution = Pick<Evidence, "startedAt" | "finishedAt" | "exitCode" | "signal"> & {
  timedOut: boolean;
  error: string | null;
};
type ProcessStream = "stdout" | "stderr";

function spawnCommand(command: Command, stdio: "ignore" | ["ignore" | "pipe", "pipe", "pipe"]) {
  const windowsCommand = process.platform === "win32" && path.basename(command.executable).toLowerCase() === "cmd.exe" &&
    command.args.length === 4 && same(command.args.slice(0, 3).map((arg) => arg.toLowerCase()), ["/d", "/s", "/c"]);
  const args = windowsCommand ? [...command.args.slice(0, 3), `"${command.args[3]!}"`] : command.args;
  return spawn(command.executable, args, { cwd: command.cwd, env: { ...process.env, ...command.env }, shell: false,
    windowsHide: true, ...(windowsCommand ? { windowsVerbatimArguments: true } : {}), stdio });
}

async function executeCommand(command: Command, onStarted: () => void,
  capture?: (stream: ProcessStream, chunk: Buffer) => void): Promise<ProcessExecution> {
  const processResult: ProcessExecution = {
    startedAt: null, finishedAt: null, exitCode: null, signal: null, timedOut: false, error: null,
  };
  await new Promise<void>((resolve) => {
    let child: ReturnType<typeof spawn>;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      child = spawnCommand(command, capture === undefined ? "ignore" : ["ignore", "pipe", "pipe"]);
    } catch (error) {
      processResult.error = error instanceof Error ? error.message : String(error);
      resolve();
      return;
    }
    child.once("spawn", () => { processResult.startedAt = new Date().toISOString(); onStarted(); });
    child.stdout?.on("data", (chunk: Buffer) => capture?.("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => capture?.("stderr", chunk));
    child.once("error", (error) => { processResult.error = error.message; });
    const timer = setTimeout(() => {
      processResult.timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
      killTimer.unref();
    }, command.timeoutMs ?? DEFAULT_TIMEOUT);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (processResult.startedAt !== null) {
        processResult.exitCode = code;
        processResult.signal = signal;
        processResult.finishedAt = new Date().toISOString();
      }
      resolve();
    });
  });
  return processResult;
}

function executionFailure(execution: ProcessExecution): string | null {
  if (execution.startedAt === null)
    return execution.error === null ? "Process did not emit a real start event" : `Process could not start: ${redactProcessMessage(execution.error)}`;
  if (execution.timedOut) return "Process exceeded its configured timeout";
  if (execution.error !== null) return `Process execution failed: ${redactProcessMessage(execution.error)}`;
  if (execution.signal !== null) return `Process exited with signal ${execution.signal}`;
  return null;
}

async function runProcess(run: TestRun, evidenceId: string, plan: Plan, onStarted: () => void): Promise<ProcessResult> {
  let reporterFailure: string | null = null;
  let tapDetected = false;
  let tapSkipped = false;
  let tapFailed = false;
  let tapAssertions = 0;
  let diagnostic = "";
  const lineCarry = { stdout: "", stderr: "" };
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  let structured = "";
  let structuredTooLarge = false;
  let structuredRecognized = jsonReporterDeclared(run.command.args);
  const line = (value: string, stream: "stdout" | "stderr"): void => {
    const trimmed = value.trim();
    const bailOut = /^Bail out!/i.test(trimmed);
    if (bailOut || /^(?:TAP version \d+|1\.\.\d+(?:\s|$))/.test(trimmed)) tapDetected = true;
    const incompleteAssertion = /^(?:not )?ok(?:\s+\d+)?(?:\s+.*?)?\s+#\s*(?:SKIP|TODO)(?:\s|$)/i.test(trimmed);
    if (incompleteAssertion || /^1\.\.0\s+#\s*SKIP(?:\s|$)/i.test(trimmed)) tapSkipped = true;
    if (/^(?:not )?ok(?:\s|$)/.test(trimmed)) tapAssertions += 1;
    if (bailOut || (!incompleteAssertion && /^not ok(?:\s|$)/i.test(trimmed))) tapFailed = true;
    if (/^1\.\.0\s*$/.test(trimmed)) reporterFailure = "TAP reported zero collected tests";
    if (trimmed && stream === "stderr") diagnostic = trimmed.slice(0, 2000);
  };
  const captureText = (stream: "stdout" | "stderr", text: string): void => {
    const lines = (lineCarry[stream] + text).split(/\r?\n/);
    const carry = lines.pop() ?? "";
    lineCarry[stream] = carry.length <= 1048576 ? carry : "";
    for (const entry of lines) line(entry, stream);
    if (stream !== "stdout" || structuredTooLarge) return;
    structured += text;
    if (/^\s*\{/.test(structured) && /"numTotalTests"\s*:/.test(structured) && /"(?:numPendingTests|testResults)"\s*:/.test(structured)) structuredRecognized = true;
    if (structured.length > MAX_REPORT_CHARS) { structured = ""; structuredTooLarge = true; }
  };
  const execution = await executeCommand(run.command, onStarted,
    (stream, chunk) => captureText(stream, decoders[stream].write(chunk)));
  for (const stream of ["stdout", "stderr"] as const) {
    captureText(stream, decoders[stream].end());
    line(lineCarry[stream], stream);
  }
  if ((tapDetected || tapSkipped) && tapFailed) reporterFailure = "TAP explicitly reported a failed test";
  else if (tapDetected && tapAssertions === 0 && !tapSkipped) reporterFailure = "TAP reported zero collected tests";
  if (structuredTooLarge && structuredRecognized) reporterFailure = "Structured runner output exceeded the verification budget";
  if (!structuredTooLarge && structuredRecognized) {
    try {
      const report = inspectJsonReport(strictJson(Buffer.from(structured, "utf8")));
      if (report.status === "failed") reporterFailure = report.reason;
      if (report.status === "skipped") tapSkipped = true;
    } catch { reporterFailure = "Recognized structured runner output is corrupt and cannot be verified"; }
  }
  const { startedAt, finishedAt, exitCode, signal } = execution;
  const evidence: Evidence = { id: evidenceId, planId: plan.id, runId: run.id, target: run.target,
    status: startedAt === null ? "not-run" : "failed",
    sourceFingerprint: plan.runFingerprints.find(entry => entry.runId === run.id)!.fingerprint,
    startedAt, finishedAt, exitCode, signal, logRef: null, reason: executionFailure(execution) ?? reporterFailure };
  if (evidence.reason === null) {
    if (exitCode !== 0) evidence.reason = `Process exited with ${String(exitCode)}`;
    else if (tapSkipped) { evidence.status = "skipped"; evidence.reason = "The runner explicitly reported skipped, pending or todo tests"; }
    else evidence.status = "passed";
  }
  const issues: Protocol.Issue[] = [];
  if (evidence.reason !== null) {
    const code = `ACCEPTANCE_${evidence.status.toUpperCase().replace("-", "_")}`;
    issues.push(issue(code, evidence.reason, run.id));
    if (evidence.status === "failed" && diagnostic !== "") {
      const message = redactProcessMessage(diagnostic);
      if (message !== "") issues.push({ ...issue("ACCEPTANCE_PROCESS_DIAGNOSTIC", message, run.id), severity: "warning" });
    }
  }
  return { evidence, issues };
}
const SESSION_START_TIMEOUT = 10_000;
const SESSION_CLEANUP_TIMEOUT = 1000;
type SessionSelect = NonNullable<Plan["targets"][number]["requiredRuns"][number]["execution"]>["select"];

interface SessionTerminal {
  status: "passed" | "failed" | "skipped";
  exitCode: number | null;
  signal: string | null;
  count: number;
  reason: string | null;
}

interface SessionItem {
  run: TestRun;
  select: SessionSelect;
  evidenceId: string;
  sourceFingerprint: Protocol.Sha256;
  resolve: (result: ProcessResult) => void;
  startedAt: Protocol.Timestamp | null;
  terminalAt: Protocol.Timestamp | null;
  terminal: SessionTerminal | null;
  terminationSignal?: NodeJS.Signals;
  failure: string | null;
  timer?: ReturnType<typeof setTimeout>;
  awaitingCleanup: boolean;
}

function sessionTerminal(message: Record<string, unknown>): SessionTerminal | null {
  const { status, exitCode, signal, count, reason } = message;
  if (Object.keys(message).length !== 8 || (status !== "passed" && status !== "failed" && status !== "skipped") ||
      (exitCode !== null && (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode))) ||
      (signal !== null && (typeof signal !== "string" || signal.length === 0)) ||
      typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 ||
      (reason !== null && typeof reason !== "string")) return null;
  return { status, exitCode, signal, count, reason };
}

interface SessionTarget {
  testChunkId: Protocol.ChunkId;
  file: Protocol.ProjectPath;
  selects: ReadonlyMap<string, SessionSelect>;
}

class RunnerSession {
  private readonly active = new Map<string, SessionItem>();
  private readonly undecided: Set<string>;
  private readonly premature = new Set<string>();
  private readonly completed = new Set<SessionItem>();
  private resolveClosed!: () => void;
  private readonly done = new Promise<void>(resolve => { this.resolveClosed = resolve; });
  private child?: ReturnType<typeof spawnCommand>;
  private flush: ReturnType<typeof setImmediate> | undefined;
  private closeTimer?: ReturnType<typeof setTimeout>;
  private closing = false;
  private closed = false;
  private retirement: string | null = null;
  private transportIssue: string | null = null;
  private lineParts: Buffer[] = [];
  private lineBytes = 0;

  constructor(private readonly target: SessionTarget, pending: readonly string[],
    private readonly planId: string, private readonly onStarted: () => void) {
    this.undecided = new Set(pending);
  }

  run(run: TestRun, evidenceId: string, sourceFingerprint: Protocol.Sha256): Promise<ProcessResult> {
    this.undecided.delete(run.id);
    return new Promise<ProcessResult>((resolve) => {
      const item: SessionItem = { run, select: this.target.selects.get(run.id)!, evidenceId, sourceFingerprint, resolve,
        startedAt: null, terminalAt: null, terminal: null, failure: null, awaitingCleanup: false };
      if (this.retirement !== null || this.premature.has(run.id)) {
        item.failure = this.premature.has(run.id) ? "The shared runner reported this item before dispatch" : this.retirement;
        resolve(this.result(item));
        this.maybeClose();
        return;
      }
      this.active.set(run.id, item);
      if (this.child === undefined) this.open(run.command);
      if (this.closed) return;
      const timeoutMs = run.command.timeoutMs ?? DEFAULT_TIMEOUT;
      const startupTimeout = Math.max(1000, Math.min(timeoutMs, SESSION_START_TIMEOUT));
      item.timer = setTimeout(() => this.cancel(item, "The shared runner did not start the item within the startup timeout"), startupTimeout);
      this.send({ type: "run", id: run.id, testChunkId: this.target.testChunkId, file: this.target.file, select: item.select, timeoutMs });
    });
  }

  skip(runId: string): void {
    this.undecided.delete(runId);
    this.maybeClose();
  }

  finish(): Promise<void> {
    this.undecided.clear();
    if (this.child === undefined) this.resolveClosed();
    else this.maybeClose();
    return this.done;
  }

  private open(command: Command): void {
    try {
      const child = this.child = spawnCommand(command, ["pipe", "pipe", "pipe"]);
      const transportError = (description: string) => (error: Error): void => {
        this.retirement ??= "The shared runner " + description + ": " + redactProcessMessage(error.message);
        this.maybeClose();
      };
      child.stdout!.on("data", (chunk: Buffer) => this.read(chunk));
      child.stderr!.resume();
      child.stdin!.on("error", transportError("input failed"));
      child.stdout!.on("error", transportError("output failed"));
      child.stderr!.on("error", transportError("diagnostic output failed"));
      child.on("error", transportError("process failed"));
      child.once("close", (code, signal) => {
        const outcome = signal === null ? "exit " + String(code) : "signal " + signal;
        this.close("The shared runner ended without a complete item report (" + outcome + ")", signal);
      });
    } catch (error) {
      this.close("The shared runner could not start: " + redactProcessMessage(error instanceof Error ? error.message : String(error)));
    }
  }

  private send(message: object): void {
    this.child!.stdin!.write(JSON.stringify(message) + "\n");
  }

  private read(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      if (this.lineBytes <= MAX_REPORT_CHARS) {
        this.lineBytes += end - offset;
        if (this.lineBytes > MAX_REPORT_CHARS) this.lineParts = [];
        else this.lineParts.push(chunk.subarray(offset, end));
      }
      if (newline === -1) return;
      if (this.lineBytes <= MAX_REPORT_CHARS) this.observe(Buffer.concat(this.lineParts, this.lineBytes));
      else this.transportIssue = "The shared runner exceeded the verification budget for a protocol line";
      this.lineParts = [];
      this.lineBytes = 0;
      offset = newline + 1;
    }
  }

  private observe(line: Buffer): void {
    let parsed: unknown;
    try { parsed = strictJson(line); } catch {
      this.transportIssue = "The shared runner emitted an invalid UTF-8 JSON protocol line";
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.transportIssue = "The shared runner emitted a protocol line without an item identity";
      return;
    }
    const message = parsed as Record<string, unknown>;
    if (typeof message.id !== "string") {
      this.transportIssue = "The shared runner emitted a protocol line without an item identity";
      return;
    }
    const item = this.active.get(message.id);
    if (item === undefined) {
      if (this.undecided.has(message.id)) this.premature.add(message.id);
      return;
    }
    if (item.terminalAt !== null) {
      item.failure ??= "The shared runner emitted a duplicate or conflicting item report";
      item.terminal = null;
      return;
    }
    if (message.type === "result") {
      if (!same(message.select, item.select)) item.failure ??= "The shared runner reported a different file or group selection";
      else if (item.startedAt === null) item.failure ??= "The shared runner reported a result without a valid start event";
      else {
        item.terminal = sessionTerminal(message);
        if (item.terminal === null) item.failure ??= "The shared runner emitted an invalid item result";
      }
      this.complete(item);
      return;
    }
    if (message.type !== "started" || Object.keys(message).length !== 3 || !same(message.select, item.select) || item.startedAt !== null) {
      this.cancel(item, "The shared runner emitted an invalid, duplicate or mismatched item start");
      return;
    }
    item.startedAt = new Date().toISOString();
    this.onStarted();
    if (item.failure !== null) return;
    clearTimeout(item.timer);
    item.timer = setTimeout(() => this.cancel(item, "The shared runner item exceeded its configured timeout"),
      item.run.command.timeoutMs ?? DEFAULT_TIMEOUT);
  }

  private cancel(item: SessionItem, reason: string): void {
    if (item.failure !== null) return;
    item.failure = reason;
    clearTimeout(item.timer);
    this.send({ type: "cancel", id: item.run.id });
    item.timer = setTimeout(() => {
      item.awaitingCleanup = true;
      this.retirement ??= "The shared runner did not finish cancellation and cannot accept further items";
      this.maybeClose();
    }, SESSION_CLEANUP_TIMEOUT);
  }

  private complete(item: SessionItem): void {
    clearTimeout(item.timer);
    item.terminalAt = new Date().toISOString();
    this.completed.add(item);
    // Match related reports already delivered on stdout before admitting a terminal result.
    this.flush ??= setImmediate(() => this.flushCompleted());
  }

  private flushCompleted(): void {
    clearImmediate(this.flush);
    this.flush = undefined;
    for (const item of this.completed) {
      this.active.delete(item.run.id);
      item.resolve(this.result(item));
    }
    this.completed.clear();
    this.maybeClose();
  }

  private result(item: SessionItem): ProcessResult {
    const { testChunkId, file } = this.target;
    const terminal = item.terminal;
    const signal = item.terminationSignal ?? (terminal?.signal == null ? null : redactProcessMessage(terminal.signal) || "unknown");
    const exitCode = signal === null ? terminal?.exitCode ?? null : null;
    let reason = item.failure;
    let status: Evidence["status"] = item.startedAt === null ? "not-run" : "failed";
    if (terminal !== null && reason === null) {
      if (terminal.status === "passed" && terminal.count > 0 && exitCode === 0 && signal === null && terminal.reason === null) {
        status = "passed";
      } else {
        if (terminal.status === "skipped" && (exitCode === 0 || exitCode === null) && signal === null) status = "skipped";
        reason = terminal.reason === null ? null : redactProcessMessage(terminal.reason);
        reason ||= signal !== null ? "The shared runner item exited with signal " + signal :
          exitCode !== null && exitCode !== 0 ? "The shared runner item exited with " + String(exitCode) :
          status === "skipped" ? "The shared runner skipped the item" :
          terminal.count === 0 ? "The shared runner reported zero executed cases" : "The shared runner did not prove a passing item result";
      }
    }
    const evidence: Evidence = { id: item.evidenceId, planId: this.planId, runId: item.run.id, target: item.run.target, status,
      sourceFingerprint: item.sourceFingerprint, startedAt: item.startedAt,
      finishedAt: item.startedAt === null ? null : item.terminalAt, exitCode, signal, logRef: null, reason };
    const issues = reason === null ? [] : [issue("ACCEPTANCE_" + status.toUpperCase().replace("-", "_"),
      testChunkId + " (" + file + ") / " + item.run.id + ": " + reason, item.run.id)];
    return { evidence, issues };
  }

  private maybeClose(): void {
    if (this.child === undefined || this.closing || this.closed || this.completed.size > 0) return;
    // An unresponsive cancellation keeps its slot until the tool is reaped. Let the other items finish first.
    if (this.active.size > 0 && (this.retirement === null || [...this.active.values()].some(item => !item.awaitingCleanup))) return;
    if (this.undecided.size > 0 && this.retirement === null) return;
    this.closing = true;
    const child = this.child;
    child.stdin!.end();
    const kill = (signal: NodeJS.Signals): void => { child.kill(signal); };
    this.closeTimer = setTimeout(() => {
      kill("SIGTERM");
      this.closeTimer = setTimeout(() => {
        kill("SIGKILL");
        this.closeTimer = setTimeout(() => {
          child.stdin!.destroy();
          child.stdout!.destroy();
          child.stderr!.destroy();
          child.unref();
          this.close("The shared runner did not exit within the cleanup timeout");
        }, SESSION_CLEANUP_TIMEOUT);
      }, SESSION_CLEANUP_TIMEOUT);
    }, SESSION_CLEANUP_TIMEOUT);
  }

  private close(reason: string, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.closeTimer);
    this.flushCompleted();
    this.retirement ??= this.transportIssue ?? reason;
    for (const item of this.active.values()) {
      clearTimeout(item.timer);
      item.failure ??= this.retirement;
      if (item.startedAt !== null && signal !== null) item.terminationSignal = signal;
      item.terminalAt = new Date().toISOString();
      item.resolve(this.result(item));
    }
    this.active.clear();
    this.lineParts = [];
    this.resolveClosed();
  }
}

const readProcessorInfo = promisify(execFile);

async function physicalCoreCount(): Protocol.AsyncResult<number> {
  try {
    let count: number;
    if (process.platform === "win32") {
      const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const { stdout } = await readProcessorInfo(powershell, ["-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop | ForEach-Object { $_.NumberOfCores }"],
        { encoding: "utf8", windowsHide: true });
      const packages = stdout.trim().split(/\r?\n/).map((cores) => Number(cores.trim()));
      if (packages.some((cores) => !Number.isSafeInteger(cores) || cores < 1))
        return fail("READ_FAILED", "Windows reported an invalid physical core count");
      count = packages.reduce((total, cores) => total + cores, 0);
    } else if (process.platform === "linux") {
      const root = "/sys/devices/system/cpu";
      const online = (await readFile(path.join(root, "online"), "utf8")).trim().split(",");
      if (online.some((range) => !/^\d+(?:-\d+)?$/.test(range)))
        return fail("READ_FAILED", "Linux reported invalid CPU topology");
      const ranges = online.map((range) => {
        const [first, last] = range.split("-");
        return { first: Number(first), last: Number(last ?? first) };
      });
      const processors = (await readdir(root)).filter((name) => {
        const match = /^cpu(\d+)$/.exec(name);
        if (match === null) return false;
        const cpu = Number(match[1]);
        return ranges.some(({ first, last }) => cpu >= first && cpu <= last);
      });
      // Sibling lists identify all hardware threads sharing a physical core.
      const siblings = await Promise.all(processors.map(async (processor) =>
        (await readFile(path.join(root, processor, "topology", "thread_siblings_list"), "utf8")).trim()));
      if (siblings.some((list) => !/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(list)))
        return fail("READ_FAILED", "Linux reported invalid physical core siblings");
      count = new Set(siblings).size;
    } else if (process.platform === "darwin") {
      const { stdout } = await readProcessorInfo("/usr/sbin/sysctl", ["-n", "hw.physicalcpu"], { encoding: "utf8" });
      count = Number(stdout.trim());
    } else {
      return fail("READ_FAILED", "Physical core discovery is unavailable on this host platform");
    }
    if (!Number.isSafeInteger(count) || count < 1)
      return fail("READ_FAILED", "The host did not report a valid positive physical core count");
    return success(count);
  } catch (error) {
    const message = redactProcessMessage(error instanceof Error ? error.message : String(error));
    return fail("READ_FAILED", "Could not read physical CPU topology: " + message);
  }
}

interface ProcessResult {
  evidence: Evidence;
  issues: Protocol.Issue[];
  preparations?: AcceptancePreparationReference[];
}

function prerequisiteBlocked(run: TestRun, id: string, plan: Plan, sourceFingerprint: string,
  preparation?: PreparationExecution): ProcessResult {
  const reason = preparation === undefined ? "A required prerequisite did not pass" :
    `Required preparation ${preparation.reference.name} did not pass: ${preparation.reason}`;
  return { evidence: { id, planId: plan.id, runId: run.id, target: run.target, status: "not-run", sourceFingerprint,
    startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null, reason },
    issues: [issue("ACCEPTANCE_NOT_RUN", reason, run.id)],
    ...(preparation === undefined ? {} : { preparations: [preparation.reference] }) };
}

interface PreparationExecution {
  reference: AcceptancePreparationReference;
  reason: string | null;
}

interface ScheduledPreparation {
  name: string;
  command: Command;
  sourceFingerprint: Protocol.Sha256;
  manifest: Registry.Manifest;
}

async function runPreparation(preparation: ScheduledPreparation, version: Protocol.VersionId,
  roundBinding: AcceptanceRecordReference, onStarted: () => void): Promise<{ record: Registry.Record; result: PreparationExecution }> {
  const { name, command, sourceFingerprint, manifest } = preparation;
  const execution = await executeCommand(command, onStarted);
  const { startedAt, finishedAt, exitCode, signal } = execution;
  const reason = executionFailure(execution) ?? (exitCode === 0 ? null : `Process exited with ${String(exitCode)}`);
  const payload: AcceptancePreparationResult = { schema: "ait-acceptance-preparation/1", name, command, sourceFingerprint,
    roundBinding, status: reason === null ? "passed" : startedAt === null ? "not-run" : "failed",
    startedAt, finishedAt, exitCode, signal, reason };
  const payloadBytes = bytes(payload);
  const payloadHash = sha(payloadBytes);
  const id = `preparation-${randomUUID()}`;
  return { record: { id, kind: "acceptance", schema: "acceptance/1", version,
    recordedAt: finishedAt ?? new Date().toISOString(), payload: payloadBytes, payloadHash, manifest },
    result: { reference: { name, recordId: id, payloadHash }, reason } };
}

interface ScheduledRun {
  run: TestRun;
  evidenceId: string;
}

function orderRunsBySuccessorLength(runs: ScheduledRun[], prerequisites: ReadonlyMap<string, readonly string[]>): ScheduledRun[] {
  const successors = new Map<string, string[]>(runs.map(({ run }) => [run.id, []]));
  for (const { run } of runs) {
    for (const prerequisite of prerequisites.get(run.id)!) {
      successors.get(prerequisite)?.push(run.id);
    }
  }

  // Filtering already-passed runs preserves the validated plan's topological order.
  const lengths = new Map<string, number>();
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const { id } = runs[index]!.run;
    let length = 0;
    for (const successor of successors.get(id)!) {
      length = Math.max(length, 1 + lengths.get(successor)!);
    }
    lengths.set(id, length);
  }

  // Each path length is bounded by the number of runs. Keep ties in plan order.
  const byLength: ScheduledRun[][] = [];
  for (const entry of runs) {
    const length = lengths.get(entry.run.id)!;
    (byLength[length] ??= []).push(entry);
  }
  return byLength.reverse().flat();
}

async function scheduleAcceptance(plan: Plan, evidenceByRun: Map<string, Evidence>, existing: Evidence[], coreCount: number,
  sessionTargets: ReadonlyMap<string, SessionTarget>, preparationInputs: {
    byRun: ReadonlyMap<string, ScheduledPreparation[]>;
    retained: ReadonlyMap<string, AcceptancePreparationReference>;
    roundBinding: AcceptanceRecordReference;
    remember: (reference: AcceptancePreparationReference) => void;
  }, publish: {
    append: (record: Registry.Record) => Protocol.AsyncResult<void>;
    run: (run: TestRun, result: ProcessResult) => Protocol.AsyncResult<void>;
  }, onStarted: () => void): Protocol.AsyncResult<ProcessResult[]> {
  const runs = plan.runs.filter((run) => !evidenceByRun.has(run.id));
  const ids = resultIds(existing, runs.length);
  const scheduled = runs.map((run, index) => ({ run, evidenceId: ids[index]! }));
  const prerequisites = new Map(plan.after.map((entry) => [entry.run, entry.prerequisites]));
  const ordered = coreCount > 1 ? orderRunsBySuccessorLength(scheduled, prerequisites) : scheduled;
  const pending = new Map(ordered.map((entry) => [entry.run.id, entry]));
  const fingerprints = new Map(plan.runFingerprints.map((entry) => [entry.runId, entry.fingerprint]));
  const members = new Map<SessionTarget, string[]>();
  for (const run of runs) {
    const target = sessionTargets.get(run.id);
    if (target === undefined) continue;
    const ids = members.get(target);
    if (ids === undefined) members.set(target, [run.id]);
    else ids.push(run.id);
  }
  const sessions: RunnerSession[] = [];
  const sessionsByRun = new Map<string, RunnerSession>();
  for (const [target, ids] of members) {
    const session = new RunnerSession(target, ids, plan.id, onStarted);
    sessions.push(session);
    for (const id of ids) sessionsByRun.set(id, session);
  }
  const results = new Map<string, ProcessResult>();
  const active = new Set<Promise<void>>();
  const publications: (() => Protocol.AsyncResult<void>)[] = [];
  const stop: { failure?: Protocol.Failure; unexpected?: { error: unknown } } = {};
  let running = 0;
  let publishing = false;
  const startedPreparations = new Set<string>();
  const preparationResults = new Map<string, PreparationExecution>();
  for (const [name, reference] of preparationInputs.retained)
    preparationResults.set(name, { reference, reason: null });

  const track = (work: Promise<void>, settled: () => void): void => {
    const task = work.catch((error: unknown) => { stop.unexpected ??= { error }; }).finally(() => {
      settled();
      active.delete(task);
    });
    active.add(task);
  };
  const start = <T>(execution: Promise<T>, finish: (result: T) => void): void => {
    running += 1;
    track(execution.then(finish), () => { running -= 1; });
  };
  const queueRun = (run: TestRun, result: ProcessResult): void => {
    publications.push(async () => {
      const written = await publish.run(run, result);
      if (written.ok) {
        results.set(run.id, result);
        evidenceByRun.set(run.id, result.evidence);
      }
      return written;
    });
  };
  try {
    while (stop.failure === undefined && stop.unexpected === undefined &&
        (pending.size > 0 || active.size > 0 || publications.length > 0)) {
      if (!publishing && publications.length > 0) {
        const next = publications.shift()!;
        publishing = true;
        track(next().then((written) => {
          if (!written.ok) stop.failure = written;
        }), () => { publishing = false; });
      }
      for (const [runId, { run, evidenceId }] of pending) {
        if (coreCount === 1 && (running > 0 || publishing || publications.length > 0)) break;
        const required = prerequisites.get(runId)!;
        // A blocked result also needs all its actual direct prerequisite records.
        if (!required.every(id => evidenceByRun.has(id))) continue;
        if (required.some(id => evidenceByRun.get(id)!.status !== "passed")) {
          pending.delete(runId);
          sessionsByRun.get(runId)?.skip(runId);
          queueRun(run, prerequisiteBlocked(run, evidenceId, plan, fingerprints.get(runId)!));
          continue;
        }
        const preparations = preparationInputs.byRun.get(runId) ?? [];
        const available = preparations.map(({ name }) => preparationResults.get(name));
        const failed = available.find(result => result !== undefined && result.reason !== null);
        if (failed !== undefined) {
          pending.delete(runId);
          sessionsByRun.get(runId)?.skip(runId);
          queueRun(run, prerequisiteBlocked(run, evidenceId, plan, fingerprints.get(runId)!, failed));
          continue;
        }
        if (running >= coreCount) continue;
        if (available.some(result => result === undefined)) {
          for (const preparation of preparations) {
            if (running >= coreCount) break;
            const { name } = preparation;
            if (preparationResults.has(name) || startedPreparations.has(name)) continue;
            startedPreparations.add(name);
            start(runPreparation(preparation, plan.version, preparationInputs.roundBinding, onStarted), ({ record, result }) => {
              publications.push(async () => {
                const written = await publish.append(record);
                if (written.ok) {
                  preparationResults.set(name, result);
                  if (result.reason === null) preparationInputs.remember(result.reference);
                }
                return written;
              });
            });
          }
          continue;
        }
        pending.delete(runId);
        const execution = sessionsByRun.get(runId)?.run(run, evidenceId, fingerprints.get(runId)!) ??
          runProcess(run, evidenceId, plan, onStarted);
        start(execution, (result) => {
          const references = available.map(preparation => preparation!.reference);
          queueRun(run, references.length === 0 ? result : { ...result, preparations: references });
        });
      }
      if (!publishing && publications.length > 0) continue;
      if (active.size > 0) await Promise.race(active);
      else if (pending.size > 0) throw new Error("No remaining TEST can satisfy its prerequisites");
    }
    if (stop.failure !== undefined) return stop.failure;
    if (stop.unexpected !== undefined) throw stop.unexpected.error;
    return success(runs.map((run) => results.get(run.id)!));
  } finally {
    // A failed write stops publication and dispatch. Collect already-started processes.
    await Promise.allSettled([...active, ...sessions.map(session => session.finish())]);
  }
}

function makeOutcome(plan: Plan, evidence: Evidence[], executed: Evidence[], issues: Protocol.Issue[]): Outcome {
  const byRun = new Map(evidence.map(entry => [entry.runId, entry]));
  const ordered = plan.runs.map(run => byRun.get(run.id)!);
  const check = verifyAcceptance({ plan, evidence: ordered, currentFingerprint: plan.fingerprint });
  const allIssues = [...issues];
  if (check.ok) {
    for (const entry of check.data.issues) if (!allIssues.some((old) => same(old, entry))) allIssues.push(entry);
  } else allIssues.push(...(check.details?.issues ?? [issue(check.code, check.error)]));
  const passed = check.ok && check.data.passed && allIssues.every((entry) => entry.severity !== "block");
  const actual = executed.filter((entry) => entry.startedAt !== null);
  const nonzero = actual.find((entry) => entry.exitCode !== null && entry.exitCode !== 0);
  return { ran: actual.length > 0, passed, exitCode: nonzero?.exitCode ?? actual.at(-1)?.exitCode ?? null,
    evidence: ordered, changedFiles: [], issues: allIssues };
}
type AcceptanceExecutionFacts = CurrentAcceptanceFacts | IndexedAcceptanceFacts;

// Preparation commands declare no output paths. Only this process's own successful
// execution provides availability evidence, and only while its saved fact still applies.
const localPreparations = new Map<string, {
  roundId: string;
  references: Map<string, AcceptancePreparationReference>;
}>();

export interface AcceptanceRecordReference {
  recordId: string;
  payloadHash: Protocol.Sha256;
}

export interface AcceptancePrerequisiteReference extends AcceptanceRecordReference {
  runId: string;
}

export interface AcceptancePreparationReference extends AcceptanceRecordReference {
  name: string;
}

export interface AcceptancePreparationResult {
  schema: "ait-acceptance-preparation/1";
  name: string;
  command: Command;
  sourceFingerprint: Protocol.Sha256;
  roundBinding: AcceptanceRecordReference;
  status: "passed" | "failed" | "not-run";
  startedAt: Protocol.Timestamp | null;
  finishedAt: Protocol.Timestamp | null;
  exitCode: number | null;
  signal: string | null;
  reason: string | null;
}

export function preparationFingerprint(preparation: Pick<PlannedPreparation, "name" | "command">): Protocol.Sha256 {
  return sha(bytes({ name: preparation.name, command: preparation.command }));
}

export interface AcceptanceRoundBinding extends RoundIdentity {
  schema: "ait-acceptance-round/1";
  planId: string;
  planFingerprint: Protocol.Sha256;
  sourceRevision: Protocol.Sha256;
  configurationFingerprint: Protocol.Sha256;
  artifacts: ExecutionSources["artifacts"];
}

function prepareRoundBinding(plan: Plan, identity: RoundIdentity, existing: Registry.Record[]):
  Protocol.Result<{ reference: AcceptanceRecordReference; append: Registry.Record | null }> {
  const prior = existing.find(record => record.id === identity.roundId);
  if (prior !== undefined) {
    let saved: Partial<AcceptanceRoundBinding> | null;
    try { saved = strictJson(prior.payload) as Partial<AcceptanceRoundBinding> | null; }
    catch { return fail("SOURCE_INVALID", "Acceptance round has an unreadable shared binding"); }
    if (saved?.schema !== "ait-acceptance-round/1" || saved.roundId !== identity.roundId ||
        saved.purpose !== identity.purpose || saved.codeFingerprint !== identity.codeFingerprint)
      return fail("SOURCE_INVALID", "Acceptance round has an inconsistent shared binding");
    return success({ reference: { recordId: prior.id, payloadHash: prior.payloadHash }, append: null });
  }
  // A retry keeps this original observation even when an individual command's timeout is changed.
  const binding: AcceptanceRoundBinding = { schema: "ait-acceptance-round/1", ...identity,
    planId: plan.id, planFingerprint: plan.fingerprint, sourceRevision: plan.sourceRevision,
    configurationFingerprint: plan.sources.configurationFingerprint, artifacts: plan.sources.artifacts };
  const payload = bytes(binding);
  const payloadHash = sha(payload);
  const sources = Registry.bindSources({ policyVersion: "spec-evolution/1", sources: [{ kind: "configuration",
    id: "acceptance-round-binding", view: "current", projection: "record", version: { kind: "version", id: plan.version },
    state: "loaded", sha256: payloadHash }] });
  if (!sources.ok) return sources;
  const manifest = manifestWithRound(sources.data, plan.version, identity);
  if (!manifest.ok) return manifest;
  const append: Registry.Record = { id: identity.roundId, kind: "acceptance", schema: "acceptance/1", version: plan.version,
    recordedAt: new Date().toISOString(), payload, payloadHash, manifest: manifest.data };
  return success({ reference: { recordId: append.id, payloadHash }, append });
}

function bindRunRecord(plan: Plan, manifest: Registry.Manifest, identity: RoundIdentity): Protocol.Result<Registry.Manifest> {
  // Keep the configuration fingerprint for the actual invocation, including retries with changed timeouts.
  const configuration: Registry.SourceEntry = { kind: "configuration", id: "acceptance-configuration", view: "current",
    projection: "record", version: { kind: "version", id: plan.version }, state: "loaded", sha256: plan.sources.configurationFingerprint };
  const sources = Registry.bindSources({ policyVersion: manifest.policyVersion,
    sources: [...manifest.sources.filter(source => source.kind !== configuration.kind || source.id !== configuration.id), configuration] });
  return sources.ok ? manifestWithRound(sources.data, plan.version, identity) : sources;
}

function bindSessions(plan: Plan, manifests: ReadonlyMap<string, Registry.Manifest>):
  Protocol.Result<Map<string, SessionTarget>> {
  const runs = new Map(plan.runs.map(run => [run.id, run]));
  const byRun = new Map<string, SessionTarget>();
  const isGraphRunner = (id: string): boolean => manifests.get(id)?.sources.some(source =>
    source.kind === "policy" && source.id === GRAPH_RUNNER_SOURCE) ?? false;
  for (const target of plan.targets) {
    const { requiredRuns, targetFile } = target;
    if (requiredRuns.length < 2 || !requiredRuns.some(({ id }) => isGraphRunner(id))) continue;
    const selects = new Map<string, SessionSelect>();
    let sharedCommand: Omit<Command, "timeoutMs"> | undefined;
    for (const { id, execution } of requiredRuns) {
      const run = runs.get(id);
      if (targetFile === undefined || run === undefined || run.target !== target.id || run.targetFile !== targetFile ||
          execution === undefined || !isGraphRunner(id))
        return fail("SOURCE_INVALID", "Shared runner sources do not match TEST " + target.id + " / " + id);
      const { executable, args, cwd, env } = run.command;
      const command = { executable, args, cwd, ...(env === undefined ? {} : { env }) };
      if (sharedCommand !== undefined && !same(sharedCommand, command))
        return fail("SOURCE_INVALID", "Shared runner command differs for TEST " + target.id + " (" + targetFile + ") / " + id);
      sharedCommand = command;
      selects.set(id, execution.select);
    }
    const binding = { testChunkId: target.id, file: targetFile!, selects };
    for (const id of selects.keys()) byRun.set(id, binding);
  }
  return success(byRun);
}

function bindPreparations(plan: Plan, preparations: readonly PlannedPreparation[], identity: RoundIdentity,
  manifests: ReadonlyMap<string, Registry.Manifest>, project: Protocol.ProjectContext): Protocol.Result<Map<string, ScheduledPreparation[]>> {
  const expected = new Map(plan.targets.flatMap(target => target.requiredRuns.map(run => [run.id, run.execution?.prepare ?? []] as const)));
  const missing = new Map([...manifests].map(([runId, manifest]) => [runId, new Set(
    manifest.sources.some(source => source.kind === "policy" && source.id === GRAPH_RUNNER_SOURCE) ? expected.get(runId) : [],
  )]));
  const byRun = new Map<string, ScheduledPreparation[]>();
  const names = new Set<string>();
  for (const preparation of preparations) {
    const { name, command, runIds } = preparation;
    if (names.has(name) || !commandSchema.safeParse(command).success || !path.isAbsolute(command.executable) ||
        command.cwd !== project.cwd || command.env !== undefined || !Array.isArray(runIds) || runIds.length === 0 ||
        runIds.some(runId => missing.get(runId)?.delete(name) !== true))
      return fail("SOURCE_INVALID", "Acceptance preparation sources do not match their graph consumers");
    names.add(name);
    const sourceFingerprint = preparationFingerprint(preparation);
    const sources = Registry.bindSources({ policyVersion: "spec-evolution/1", sources: [{ kind: "command",
      id: `acceptance-preparation:${name}`, view: "current", projection: "record", version: { kind: "version", id: plan.version },
      state: "loaded", sha256: sourceFingerprint }] });
    if (!sources.ok) return sources;
    const manifest = manifestWithRound(sources.data, plan.version, identity);
    if (!manifest.ok) return manifest;
    const bound: ScheduledPreparation = { name, command, sourceFingerprint, manifest: manifest.data };
    for (const runId of runIds) {
      const assigned = byRun.get(runId);
      if (assigned === undefined) byRun.set(runId, [bound]);
      else assigned.push(bound);
    }
  }
  if ([...missing.values()].some(names => names.size > 0))
    return fail("SOURCE_INVALID", "Acceptance preparation sources do not cover the current plan");
  return success(byRun);
}

async function readExecutionFacts(project: Protocol.ProjectContext, version: Protocol.VersionId, purpose: AcceptancePurpose):
  Protocol.AsyncResult<AcceptanceExecutionFacts> {
  const metadata = await readAcceptanceMetadata(project, version); if (!metadata.ok) return metadata;
  if (metadata.data.meta.projection === "indexed/1") {
    const selected = await readMutationSnapshot({ project, version: { kind: "version", id: version },
      selection: { files: [], chunks: [] } });
    if (!selected.ok) return selected;
    const { view } = selected.data;
    if (view.graph.graphSchema === "ait-specgraph/2") return readIndexedAcceptanceFacts(view, purpose);
  }
  return readCurrentAcceptanceFacts({ project, version }, purpose);
}

export async function executeAcceptance(input: { project: Protocol.ProjectContext; plan: Plan; purpose: AcceptancePurpose;
  onProgress?: Protocol.ProgressHandler; facts?: AcceptanceExecutionFacts },
  confirmedEvidenceIds?: readonly string[]): Protocol.AsyncResult<Outcome> {
  let started = false;
  let published = false;
  let progressId: string | undefined;
  const executionIssues: Protocol.Issue[] = [];
  const publicationFailed = (failure: Protocol.Failure): Protocol.Failure => {
    if (progressId !== undefined) progress(input.onProgress, progressId, input.purpose, "failed");
    if (!started && !published) return failure;
    return { ...failure, details: {
      issues: [...executionIssues, ...(failure.details?.issues ?? [issue(failure.code, failure.error)])],
      retryable: failure.details?.retryable ?? false,
      effect: "partial",
    } };
  };
  try {
    if (!inputObject(input, ["project", "plan", "purpose", "onProgress", "facts"], ["project", "plan", "purpose"]) ||
      !["acceptance.run", "version.confirm"].includes(input.purpose) || input.onProgress !== undefined && typeof input.onProgress !== "function" ||
      confirmedEvidenceIds !== undefined && (!Array.isArray(confirmedEvidenceIds) || [...confirmedEvidenceIds].some(id => typeof id !== "string" || id === "")))
      return fail("USAGE_ERROR", "executeAcceptance input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const supplied = parsedPlan(input.plan); if (!supplied.ok) return supplied;
    const state = await readVersionHeader({ project: project.data, version: supplied.data.version }); if (!state.ok) return state;
    if (!["tdd-confirm", "version-confirmed"].includes(state.data.phase)) return fail("TDD_NOT_CONFIRMED", "Acceptance requires a confirmed TDD design");
    const facts: Protocol.Result<AcceptanceExecutionFacts> = input.facts === undefined
      ? await readExecutionFacts(project.data, supplied.data.version, input.purpose)
      : success(input.facts);
    if (!facts.ok) return facts;
    const observed = facts.data;
    const observedProject = "view" in observed ? observed.view.project : observed.snapshot.project;
    if (observed.version !== supplied.data.version || !same(observedProject, project.data) ||
        observed.records.ledger.version !== supplied.data.version || !same(observed.records.ledger.project, project.data))
      return fail("SOURCE_INVALID", "Acceptance facts belong to another invocation project or version");
    const plan = observed.currentPlan;
    if (plan === null || plan.fingerprint !== supplied.data.fingerprint || observed.configuration.plan?.fingerprint !== plan.fingerprint)
      return fail("ACCEPTANCE_PLAN_STALE", "Acceptance plan is not the saved current plan");
    if (!observed.configuration.check.passed || plan.issues.some((entry) => entry.severity === "block"))
      return fail("ACCEPTANCE_PLAN_INVALID", "Acceptance plan has unresolved inputs", observed.configuration.check.issues);
    let runSources: readonly IndexedRunSource[];
    let preparations: readonly PlannedPreparation[] = [];
    if ("view" in observed) {
      if (!Array.isArray(observed.runSources) || !Array.isArray(observed.preparations))
        return fail("SOURCE_INVALID", "Indexed acceptance facts are missing their run or preparation sources");
      runSources = observed.runSources;
      preparations = observed.preparations;
    } else {
      const { snapshot } = observed;
      if (snapshot.graphSchema === "ait-specgraph/2")
        return fail("SOURCE_INVALID", "Direct TEST execution requires indexed acceptance facts");
      const materials = materialFingerprints(snapshot, plan);
      const manifests = buildRunManifests(snapshot, plan, materials, "direct");
      if (!manifests.ok) return manifests;
      runSources = manifests.data.map(({ runId, manifest }) => ({ runId, manifest, materialFingerprint: materials.get(runId)! }));
    }
    const sourcesByRun = new Map(runSources.map(source => [source.runId, source]));
    if (sourcesByRun.size !== runSources.length || sourcesByRun.size !== plan.runs.length ||
        plan.runs.some(run => !sourcesByRun.has(run.id)))
      return fail("SOURCE_INVALID", "Acceptance run sources do not cover the current plan");
    const manifestByRun = new Map(runSources.map(({ runId, manifest }) => [runId, manifest]));
    const sessionTargets = bindSessions(plan, manifestByRun);
    if (!sessionTargets.ok) return sessionTargets;
    const prerequisitesByRun = new Map(plan.after.map(entry => [entry.run, entry.prerequisites]));
    const round = selectRound(plan, input.purpose, observed.records, manifestByRun, preparations, confirmedEvidenceIds);
    if (!round.ok) return round;
    const preparationSources = bindPreparations(plan, preparations, round.data.identity, manifestByRun, project.data);
    if (!preparationSources.ok) return preparationSources;
    const ledger = observed.records.ledger;
    const binding = prepareRoundBinding(plan, round.data.identity, ledger.records); if (!binding.ok) return binding;
    const evidenceByRun = round.data.retained;
    const runManifests = new Map<string, Registry.Manifest>();
    for (const [runId, manifest] of manifestByRun) {
      if (evidenceByRun.has(runId)) continue;
      const bound = bindRunRecord(plan, manifest, round.data.identity);
      if (!bound.ok) return bound;
      runManifests.set(runId, bound.data);
    }
    const projectKey = JSON.stringify([project.data.cwd, project.data.docsRoot, project.data.metaRoot, input.purpose]);
    const hasPendingRuns = evidenceByRun.size < plan.runs.length;
    const cores = hasPendingRuns && input.purpose === "version.confirm" ? await physicalCoreCount() : success(1);
    if (!cores.ok) return cores;
    progressId = "acceptance-" + randomUUID();
    progress(input.onProgress, progressId, input.purpose, "started");
    if (!hasPendingRuns) {
      const outcome = makeOutcome(plan, [...evidenceByRun.values()], [], []);
      if (outcome.passed) localPreparations.delete(projectKey);
      progress(input.onProgress, progressId, input.purpose, outcome.passed ? "completed" : "failed");
      return success(outcome);
    }

    const opened = await Registry.openAcceptanceAppender({ project: project.data, existing: ledger });
    if (!opened.ok) return publicationFailed(opened);
    const append = async (record: Registry.Record): Protocol.AsyncResult<void> => {
      try {
        const written = await opened.data.append(record);
        if (written.ok) published = true;
        return written;
      } catch (error) {
        return fail("WRITE_FAILED", "Could not append acceptance evidence: " +
          redactProcessMessage(error instanceof Error ? error.message : String(error)));
      }
    };
    if (binding.data.append !== null) {
      const written = await append(binding.data.append);
      if (!written.ok) return publicationFailed(written);
    }

    const { roundId } = round.data.identity;
    const previousPreparations = localPreparations.get(projectKey);
    const availablePreparations = previousPreparations?.roundId === roundId
      ? previousPreparations.references : new Map<string, AcceptancePreparationReference>();
    if (previousPreparations?.roundId !== roundId) localPreparations.delete(projectKey);
    const retainedPreparations = new Map([...round.data.retainedPreparations].filter(([name, reference]) => {
      const local = availablePreparations.get(name);
      return local?.recordId === reference.recordId && local.payloadHash === reference.payloadHash;
    }));
    const remember = (reference: AcceptancePreparationReference): void => {
      availablePreparations.set(reference.name, reference);
      localPreparations.set(projectKey, { roundId, references: availablePreparations });
    };

    const payloadHashes = new Map(ledger.records.map(record => [record.id, record.payloadHash]));
    const publishRun = async (run: TestRun, result: ProcessResult): Protocol.AsyncResult<void> => {
      const { evidence, issues, preparations: usedPreparations } = result;
      const prerequisites: AcceptancePrerequisiteReference[] = [];
      for (const runId of prerequisitesByRun.get(run.id)!) {
        const prerequisite = evidenceByRun.get(runId);
        const payloadHash = prerequisite === undefined ? undefined : payloadHashes.get(prerequisite.id);
        if (prerequisite === undefined || payloadHash === undefined)
          throw new Error(`Acceptance result ${run.id} could not resolve prerequisite ${runId}`);
        prerequisites.push({ runId, recordId: prerequisite.id, payloadHash });
      }
      const payload: LedgerPayload = {
        schema: "ait-acceptance-result/1", evidence, command: run.command,
        materialFingerprint: sourcesByRun.get(run.id)!.materialFingerprint,
        roundBinding: binding.data.reference, prerequisites,
        ...(usedPreparations === undefined ? {} : { preparations: usedPreparations }) };
      const payloadBytes = bytes(payload);
      const payloadHash = sha(payloadBytes);
      for (const entry of issues) executionIssues.push(entry);
      const written = await append({ id: evidence.id, kind: "acceptance", schema: "acceptance/1", version: plan.version,
        recordedAt: evidence.finishedAt ?? new Date().toISOString(), payload: payloadBytes, payloadHash, manifest: runManifests.get(run.id)! });
      if (written.ok) payloadHashes.set(evidence.id, payloadHash);
      return written;
    };
    const onStarted = (): void => { started = true; };
    const results = await scheduleAcceptance(plan, evidenceByRun, observed.records.evidence, cores.data, sessionTargets.data, {
      byRun: preparationSources.data, retained: retainedPreparations, roundBinding: binding.data.reference, remember,
    }, { append, run: publishRun }, onStarted);
    if (!results.ok) return publicationFailed(results);
    const outcome = makeOutcome(plan, [...evidenceByRun.values()], results.data.map(result => result.evidence),
      results.data.flatMap(result => result.issues));
    if (outcome.passed) localPreparations.delete(projectKey);
    progress(input.onProgress, progressId, input.purpose, outcome.passed ? "completed" : "failed");
    return success(outcome);
  } catch (error) {
    if (progressId !== undefined) progress(input.onProgress, progressId, input.purpose, "failed");
    return fail(started ? "ACCEPTANCE_FAILED" : "INTERNAL_ERROR",
      `Acceptance execution failed: ${redactProcessMessage(error instanceof Error ? error.message : String(error))}`, undefined,
      started || published ? "partial" : "none");
  }
}
export async function runAcceptance(input: { project: Protocol.ProjectContext; plan: Plan; onProgress?: Protocol.ProgressHandler }): Protocol.AsyncResult<Outcome> {
  if (!inputObject(input, ["project", "plan", "onProgress"], ["project", "plan"])) return fail("USAGE_ERROR", "runAcceptance input is invalid");
  return executeAcceptance({ project: input.project, plan: input.plan, purpose: "acceptance.run",
    ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }) });
}
