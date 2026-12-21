/** [TDD]-version_final — final evidence, confirmation, and repository bindings. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { z } from "zod";
import { readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord } from "../foundation/yaml.js";
import { readConfiguration } from "../foundation/config.js";
import {
  VersionMetaSchema, SpecEvolutionVersionMetaSchema, SpecsConfirmationSchema, SpecsSelectedRetirementSourceSchema,
  hashEvidence, hashHistory, type Graph, type Index, type IndexedView, type Specs, type VersionMeta,
} from "../doc-model/schemas.js";
import { validateSpec } from "../new-model/validator.js";
import {
  readGenerationRecords, readIndexedAcceptanceGeneration, readInheritedRetirements, type Records as GenerationRecords,
} from "../orchestration/generation-receipts.js";
import {
  buildInterfaceReviewContext, evaluateInterfaceReview, readInterfaceReviewFacts, readInterfaceReviewRecords,
} from "../evidence/interface-review.js";
import { GRAPH_RUNNER_SOURCE, parsedPlan, readStoredPlan } from "../evidence/acceptance-planning.js";
import * as Acceptance from "../evidence/acceptance.js";
import {
  readIndexedAcceptanceFacts, verifyAcceptancePreparations, type IndexedAcceptanceFacts, type RoundIdentity,
} from "../evidence/acceptance-results.js";
import * as Registry from "../evidence/registry.js";
import { readActiveVersionIdentity, readMutationSnapshot } from "../specgraph/snapshot.js";
import { applyFileSets } from "../transactions/mutations.js";
import type * as Protocol from "../protocol/types.js";
import { runGitSync } from "../git/runner.js";
import {
  GIT_COMMIT_PATTERN, SHA256_PATTERN, VERSION_ID_PATTERN, canonicalJson, caughtFailure, compareStr, encodeCanonicalJson,
  errorMessage, exactJson, failure, isEnoent, isMerged, layerFileDesignFingerprint, pathIdentity, plainBusinessData,
  projectPathToAbsolute, readChangedLayerSource, readLayerCurrentHistory, readLayerRoundFacts, readLayerStateRecord,
  readVersionMetaState, sameCoverageField, sameProjectContext, sameVersionRef, sha256Bytes, sha256Hex, success,
  validateLifecycleAgainstHistory, validateProjectContext, validateVersionId, versionLayout, versionMetadataLayout,
  writeForBytes, type Lifecycle, type VersionMetaState,
} from "./version-history.js";
import {
  confirmBatches, continuationPhaseGate, currentContinuation, effectiveVersionBatches, metaWrite, migrationPending,
  phaseCompatibility, retainedLayerFiles, testInputCorrectionEffect, type TestInputCorrectionEffect,
  type VersionBinding, type VersionState,
} from "./version-progress.js";

export interface FinalConfirmation { version: Protocol.VersionId; confirmed: true; confirmationToken: string;
  fingerprint: Protocol.Sha256; binding: VersionBinding; acceptance: Acceptance.Outcome; }
type FinalConfirmationObservation = Specs.Snapshot |
  (Pick<Specs.Snapshot, "version" | "artifacts"> & { graphSchema: "ait-specgraph/2"; graphRunner: boolean });
export interface ConfirmedVersionResult extends FinalConfirmation {
  observed: { artifactCount: number; snapshot: FinalConfirmationObservation; acceptance: Acceptance.AcceptanceView;
    generationEnforcement: Specs.ValidationPolicy["configuredPolicy"]["generationReceipts"] };
}
export interface FinalConfirmationSource { materialFingerprint: Protocol.Sha256; mutationRevision: Specs.MutationRevision;
  baselineRevision: Specs.MutationRevision; policyFingerprint: Protocol.Sha256; historyFingerprint: Protocol.Sha256;
  generationFingerprint: Protocol.Sha256; reviewFingerprint: Protocol.Sha256; acceptancePlanFingerprint: Protocol.Sha256;
  acceptanceRecordsFingerprint: Protocol.Sha256; artifactFingerprint: Protocol.Sha256;
  acceptancePlan?: Acceptance.Plan | undefined; }
export interface FinalConfirmationRecord { schema: "ait-final-confirmation/2" | "ait-final-confirmation/1"; state: "confirmed";
  request: { version: Protocol.VersionId; instanceId: string; recordedAt: Protocol.Timestamp;
    source: FinalConfirmationSource; artifactPaths: Protocol.ProjectPath[] };
  result: FinalConfirmation; confirmation: Specs.Confirmation; }
export interface FinalVersionEvaluation { snapshot: Specs.MutationSnapshot; baseline: Specs.MutationSnapshot;
  validation: Specs.ValidationInput; evidence: Specs.VerifiedEvidenceSnapshot; confirmation: Specs.Confirmation;
  acceptance: Acceptance.Outcome; fingerprint: Protocol.Sha256; artifactPaths: Protocol.ProjectPath[]; }

export interface FinalAcceptanceSources { version: Protocol.VersionId; instanceId: string; hostCommit?: string | null;
  snapshot: Specs.MutationSnapshot; acceptance: Acceptance.Outcome; acceptancePlan?: Acceptance.Plan; }

export async function historicalVersionBinding(project:Protocol.ProjectContext,meta:VersionMeta):Protocol.AsyncResult<VersionBinding>{
  const docsCwd=path.dirname(project.docsRoot),ref=meta.revert_anchor?.docs_ref;
  if(!isMerged(meta)||ref===undefined||ref==="")return failure("SOURCE_MISSING","historical version has no document anchor");
  const tag = ref.startsWith("refs/tags/") ? ref : "refs/tags/" + ref;
  const target=runGitSync(docsCwd,["rev-parse","--verify",tag+"^{commit}"]);
  if(target.error!==undefined||target.status!==0)return failure("SOURCE_MISSING","historical document anchor cannot be resolved");
  const commit=target.stdout.trim();const saved=committedVersionMetadata(docsCwd,commit,meta.version);if(!saved.ok)return saved;
  if(canonicalJson(saved.data.meta)!==canonicalJson(meta))return failure("SOURCE_INVALID","historical metadata differs from its saved document commit");
  return success({docsCommit:commit,hostCommit:meta.code_result,docsAnchor:ref});
}

export function committedVersionMetadata(cwd: string, commit: string, version: string): Protocol.Result<{
  meta: VersionMeta; bytes: Uint8Array; metadataPath: string;
}> {
  const layout = versionMetadataLayout({ version }); if (!layout.ok) return layout;
  const tree = runGitSync(cwd, ["ls-tree", "-z", commit, "--", layout.data.docsPath]);
  if (tree.error !== undefined) return failure("GIT_FAILED", "cannot inspect committed metadata type");
  const member = tree.stdout.split("\0").filter(Boolean);
  if (tree.status !== 0 || member.length === 0) return failure("SOURCE_MISSING", "registered commit has no metadata object", { file: layout.data.docsPath });
  if (member.length !== 1 || !/^(?:100644|100755) blob (?:[0-9a-f]{40}|[0-9a-f]{64})\t/.test(member[0]!) ||
      member[0]!.slice(member[0]!.indexOf("\t") + 1) !== layout.data.docsPath) {
    return failure("SOURCE_INVALID", "committed metadata is not an ordinary fixed-path file", { file: layout.data.docsPath });
  }
  const result = runGitSync(cwd, ["cat-file", "blob", commit + ":" + layout.data.docsPath], {
    env: { GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.error !== undefined) return failure("GIT_FAILED", "cannot read committed version metadata: " + errorMessage(result.error));
  if (result.status !== 0) return failure("SOURCE_MISSING", "registered commit has no version metadata", { file: layout.data.docsPath });
  const bytes = new Uint8Array(Buffer.from(result.stdout, "utf8"));
  const oid = member[0]!.slice(member[0]!.indexOf(" blob ") + 6, member[0]!.indexOf("\t"));
  const exactBlob = createHash(oid.length === 40 ? "sha1" : "sha256")
    .update(Buffer.from(`blob ${bytes.byteLength}\0`, "utf8")).update(bytes).digest("hex");
  // A valid UTF-8 result must round-trip to the exact committed blob. Lossy
  // decoding or any changed NUL/newline/bytes cannot masquerade as raw history.
  if (exactBlob !== oid) return failure("SOURCE_INVALID", "committed metadata bytes do not match their exact Git blob", { file: layout.data.docsPath });
  const decoded = decodeRecord({ format: "yaml", bytes }); if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version) return failure("SOURCE_INVALID", "committed metadata version does not match its fixed path", { file: layout.data.docsPath });
  if (parsed.data.lifecycle?.protocol === "spec-lifecycle/2" && !SpecEvolutionVersionMetaSchema.safeParse(decoded.data.value).success) {
    return failure("SOURCE_INVALID", "committed spec-evolution metadata is invalid", { file: layout.data.docsPath });
  }
  return success({ meta: parsed.data, bytes, metadataPath: layout.data.docsPath });
}

/** Read the path list from the parent tag, independently of the working confirmation file. */
export function committedFinalRecord(cwd: string, docsCommit: string, version: string): Protocol.Result<FinalConfirmationRecord | null> {
  const file = finalPath(version).slice("project-docs/".length);
  const tree = runGitSync(cwd, ["--literal-pathspecs", "ls-tree", "-z", docsCommit, "--", file]);
  if (tree.error !== undefined || tree.status !== 0) return failure("GIT_FAILED", "Cannot inspect the committed confirmation", { file });
  if (tree.stdout === "") return success(null);
  const entry = /^(?:100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)\0$/.exec(tree.stdout);
  if (entry === null || entry[2] !== file) return failure("SOURCE_INVALID", "The committed confirmation is not an ordinary file", { file });
  const oid = entry[1]!;
  const blob = runGitSync(cwd, ["cat-file", "blob", oid]);
  if (blob.error !== undefined || blob.status !== 0) return failure("GIT_FAILED", "Cannot read the committed confirmation", { file });
  const bytes = Buffer.from(blob.stdout, "utf8");
  const exact = createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  if (exact !== oid) return failure("SOURCE_INVALID", "The committed confirmation differs from its exact Git blob", { file });
  return parseFinalRecord(bytes, version, file);
}

