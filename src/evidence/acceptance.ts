/** [TDD]-acceptance_engine: real graph-bound TEST execution and process results. */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

import type { IndexedView } from "../doc-model/schemas.js";
import { commitWriteSet } from "../foundation/io.js";
import type * as Protocol from "../protocol/types.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { readVersionHeader } from "../versioning/version-manager.js";
import {
  DEFAULT_TIMEOUT, buildRunManifests, bytes, fail, inputObject, issue, materialFingerprints,
  parsedPlan, projectCheck, readAcceptanceMetadata, safeData, same, sha, strictJson, success,
  type Evidence, type ExecutionSources, type Plan, type TestRun,
} from "./acceptance-planning.js";
import {
  manifestWithRound, readCurrentAcceptanceFacts, readIndexedAcceptanceFacts, selectRound, verifyAcceptance,
  type AcceptancePurpose, type CurrentAcceptanceFacts, type LedgerPayload, type RoundIdentity,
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
async function runProcess(run: TestRun, evidenceId: string, plan: Plan, onStarted: () => void): Promise<{ evidence: Evidence; issues: Protocol.Issue[] }> {
  const evidence: Evidence = { id: evidenceId, planId: plan.id, runId: run.id, target: run.target,
    status: "failed", sourceFingerprint: plan.runFingerprints.find(entry => entry.runId === run.id)!.fingerprint,
    startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null, reason: null };
  let timeout = false;
  let processError: string | null = null;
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
    if (/^(?:TAP version \d+|1\.\.\d+(?:\s|$))/.test(trimmed)) tapDetected = true;
    if (/^(?:(?:not )?ok(?:\s+\d+)?(?:\s+.*?)?\s+#\s*(?:SKIP|TODO)(?:\s|$)|1\.\.0\s+#\s*SKIP(?:\s|$))/i.test(trimmed)) tapSkipped = true;
    if (/^(?:not )?ok(?:\s|$)/.test(trimmed)) tapAssertions += 1;
    if (/^not ok(?:\s|$)|^Bail out!/i.test(trimmed)) tapFailed = true;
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
  await new Promise<void>((resolve) => {
    let child: ReturnType<typeof spawn>; let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const windowsCommand = process.platform === "win32" && path.basename(run.command.executable).toLowerCase() === "cmd.exe" &&
        run.command.args.length === 4 && same(run.command.args.slice(0, 3).map((arg) => arg.toLowerCase()), ["/d", "/s", "/c"]);
      const args = windowsCommand ? [...run.command.args.slice(0, 3), `"${run.command.args[3]!}"`] : run.command.args;
      child = spawn(run.command.executable, args, { cwd: run.command.cwd, env: { ...process.env, ...run.command.env }, shell: false,
        windowsHide: true, ...(windowsCommand ? { windowsVerbatimArguments: true } : {}), stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) { processError = error instanceof Error ? error.message : String(error); resolve(); return; }
    child.once("spawn", () => { evidence.startedAt = new Date().toISOString(); onStarted(); });
    child.stdout?.on("data", (chunk: Buffer) => captureText("stdout", decoders.stdout.write(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => captureText("stderr", decoders.stderr.write(chunk)));
    child.once("error", (error) => { processError = error.message; });
    timer = setTimeout(() => { timeout = true; child.kill("SIGTERM"); killTimer = setTimeout(() => child.kill("SIGKILL"), 1000); killTimer.unref(); }, run.command.timeoutMs ?? DEFAULT_TIMEOUT);
    child.once("close", (code, signal) => {
      if (timer !== undefined) clearTimeout(timer); if (killTimer !== undefined) clearTimeout(killTimer);
      if (evidence.startedAt !== null) { evidence.exitCode = code; evidence.signal = signal; evidence.finishedAt = new Date().toISOString(); }
      resolve();
    });
  });
  for (const stream of ["stdout", "stderr"] as const) {
    captureText(stream, decoders[stream].end());
    line(lineCarry[stream], stream);
  }
  if (tapDetected && tapFailed) reporterFailure = "TAP explicitly reported a failed test";
  else if (tapDetected && tapAssertions === 0 && !tapSkipped) reporterFailure = "TAP reported zero collected tests";
  if (structuredTooLarge && structuredRecognized) reporterFailure = "Structured runner output exceeded the verification budget";
  if (!structuredTooLarge && structuredRecognized) {
    try {
      const report = inspectJsonReport(strictJson(Buffer.from(structured, "utf8")));
      if (report.status === "failed") reporterFailure = report.reason;
      if (report.status === "skipped") tapSkipped = true;
    } catch { reporterFailure = "Recognized structured runner output is corrupt and cannot be verified"; }
  }
  if (evidence.startedAt === null) {
    evidence.status = "not-run";
    evidence.reason = processError === null ? "Process did not emit a real start event" : `Process could not start: ${redactProcessMessage(processError)}`;
  } else if (timeout) evidence.reason = "Process exceeded its configured timeout";
  else if (processError !== null) evidence.reason = `Process execution failed: ${redactProcessMessage(processError)}`;
  else if (evidence.signal !== null) evidence.reason = `Process exited with signal ${evidence.signal}`;
  else if (reporterFailure !== null) evidence.reason = reporterFailure;
  else if (evidence.exitCode !== 0) evidence.reason = `Process exited with ${String(evidence.exitCode)}`;
  else if (tapSkipped) { evidence.status = "skipped"; evidence.reason = "The runner explicitly reported skipped, pending or todo tests"; }
  else { evidence.status = "passed"; evidence.reason = null; }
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

type ProcessResult = Awaited<ReturnType<typeof runProcess>>;

function prerequisiteBlocked(run: TestRun, id: string, plan: Plan, sourceFingerprint: string): ProcessResult {
  const reason = "A required prerequisite did not pass";
  return { evidence: { id, planId: plan.id, runId: run.id, target: run.target, status: "not-run", sourceFingerprint,
    startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null, reason },
    issues: [issue("ACCEPTANCE_NOT_RUN", reason, run.id)] };
}

async function scheduleConfirmation(plan: Plan, evidenceByRun: Map<string, Evidence>, existing: Evidence[], coreCount: number,
  onStarted: () => void): Promise<ProcessResult[]> {
  const runs = plan.runs.filter((run) => !evidenceByRun.has(run.id));
  const ids = resultIds(existing, runs.length);
  const pending = new Map(runs.map((run, index) => [run.id, { run, evidenceId: ids[index]! }]));
  const prerequisites = new Map(plan.after.map((entry) => [entry.run, entry.prerequisites]));
  const fingerprints = new Map(plan.runFingerprints.map((entry) => [entry.runId, entry.fingerprint]));
  const results = new Map<string, ProcessResult>();
  const active = new Map<string, Promise<void>>();
  const finish = (result: ProcessResult): void => {
    const { runId } = result.evidence;
    results.set(runId, result);
    evidenceByRun.set(runId, result.evidence);
  };
  try {
    while (pending.size > 0 || active.size > 0) {
      for (const [runId, { run, evidenceId }] of pending) {
        if (active.size >= coreCount) break;
        const required = prerequisites.get(runId)!;
        if (required.some((id) => {
          const prerequisite = evidenceByRun.get(id);
          return prerequisite !== undefined && prerequisite.status !== "passed";
        })) {
          pending.delete(runId);
          finish(prerequisiteBlocked(run, evidenceId, plan, fingerprints.get(runId)!));
        } else if (required.every((id) => evidenceByRun.get(id)?.status === "passed")) {
          pending.delete(runId);
          active.set(runId, runProcess(run, evidenceId, plan, onStarted).then((result) => {
            finish(result);
            active.delete(runId);
          }));
        }
      }
      if (active.size > 0) await Promise.race(active.values());
      else if (pending.size > 0) throw new Error("No remaining TEST can satisfy its prerequisites");
    }
  } catch (error) {
    // Keep awaiting processes that already started if the scheduler itself fails.
    await Promise.allSettled(active.values());
    throw error;
  }
  return runs.map((run) => results.get(run.id)!);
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
type RunSource = {
  runId: string;
  materialFingerprint: Protocol.Sha256;
  manifest: Registry.Manifest;
};

type IndexedExecutionFacts = Omit<CurrentAcceptanceFacts, "snapshot"> & {
  view: IndexedView;
  runSources: readonly RunSource[];
};

type AcceptanceExecutionFacts = CurrentAcceptanceFacts | IndexedExecutionFacts;

export interface AcceptanceRecordReference {
  recordId: string;
  payloadHash: Protocol.Sha256;
}

export interface AcceptancePrerequisiteReference extends AcceptanceRecordReference {
  runId: string;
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
  onProgress?: Protocol.ProgressHandler; facts?: AcceptanceExecutionFacts }): Protocol.AsyncResult<Outcome> {
  let started = false;
  let progressId: string | undefined;
  try {
    if (!inputObject(input, ["project", "plan", "purpose", "onProgress", "facts"], ["project", "plan", "purpose"]) ||
      !["acceptance.run", "version.confirm"].includes(input.purpose) || input.onProgress !== undefined && typeof input.onProgress !== "function")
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
    let runSources: readonly RunSource[];
    if ("view" in observed) {
      if (!Array.isArray(observed.runSources))
        return fail("SOURCE_INVALID", "Indexed acceptance facts are missing their run sources");
      runSources = observed.runSources;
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
    const fingerprints = new Map(plan.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
    const prerequisitesByRun = new Map(plan.after.map(entry => [entry.run, entry.prerequisites]));
    const round = selectRound(plan, input.purpose, observed.records, manifestByRun); if (!round.ok) return round;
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
    const cores = input.purpose === "version.confirm" ? await physicalCoreCount() : success(1);
    if (!cores.ok) return cores;
    progressId = "acceptance-" + randomUUID();
    progress(input.onProgress, progressId, input.purpose, "started");
    const onStarted = (): void => { started = true; };
    let results: ProcessResult[];
    if (input.purpose === "version.confirm") {
      results = await scheduleConfirmation(plan, evidenceByRun, observed.records.evidence, cores.data, onStarted);
    } else {
      const previous = [...observed.records.evidence];
      results = [];
      for (const run of plan.runs) {
        if (evidenceByRun.has(run.id)) continue;
        const id = resultIds(previous, 1)[0]!;
        const prerequisites = prerequisitesByRun.get(run.id)!;
        const result = prerequisites.some((prerequisite) => evidenceByRun.get(prerequisite)?.status !== "passed")
          ? prerequisiteBlocked(run, id, plan, fingerprints.get(run.id)!)
          : await runProcess(run, id, plan, onStarted);
        previous.push(result.evidence);
        results.push(result);
        evidenceByRun.set(run.id, result.evidence);
      }
    }
    const executed = results.map((result) => result.evidence);
    const issues = results.flatMap((result) => result.issues);
    const outcome = makeOutcome(plan, [...evidenceByRun.values()], executed, issues);
    const runsById = new Map(plan.runs.map(run => [run.id, run]));
    const payloadHashes = new Map(ledger.records.map(record => [record.id, record.payloadHash]));
    const records: Registry.Record[] = executed.length === 0 || binding.data.append === null ? [] : [binding.data.append];
    for (const item of executed) {
      const run = runsById.get(item.runId)!;
      const source = sourcesByRun.get(run.id)!;
      const prerequisites: AcceptancePrerequisiteReference[] = [];
      for (const runId of prerequisitesByRun.get(run.id)!) {
        const prerequisite = evidenceByRun.get(runId);
        const payloadHash = prerequisite === undefined ? undefined : payloadHashes.get(prerequisite.id);
        if (prerequisite === undefined || payloadHash === undefined)
          throw new Error(`Acceptance result ${run.id} could not resolve prerequisite ${runId}`);
        prerequisites.push({ runId, recordId: prerequisite.id, payloadHash });
      }
      const payload: LedgerPayload & { roundBinding: AcceptanceRecordReference; prerequisites: AcceptancePrerequisiteReference[] } = {
        schema: "ait-acceptance-result/1", evidence: item, command: run.command, materialFingerprint: source.materialFingerprint,
        roundBinding: binding.data.reference, prerequisites };
      const payloadBytes = bytes(payload);
      const payloadHash = sha(payloadBytes);
      records.push({ id: item.id, kind: "acceptance", schema: "acceptance/1", version: plan.version,
        recordedAt: item.finishedAt ?? new Date().toISOString(), payload: payloadBytes, payloadHash, manifest: runManifests.get(run.id)! });
      payloadHashes.set(item.id, payloadHash);
    }
    records.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const writes = Registry.proposeAcceptanceRound({ project: project.data, existing: ledger, append: records });
    if (!writes.ok) {
      progress(input.onProgress, progressId, input.purpose, "failed");
      return fail(writes.code, writes.error, [...outcome.issues, ...(writes.details?.issues ?? [])], started ? "partial" : "none");
    }
    const committed = await commitWriteSet({ writeSet: writes.data });
    if (!committed.ok) {
      progress(input.onProgress, progressId, input.purpose, "failed");
      return fail(committed.code, committed.error, [...outcome.issues, ...(committed.details?.issues ?? [])], started ? "partial" : committed.details?.effect ?? "none");
    }
    progress(input.onProgress, progressId, input.purpose, outcome.passed ? "completed" : "failed");
    return success(outcome);
  } catch (error) {
    if (progressId !== undefined) progress(input.onProgress, progressId, input.purpose, "failed");
    return fail(started ? "ACCEPTANCE_FAILED" : "INTERNAL_ERROR",
      `Acceptance execution failed: ${redactProcessMessage(error instanceof Error ? error.message : String(error))}`, undefined, started ? "partial" : "none");
  }
}
export async function runAcceptance(input: { project: Protocol.ProjectContext; plan: Plan; onProgress?: Protocol.ProgressHandler }): Protocol.AsyncResult<Outcome> {
  if (!inputObject(input, ["project", "plan", "onProgress"], ["project", "plan"])) return fail("USAGE_ERROR", "runAcceptance input is invalid");
  return executeAcceptance({ project: input.project, plan: input.plan, purpose: "acceptance.run",
    ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }) });
}