export const FINAL_ROOT = "project-docs/.meta/spec-confirmations";
export const FINAL_SCHEMA = "ait-final-confirmation/2" as const;
const FINAL_ID = /^[A-Za-z0-9_-]{8,128}$/;
const finalHashSchema = z.string().regex(SHA256_PATTERN);
const finalIdSchema = z.string().regex(FINAL_ID);
const finalPathSchema = z.string().min(1).refine((value) =>
  !value.includes("\0") && !value.includes("\\") && !path.posix.isAbsolute(value) &&
  value.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
const finalIssueSchema = z.object({
  code: z.string().min(1), message: z.string().min(1), severity: z.enum(["block", "warning"]),
  file: z.string().optional(), field: z.string().optional(), chunk: z.string().optional(),
  line: z.number().int().positive().optional(),
}).strict().transform((value): Protocol.Issue => ({
  code: value.code, message: value.message, severity: value.severity,
  ...(value.file === undefined ? {} : { file: value.file }),
  ...(value.field === undefined ? {} : { field: value.field }),
  ...(value.chunk === undefined ? {} : { chunk: value.chunk }),
  ...(value.line === undefined ? {} : { line: value.line }),
}));
const finalAcceptanceEvidenceSchema = z.object({
  id: finalIdSchema, planId: z.string().min(1), runId: z.string().min(1),
  target: z.string().min(1),
  status: z.enum(["passed", "failed", "not-run", "skipped", "stale"]),
  sourceFingerprint: finalHashSchema,
  startedAt: z.string().datetime().nullable(), finishedAt: z.string().datetime().nullable(),
  exitCode: z.number().int().nullable(), signal: z.string().nullable(),
  logRef: z.string().nullable(), reason: z.string().nullable(),
}).strict();
const finalStoredAcceptanceEvidenceSchema = finalAcceptanceEvidenceSchema.extend({
  attempt: z.number().int().positive().safe().optional(),
}).transform(({ attempt: _historicalAttempt, ...evidence }) => evidence);
const finalAcceptancePointerSchema = z.object({
  version: z.string().regex(VERSION_ID_PATTERN), recordId: finalIdSchema, payloadHash: finalHashSchema,
}).strict();
const finalAcceptanceReferenceSchema = z.object({
  schema: z.literal("acceptance-reference/1"), source: finalAcceptancePointerSchema,
  original: finalAcceptancePointerSchema, runId: z.string().min(1), target: z.string().min(1),
  sourceFingerprint: finalHashSchema, materialFingerprint: finalHashSchema, logSha256: finalHashSchema,
}).strict();
const finalRoundBindingSchema = z.object({
  schema: z.literal("ait-acceptance-round/1"), roundId: finalIdSchema, purpose: z.literal("version.confirm"),
  codeFingerprint: finalHashSchema, planId: z.string().min(1), planFingerprint: finalHashSchema,
  sourceRevision: finalHashSchema, configurationFingerprint: finalHashSchema,
  artifacts: z.array(z.object({ path: finalPathSchema, sha256: finalHashSchema }).strict()),
}).strict();
const finalRoundPointerSchema = z.object({ recordId: finalIdSchema, payloadHash: finalHashSchema }).strict();
const finalDirectSourcesSchema = z.object({ roundBinding: finalRoundPointerSchema,
  prerequisites: z.array(finalRoundPointerSchema.extend({ runId: z.string().min(1) })) }).strict();
const finalOutcomeSchema = z.object({
  ran: z.boolean(), passed: z.boolean(), exitCode: z.number().int().nullable(),
  evidence: z.array(finalAcceptanceEvidenceSchema), changedFiles: z.array(finalPathSchema),
  issues: z.array(finalIssueSchema),
}).strict();
const finalBindingSchema = z.object({
  docsCommit: z.string().nullable(), hostCommit: z.string().nullable(),
  docsAnchor: z.string().nullable(),
}).strict();
const finalAcceptancePlanSchema = z.unknown().transform((value, context): Acceptance.Plan => {
  const plan = parsedPlan(value);
  if (plan.ok) return plan.data;
  context.addIssue({ code: z.ZodIssueCode.custom, message: plan.error });
  return z.NEVER;
});
const finalSourceSchema = z.object({
  materialFingerprint: finalHashSchema, mutationRevision: finalHashSchema,
  baselineRevision: finalHashSchema, policyFingerprint: finalHashSchema,
  historyFingerprint: finalHashSchema, generationFingerprint: finalHashSchema,
  reviewFingerprint: finalHashSchema, acceptancePlanFingerprint: finalHashSchema,
  acceptanceRecordsFingerprint: finalHashSchema, artifactFingerprint: finalHashSchema,
  acceptancePlan: finalAcceptancePlanSchema.optional(),
}).strict();
const finalResultSchema = z.object({
  version: z.string().regex(VERSION_ID_PATTERN), confirmed: z.literal(true),
  confirmationToken: z.string().min(1), fingerprint: finalHashSchema,
  binding: finalBindingSchema, acceptance: finalOutcomeSchema,
}).strict();
const historicalFinalResultSchema = finalResultSchema.extend({
  acceptance: finalOutcomeSchema.extend({
    evidence: z.array(finalStoredAcceptanceEvidenceSchema),
  }),
});

export function finalPath(version:Protocol.VersionId):string{return FINAL_ROOT+"/"+version+".json";}
function finalDigest(domain:string,value:unknown):string{return sha256Hex(canonicalJson({protocol:"ait-final-"+domain+"/2",value}));}
class FinalSourceAbort extends Error{constructor(readonly reason:Protocol.Failure){super(reason.error);}}
export function finalSourceMust<T>(value:Protocol.Result<T>):T{if(!value.ok)throw new FinalSourceAbort(value);return value.data;}
export function finalSourceError(error:unknown,label:string):Protocol.Failure{if(error instanceof FinalSourceAbort)return error.reason;const result=caughtFailure(error,label);return result.ok?failure("INTERNAL_ERROR",label):result;}
const finalRecordSchema=z.object({schema:z.literal(FINAL_SCHEMA),state:z.literal("confirmed"),request:z.object({
  version:z.string().regex(VERSION_ID_PATTERN),instanceId:z.string().min(1),recordedAt:z.string().datetime(),source:finalSourceSchema,artifactPaths:z.array(finalPathSchema)
}).strict(),result:finalResultSchema,confirmation:SpecsConfirmationSchema}).strict();
export function finalConfirmationToken(request:FinalConfirmationRecord["request"],fingerprint:string):string{
  return "confirm-se1."+finalDigest("token",{version:request.version,instanceId:request.instanceId,fingerprint});
}
/** Decode old completed business results without consulting their execution records. */
function historicalFinalRecord(value:unknown,version:string):Protocol.Result<FinalConfirmationRecord>{
  if(value===null||typeof value!=="object"||Array.isArray(value))return failure("SOURCE_INVALID","historical confirmation is invalid");
  const record=value as Record<string,unknown>,request=record.request;
  if(record.schema!=="ait-final-confirmation/1"||record.state!=="confirmed"||request===null||typeof request!=="object"||Array.isArray(request))
    return failure("SOURCE_INVALID","historical confirmation is not a completed result");
  const source=request as Record<string,unknown>;
  const result=historicalFinalResultSchema.safeParse(record.result),confirmation=SpecsConfirmationSchema.safeParse(record.confirmation),facts=finalSourceSchema.safeParse(source.source);
  if(!result.success||!confirmation.success||!facts.success||source.version!==version||result.data.version!==version||
      typeof source.creationMutationId!=="string"||typeof source.recordedAt!=="string"||!z.string().datetime().safeParse(source.recordedAt).success||
      !Array.isArray(source.artifactPaths)||!source.artifactPaths.every((entry)=>finalPathSchema.safeParse(entry).success)||
      result.data.fingerprint!==facts.data.materialFingerprint||!result.data.acceptance.passed)
    return failure("SOURCE_INVALID","historical confirmation business fields are invalid");
  return success({schema:"ait-final-confirmation/1",state:"confirmed",request:{version,instanceId:source.creationMutationId,recordedAt:source.recordedAt,
    source:facts.data,artifactPaths:source.artifactPaths as string[]},result:result.data,confirmation:confirmation.data});
}
async function readFinalRecord(project:Protocol.ProjectContext,version:string):Protocol.AsyncResult<{record:FinalConfirmationRecord|null;before:Foundation.Before}>{
  const file=finalPath(version),raw=await readBytes({scope:{root:project.cwd},path:file});if(!raw.ok)return raw;
  if(raw.data.state==="absent")return success({record:null,before:{state:"absent"}});
  if(raw.data.state==="unreadable")return failure("READ_FAILED",raw.data.issue.message,{file,issues:[raw.data.issue]});
  const record = parseFinalRecord(raw.data.bytes, version, file);
  return record.ok ? success({ record: record.data, before: { state: "loaded", sha256: raw.data.sha256 } }) : record;
}

function parseFinalRecord(bytes: Uint8Array, version: string, file: string): Protocol.Result<FinalConfirmationRecord> {
  const decoded=decodeRecord({format:"json",bytes});if(!decoded.ok)return decoded;
  const parsed=finalRecordSchema.safeParse(decoded.data.value);
  if(!parsed.success){
    const historical=historicalFinalRecord(decoded.data.value,version);
    if(historical.ok)return historical;
    const issue=parsed.error.issues[0];
    return failure("SOURCE_INVALID","final confirmation record is invalid",{file,...(issue===undefined?{}:{field:issue.path.map(String).join(".")})});
  }
  const record=parsed.data;
  if(!matchesFinalAcceptancePlan(record) || record.request.version!==version||record.result.version!==version||record.result.fingerprint!==record.request.source.materialFingerprint||
      record.result.confirmationToken!==finalConfirmationToken(record.request,record.result.fingerprint)||record.result.binding.docsAnchor!==version||
      !record.result.acceptance.passed||record.result.acceptance.exitCode!==(record.result.acceptance.ran?0:null)||record.result.acceptance.evidence.length===0||
      new Set(record.request.artifactPaths).size!==record.request.artifactPaths.length||
      record.request.artifactPaths.some((entry,index)=>index>0&&compareStr(record.request.artifactPaths[index-1]!,entry)>=0))
    return failure("SOURCE_INVALID","final confirmation has inconsistent business fields",{file});
  return success(record);
}
/** The saved graph plan is part of the version confirmation and has its own canonical identity. */
function matchesFinalAcceptancePlan(record: FinalConfirmationRecord): boolean {
  const { version, source } = record.request;
  const plan = source.acceptancePlan;
  if (plan === undefined) return true;
  if (record.schema !== FINAL_SCHEMA || plan.version !== version || plan.sourceRevision !== record.confirmation.semanticRevision ||
      plan.sources.configurationFingerprint !== source.policyFingerprint || plan.fingerprint !== source.acceptancePlanFingerprint ||
      plan.reusableEvidenceIds.length !== 0 || plan.runs.length !== record.result.acceptance.evidence.length ||
      plan.issues.some(issue => issue.severity === "block")) return false;
  const { materialFingerprint, mutationRevision: _mutationRevision, historyFingerprint, ...facts } = source;
  return materialFingerprint === finalDigest("material", { version, instanceId: record.request.instanceId,
    semantic: { projection: "indexed/1", revision: plan.sourceRevision }, history: historyFingerprint, ...facts });
}

interface FinalGateFacts {
  meta: VersionMetaState;
  instanceId: string;
  validation: Specs.ValidationInput;
  acceptanceRecords: Acceptance.Records;
  plan: Acceptance.Plan | null;
  outcome: Acceptance.Outcome;
  source: FinalConfirmationSource;
  artifactPaths: string[];
  checks: Specs.EvidenceCheck[];
  validationReport: Protocol.CheckReport;
}

interface FinalFacts extends FinalGateFacts {
  snapshot: Specs.MutationSnapshot;
  baseline: Specs.MutationSnapshot | null;
  acceptanceFacts: Acceptance.CurrentAcceptanceFacts | null;
}

function finalCheck(input: Omit<Specs.EvidenceCheck, "checkFingerprint">): Specs.EvidenceCheck {
  return { ...input, checkFingerprint: finalDigest("evidence-check", input) };
}

function uniqueFinalChecks(checks: Specs.EvidenceCheck[]): Specs.EvidenceCheck[] {
  const values = new Map<string, Specs.EvidenceCheck>();
  for (const check of checks) {
    const key = check.kind + ":" + check.id;
    const previous = values.get(key);
    if (previous === undefined) values.set(key, check);
    else {
      const { checkFingerprint: _fingerprint, ...content } = previous;
      values.set(key, finalCheck({
        ...content,
        subjects: [...new Set([...previous.subjects, ...check.subjects])].sort(compareStr),
        targets: [...new Set([...previous.targets, ...check.targets])].sort(compareStr),
      }));
    }
  }
  return [...values.values()].sort((a, b) => compareStr(a.kind + ":" + a.id, b.kind + ":" + b.id));
}

function hasSelectedRetirementSource(record: object, expected: Specs.SelectedRetirementSource): boolean {
  if (!("retirementSource" in record)) return false;
  const parsed = SpecsSelectedRetirementSourceSchema.safeParse(record.retirementSource);
  return parsed.success && canonicalJson(parsed.data) === canonicalJson(expected);
}

function checkedGenerationManifest(record: Registry.Record<Registry.EvidenceVersion>): Protocol.Result<null> {
  const rebound = Registry.bindSources({ policyVersion: record.manifest.policyVersion, sources: record.manifest.sources });
  return rebound.ok && canonicalJson(rebound.data) === canonicalJson(record.manifest) && sha256Bytes(record.payload) === record.payloadHash
    ? success(null) : failure("SOURCE_INVALID", "generation record payload or complete source manifest is invalid");
}

function tddReopenInvalidations(ledger: Registry.LedgerSnapshot<Registry.EvidenceVersion>, id: string): Registry.Invalidation<Registry.EvidenceVersion>[] {
  return ledger.invalidations.filter(event => event.recordIds.includes(id));
}

function onlyTddReopenInvalidations(ledger: Registry.LedgerSnapshot<Registry.EvidenceVersion>, id: string): boolean {
  const events = tddReopenInvalidations(ledger, id);
  return events.length > 0 && events.every(event => event.reason === "Layer tdd was reopened.");
}

type CurrentGenerationEntry = GenerationRecords["deliveries"][number] | GenerationRecords["receipts"][number] | GenerationRecords["reuses"][number];

/** Current eligibility comes only from this invocation's generation reader. */
function checkedFinalGenerationRecord(generation: GenerationRecords, snapshot: Pick<Specs.Snapshot, "version" | "migration">,
  kind: "delivery" | "receipt" | "reuse", entry: CurrentGenerationEntry): Protocol.Result<Registry.Record<Registry.EvidenceVersion>> {
  const matches = generation.ledger.records.filter(record => record.id === entry.id), stored = matches[0];
  if (!entry.active || matches.length !== 1 || stored === undefined || stored.kind !== "generation" ||
      snapshot.version.kind !== "version" || stored.version !== snapshot.version.id ||
      !generation.ledger.activeIds.includes(entry.id) &&
        (snapshot.migration === undefined || !onlyTddReopenInvalidations(generation.ledger, entry.id))) {
    return failure("SOURCE_INVALID", "generation evidence is not a unique current result in its real ledger");
  }
  const manifest = checkedGenerationManifest(stored); if (!manifest.ok) return manifest;
  // The provider already decoded physically active historical formats. Only
  // the migration eligibility exception needs this extra exact payload join.
  if (generation.ledger.activeIds.includes(entry.id)) return success(stored);
  const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stored.payload)) as Record<string, unknown>;
  const persisted = payload[kind], { active: _active, ...result } = entry;
  if (payload.protocol !== "generation/1" || payload.type !== kind || persisted === null || typeof persisted !== "object" ||
      Object.entries(result).some(([key, value]) => canonicalJson((persisted as Record<string, unknown>)[key]) !== canonicalJson(value))) {
    return failure("SOURCE_INVALID", "current generation result differs from its actual stored payload");
  }
  return success(stored);
}

function sameFinalStoredRecord(left: Registry.Record<Registry.EvidenceVersion>, right: Registry.Record<Registry.EvidenceVersion>): boolean {
  const { payload: leftPayload, ...leftFields } = left, { payload: rightPayload, ...rightFields } = right;
  return canonicalJson(leftFields) === canonicalJson(rightFields) && Buffer.from(leftPayload).equals(Buffer.from(rightPayload));
}

function generationOwnsArtifact(record: { target: Protocol.ProjectPath; tdd?: Protocol.SpecFile | undefined;
  owner?: Protocol.ChunkId | undefined; ownerFile?: Protocol.SpecFile | undefined }, binding: Specs.ArtifactBinding,
  ownerFile: Protocol.SpecFile | undefined): boolean {
  if (record.target !== binding.target) return false;
  return binding.tdd === undefined
    ? ownerFile !== undefined && record.owner === binding.owner && record.ownerFile === ownerFile
    : record.tdd === binding.tdd;
}

interface FinalAcceptanceRecord {
  original: Registry.Record<Protocol.VersionId>;
  reference: Registry.Record<Protocol.VersionId> | null;
}

/** Administrative projections preserve every immutable actual execution fact. */
function sameFinalExecution(left: Acceptance.Evidence, right: Acceptance.Evidence): boolean {
  const { sourceFingerprint: _leftSource, reason: _leftReason, ...leftExecution } = left;
  const { sourceFingerprint: _rightSource, reason: _rightReason, ...rightExecution } = right;
  return canonicalJson(leftExecution) === canonicalJson(rightExecution);
}

function checkedFinalAcceptanceRecord(records: Acceptance.Records, version: string, item: Acceptance.Evidence):
Protocol.Result<FinalAcceptanceRecord> {
  const ledger = records.ledger, inherited = records.inherited?.filter(entry => entry.evidence.id === item.id) ?? [];
  if (ledger.version !== version || ledger.kind !== "acceptance" || inherited.length > 1)
    return failure("SOURCE_INVALID", "acceptance evidence belongs to another ledger or repeats its inherited identity");
  const carried = inherited[0], matches = ledger.records.filter(record => record.id === (carried?.reference.id ?? item.id));
  const physical = matches[0];
  if (matches.length !== 1 || physical === undefined || physical.kind !== "acceptance" || physical.schema !== "acceptance/1" || physical.version !== version ||
      carried !== undefined && (!sameFinalStoredRecord(physical, carried.reference) ||
        canonicalJson(carried.evidence) !== canonicalJson(item)))
    return failure("SOURCE_INVALID", "acceptance evidence is not a unique result or reference in its real ledger");
  const physicalManifest = checkedGenerationManifest(physical); if (!physicalManifest.ok) return physicalManifest;
  const original = carried?.original ?? physical;
  if (original.kind !== "acceptance" || original.schema !== "acceptance/1" || original.id !== item.id)
    return failure("SOURCE_INVALID", "acceptance projection differs from its original execution identity");
  const manifest = checkedGenerationManifest(original); if (!manifest.ok) return manifest;
  const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(original.payload)) as Record<string, unknown>;
  const evidence = finalStoredAcceptanceEvidenceSchema.safeParse(payload.evidence);
  if (payload.schema !== "ait-acceptance-result/1" || !evidence.success || evidence.data.id !== original.id ||
      !sameFinalExecution(evidence.data, item) ||
      (evidence.data.logRef === null ? payload.logSha256 !== undefined && payload.logSha256 !== null :
        typeof payload.logSha256 !== "string" || !SHA256_PATTERN.test(payload.logSha256)))
    return failure("SOURCE_INVALID", "acceptance evidence differs from its actual stored result");
  if (carried === undefined) {
    if (canonicalJson(evidence.data) !== canonicalJson(item) &&
        (ledger.activeIds.includes(item.id) || !onlyTddReopenInvalidations(ledger, item.id)))
      return failure("SOURCE_INVALID", "acceptance result has no eligible source projection");
    return success({ original, reference: null });
  }
  const reference = finalAcceptanceReferenceSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(physical.payload)));
  if (!reference.success || reference.data.original.version !== original.version || reference.data.original.recordId !== original.id ||
      reference.data.original.payloadHash !== original.payloadHash || reference.data.runId !== item.runId ||
      reference.data.target !== item.target || reference.data.sourceFingerprint !== item.sourceFingerprint ||
      payload.materialFingerprint !== undefined && payload.materialFingerprint !== reference.data.materialFingerprint ||
      reference.data.logSha256 !== payload.logSha256 || item.status !== "passed" || evidence.data.status !== "passed" ||
      !physical.manifest.sources.some(source => source.kind === "command" && source.id === "acceptance-run:" + item.runId &&
        source.state === "loaded" && source.sha256 === reference.data.sourceFingerprint) ||
      !physical.manifest.sources.some(source => source.kind === "command" && source.id === "acceptance-material:" + item.runId &&
        source.state === "loaded" && source.sha256 === reference.data.materialFingerprint))
    return failure("SOURCE_INVALID", "acceptance reference does not bind its current projection and original execution");
  return success({ original, reference: physical });
}

/** Carry only the exact original result already qualified by Acceptance. */
function qualifiedFinalAcceptance(facts: FinalFacts | IndexedFinalFacts, records: Acceptance.Records, item: Acceptance.Evidence,
  stored: FinalAcceptanceRecord): boolean {
  if (stored.reference !== null) return records.ledger.activeIds.includes(stored.reference.id);
  const current = facts.acceptanceFacts;
  const migration = "view" in facts ? facts.view.business.migration : facts.snapshot.semantic.migration;
  if (migration === undefined || current === null ||
      !current.currentPlan?.reusableEvidenceIds.includes(item.id) ||
      !onlyTddReopenInvalidations(records.ledger, item.id)) return false;
  const originals = current.records.evidence.filter(entry => entry.id === item.id);
  const originalRecords = current.records.ledger.records.filter(record => record.id === item.id);
  return originals.length === 1 && canonicalJson(originals[0]) === canonicalJson(item) && originalRecords.length === 1 &&
    sameFinalStoredRecord(originalRecords[0]!, stored.original) && canonicalJson(tddReopenInvalidations(current.records.ledger, item.id)) ===
      canonicalJson(tddReopenInvalidations(records.ledger, item.id));
}

function finalAcceptanceRecordIdentity(record: Registry.Record<Protocol.VersionId>): unknown {
  return { id: record.id, kind: record.kind, schema: record.schema, version: record.version,
    recordedAt: record.recordedAt, payloadHash: record.payloadHash, manifest: record.manifest };
}

function finalAcceptanceRecordFingerprint(stored: FinalAcceptanceRecord): Protocol.Sha256 {
  return stored.reference === null ? stored.original.payloadHash : finalDigest("acceptance-reference", {
    reference: finalAcceptanceRecordIdentity(stored.reference), original: finalAcceptanceRecordIdentity(stored.original),
  });
}

function finalAcceptanceRecordsFingerprint(evidence: Acceptance.Evidence[], records: Acceptance.Records): string {
  const ledger = records.ledger;
  return finalDigest("acceptance", evidence.map(entry => {
    const inherited = records.inherited?.find(item => item.evidence.id === entry.id);
    if (inherited !== undefined) return { evidence: entry,
      original: finalAcceptanceRecordIdentity(inherited.original), reference: finalAcceptanceRecordIdentity(inherited.reference) };
    const stored = ledger.records.find(record => record.id === entry.id);
    return { evidence: entry, record: stored === undefined ? null : { payloadHash: stored.payloadHash, manifest: stored.manifest.fingerprint },
      ...(stored === undefined || ledger.activeIds.includes(entry.id) ? {} : { qualification: {
        record: { id: stored.id, kind: stored.kind, schema: stored.schema, version: stored.version,
          recordedAt: stored.recordedAt, payloadHash: stored.payloadHash, manifest: stored.manifest },
        invalidations: tddReopenInvalidations(ledger, entry.id),
      } }) };
  }));
}

function finalIndexedView(current: Specs.MutationSnapshot, historyFingerprint: Specs.HistoryFingerprint): Protocol.Result<IndexedView> {
  const snapshot = current.semantic;
  const index: Index = { documents: snapshot.documents.map(({ file, sha256 }) => ({ file, sha256 })), chunks: [] };
  const ranges = new Map(snapshot.documents.flatMap(document => document.chunks.map(range => [range.id, range] as const)));
  const nodes: IndexedView["graph"]["nodes"] = [];
  for (const { id, file, title, summary, startLine, layer, role, containingChunk } of snapshot.chunks) {
    const range = ranges.get(id);
    if (range === undefined) return failure("SOURCE_MISSING", "Final indexed chunk has no recorded document range", { file, chunk: id });
    index.chunks.push({ id, file, title, summary, startLine, range });
    nodes.push({ id, file, layer, role, containingChunk });
  }
  const { graphSchema, edges, artifacts, testCoverage, interfaceExports, dependencyUses, retiring, continuation, migration } = snapshot;
  const { deltaBase } = current.storage;
  const physical: IndexedView["physical"] = current.storage.entries.filter(entry => entry.key.role !== "document")
    .map(entry => ({ path: entry.path, before: entry.state === "loaded" ? { state: "loaded", sha256: entry.sha256 } : { state: "absent" } }));
  return success({
    project: snapshot.project, version: snapshot.version, projection: "indexed/1", index,
    ...(deltaBase === undefined ? {} : { deltaBase }),
    graph: { ...(graphSchema === undefined ? {} : { graphSchema }), nodes, edges, artifacts, testCoverage, interfaceExports, dependencyUses },
    documents: [], scope: { ids: [], files: [] }, physical, origins: [],
    business: { retiring, ...(continuation === undefined ? {} : { continuation }), ...(migration === undefined ? {} : { migration }) },
    revision: snapshot.revision, mutationRevision: current.revision, storageFingerprint: current.storage.fingerprint,
    historyFingerprint, history: current.history, profileState: current.profileState, policy: current.policy,
  });
}

async function finalReviewChecks(project: Protocol.ProjectContext, version: Protocol.VersionId,
  snapshot: Specs.Snapshot | IndexedView): Protocol.AsyncResult<Specs.EvidenceCheck[]> {
  if ("index" in snapshot) {
    const reviewed = await readInterfaceReviewFacts({ project, version, snapshot });
    if (!reviewed.ok) return reviewed;
    const { status, records } = reviewed.data;
    if (status.state !== "valid") return failure("INTERFACE_REVIEW_REQUIRED", "final interface review is not valid", { issues: status.issues });
    const targets = new Map(records.map(record => [record.target_chunk, record]));
    const required = new Set(status.required_targets);
    if (targets.size !== records.length || required.size !== status.required_targets.length ||
        targets.size !== required.size || status.valid_targets.length !== required.size ||
        new Set(status.valid_targets).size !== required.size ||
        status.valid_targets.some(target => !required.has(target)) || records.some(record => !required.has(record.target_chunk))) {
      return failure("SOURCE_INVALID", "Saved interface review does not identify every required current result exactly once");
    }
    return success(status.required_targets.map(target => {
      const record = targets.get(target)!;
      return finalCheck({ id: "review-" + finalDigest("review", record), kind: "review",
        subjects: [record.target_chunk], targets: [], runId: null, status: "valid",
        recordFingerprint: record.record_fingerprint, sourceFingerprint: record.source_fingerprint });
    }));
  }
  const review = await readInterfaceReviewRecords({ project, version, snapshot });
  if (!review.ok) return review;
  const context = buildInterfaceReviewContext({ snapshot, existing: review.data.records });
  if (!context.ok) return context;
  const reviewed = evaluateInterfaceReview({ context: context.data, existing: review.data.records });
  if (!reviewed.ok) return reviewed;
  if (reviewed.data.status.state !== "valid") return failure("INTERFACE_REVIEW_REQUIRED", "final interface review is not valid", { issues: reviewed.data.status.issues });
  const checks: Specs.EvidenceCheck[] = [];
  for (const target of context.data.targets) {
    const record = review.data.records.find(entry => entry.target_chunk === target.target_chunk && entry.source_fingerprint === target.source_fingerprint);
    if (record === undefined) return failure("INTERFACE_REVIEW_REQUIRED", "required review record is missing");
    checks.push(finalCheck({ id: "review-" + finalDigest("review", record), kind: "review",
      subjects: [target.target_chunk], targets: [], runId: null, status: "valid",
      recordFingerprint: record.record_fingerprint, sourceFingerprint: target.source_fingerprint }));
  }
  return success(checks);
}

function substantiveSnapshot(snapshot: Specs.Snapshot): unknown {
  if (snapshot.projection === "indexed/1") return { projection: snapshot.projection, revision: snapshot.revision };
  const { project: _project, version: _version, revision: _revision, migration, ...body } = snapshot;
  if (migration === undefined) return body;
  const { observation: _observation, authorizedEffects: _effects, ...material } = migration;
  return { ...body, migration: material };
}

type IndexedFinalRetirement = {
  sliceId: string;
  binding: Specs.ArtifactBinding & { tdd: Protocol.SpecFile };
  evidenceId: string;
  beforeSha256: Protocol.Sha256;
};

function finalTestInputCorrections(meta: VersionMeta, history: Specs.ChangeHistory | null):
Protocol.Result<TestInputCorrectionEffect[]> {
  if (!history?.batches.some(({ changes }) => changes.testInputCorrection !== undefined)) return success([]);
  const effective = effectiveVersionBatches({ meta, history });
  if (!effective.ok) return effective;
  const corrections: TestInputCorrectionEffect[] = [];
  for (const batch of effective.data) {
    if (batch.changes.testInputCorrection === undefined) continue;
    const effect = testInputCorrectionEffect(batch);
    if (effect === undefined) return failure("SOURCE_INVALID", "Recorded test input correction has invalid scope");
    corrections.push(effect);
  }
  return success(corrections);
}

function checkFinalTestInputCorrection(input: {
  effect: TestInputCorrectionEffect;
  generation: GenerationRecords;
  design: Pick<Specs.Snapshot, "version" | "migration">;
  hashes: ReadonlyMap<Protocol.ProjectPath, Protocol.Sha256 | null>;
}): Protocol.Result<Specs.EvidenceCheck> {
  const { effect, generation, design, hashes } = input;
  const { owner, inputFile, inputSha256, testOwner, testFile, testSha256 } = effect.correction;
  if (hashes.get(inputFile) !== inputSha256) {
    return failure("GENERATION_INVALID", "Retained test input is missing or differs from its recorded bytes", { file: inputFile, chunk: owner });
  }
  const targetsOldTest = (entry: Pick<GenerationRecords["deliveries"][number], "active" | "artifactAction" | "version" | "owner" | "ownerFile" | "target">) =>
    entry.active && entry.artifactAction === "delete" && sameVersionRef(entry.version, design.version) &&
    entry.owner === testOwner && entry.ownerFile === effect.file && entry.target === testFile;
  const deliveries = generation.deliveries.filter((entry) => targetsOldTest(entry) && entry.beforeArtifactSha256 === testSha256);
  const [delivery] = deliveries;
  const receipts = generation.receipts.filter((entry) => entry.artifactAction === "delete" && targetsOldTest(entry) &&
    entry.artifactState === "absent" && entry.beforeArtifactSha256 === testSha256 && entry.deliveryId === delivery?.id);
  const [receipt] = receipts;
  if (deliveries.length !== 1 || delivery === undefined || receipts.length !== 1 || receipt === undefined || hashes.get(testFile) !== null) {
    return failure("GENERATION_INVALID", "The corrected outer TEST has no current source-bound delete receipt", { file: testFile, chunk: testOwner });
  }
  const storedDelivery = checkedFinalGenerationRecord(generation, design, "delivery", delivery);
  if (!storedDelivery.ok) return storedDelivery;
  const stored = checkedFinalGenerationRecord(generation, design, "receipt", receipt);
  if (!stored.ok) return stored;
  if (!sameCoverageField(storedDelivery.data.manifest, stored.data.manifest)) {
    return failure("SOURCE_INVALID", "The correction delete receipt differs from its actual delivery sources", { file: testFile, chunk: testOwner });
  }
  return success(finalCheck({ id: receipt.id, kind: "retirement", subjects: [testOwner], targets: [testFile],
    runId: null, status: "valid", recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
}

type FinalArtifactFact = { path: Protocol.ProjectPath; sha256: Protocol.Sha256 | null };

function finalArtifactFingerprint(artifacts: readonly FinalArtifactFact[], corrections: readonly Specs.EvidenceCheck[]): Protocol.Sha256 {
  return corrections.length === 0 ? finalDigest("artifacts", artifacts) :
    finalDigest("artifacts", { artifacts, corrections: uniqueFinalChecks([...corrections]) });
}

async function collectFinalArtifactFacts(input: {
  project: Protocol.ProjectContext;
  design: Pick<Specs.Snapshot, "version" | "migration" | "retiring" | "artifacts"> &
    { chunks: readonly Pick<Specs.NodeFact, "id" | "file">[] };
  selectedRetirements: ReturnType<typeof currentContinuation>["selected"];
  testInputCorrections: readonly TestInputCorrectionEffect[];
  indexedRetirements?: readonly IndexedFinalRetirement[];
  generation: GenerationRecords;
  review: Specs.EvidenceCheck[];
  plan: Acceptance.Plan | null;
  readInheritedRetirements: () => ReturnType<typeof readInheritedRetirements>;
}): Protocol.AsyncResult<{ artifactPaths: Protocol.ProjectPath[]; artifactFingerprint: Protocol.Sha256; checks: Specs.EvidenceCheck[] }> {
  const checks = [...input.review];
  const correctionChecks: Specs.EvidenceCheck[] = [];
  const indexedRetirements = input.indexedRetirements ?? [];
  const artifactPaths = [...new Set([
    ...input.design.artifacts.map((binding) => binding.target),
    ...input.design.retiring.flatMap((slice) => slice.obligations.map((obligation) => obligation.target)),
    ...indexedRetirements.map(({ binding }) => binding.target),
    ...input.selectedRetirements.map((item) => item.source.target),
    ...input.testInputCorrections.flatMap(({ correction }) => [correction.inputFile, correction.testFile]),
  ])].sort(compareStr);
  const artifacts: FinalArtifactFact[] = [];
  const observedArtifacts = new Map(input.plan?.sources.artifacts.map(entry => [entry.path, entry.sha256]) ?? []);
  for (const file of artifactPaths) {
    const observed = observedArtifacts.get(file);
    if (observed !== undefined) { artifacts.push({ path: file, sha256: observed }); continue; }
    const state = await readBytes({ scope: { root: input.project.cwd }, path: file });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") return failure("READ_FAILED", state.data.issue.message, { issues: [state.data.issue] });
    artifacts.push({ path: file, sha256: state.data.state === "absent" ? null : state.data.sha256 });
  }
  const ownerFiles = new Map(input.design.chunks.map(({ id, file }) => [id, file]));
  const artifactHashes = new Map(artifacts.map(({ path, sha256 }) => [path, sha256]));
  if (input.testInputCorrections.length > 0) {
    const liveMembers = new Set(input.design.chunks.map(({ id }) => id));
    const managedPaths = new Set(input.design.artifacts.map(({ target }) => pathIdentity(projectPathToAbsolute(input.project, target))));
    for (const effect of input.testInputCorrections) {
      const { owner, inputFile, testFile } = effect.correction;
      if (effect.ids.some((id) => liveMembers.has(id)) || [inputFile, testFile].some((file) =>
        managedPaths.has(pathIdentity(projectPathToAbsolute(input.project, file))))) {
        return failure("SOURCE_INVALID", "An effective test input correction still has a current affected binding", { file: effect.file, chunk: owner });
      }
      const checked = checkFinalTestInputCorrection({ effect, generation: input.generation, design: input.design, hashes: artifactHashes });
      if (!checked.ok) return checked;
      correctionChecks.push(checked.data);
    }
    checks.push(...correctionChecks);
  }
  for (const binding of input.design.artifacts) {
    const ownerFile = ownerFiles.get(binding.owner);
    const artifactHash = artifactHashes.get(binding.target);
    const receipt = input.generation.receipts.find((entry) => entry.active && entry.artifactAction === "write" &&
      generationOwnsArtifact(entry, binding, ownerFile) && entry.artifactSha256 === artifactHash);
    const reuse = input.generation.reuses.find((entry) => entry.active &&
      generationOwnsArtifact(entry, binding, ownerFile) && entry.artifactSha256 === artifactHash);
    const selected = receipt ?? reuse;
    if (selected === undefined) return failure("GENERATION_INVALID", "artifact has no current source-bound receipt or reuse: " + binding.target, {
      file: binding.target, chunk: binding.owner,
    });
    const stored = checkedFinalGenerationRecord(input.generation, input.design, receipt === undefined ? "reuse" : "receipt", selected);
    if (!stored.ok) return stored;
    checks.push(finalCheck({ id: selected.id, kind: receipt === undefined ? "reuse" : "generation",
      subjects: [binding.owner], targets: [binding.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  const inheritedRetirements = await input.readInheritedRetirements();
  if (!inheritedRetirements.ok) return inheritedRetirements;
  for (const slice of input.design.retiring) for (const obligation of slice.obligations) {
    const binding = slice.artifacts.find((entry) => entry.owner === obligation.owner && entry.target === obligation.target);
    const ownerFile = slice.chunks.find(({ id }) => id === obligation.owner)?.file;
    const inherited = inheritedRetirements.data.find((entry) => entry.sliceId === slice.id &&
      entry.owner === obligation.owner && entry.tdd === (binding?.tdd ?? ownerFile) && entry.target === obligation.target);
    if (inherited !== undefined) {
      // A completed inherited delete keeps its real historical evidence; it
      // does not become a new delivery or an entry in this version's ledger.
      checks.push(finalCheck({ id: inherited.receipt.id, kind: "retirement", subjects: [obligation.owner],
        targets: [obligation.target], runId: null, status: "valid",
        recordFingerprint: inherited.receiptRecord.payloadHash,
        sourceFingerprint: inherited.receiptRecord.manifest.fingerprint }));
      continue;
    }
    const receipt = binding === undefined ? undefined : input.generation.receipts.find((entry) =>
      entry.active && entry.artifactAction === "delete" && generationOwnsArtifact(entry, binding, ownerFile) &&
      (obligation.evidenceId === null || entry.id === obligation.evidenceId));
    if (receipt === undefined || artifactHashes.get(obligation.target) !== null) {
      return failure("GENERATION_INVALID", "retirement has no actual delete receipt: " + obligation.target);
    }
    const stored = checkedFinalGenerationRecord(input.generation, input.design, "receipt", receipt);
    if (!stored.ok) return stored;
    checks.push(finalCheck({ id: receipt.id, kind: "retirement", subjects: [obligation.owner],
      targets: [obligation.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  for (const { sliceId, binding, evidenceId, beforeSha256 } of indexedRetirements) {
    const { target, owner, tdd } = binding;
    const matchesDelete = (entry: GenerationRecords["receipts"][number]): boolean =>
      entry.active && entry.artifactAction === "delete" && entry.id === evidenceId &&
      entry.tdd === tdd && (entry.owner === undefined
        ? entry.ownerFile === undefined : entry.owner === owner && entry.ownerFile === tdd) &&
      entry.target === target && entry.beforeArtifactSha256 === beforeSha256;
    const receipts = input.generation.receipts.filter(matchesDelete);
    const inherited = inheritedRetirements.data.filter((entry) => entry.sliceId === sliceId &&
      entry.owner === owner && entry.tdd === tdd && entry.target === target && matchesDelete(entry.receipt));
    if (receipts.length + inherited.length !== 1 || artifactHashes.get(target) !== null) {
      return failure("GENERATION_INVALID", "retirement has no actual delete receipt: " + target, { file: target, chunk: owner });
    }
    const historical = inherited[0];
    const stored = historical === undefined
      ? checkedFinalGenerationRecord(input.generation, input.design, "receipt", receipts[0]!)
      : success(historical.receiptRecord);
    if (!stored.ok) return stored;
    checks.push(finalCheck({ id: evidenceId, kind: "retirement", subjects: [owner],
      targets: [target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  for (const selected of input.selectedRetirements) {
    // Generation's current reader is the authority for its exact original
    // prepare/receipt transactions and Sources manifest. This owner joins its
    // real returned records; it does not decode a second private payload codec.
    const deliveries = input.generation.deliveries.filter((entry) => entry.active && entry.artifactAction === "delete" &&
      sameVersionRef(entry.version, input.design.version) && entry.tdd === selected.file &&
      entry.target === selected.source.target && hasSelectedRetirementSource(entry, selected.source));
    const delivery = deliveries[0];
    if (deliveries.length !== 1 || delivery === undefined) return failure("GENERATION_INVALID", "selected retirement has no unique original source-bound delivery: " + selected.source.originId, {
      file: selected.source.target, chunk: selected.source.tddRoot,
    });
    const receipts = input.generation.receipts.filter((entry) => entry.active && entry.artifactAction === "delete" &&
      entry.deliveryId === delivery.id && sameVersionRef(entry.version, input.design.version) &&
      entry.tdd === selected.file && entry.target === selected.source.target && hasSelectedRetirementSource(entry, selected.source));
    const receipt = receipts[0];
    if (receipts.length !== 1 || receipt === undefined ||
        artifactHashes.get(selected.source.target) !== null) return failure("GENERATION_INVALID", "selected retirement has no unique active actual absent receipt: " + selected.source.originId, {
      file: selected.source.target, chunk: selected.source.tddRoot,
    });
    const storedDelivery = checkedFinalGenerationRecord(input.generation, input.design, "delivery", delivery);
    if (!storedDelivery.ok) return storedDelivery;
    const stored = checkedFinalGenerationRecord(input.generation, input.design, "receipt", receipt);
    if (!stored.ok) return stored;
    if (canonicalJson(storedDelivery.data.manifest) !== canonicalJson(stored.data.manifest))
      return failure("SOURCE_INVALID", "selected retirement receipt differs from its actual delivery sources");
    checks.push(finalCheck({ id: receipt.id, kind: "retirement", subjects: [selected.source.tddRoot],
      targets: [selected.source.target], runId: null, status: "valid",
      recordFingerprint: stored.data.payloadHash, sourceFingerprint: stored.data.manifest.fingerprint }));
  }
  return success({ artifactPaths, artifactFingerprint: finalArtifactFingerprint(artifacts, correctionChecks), checks });
}

async function readFinalVersionGate(project: Protocol.ProjectContext, version: Protocol.VersionId):
Protocol.AsyncResult<VersionMetaState & { meta: VersionMeta & { lifecycle: Lifecycle } }> {
  const active = await readActiveVersionIdentity({ project });
  if (!active.ok) return active.code === "NO_ACTIVE_VERSION"
    ? failure("PHASE_NOT_OPEN", "final confirmation requires this version to be the unique active version") : active;
  if (active.data.version !== version) return failure("PHASE_NOT_OPEN",
    "final confirmation requires this version to be the unique active version");
  const meta = await readVersionMetaState(project, version);
  if (!meta.ok) return meta;
  if (meta.data.meta.lifecycle === undefined) return failure("MIGRATION_REQUIRED",
    "final confirmation requires a spec-evolution lifecycle");
  if (isMerged(meta.data.meta)) return failure("PHASE_NOT_OPEN", "merged confirmation is immutable");
  if (!["tdd-confirm", "version-confirmed"]
    .includes(meta.data.meta.phase)) return failure("PHASE_NOT_OPEN", "final confirmation requires TDD confirmation");
  return success({ ...meta.data, meta: { ...meta.data.meta, lifecycle: meta.data.meta.lifecycle } });
}

function checkFinalTestOwners(graph: Pick<Graph, "artifacts" | "testCoverage">, plan: Acceptance.Plan): Protocol.Result<null> {
  const artifactByOwner = new Map(graph.artifacts.map(binding => [binding.owner, binding.target]));
  const required = new Map(graph.testCoverage.flatMap(coverage => coverage.requiredRuns.map(run =>
    [run.id, { owner: coverage.test, scenario: run.scenario }] as const)));
  const supplied = new Set<string>();
  for (const run of plan.runs) {
    const expected = required.get(run.id);
    const target = expected === undefined ? undefined : artifactByOwner.get(expected.owner);
    if (expected === undefined || supplied.has(run.id) || run.target !== expected.owner || run.scenario !== expected.scenario ||
        target === undefined || !("targetFile" in run) || run.targetFile !== target || run.testTdd !== undefined) {
      return failure("ACCEPTANCE_PLAN_INVALID", "Configured run does not match its direct TEST owner and bound file", { chunk: run.target });
    }
    supplied.add(run.id);
  }
  if (supplied.size !== required.size) return failure("ACCEPTANCE_PLAN_INVALID", "Configured plan omits a required direct TEST run");
  return success(null);
}

async function collectFinalFacts(input: {
  project: Protocol.ProjectContext; version: string;
  configured: boolean;
  includeBaseline?: true;
  acceptancePurpose?: "version.confirm";
}, observedMeta?: Awaited<ReturnType<typeof readFinalVersionGate>> & { ok: true }): Protocol.AsyncResult<FinalFacts> {
  const meta = observedMeta ?? await readFinalVersionGate(input.project, input.version);
  if (!meta.ok) return meta;
  const snapshot = await readMutationSnapshot({ project: input.project, version: { kind: "version", id: input.version } });
  if (!snapshot.ok) return snapshot;
  const lifecycle = meta.data.meta.lifecycle;
  if (snapshot.data.semantic.profile !== "spec-evolution/1") return failure("MIGRATION_REQUIRED", "final snapshot is not spec-evolution/1");
  const continuity = continuationPhaseGate(snapshot.data.semantic, "final");
  if (!continuity.ok) return continuity;
  const selectedRetirements = currentContinuation(snapshot.data.semantic).selected;
  if(lifecycle.protocol!=="spec-lifecycle/2")return failure("MIGRATION_REQUIRED","final confirmation requires current lifecycle state");
  if(lifecycle.mutationRevision!==snapshot.data.revision)return failure("STALE_INPUT","final lifecycle source changed");
  const history = validateLifecycleAgainstHistory(lifecycle, snapshot.data.history);
  if (!history.ok) return history;
  const creation = await readLayerStateRecord(input.project, input.version, snapshot.data.history);
  if (!creation.ok) return creation;
  const state = creation.data.kind === "current" ? creation.data.capture.state : creation.data.state;
  if (state.base.revision !== lifecycle.baseRevision) return failure("SOURCE_INVALID", "version base differs from its lifecycle metadata");
  for (const layer of ["prd", "fsd", "tdd"] as const) {
    const confirmations = "confirmations" in state ? state.confirmations?.filter(record => record.layer === layer) : undefined;
    if (confirmations !== undefined && confirmations.length > 0 && confirmations.at(-1)!.invalidated) {
      return failure("CONFIRMATION_REQUIRED", "A layer's most recent confirmation was invalidated", { field: layer });
    }
    if (confirmBatches(lifecycle, snapshot.data.history, layer).length > 0) continue;
    const retained = meta.data.meta.projection === "indexed/1" && "pending" in state
      ? retainedLayerFiles(state, snapshot.data.semantic, layer) : [];
    if (retained.length === 0) return failure("CONFIRMATION_REQUIRED", "A layer has no effective confirmed design", { field: layer });
    for (const entry of retained) {
      if (entry.source.selection === undefined) continue;
      const source = await readChangedLayerSource({ project: input.project, version: input.version, source: entry.source,
        observed: snapshot.data, acceptedBatches: snapshot.data.history?.batches ?? [] });
      if (!source.ok) return source;
      if (layerFileDesignFingerprint(source.data, entry.file) !== entry.designFingerprint)
        return failure("SOURCE_INVALID", "Retained source differs from its accepted file design", { file: entry.file });
    }
  }
  let pending: Protocol.Issue[];
  if ("pending" in state) {
    pending = state.pending.filter(issue => issue.code === "IMPACT_PENDING");
  } else {
    const { readPendingLayerImpacts } = await import("../new-model/model-manager.js");
    const historical = await readPendingLayerImpacts({ project: input.project, version: input.version });
    if (!historical.ok) return historical;
    pending = historical.data;
  }
  if (pending.length > 0) return failure("IMPACT_UNRESOLVED", "final confirmation has unresolved layer impacts", { issues: pending });
  const migration = migrationPending(snapshot.data.semantic);
  if (!migration.ok) return migration;
  if (migration.data.sourceIds.length + migration.data.artifacts.length + migration.data.auxiliary.length > 0) {
    return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
  }
  const migrationState = snapshot.data.semantic.migration;
  const baselineVersion = { kind: "baseline" } as const;
  let baseline: Specs.MutationSnapshot | null = null;
  let baselineRevision: Specs.MutationRevision;
  if (snapshot.data.semantic.projection === "indexed/1" && migrationState === undefined && input.includeBaseline !== true) {
    const head = await readMutationSnapshot({ project: input.project, version: baselineVersion, scope: { ids: [], files: [] } });
    if (!head.ok) return head;
    if (head.data.business.continuation !== undefined)
      return failure("SOURCE_INVALID", "baseline contains a working continuation selection", { field: "baseline.semantic.continuation" });
    baselineRevision = head.data.mutationRevision;
  } else {
    const complete = await readMutationSnapshot({ project: input.project, version: baselineVersion });
    if (!complete.ok) return complete;
    baseline = complete.data;
    if (baseline.semantic.continuation !== undefined)
      return failure("SOURCE_INVALID", "baseline contains a working continuation selection", { field: "baseline.semantic.continuation" });
    if (migrationState !== undefined && migrationState.observation.specRevision !== baseline.semantic.revision)
      return failure("MIGRATION_STALE", "migration baseline specification changed");
    baselineRevision = baseline.revision;
  }
  const validation: Specs.ValidationInput = {
    stage: "final", pendingAllowed: false, policy: snapshot.data.policy,
    required: [...new Set([
      ...snapshot.data.semantic.chunks.map((chunk) => chunk.id),
      ...(snapshot.data.semantic.migration?.sourceChunks.map((chunk) => chunk.id) ?? []),
      ...snapshot.data.semantic.retiring.flatMap((slice) => slice.obligations.map((obligation) => obligation.owner)),
      ...selectedRetirements.map((item) => item.source.tddRoot),
    ])].sort(compareStr),
  };
  const historyFingerprint = hashHistory(snapshot.data.history);
  if (!historyFingerprint.ok) return historyFingerprint;
  const indexed = snapshot.data.semantic.projection === "indexed/1"
    ? finalIndexedView(snapshot.data, historyFingerprint.data) : success<IndexedView | null>(null);
  if (!indexed.ok) return indexed;
  // The current lifecycle checks above bind accepted file design to this revision.
  // The final stage still enforces complete graph, retirement, migration and TEST obligations.
  const report = indexed.data === null ? validateSpec({ snapshot: snapshot.data.semantic, validation })
    : validateSpec({ view: indexed.data, validation });
  if (!report.ok) return report;
  if (!report.data.passed) return failure("SPEC_INVALID", "final specification does not pass", { issues: report.data.issues });
  const review = await finalReviewChecks(input.project, input.version, indexed.data ?? snapshot.data.semantic);
  if (!review.ok) return review;
  // Acceptance owns current per-run validity; consume its normal business view.
  let currentAcceptance: Acceptance.CurrentAcceptanceFacts | null = null;
  if (input.configured) {
    const current = await Acceptance.readCurrentAcceptanceFacts({ project: input.project, version: input.version,
      observed: { snapshot: snapshot.data.semantic } }, input.acceptancePurpose);
    if (!current.ok) return current;
    const actual = current.data.snapshot, expected = snapshot.data.semantic;
    if (current.data.version !== input.version || !sameProjectContext(actual.project, expected.project) ||
        !sameVersionRef(actual.version, expected.version) || actual.profile !== expected.profile ||
        actual.revision !== expected.revision) {
      return failure("STALE_INPUT", "final acceptance composition differs from the current specification snapshot");
    }
    currentAcceptance = current.data;
  }
  const generation = currentAcceptance === null
    ? await readGenerationRecords({ project: input.project,
      version: { kind: "version", id: input.version }, mode: "current", observed: { snapshot: snapshot.data.semantic } })
    : success(currentAcceptance.generation);
  if (!generation.ok) return generation;
  if (!generation.data.check.passed) return failure("GENERATION_INVALID", "final generation evidence is invalid", {
    issues: generation.data.check.issues,
  });
  const testInputCorrections = finalTestInputCorrections(meta.data.meta, snapshot.data.history);
  if (!testInputCorrections.ok) return testInputCorrections;
  const artifactFacts = await collectFinalArtifactFacts({ project: input.project, design: snapshot.data.semantic,
    selectedRetirements, testInputCorrections: testInputCorrections.data, generation: generation.data,
    review: review.data, plan: currentAcceptance?.currentPlan ?? null,
    readInheritedRetirements: () => readInheritedRetirements({ project: input.project, snapshot: snapshot.data.semantic }) });
  if (!artifactFacts.ok) return artifactFacts;
  const { artifactPaths, artifactFingerprint, checks } = artifactFacts.data;
  const records = currentAcceptance === null
    ? await Acceptance.readAcceptanceRecords({ project: input.project, version: input.version })
    : success(currentAcceptance.records);
  if (!records.ok) return records;
  let plan: Acceptance.Plan | null = null;
  if (input.configured) {
    const configuration = currentAcceptance === null
      ? await Acceptance.readAcceptanceConfiguration({ project: input.project })
      : success(currentAcceptance.configuration);
    if (!configuration.ok) return configuration;
    if (configuration.data.plan === null || !configuration.data.check.passed ||
        currentAcceptance !== null && currentAcceptance.currentPlan === null) {
      return failure("ACCEPTANCE_PLAN_REQUIRED", "a current complete acceptance configuration is required", {
        issues: configuration.data.check.issues,
      });
    }
    let planned: Protocol.Result<Acceptance.Plan>;
    if (currentAcceptance === null) {
      const sources = await Acceptance.readAcceptanceSources({ project: input.project, version: input.version,
        configuredRuns: configuration.data.plan.runs });
      if (!sources.ok) return sources;
      planned = Acceptance.planAcceptance({ version: input.version, snapshot: snapshot.data.semantic,
        affected: [], generation: generation.data, existing: records.data.evidence,
        configuredRuns: configuration.data.plan.runs, sources: sources.data });
    } else {
      // The owner has freshly rebuilt and closed all sources for this plan.
      // configured:false deliberately leaves the existing final facts plan null.
      planned = success(currentAcceptance.currentPlan!);
    }
    if (!planned.ok) return planned;
    if (planned.data.runs.length === 0 || planned.data.issues.some((entry) => entry.severity === "block") ||
        planned.data.fingerprint !== configuration.data.plan.fingerprint) return failure("ACCEPTANCE_PLAN_INVALID",
      "acceptance plan is empty, blocked, or stale", { issues: planned.data.issues });
    plan = planned.data;
    if (snapshot.data.semantic.graphSchema === "ait-specgraph/2") {
      const owners = checkFinalTestOwners(snapshot.data.semantic, plan);
      if (!owners.ok) return owners;
    }
  }
  const latest = new Map<string, Acceptance.Evidence>();
  for (const record of records.data.evidence) {
    // Acceptance returns ordinary records in recordedAt/ID order. A later
    // failed result for the same run must replace its previous success.
    latest.set(record.runId, record);
  }
  const requiredRuns = new Set(snapshot.data.semantic.testCoverage.flatMap((entry) => entry.requiredRuns.map((run) => run.id)));
  const evidence = [...latest.values()].filter((entry) => requiredRuns.has(entry.runId)).sort((a, b) => compareStr(a.runId, b.runId));
  const passed = requiredRuns.size > 0 && evidence.length === requiredRuns.size && records.data.check.passed &&
    evidence.every((entry) => entry.status === "passed" && entry.exitCode === 0 && entry.signal === null &&
      entry.startedAt !== null && entry.finishedAt !== null);
  const outcome: Acceptance.Outcome = {
    ran: false,
    passed, exitCode: passed ? 0 : evidence.find((entry) => entry.exitCode !== 0)?.exitCode ?? null,
    evidence, changedFiles: [], issues: records.data.check.issues,
  };
  const sourceFields = {
    baselineRevision, policyFingerprint: snapshot.data.policy.fingerprint,
    generationFingerprint: finalDigest("generation", uniqueFinalChecks(checks.filter((entry) => entry.kind !== "review"))),
    reviewFingerprint: finalDigest("review", checks.filter((entry) => entry.kind === "review")),
    acceptancePlanFingerprint: plan?.fingerprint ?? records.data.check.fingerprint,
    acceptanceRecordsFingerprint: finalAcceptanceRecordsFingerprint(evidence, records.data),
    artifactFingerprint,
  };
  const fingerprint = finalDigest("material", {
    version: input.version, instanceId: state.instanceId,
    semantic: substantiveSnapshot(snapshot.data.semantic),
    history: indexed.data === null ? snapshot.data.history : historyFingerprint.data,
    ...sourceFields,
  });
  return success({ meta: meta.data, instanceId: state.instanceId, snapshot: snapshot.data, baseline,
    validation, acceptanceRecords: records.data, plan, outcome,
    source: { ...sourceFields, materialFingerprint: fingerprint,
      mutationRevision: snapshot.data.revision, historyFingerprint: historyFingerprint.data },
    artifactPaths, checks, acceptanceFacts: currentAcceptance, validationReport: report.data });
}

function confirmFinalEvidence(facts: FinalFacts | IndexedFinalFacts): Protocol.Result<{
  evidence: Specs.VerifiedEvidenceSnapshot; confirmation: Specs.Confirmation;
}> {
  if (facts.plan === null || !facts.outcome.passed || facts.outcome.evidence.length === 0) {
    return failure("ACCEPTANCE_FAILED", "every required run needs a current successful actual attempt", {
      issues: facts.outcome.issues,
    });
  }
  const verified = Acceptance.verifyAcceptance({ plan: facts.plan, evidence: facts.acceptanceRecords.evidence,
    currentFingerprint: facts.plan.fingerprint });
  if (!verified.ok) return verified;
  if (!verified.data.passed) return failure("ACCEPTANCE_FAILED", "final acceptance verification failed", { issues: verified.data.issues });
  const checks = [...facts.checks];
  for (const item of facts.outcome.evidence) {
    const stored = checkedFinalAcceptanceRecord(facts.acceptanceRecords, facts.meta.meta.version, item);
    if (!stored.ok) return stored;
    if (!facts.acceptanceRecords.ledger.activeIds.includes(stored.data.reference?.id ?? item.id) &&
        !qualifiedFinalAcceptance(facts, facts.acceptanceRecords, item, stored.data))
      return failure("SOURCE_INVALID", "acceptance evidence has no current source-bound qualification in its real ledger");
    checks.push(finalCheck({ id: item.id, kind: "acceptance", subjects: [item.target], targets: [],
      runId: item.runId, status: "valid", recordFingerprint: finalAcceptanceRecordFingerprint(stored.data),
      sourceFingerprint: item.sourceFingerprint }));
  }
  const semanticRevision = "view" in facts ? facts.view.revision : facts.snapshot.semantic.revision;
  const storageFingerprint = "view" in facts ? facts.view.storageFingerprint : facts.snapshot.storage.fingerprint;
  const policyFingerprint = "view" in facts ? facts.view.policy.fingerprint : facts.snapshot.policy.fingerprint;
  const evidenceInput: Omit<Specs.VerifiedEvidenceSnapshot, "fingerprint"> = {
    protocol: "spec-evidence/1", semanticRevision, policyFingerprint, checks: uniqueFinalChecks(checks),
  };
  const evidenceHash = hashEvidence(evidenceInput);
  if (!evidenceHash.ok) return evidenceHash;
  const confirmation: Specs.Confirmation = {
    semanticRevision, storageFingerprint, policyFingerprint, historyFingerprint: facts.source.historyFingerprint,
    evidenceFingerprint: evidenceHash.data, reportFingerprint: facts.validationReport.fingerprint,
  };
  return success({ evidence: { ...evidenceInput, fingerprint: evidenceHash.data }, confirmation });
}

function evaluationFromFacts(facts: FinalFacts): Protocol.Result<Omit<FinalVersionEvaluation, "baseline">> {
  const checked = confirmFinalEvidence(facts);
  if (!checked.ok) return checked;
  return success({ snapshot: facts.snapshot, validation: facts.validation, ...checked.data,
    acceptance: facts.outcome, fingerprint: facts.source.materialFingerprint, artifactPaths: facts.artifactPaths });
}

export async function evaluateFinalVersion(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId;
}): Protocol.AsyncResult<FinalVersionEvaluation> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "evaluateFinalVersion input is invalid");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const facts = await collectFinalFacts({ project: project.data, version: version.data, configured: true, includeBaseline: true });
    if (!facts.ok) return facts;
    const baseline = facts.data.baseline;
    if (baseline === null) return failure("INTERNAL_ERROR", "Explicit final evaluation requires the complete baseline view");
    const evaluation = evaluationFromFacts(facts.data);
    return evaluation.ok ? success({ ...evaluation.data, baseline }) : evaluation;
  } catch (error) { return caughtFailure(error, "evaluateFinalVersion failed"); }
}

function acceptancePayload(record: Registry.Record<Protocol.VersionId>): Record<string, unknown> {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(record.payload)) as Record<string, unknown>;
}

function hasHistoricalAcceptanceCarrier(payload: Record<string, unknown>, evidence: Acceptance.Evidence): boolean {
  const stored = payload.evidence;
  return evidence.logRef !== null || Object.hasOwn(payload, "logSha256") ||
    stored !== null && typeof stored === "object" && Object.hasOwn(stored, "attempt");
}

interface FinalRoundExecution {
  item: Acceptance.Evidence;
  record: Registry.Record<Protocol.VersionId>;
  payload: Record<string, unknown>;
}

function hasGraphRunnerSource(manifest: Registry.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "policy" && source.id === GRAPH_RUNNER_SOURCE &&
    source.state === "loaded" && source.sha256 === sha256Hex("ait-test-runner/1"));
}

function finalRunSource(record: Registry.Record<Protocol.VersionId>, kind: Registry.SourceEntry["kind"], id: string):
Protocol.Sha256 | null {
  const source = record.manifest.sources.find(entry => entry.kind === kind && entry.id === id &&
    entry.view === "current" && entry.projection === "record" && entry.state === "loaded" &&
    entry.version?.kind === "version" && entry.version.id === record.version);
  return source?.sha256 ?? null;
}

/** Match the compact binding and direct prerequisite references to the actual selected results. */
function checkFinalDirectRound(plan: Acceptance.Plan, ledger: Registry.LedgerSnapshot<Protocol.VersionId>,
  round: RoundIdentity,
  executions: ReadonlyMap<string, FinalRoundExecution>): Protocol.Result<null> {
  const bindingRecord = ledger.records.find(record => record.id === round.roundId);
  if (bindingRecord === undefined || !ledger.activeIds.includes(bindingRecord.id) || bindingRecord.version !== plan.version ||
      bindingRecord.kind !== "acceptance" || bindingRecord.schema !== "acceptance/1")
    return failure("SOURCE_INVALID", "Final TEST round has no active shared binding");
  const manifest = checkedGenerationManifest(bindingRecord);
  if (!manifest.ok) return manifest;
  const parsed = finalRoundBindingSchema.safeParse(acceptancePayload(bindingRecord));
  const binding = parsed.success ? parsed.data : null;
  const boundRound = Acceptance.roundIdentityForRecord(bindingRecord);
  if (!boundRound.ok) return boundRound;
  const artifacts = [...plan.sources.artifacts].sort((a, b) => a.path.localeCompare(b.path));
  if (binding === null || binding.roundId !== round.roundId || binding.codeFingerprint !== round.codeFingerprint ||
      canonicalJson(boundRound.data) !== canonicalJson(round) || binding.planId !== "ap-" + binding.planFingerprint ||
      round.codeFingerprint !== sha256Hex(canonicalJson(artifacts)) || canonicalJson(binding.artifacts) !== canonicalJson(artifacts) ||
      bindingRecord.manifest.policyVersion !== "spec-evolution/1" || bindingRecord.manifest.sources.length !== 2 ||
      finalRunSource(bindingRecord, "configuration", "acceptance-round-binding") !== bindingRecord.payloadHash ||
      binding.planId === plan.id && (binding.sourceRevision !== plan.sourceRevision ||
        binding.configurationFingerprint !== plan.sources.configurationFingerprint))
    return failure("SOURCE_INVALID", "Final TEST round binding differs from the confirmed plan or artifacts");

  const prerequisites = new Map(plan.after.map(entry => [entry.run, entry.prerequisites]));
  const runs = new Map(plan.runs.map(run => [run.id, run]));
  const fingerprints = new Map(plan.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
  for (const { item, record, payload } of executions.values()) {
    const direct = finalDirectSourcesSchema.safeParse({ roundBinding: payload.roundBinding, prerequisites: payload.prerequisites });
    const run = runs.get(item.runId);
    const required = prerequisites.get(item.runId);
    const configuration = finalRunSource(record, "configuration", "acceptance-configuration");
    if (!direct.success || run === undefined || required === undefined || item.target !== run.target ||
        item.sourceFingerprint !== fingerprints.get(item.runId) || item.startedAt === null ||
        record.recordedAt !== item.finishedAt || Registry.compareEvidenceTime(bindingRecord.recordedAt, item.startedAt) > 0 ||
        canonicalJson(payload.command) !== canonicalJson(run.command) ||
        typeof payload.materialFingerprint !== "string" || !SHA256_PATTERN.test(payload.materialFingerprint) ||
        finalRunSource(record, "command", "acceptance-run:" + item.runId) !== item.sourceFingerprint ||
        finalRunSource(record, "command", "acceptance-command:" + item.runId) !== sha256Hex(canonicalJson(run.command)) ||
        finalRunSource(record, "command", "acceptance-material:" + item.runId) !== payload.materialFingerprint ||
        configuration === null || item.planId === plan.id && configuration !== plan.sources.configurationFingerprint ||
        item.planId === binding.planId && configuration !== binding.configurationFingerprint ||
        direct.data.roundBinding.recordId !== bindingRecord.id || direct.data.roundBinding.payloadHash !== bindingRecord.payloadHash ||
        canonicalJson(direct.data.prerequisites.map(entry => entry.runId).sort(compareStr)) !== canonicalJson([...required].sort(compareStr)))
      return failure("SOURCE_INVALID", "Final TEST result differs from its plan or direct sources", { chunk: item.target });
    for (const reference of direct.data.prerequisites) {
      const prior = executions.get(reference.runId);
      if (prior === undefined || prior.record.id !== reference.recordId || prior.record.payloadHash !== reference.payloadHash ||
          prior.item.status !== "passed" || prior.item.finishedAt === null ||
          Registry.compareEvidenceTime(prior.item.finishedAt, item.startedAt) > 0)
        return failure("SOURCE_INVALID", "Final TEST prerequisite differs from its actual passing result", { chunk: item.target });
    }
  }
  return success(null);
}

function withInvocationAcceptance(facts: PreparedFinalFacts, outcome: Acceptance.Outcome,
  ledger: Registry.LedgerSnapshot<Protocol.VersionId>): Protocol.Result<PreparedFinalFacts> {
  const parsed = finalOutcomeSchema.safeParse(outcome);
  const plan = facts.plan;
  if (!parsed.success || plan === null || plan.runs.length === 0 || !outcome.passed ||
      outcome.exitCode !== (outcome.ran ? 0 : null) ||
      outcome.issues.some(issue => issue.severity === "block") || outcome.evidence.length !== plan.runs.length ||
      new Set(outcome.evidence.map(item => item.id)).size !== outcome.evidence.length ||
      new Set(outcome.evidence.map(item => item.runId)).size !== outcome.evidence.length) {
    return failure("ACCEPTANCE_FAILED", "This confirmation requires one actual successful execution from the current round for every planned run", { issues: outcome.issues });
  }
  const runs = new Map(plan.runs.map(run => [run.id, run]));
  const fingerprints = new Map(plan.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
  const previouslyRecorded = new Map(facts.acceptanceRecords.ledger.records.map(record => [record.id, record]));
  const directSources = "view" in facts
    ? new Map(facts.acceptanceFacts.runSources.map(source => [source.runId, source])) : null;
  let observedRound: RoundIdentity | null = null;
  let ran = false;
  const active = new Set(ledger.activeIds);
  const executions = new Map<string, FinalRoundExecution>();
  const records: Acceptance.Records = { ledger, evidence: outcome.evidence, check: facts.acceptanceRecords.check };
  for (const item of outcome.evidence) {
    const run = runs.get(item.runId);
    const previous = previouslyRecorded.get(item.id);
    if (run === undefined || item.target !== run.target || previous === undefined && item.planId !== plan.id ||
        item.sourceFingerprint !== fingerprints.get(item.runId) || item.status !== "passed" ||
        item.startedAt === null || item.finishedAt === null || Registry.compareEvidenceTime(item.startedAt, item.finishedAt) > 0 ||
        item.exitCode !== 0 || item.signal !== null || item.reason !== null || item.logRef !== null || !active.has(item.id)) {
      return failure("ACCEPTANCE_FAILED", "A required TEST has no current successful execution in this confirmation", { chunk: item.target });
    }
    const stored = checkedFinalAcceptanceRecord(records, facts.meta.meta.version, item);
    if (!stored.ok) return stored;
    const result = stored.data.original;
    const payload = acceptancePayload(result);
    const round = Acceptance.roundIdentityForRecord(result, payload);
    if (!round.ok) return round;
    if (round.data?.purpose !== "version.confirm" || observedRound !== null && canonicalJson(round.data) !== canonicalJson(observedRound) ||
        previous !== undefined && !sameFinalStoredRecord(previous, result)) {
      return failure("ACCEPTANCE_FAILED", "A required TEST did not pass in this version confirmation round", { chunk: item.target });
    }
    observedRound = round.data;
    if (previous === undefined) ran = true;
    const expected = directSources?.get(item.runId);
    const roundSourceId = "acceptance-round:version.confirm:" + observedRound.roundId;
    const isRunConfiguration = (source: Registry.SourceEntry): boolean =>
      source.kind === "configuration" && source.id === "acceptance-configuration";
    if (stored.data.reference !== null || directSources !== null && (expected === undefined ||
        payload.materialFingerprint !== expected.materialFingerprint || result.manifest.policyVersion !== expected.manifest.policyVersion ||
        canonicalJson(result.manifest.sources.filter(source => !isRunConfiguration(source) &&
          !(source.kind === "command" && source.id === roundSourceId))) !==
        canonicalJson(expected.manifest.sources.filter(source => !isRunConfiguration(source)))))
      return failure("SOURCE_INVALID", "This TEST result differs from its saved execution and plan sources", { chunk: item.target });
    executions.set(item.runId, { item, record: result, payload });
  }
  if (observedRound === null || ran !== outcome.ran)
    return failure("SOURCE_INVALID", "Acceptance execution summary differs from the recorded results");
  const direct = checkFinalDirectRound(plan, ledger, observedRound, executions);
  if (!direct.ok) return direct;
  if (facts.source.acceptancePlan !== undefined && "view" in facts) {
    const prepared = verifyAcceptancePreparations(plan, ledger, outcome.evidence, facts.acceptanceFacts.preparations);
    if (!prepared.ok) return prepared;
  }
  const latest = finalAcceptanceIsLatest(ledger, observedRound, outcome.evidence);
  if (!latest.ok) return latest;
  if (!latest.data) return failure("ACCEPTANCE_FAILED", "A newer TEST result supersedes this confirmation outcome");
  const source = invocationFinalSource(facts, facts.source.baselineRevision, finalAcceptanceRecordsFingerprint(outcome.evidence, records));
  return success({ ...facts, acceptanceRecords: records, outcome, source });
}

function invocationFinalSource(facts: PreparedFinalFacts, baselineRevision: Specs.MutationRevision,
  acceptanceRecordsFingerprint: Protocol.Sha256): FinalConfirmationSource {
  const { materialFingerprint: _material, mutationRevision, historyFingerprint, ...previous } = facts.source;
  const sourceFields = { ...previous, baselineRevision, acceptanceRecordsFingerprint };
  const semantic = "view" in facts ? { projection: facts.view.projection, revision: facts.view.revision }
    : substantiveSnapshot(facts.snapshot.semantic);
  const history = "view" in facts || facts.snapshot.semantic.projection === "indexed/1"
    ? historyFingerprint : facts.snapshot.history;
  const materialFingerprint = finalDigest("material", { version: facts.meta.meta.version,
    instanceId: facts.instanceId, semantic, history, ...sourceFields });
  return { ...sourceFields, mutationRevision, historyFingerprint, materialFingerprint };
}

function finalAcceptanceIsLatest(ledger: Registry.LedgerSnapshot<Protocol.VersionId>, round: RoundIdentity | null,
  evidence: readonly Acceptance.Evidence[]): Protocol.Result<boolean> {
  const identity = round === null ? null : canonicalJson(round);
  const latest = new Map<string, string>();
  let latestRound: string | undefined;
  const ordered = [...ledger.records].sort((a, b) =>
    Registry.compareEvidenceTime(a.recordedAt, b.recordedAt) || compareStr(a.id, b.id));
  for (const record of ordered) {
    const payload = acceptancePayload(record);
    if (payload.schema !== "ait-acceptance-result/1") continue;
    const row = finalStoredAcceptanceEvidenceSchema.safeParse(payload.evidence);
    if (!row.success) return failure("SOURCE_INVALID", "An acceptance result has invalid run identity");
    const sourceRound = Acceptance.roundIdentityForRecord(record, payload);
    if (!sourceRound.ok) return sourceRound;
    if (identity === null) latest.set(row.data.runId, record.id);
    if (sourceRound.data?.purpose !== "version.confirm") continue;
    latestRound = canonicalJson(sourceRound.data);
    if (latestRound === identity) latest.set(row.data.runId, record.id);
  }
  return success((identity === null || latestRound === identity) && evidence.every(item => latest.get(item.runId) === item.id));
}

export async function readFinalConfirmation(input:{project:Protocol.ProjectContext;version:Protocol.VersionId}):Protocol.AsyncResult<FinalConfirmationRecord|null>{
  try{if(!exactJson(input,["project","version"]))return failure("USAGE_ERROR","readFinalConfirmation requires project and version");
    const project=validateProjectContext(input.project);if(!project.ok)return project;const version=validateVersionId(input.version);if(!version.ok)return version;
    const saved=await readFinalRecord(project.data,version.data);if(!saved.ok)return saved;if(saved.data.record===null)return success(null);
    const record=saved.data.record;
    const metadata=await readVersionMetaState(project.data,version.data);if(!metadata.ok)return metadata;
    if(metadata.data.meta.phase!=="version-confirmed")return success(null);
    const round=await readLayerRoundFacts(project.data,version.data);if(!round.ok)return round;
    if(record.schema!==FINAL_SCHEMA||record.request.instanceId!==round.data.instanceId||
        metadata.data.meta.lifecycle?.mutationRevision!==record.request.source.mutationRevision||
        metadata.data.meta.code_result!==record.result.binding.hostCommit||metadata.data.meta.revert_anchor?.docs_ref!==version.data||
        metadata.data.meta.revert_anchor?.code_result!==record.result.binding.hostCommit)
      return failure("CONFIRMATION_STALE","confirmation does not belong to the current version state");
    const configuration = await readConfiguration({ project: project.data, profile: "spec-evolution/1" });
    if (!configuration.ok) return configuration;
    if (configuration.data.fingerprint !== record.request.source.policyFingerprint) {
      return failure("CONFIRMATION_STALE", "The configuration for the confirmed version changed");
    }
    const stored = await Registry.readAcceptanceRound({ project: project.data, version: version.data, purpose: "version.confirm" });
    if (!stored.ok) return stored;
    const ledger = stored.data;
    const acceptance = record.result.acceptance;
    const records: Acceptance.Records = { ledger, evidence: acceptance.evidence,
      check: { passed: true, issues: [], fingerprint: record.request.source.acceptancePlanFingerprint } };
    if (!acceptance.passed || acceptance.exitCode !== (acceptance.ran ? 0 : null) || acceptance.evidence.length === 0 ||
        acceptance.issues.some(issue => issue.severity === "block") ||
        new Set(acceptance.evidence.map(item => item.id)).size !== acceptance.evidence.length ||
        new Set(acceptance.evidence.map(item => item.runId)).size !== acceptance.evidence.length) {
      return failure("CONFIRMATION_STALE", "The saved confirmation does not contain one execution per required TEST");
    }
    const active = new Set(ledger.activeIds);
    let confirmedRound: RoundIdentity | null | undefined;
    let compact = false;
    const executions = new Map<string, FinalRoundExecution>();
    for (const item of acceptance.evidence) {
      if (item.status !== "passed" || item.startedAt === null || item.finishedAt === null || Registry.compareEvidenceTime(item.startedAt, item.finishedAt) > 0 ||
          item.exitCode !== 0 || item.signal !== null || item.reason !== null || !active.has(item.id)) {
        return failure("CONFIRMATION_STALE", "A confirmed TEST no longer has its current successful execution result");
      }
      const bound = checkedFinalAcceptanceRecord(records, version.data, item);
      if (!bound.ok) return bound;
      if (bound.data.reference !== null) return failure("CONFIRMATION_STALE", "A confirmed TEST has a historical reference");
      const payload = acceptancePayload(bound.data.original);
      const sourceRound = Acceptance.roundIdentityForRecord(bound.data.original, payload);
      if (!sourceRound.ok) return sourceRound;
      if (sourceRound.data === null
        ? metadata.data.meta.projection === "indexed/1" || !hasHistoricalAcceptanceCarrier(payload, item)
        : sourceRound.data.purpose !== "version.confirm" || item.logRef !== null)
        return failure("CONFIRMATION_STALE", "A confirmed TEST does not belong to the confirmation round");
      if (confirmedRound !== undefined && canonicalJson(confirmedRound) !== canonicalJson(sourceRound.data))
        return failure("CONFIRMATION_STALE", "The saved TEST results span different confirmation rounds");
      confirmedRound = sourceRound.data;
      compact ||= Object.hasOwn(payload, "roundBinding") || Object.hasOwn(payload, "prerequisites");
      executions.set(item.runId, { item, record: bound.data.original, payload });
    }
    if (finalAcceptanceRecordsFingerprint(acceptance.evidence, records) !== record.request.source.acceptanceRecordsFingerprint)
      return failure("CONFIRMATION_STALE", "Confirmed TEST records changed");
    const latest = finalAcceptanceIsLatest(ledger, confirmedRound ?? null, acceptance.evidence);
    if (!latest.ok) return latest;
    if (!latest.data) return failure("CONFIRMATION_STALE", "A recorded TEST result changed after confirmation");
    let plan: Acceptance.Plan | null = null;
    const graphPlan = record.request.source.acceptancePlan;
    if (graphPlan !== undefined) {
      if (!compact || configuration.data.testRunner === undefined || confirmedRound == null ||
          [...executions.values()].some(({ record }) => !hasGraphRunnerSource(record.manifest)))
        return failure("CONFIRMATION_STALE", "The confirmed graph plan no longer has its execution binding");
      const verified = Acceptance.verifyAcceptance({ plan: graphPlan, evidence: acceptance.evidence,
        currentFingerprint: record.request.source.acceptancePlanFingerprint });
      if (!verified.ok) return verified;
      if (!verified.data.passed) return failure("CONFIRMATION_STALE", "The confirmed graph plan has an incomplete TEST round", {
        issues: verified.data.issues,
      });
      const direct = checkFinalDirectRound(graphPlan, ledger, confirmedRound, executions);
      if (!direct.ok) return direct;
      const prepared = verifyAcceptancePreparations(graphPlan, ledger, acceptance.evidence);
      if (!prepared.ok) return prepared;
      plan = graphPlan;
    } else if (compact) {
      if ([...executions.values()].some(({ record }) => hasGraphRunnerSource(record.manifest)))
        return failure("CONFIRMATION_STALE", "The confirmed graph plan is missing from its version record");
      const registered = await readStoredPlan(project.data, version.data);
      if (!registered.ok) return registered;
      plan = registered.data.value?.plan ?? null;
      if (plan === null || confirmedRound == null || plan.fingerprint !== record.request.source.acceptancePlanFingerprint ||
          plan.sources.configurationFingerprint !== configuration.data.fingerprint || plan.runs.length !== executions.size ||
          plan.issues.some(issue => issue.severity === "block"))
        return failure("CONFIRMATION_STALE", "The registered plan for the confirmed TEST round changed");
      // Direct TEST registration binds the current graph revision. Legacy registration can
      // retain an earlier revision with the same plan fingerprint after a TDD reopen.
      // The saved confirmation carries the semantic revision used for this execution.
      const directPlan = plan.targets.some(({ requiredRuns }) => requiredRuns.some(({ testTdd }) => testTdd === undefined));
      const executedPlan = directPlan ? plan : { ...plan, sourceRevision: record.confirmation.semanticRevision };
      const direct = checkFinalDirectRound(executedPlan, ledger, confirmedRound, executions);
      if (!direct.ok) return direct;
    }
    const artifacts: { path: Protocol.ProjectPath; sha256: string | null }[] = [];
    for (const file of record.request.artifactPaths) {
      const raw = await readBytes({ scope: { root: project.data.cwd }, path: file });
      if (!raw.ok) return raw;
      if (raw.data.state === "unreadable") return failure("READ_FAILED", raw.data.issue.message, { file, issues: [raw.data.issue] });
      artifacts.push({ path: file, sha256: raw.data.state === "absent" ? null : raw.data.sha256 });
    }
    const artifactHashes = new Map(artifacts.map(({ path, sha256 }) => [path, sha256]));
    if (plan?.sources.artifacts.some(({ path, sha256 }) => artifactHashes.get(path) !== sha256))
      return failure("CONFIRMATION_STALE", "Confirmed artifact bytes changed");
    const expectedArtifacts = record.request.source.artifactFingerprint;
    if (finalArtifactFingerprint(artifacts, []) === expectedArtifacts) return success(record);
    if (metadata.data.meta.projection === "indexed/1") {
      const history = await readLayerCurrentHistory(project.data, version.data);
      if (!history.ok) return history;
      const corrections = finalTestInputCorrections(metadata.data.meta, history.data);
      if (!corrections.ok) return corrections;
      if (corrections.data.length > 0) {
        const view = await readMutationSnapshot({ project: project.data, version: { kind: "version", id: version.data },
          scope: { files: [], ids: [] } });
        if (!view.ok) return view;
        if (view.data.mutationRevision !== record.request.source.mutationRevision ||
            view.data.historyFingerprint !== record.request.source.historyFingerprint) {
          return failure("CONFIRMATION_STALE", "Confirmed test input correction history changed");
        }
        const generation = await readIndexedAcceptanceGeneration(view.data);
        if (!generation.ok) return generation;
        const checks: Specs.EvidenceCheck[] = [];
        for (const effect of corrections.data) {
          const checked = checkFinalTestInputCorrection({ effect, generation: generation.data,
            design: { version: view.data.version }, hashes: artifactHashes });
          if (!checked.ok) return checked.code === "GENERATION_INVALID"
            ? failure("CONFIRMATION_STALE", checked.error, { ...(checked.details === undefined ? {} : { issues: checked.details.issues }) })
            : checked;
          checks.push(checked.data);
        }
        if (finalArtifactFingerprint(artifacts, checks) === expectedArtifacts) return success(record);
      }
    }
    return failure("CONFIRMATION_STALE", "Confirmed artifact bytes or test input correction evidence changed");
  }catch(error){return caughtFailure(error,"readFinalConfirmation failed");}
}
async function readHistoricalFinalEvidence(project: Protocol.ProjectContext, version: Protocol.VersionId, requireCommitted: boolean):
Protocol.AsyncResult<{ record: FinalConfirmationRecord; docsCommit: string | null }> {
  const metadata = await readVersionMetaState(project, version);
  if (!metadata.ok) return metadata;
  const { meta } = metadata.data;
  if (!isMerged(meta)) return failure("PHASE_NOT_OPEN", "historical evidence requires a merged version");
  const saved = await readFinalRecord(project, version);
  if (!saved.ok) return saved;
  const { record } = saved.data;
  const file = finalPath(version);
  if (record === null) return failure("SOURCE_MISSING", "historical confirmation record is missing", { file });
  const { hostCommit, docsAnchor } = record.result.binding;
  if (meta.code_result !== hostCommit || meta.revert_anchor?.docs_ref !== docsAnchor) {
    return failure("SOURCE_INVALID", "historical confirmation binding differs from metadata", { file });
  }
  if (record.schema !== FINAL_SCHEMA && !requireCommitted) return success({ record, docsCommit: null });
  if (meta.revert_anchor?.code_result !== hostCommit || (hostCommit !== null && !GIT_COMMIT_PATTERN.test(hostCommit))) {
    return failure("SOURCE_INVALID", "historical confirmation has an invalid or inconsistent host commit", { file });
  }
  const cwd = path.dirname(project.docsRoot);
  if (!requireCommitted) {
    // A copied history can be queried without its own document Git repository.
    try {
      await fs.promises.lstat(path.join(cwd, ".git"));
    } catch (error) {
      if (isEnoent(error)) return success({ record, docsCommit: null });
      return failure("READ_FAILED", "Cannot inspect the historical document repository: " + errorMessage(error), {
        file: "project-docs/.git",
      });
    }
  }
  let docsCommit: string | null;
  if (record.schema !== FINAL_SCHEMA && docsAnchor !== null && GIT_COMMIT_PATTERN.test(docsAnchor)) {
    const bound = committedVersionMetadata(cwd, docsAnchor, version);
    if (!bound.ok) return bound;
    if (canonicalJson(bound.data.meta) !== canonicalJson(meta)) {
      return failure("SOURCE_INVALID", "historical metadata differs from its saved document commit", { file: metadata.data.path });
    }
    docsCommit = docsAnchor;
  } else {
    const binding = await historicalVersionBinding(project, meta);
    if (!binding.ok) return binding;
    docsCommit = binding.data.docsCommit;
  }
  if (docsCommit === null || !GIT_COMMIT_PATTERN.test(docsCommit)) {
    return failure("SOURCE_INVALID", "historical confirmation has no exact document commit", { file });
  }
  const committed = committedFinalRecord(cwd, docsCommit, version);
  if (!committed.ok) return committed;
  if (committed.data === null) return failure("SOURCE_MISSING", "historical confirmation is missing from its document commit", { file });
  if (canonicalJson(committed.data) !== canonicalJson(record)) {
    return failure("SOURCE_INVALID", "historical confirmation differs from its saved document commit", { file });
  }
  return success({ record: committed.data, docsCommit });
}

/** Read the merged version's authenticated generation scope without loading specification bodies. */
export async function readMergedGenerationEvidence(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<{ hostCommit: string | null; docsCommit: string | null; artifactPaths: readonly Protocol.ProjectPath[] }> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "merged generation evidence requires project and version");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const final = await readHistoricalFinalEvidence(project.data, version.data, true);
    if (!final.ok) return final;
    const { record, docsCommit } = final.data;
    return success({ hostCommit: record.result.binding.hostCommit, docsCommit, artifactPaths: record.request.artifactPaths });
  } catch (error) { return caughtFailure(error, "readMergedGenerationEvidence failed"); }
}

export async function readFinalAcceptanceSources(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }):
Protocol.AsyncResult<FinalAcceptanceSources> {
  try {
    if (!exactJson(input, ["project", "version"])) return failure("USAGE_ERROR", "historical acceptance requires project and version");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const final = await readHistoricalFinalEvidence(project.data, version.data, false);
    if (!final.ok) return final;
    const { record } = final.data;
    const snapshot = await readMutationSnapshot({ project: project.data, version: { kind: "version", id: version.data } });
    if (!snapshot.ok) return snapshot;
    const design = snapshot.data.semantic;
    if (design.revision !== record.confirmation.semanticRevision)
      return failure("SOURCE_INVALID", "historical specification differs from its normal confirmation");
    const { acceptancePlan } = record.request.source;
    const { acceptance } = record.result;
    if (acceptancePlan !== undefined) {
      if (design.graphSchema !== "ait-specgraph/2")
        return failure("SOURCE_INVALID", "historical graph plan belongs to a different specification format");
      const owners = checkFinalTestOwners(design, acceptancePlan);
      if (!owners.ok) return owners;
      const verified = Acceptance.verifyAcceptance({ plan: acceptancePlan, evidence: acceptance.evidence,
        currentFingerprint: record.request.source.acceptancePlanFingerprint });
      if (!verified.ok) return verified;
      if (!verified.data.passed)
        return failure("SOURCE_INVALID", "historical graph plan differs from its final acceptance results", { issues: verified.data.issues });
    }
    return success({ version: version.data, instanceId: record.request.instanceId, hostCommit: record.result.binding.hostCommit,
      snapshot: snapshot.data, acceptance, ...(acceptancePlan === undefined ? {} : { acceptancePlan }) });
  } catch (error) { return caughtFailure(error, "readFinalAcceptanceSources failed"); }
}
export async function projectFinalVersionState(project:Protocol.ProjectContext,meta:VersionMeta,state:VersionState):Protocol.AsyncResult<VersionState>{
  if(meta.phase!=="version-confirmed")return success(state);
  const saved=await readFinalRecord(project,meta.version);if(!saved.ok)return saved;
  if(saved.data.record===null)return failure("SOURCE_MISSING","confirmed phase has no ordinary confirmation record");
  const record=saved.data.record;
  if(meta.lifecycle?.mutationRevision!==record.request.source.mutationRevision||meta.code_result!==record.result.binding.hostCommit||meta.revert_anchor?.docs_ref!==record.result.binding.docsAnchor)
    return success({...state,confirmationToken:null,pending:[...state.pending,{code:"CONFIRMATION_STALE",severity:"block",message:"Version content changed; confirm the current result again."}]});
  return success({...state,confirmationToken:record.result.confirmationToken,binding:{...record.result.binding,codeBase:meta.code_base}});
}
export type ConfirmVersionInput = { project: Protocol.ProjectContext; version: Protocol.VersionId; accepted: true };

interface IndexedFinalFacts extends FinalGateFacts {
  view: IndexedView;
  readCompleteMigrationBaseline: boolean;
  plan: Acceptance.Plan;
  acceptanceFacts: IndexedAcceptanceFacts;
}

type PreparedFinalFacts = IndexedFinalFacts |
  (FinalFacts & { plan: Acceptance.Plan; acceptanceFacts: Acceptance.CurrentAcceptanceFacts });

async function readPreparedFinalFacts(project: Protocol.ProjectContext, version: Protocol.VersionId,
  metadata: Extract<Awaited<ReturnType<typeof readFinalVersionGate>>, { ok: true }>):
Protocol.AsyncResult<PreparedFinalFacts> {
  const versionRef = { kind: "version", id: version } as const;
  if (metadata.data.meta.projection === "indexed/1") {
    const observed = await readMutationSnapshot({ project, version: versionRef,
      selection: { files: [], chunks: [] }, finalConfirmation: true });
    if (!observed.ok) return observed;
    if (observed.data.view.graph.graphSchema === "ait-specgraph/2")
      return collectIndexedFinalFacts(observed.data.view, metadata.data);
  }
  const complete = await collectFinalFacts({ project, version, configured: true, acceptancePurpose: "version.confirm" }, metadata);
  if (!complete.ok) return complete;
  const { plan, acceptanceFacts } = complete.data;
  return plan === null || acceptanceFacts === null
    ? failure("ACCEPTANCE_PLAN_REQUIRED", "Configured TEST acceptance plan is missing")
    : success({ ...complete.data, plan, acceptanceFacts });
}

/** An old baseline index can be read as graph metadata even when its revision used full text. */
async function hasIndexedFinalBaseline(view: IndexedView): Protocol.AsyncResult<boolean> {
  const file = versionLayout({ kind: "baseline" }, false).indexPath;
  const raw = await readBytes({ scope: { root: view.project.cwd }, path: file });
  if (!raw.ok) return raw;
  if (raw.data.state === "unreadable") return failure("READ_FAILED", raw.data.issue.message, { file, issues: [raw.data.issue] });
  if (raw.data.state !== "loaded") return failure("SOURCE_MISSING", "Migration baseline index is missing", { file });
  const decoded = decodeRecord({ format: "yaml", bytes: raw.data.bytes });
  if (!decoded.ok) return decoded;
  const value = decoded.data.value;
  return success(value !== null && typeof value === "object" && "projection" in value && value.projection === "indexed/1");
}

/** Check the approved disposition inventory against original indexed IDs and actual current bindings. */
function indexedFinalMigration(view: IndexedView, baseline?: IndexedView): Protocol.Result<{
  materializedSources: Protocol.ChunkId[]; retirements: IndexedFinalRetirement[];
}> {
  const { migration, retiring, retirementBindings } = view.business;
  const retirements: IndexedFinalRetirement[] = [];
  if (migration === undefined) return success({ materializedSources: [], retirements });
  const materialized = new Map(migration.sourceChunks.map(({ id, source }) => [id, source.sha256]));
  const sources = new Map(materialized);
  const referenceFiles = new Map(view.migrationSourceReferences?.map(({ file, sha256 }) => [file, sha256]));
  const baselineFiles = new Map(baseline?.index.documents.map(({ file, sha256 }) => [file, sha256]));
  for (const [file, sha256] of referenceFiles) {
    if (baselineFiles.get(file) !== sha256) return failure("MIGRATION_STALE", "migration baseline specification changed", { file });
  }
  for (const row of baseline?.index.chunks ?? []) if (referenceFiles.has(row.file)) sources.set(row.id, row.range.sha256);
  const dispositions = new Map(migration.dispositions.chunks.map(row => [row.source_id, row]));
  const artifactDispositions = new Map(migration.dispositions.artifacts.map(row => [row.source_path, row]));
  const states = new Map(migration.artifactStates.map(row => [row.sourcePath, row]));
  const expected = new Map(migration.expectedArtifacts.map(row => [row.path, row.sha256]));
  const activePaths = new Set(view.graph.artifacts.map(({ target }) => pathIdentity(projectPathToAbsolute(view.project, target))));
  const retiredPaths = new Set(retiring.flatMap(slice => slice.obligations.map(({ target }) =>
    pathIdentity(projectPathToAbsolute(view.project, target)))));
  const auxiliary = new Set(migration.dispositions.auxiliary_files.map(({ path }) => path));
  const owned = new Set<Protocol.ChunkId>();
  const originalNodes = new Map([...migration.sourceChunks, ...(baseline?.graph.nodes ?? [])].map(node => [node.id, node]));
  const originalArtifacts = new Map(migration.artifacts.map((artifact) => [artifact.path, artifact]));
  const originalBindings = new Map(baseline?.graph.artifacts.map((binding) => [binding.target, binding]));
  for (const slice of retirementBindings ?? []) for (const obligation of slice.obligations) {
    const { owner, target, evidenceId } = obligation;
    const source = slice.obligationSources?.find((item) => item.chunk === owner);
    const document = slice.documents.find(({ file }) => file === source?.file);
    const node = originalNodes.get(owner);
    const binding = originalBindings.get(target);
    const artifact = originalArtifacts.get(target);
    const disposition = artifactDispositions.get(target);
    const state = states.get(target);
    const identity = pathIdentity(projectPathToAbsolute(view.project, target));
    if (source === undefined || document === undefined || document.sha256 !== baselineFiles.get(source.file) ||
        !sameVersionRef(source.version, document.version) || sources.get(owner) !== source.sha256 ||
        node?.file !== source.file || node.layer !== "tdd" || node.role !== "root" || node.containingChunk !== null ||
        artifact?.owner !== owner || binding?.owner !== owner || binding.tdd !== source.file ||
        disposition?.action !== "retire" || disposition.target_owner_chunk !== null || disposition.before_sha256 !== artifact.sha256 ||
        retiredPaths.has(identity)) {
      return failure("SOURCE_INVALID", "Indexed retirement does not match its approved old TDD and artifact", { file: target, chunk: owner });
    }
    if (state?.status !== "verified" || state.action !== "retire" || state.targetOwnerChunk !== null ||
        state.currentSha256 !== null || expected.get(target) !== null || state.evidenceId === null ||
        evidenceId !== null && evidenceId !== state.evidenceId) {
      return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations", { file: target, chunk: owner });
    }
    retiredPaths.add(identity);
    retirements.push({ sliceId: slice.id, binding: { owner, target, tdd: source.file },
      evidenceId: state.evidenceId, beforeSha256: artifact.sha256 });
  }
  for (const artifact of migration.artifacts) {
    const { path: file, owner, sha256 } = artifact;
    const disposition = artifactDispositions.get(file);
    const state = states.get(file);
    if (state?.beforeSha256 !== sha256 || !expected.has(file) ||
        (disposition !== undefined && disposition.before_sha256 !== sha256)) {
      return failure("SOURCE_INVALID", "Migration artifact state or disposition differs from its immutable source identity", { file });
    }
    if (owner !== null) {
      const node = originalNodes.get(owner);
      if (!sources.has(owner) || owned.has(owner) || node?.layer !== "tdd" || node.role !== "root" || node.containingChunk !== null)
        return failure("SOURCE_INVALID", "Migration artifact lacks its unique real old source", { file, chunk: owner });
      owned.add(owner);
    }
    const target = pathIdentity(projectPathToAbsolute(view.project, file));
    if (owner !== null || disposition !== undefined || activePaths.has(target)) {
      if (disposition === undefined || state.status !== "verified")
        return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
    } else if (state.action !== "regenerate" || state.status !== "pending" || state.targetOwnerChunk != null ||
        state.targetTddRoot != null || state.evidenceId !== null || state.currentSha256 !== sha256 ||
        expected.get(file) !== sha256 || retiredPaths.has(target) || migration.authorizedEffects.some(effect =>
          (effect.kind === "receipt" || effect.kind === "reuse") && effect.paths.some(item =>
            pathIdentity(projectPathToAbsolute(view.project, item)) === target))) {
      return failure("SOURCE_INVALID", "Optional migration candidate differs from its initial protected state", { file });
    }
  }
  if ([...sources.keys()].some(id => !dispositions.has(id)) || migration.auxiliaryFiles.some(({ path }) => !auxiliary.has(path)))
    return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
  const activeIds = new Set(view.graph.nodes.map(({ id }) => id));

  for (const [id, disposition] of dispositions) {
    if (sources.get(id) !== disposition.before_hash || (disposition.action !== "retire" &&
        (disposition.target_ids.length === 0 || disposition.target_ids.some(target => !activeIds.has(target))))) {
      return failure("SPEC_INVALID", "final specification does not pass", { chunk: id, field: "migration.dispositions.chunks" });
    }
    // The ordinary graph validator resolves inline source chunks itself. A
    // referenced source is checked here through the actual original index.
    if (!materialized.has(id) && disposition.action === "retain" && !activeIds.has(id))
      return failure("SPEC_INVALID", "final specification does not pass", { chunk: id, field: "migration.dispositions.chunks" });
  }
  return success({ materializedSources: [...materialized.keys()], retirements });
}

async function collectIndexedFinalFacts(view: IndexedView, meta: VersionMetaState & { meta: VersionMeta & { lifecycle: Lifecycle } }):
Protocol.AsyncResult<IndexedFinalFacts> {
  const { project, graph, business, history, policy, historyFingerprint } = view;
  const version = meta.meta.version;
  const lifecycle = meta.meta.lifecycle;
  if (view.profileState.view !== "spec-evolution/1") return failure("MIGRATION_REQUIRED", "final snapshot is not spec-evolution/1");
  const continuity = continuationPhaseGate(business, "final");
  if (!continuity.ok) return continuity;
  const selectedRetirements = currentContinuation(business).selected;
  if (lifecycle.protocol !== "spec-lifecycle/2") return failure("MIGRATION_REQUIRED", "final confirmation requires current lifecycle state");
  if (lifecycle.mutationRevision !== view.mutationRevision) return failure("STALE_INPUT", "final lifecycle source changed");
  const checkedHistory = validateLifecycleAgainstHistory(lifecycle, history);
  if (!checkedHistory.ok) return checkedHistory;
  const creation = await readLayerStateRecord(project, version, history, view);
  if (!creation.ok) return creation;
  if (creation.data.kind !== "current") return failure("SOURCE_INVALID", "Final indexed confirmation requires current layer state");
  const { state } = creation.data.capture;
  if (state.base.revision !== lifecycle.baseRevision) return failure("SOURCE_INVALID", "version base differs from its lifecycle metadata");
  const { checkIndexedFinalLayerConfirmations } = await import("../new-model/layer-confirmation.js");
  const confirmed = await checkIndexedFinalLayerConfirmations(view, state, meta.meta);
  if (!confirmed.ok) return confirmed;
  const pending = state.pending.filter(issue => issue.code === "IMPACT_PENDING");
  if (pending.length > 0) return failure("IMPACT_UNRESOLVED", "final confirmation has unresolved layer impacts", { issues: pending });

  const migration = business.migration;
  const baselineVersion = { kind: "baseline" } as const;
  const legacyBaseline = migration !== undefined && view.profileState.persisted === "legacy-v019";
  const baseline = legacyBaseline ? null : await readMutationSnapshot({ project, version: baselineVersion,
    selection: { files: [], chunks: [] } });
  if (baseline !== null && !baseline.ok) return baseline;
  const baselineView = baseline?.data.view;
  const requiredMigration = indexedFinalMigration(view, baselineView);
  if (!requiredMigration.ok) return requiredMigration;
  if (baselineView?.business.continuation !== undefined)
    return failure("SOURCE_INVALID", "baseline contains a working continuation selection", { field: "baseline.semantic.continuation" });
  let readCompleteMigrationBaseline = legacyBaseline;
  if (migration !== undefined && baselineView !== undefined) {
    const indexedBaseline = await hasIndexedFinalBaseline(baselineView);
    if (!indexedBaseline.ok) return indexedBaseline;
    readCompleteMigrationBaseline = !indexedBaseline.data;
    if (indexedBaseline.data && migration.observation.specRevision !== baselineView.revision)
      return failure("MIGRATION_STALE", "migration baseline specification changed");
  }

  // The indexed migration gate already checked compact retirement owners against
  // the original index. The specification validator resolves materialized sources.
  const validation: Specs.ValidationInput = { stage: "final", pendingAllowed: false, policy,
    required: [...new Set([...graph.nodes.map(({ id }) => id), ...requiredMigration.data.materializedSources,
      ...business.retiring.flatMap(slice => slice.obligations.map(({ owner }) => owner)),
      ...selectedRetirements.map(({ source }) => source.tddRoot)])].sort(compareStr) };
  const report = validateSpec({ view, validation });
  if (!report.ok) return report;
  if (!report.data.passed) return failure("SPEC_INVALID", "final specification does not pass", { issues: report.data.issues });
  const review = await finalReviewChecks(project, version, view);
  if (!review.ok) return review;
  const observed = await readIndexedAcceptanceFacts(view, "version.confirm");
  if (!observed.ok) return observed;
  const acceptanceFacts = observed.data;
  const { configuration, generation, records, currentPlan: plan } = acceptanceFacts;
  if (!generation.check.passed) return failure("GENERATION_INVALID", "final generation evidence is invalid", { issues: generation.check.issues });
  const testInputCorrections = finalTestInputCorrections(meta.meta, history);
  if (!testInputCorrections.ok) return testInputCorrections;
  const artifactFacts = await collectFinalArtifactFacts({ project, design: { ...business, ...graph, version: view.version, chunks: graph.nodes },
    selectedRetirements, testInputCorrections: testInputCorrections.data,
    indexedRetirements: requiredMigration.data.retirements, generation, review: review.data, plan,
    readInheritedRetirements: async () => success(generation.inheritedRetirements ?? []) });
  if (!artifactFacts.ok) return artifactFacts;
  const graphPlan = acceptanceFacts.runSources.length > 0 &&
    acceptanceFacts.runSources.every(({ manifest }) => hasGraphRunnerSource(manifest));
  if ((!graphPlan && configuration.command === null) || configuration.plan === null || !configuration.check.passed || plan === null)
    return failure("ACCEPTANCE_PLAN_REQUIRED", "a current complete acceptance configuration is required", { issues: configuration.check.issues });
  if (plan.runs.length === 0 || plan.issues.some(issue => issue.severity === "block") || plan.fingerprint !== configuration.plan.fingerprint)
    return failure("ACCEPTANCE_PLAN_INVALID", "acceptance plan is empty, blocked, or stale", { issues: plan.issues });
  const owners = checkFinalTestOwners(graph, plan);
  if (!owners.ok) return owners;

  const { artifactPaths, artifactFingerprint, checks } = artifactFacts.data;
  // The invocation replaces these result fields with the actual completed round.
  const outcome: Acceptance.Outcome = { ran: false, passed: false, exitCode: null, evidence: [], changedFiles: [], issues: records.check.issues };
  const sourceFields = {
    baselineRevision: baseline?.data.view.mutationRevision ?? migration!.baselineFingerprint,
    policyFingerprint: policy.fingerprint,
    generationFingerprint: finalDigest("generation", uniqueFinalChecks(checks.filter(entry => entry.kind !== "review"))),
    reviewFingerprint: finalDigest("review", checks.filter(entry => entry.kind === "review")),
    acceptancePlanFingerprint: plan.fingerprint,
    acceptanceRecordsFingerprint: finalAcceptanceRecordsFingerprint(outcome.evidence, records),
    artifactFingerprint,
    ...(graphPlan ? { acceptancePlan: { ...plan, reusableEvidenceIds: [] } } : {}),
  };
  const materialFingerprint = finalDigest("material", { version, instanceId: state.instanceId,
    semantic: { projection: view.projection, revision: view.revision }, history: historyFingerprint, ...sourceFields });
  return success({ meta, instanceId: state.instanceId, view, readCompleteMigrationBaseline, validation, acceptanceRecords: records, plan, outcome,
    source: { ...sourceFields, materialFingerprint, mutationRevision: view.mutationRevision, historyFingerprint },
    artifactPaths, checks, acceptanceFacts, validationReport: report.data });
}

/** Read the gate and, on an explicit recheck, clear the old confirmed phase before TEST can run. */
export async function prepareFinalConfirmation(input: ConfirmVersionInput & { includeObservation?: true }):
Protocol.AsyncResult<{ project: Protocol.ProjectContext; version: Protocol.VersionId; facts: PreparedFinalFacts;
  revoked: boolean; confirmedEvidenceIds: readonly string[] }> {
  try {
    const fields = input?.includeObservation === true ? ["project", "version", "accepted", "includeObservation"] : ["project", "version", "accepted"];
    if (!plainBusinessData(input) || !exactJson(input, fields) || input.accepted !== true) {
      return failure("USAGE_ERROR", "confirmVersion requires accepted=true and only its declared fields");
    }
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    const metadata = await readFinalVersionGate(project.data, version.data);
    if (!metadata.ok) return metadata;
    const initial = await readPreparedFinalFacts(project.data, version.data, metadata);
    if (!initial.ok) return initial;
    const previous = await readFinalRecord(project.data, version.data); if (!previous.ok) return previous;
    const record = previous.data.record;
    const confirmedEvidenceIds = record?.schema === FINAL_SCHEMA && record.request.instanceId === initial.data.instanceId
      ? record.result.acceptance.evidence.map(({ id }) => id) : [];
    const revoked = metadata.data.meta.phase === "version-confirmed";
    if (revoked) {
      const reopened = phaseCompatibility({ ...metadata.data.meta, confirmed_plan: null, code_result: null, revert_anchor: null }, "tdd-confirm");
      const reset = await applyFileSets({ fileSets: [metaWrite(project.data, metadata.data, reopened)] });
      if (!reset.ok) return reset;
    }
    return success({ project: project.data, version: version.data, facts: initial.data, revoked, confirmedEvidenceIds });
  } catch (error) { return finalSourceError(error, "prepareFinalConfirmation failed"); }
}

/** Bind the invocation's actual results to the design facts that passed the gate. */
export async function evaluateFinalInvocation(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId; facts: PreparedFinalFacts; outcome: Acceptance.Outcome;
  ledger: Registry.AcceptanceRoundSnapshot;
}): Protocol.AsyncResult<{ source: FinalConfirmationSource; fingerprint: Protocol.Sha256; confirmation: Specs.Confirmation;
  snapshot: FinalConfirmationObservation; generationEnforcement: ConfirmedVersionResult["observed"]["generationEnforcement"] }> {
  try {
    const { ledger } = input;
    if (!sameProjectContext(ledger.project, input.project) || ledger.version !== input.version || ledger.kind !== "acceptance" ||
        ledger.roundWindow !== undefined && ledger.roundWindow.purpose !== "version.confirm")
      return failure("SOURCE_INVALID", "Committed TEST round belongs to another project, version or purpose");
    const invocation = withInvocationAcceptance(input.facts, input.outcome, ledger);
    if (!invocation.ok) return invocation;
    const facts = invocation.data;
    const evaluated = confirmFinalEvidence(facts);
    if (!evaluated.ok) return evaluated;
    let source = facts.source;
    const observedSnapshot: FinalConfirmationObservation = "view" in facts
      ? { graphSchema: "ait-specgraph/2", version: facts.view.version, artifacts: facts.view.graph.artifacts,
          graphRunner: facts.source.acceptancePlan !== undefined }
      : facts.snapshot.semantic;
    const policy = "view" in facts ? facts.view.policy : facts.snapshot.policy;
    if ("view" in facts && facts.readCompleteMigrationBaseline && facts.view.business.migration !== undefined) {
      const captured = await readMutationSnapshot({ project: input.project, version: facts.view.version,
        expectedMutationRevision: facts.view.mutationRevision });
      if (!captured.ok) return captured;
      const migration = migrationPending(captured.data.semantic);
      if (!migration.ok) return migration;
      if (migration.data.sourceIds.length + migration.data.artifacts.length + migration.data.auxiliary.length > 0)
        return failure("MIGRATION_INCOMPLETE", "final confirmation has unresolved migration obligations");
      const baseline = await readMutationSnapshot({ project: input.project, version: { kind: "baseline" } });
      if (!baseline.ok) return baseline;
      if (baseline.data.semantic.revision !== facts.view.business.migration.observation.specRevision) {
        return failure("MIGRATION_STALE", "migration baseline specification changed");
      }
      // The opening mutation includes the then-current configuration. The
      // final confirmation binds the baseline as used by the current plan.
      source = invocationFinalSource(facts, baseline.data.revision, facts.source.acceptanceRecordsFingerprint);
    }
    return success({ source, fingerprint: source.materialFingerprint,
      confirmation: evaluated.data.confirmation, snapshot: observedSnapshot,
      generationEnforcement: policy.configuredPolicy.generationReceipts });
  } catch (error) { return finalSourceError(error, "evaluateFinalInvocation failed"); }
}

/** Save the successful confirmation and its version binding as one finite write set. */
export async function saveFinalConfirmation(input: { project: Protocol.ProjectContext; record: FinalConfirmationRecord }):
Protocol.AsyncResult<null> {
  try {
    if (!plainBusinessData(input) || !exactJson(input, ["project", "record"])) {
      return failure("USAGE_ERROR", "saveFinalConfirmation requires project and record");
    }
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const parsed = finalRecordSchema.safeParse(input.record);
    if (!parsed.success) return failure("USAGE_ERROR", "saveFinalConfirmation requires a current completed confirmation record");
    const record = parsed.data;
    const { request, result } = record;
    const version = request.version;
    const hostCommit = result.binding.hostCommit;
    const { acceptance } = result;
    if (!matchesFinalAcceptancePlan(record) || result.version !== version || result.binding.docsCommit !== null || result.binding.docsAnchor !== version ||
        hostCommit !== null && !GIT_COMMIT_PATTERN.test(hostCommit) || result.fingerprint !== request.source.materialFingerprint ||
        result.confirmationToken !== finalConfirmationToken(request, result.fingerprint) ||
        record.confirmation.policyFingerprint !== request.source.policyFingerprint ||
        record.confirmation.historyFingerprint !== request.source.historyFingerprint ||
        !acceptance.passed || acceptance.exitCode !== (acceptance.ran ? 0 : null) || acceptance.evidence.length === 0 ||
        acceptance.issues.some(issue => issue.severity === "block") ||
        new Set(acceptance.evidence.map(item => item.id)).size !== acceptance.evidence.length ||
        new Set(acceptance.evidence.map(item => item.runId)).size !== acceptance.evidence.length ||
        request.artifactPaths.some((entry, index) => index > 0 && compareStr(request.artifactPaths[index - 1]!, entry) >= 0)) {
      return failure("USAGE_ERROR", "saveFinalConfirmation has inconsistent confirmation fields");
    }
    const active = await readActiveVersionIdentity({ project: project.data });
    if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
    if (!active.ok || active.data.version !== version) {
      return failure("PHASE_NOT_OPEN", "final confirmation requires this version to be the unique active version");
    }
    const metadata = await readVersionMetaState(project.data, version); if (!metadata.ok) return metadata;
    const lifecycle = metadata.data.meta.lifecycle;
    if (lifecycle === undefined) return failure("MIGRATION_REQUIRED", "final confirmation requires a spec-evolution lifecycle");
    if (metadata.data.meta.phase !== "tdd-confirm") return failure("PHASE_NOT_OPEN", "final confirmation requires TDD confirmation");
    const round = await readLayerRoundFacts(project.data, version); if (!round.ok) return round;
    if (round.data.instanceId !== request.instanceId || lifecycle.mutationRevision !== request.source.mutationRevision) {
      return failure("CONFIRMATION_STALE", "confirmation does not belong to the current version state");
    }
    const previous = await readFinalRecord(project.data, version); if (!previous.ok) return previous;
    const meta = phaseCompatibility({ ...metadata.data.meta, docs_commit: null, code_result: hostCommit,
      confirmed_plan: null, revert_anchor: { docs_ref: version, code_result: hostCommit } }, "version-confirmed");
    const written = await applyFileSets({ fileSets: [metaWrite(project.data, metadata.data, meta), { scope: { root: project.data.cwd },
      changes: [writeForBytes(finalPath(version), previous.data.before, encodeCanonicalJson(record))] }] });
    return written.ok ? success(null) : written;
  } catch (error) { return finalSourceError(error, "saveFinalConfirmation failed"); }
}

export function confirmVersion(input: ConfirmVersionInput & { includeObservation: true }):
Protocol.AsyncResult<ConfirmedVersionResult>;
export function confirmVersion(input: ConfirmVersionInput & { includeObservation?: never }):
Protocol.AsyncResult<FinalConfirmation>;
export async function confirmVersion(input: ConfirmVersionInput & { includeObservation?: true }):
Protocol.AsyncResult<FinalConfirmation | ConfirmedVersionResult> {
  const { confirmVersion: coordinate } = await import("../new-model/layer-confirmation.js");
  return input?.includeObservation === true ? coordinate(input as ConfirmVersionInput & { includeObservation: true })
    : coordinate(input as ConfirmVersionInput);
}
