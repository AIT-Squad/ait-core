// [TDD]-version_readview_tests: actual lightweight facts and explicit evidence reads.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initializeProject } from "../src/init/init-manager.js";
import { executeOperation } from "../src/api/operations.js";
import type { EvolutionInspection, GenerationStatus, MemoryDelivery, PendingScope, VersionInspection, VersionStatus } from "../src/api/types.js";
import { getSessionContext, queryHistory, queryProjectState } from "../src/orchestration/session-context.js";
import { openVersion, readLayerConfirmations, readVersionSnapshot, versionMetadataLayout, VersionManager } from "../src/versioning/version-manager.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";
import * as Registry from "../src/evidence/registry.js";
import type * as Protocol from "../src/protocol/types.js";
import { encodeIndexedGraph, encodeIndexedHistory, encodeIndexedIndex, hashChangeBatch, hashSnapshot,
  projectIndexedDeltaBase, VersionIndexSchema, type Specs } from "../src/doc-model/schemas.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { validateSpec } from "../src/new-model/validator.js";

const SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEMP = path.resolve(os.tmpdir());
const owned = new Set<string>();
const retained = new Set<string>();
const activeChildren = new Set<ReturnType<typeof spawn>>();
const VERSION = "v1.0";
function hash(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }
function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}
function tree(root: string): [string, string][] {
  const values: [string, string][] = [];
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(current, entry.name), relative = path.relative(root, absolute).replace(/\\/g, "/");
      if (entry.isSymbolicLink()) values.push([relative, "link:" + fs.readlinkSync(absolute)]);
      else if (entry.isDirectory()) { values.push([relative + "/", "directory"]); visit(absolute); }
      else values.push([relative, hash(fs.readFileSync(absolute))]);
    }
  };
  visit(root); return values;
}
afterEach(async () => {
  await Promise.all([...activeChildren].map((child) => new Promise<void>((resolve) => {
    child.once("close", () => resolve()); child.kill();
  })));
  vi.restoreAllMocks();
  for (const root of owned) {
    if (retained.has(root)) continue;
    if (path.dirname(path.resolve(root)).toLowerCase() !== TEMP.toLowerCase() || !path.basename(root).startsWith("ait-readview-"))
      throw new Error("Refusing unowned readview cleanup");
    fs.rmSync(root, { recursive: true, force: true });
  }
  owned.clear();
});
async function fixture<T>(work: (input: { root: string; home: string; project: Protocol.ProjectContext }) => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(TEMP, "ait-readview-project-")), home = fs.mkdtempSync(path.join(TEMP, "ait-readview-home-"));
  owned.add(root); owned.add(home);
  const overrides: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "readview", GIT_AUTHOR_EMAIL: "readview@example.invalid",
    GIT_COMMITTER_NAME: "readview", GIT_COMMITTER_EMAIL: "readview@example.invalid" };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os, homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home);
  syncBuiltinESMExports(); Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  try {
    const initialized = data(await initializeProject({ cwd: root, name: "readview_fixture", entrypoint: { nodePath: process.execPath,
      binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)) } }), "actual readview project initialization");
    return await work({ root, home, project: initialized.context });
  } catch (error) { retained.add(root); retained.add(home); console.error(JSON.stringify({ retainedReadviewFixtures: [root, home] })); throw error; }
  finally {
    homeSpy.mockRestore(); syncBuiltinESMExports(); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
function useOriginalGraph(project: Protocol.ProjectContext): void {
  // Supply the original, empty graph envelope before exercising the public lifecycle.
  const graph = data(encodeIndexedGraph({
    nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
  }), "encode the original empty graph");
  fs.writeFileSync(path.join(project.metaRoot, "specgraph.yaml"), graph);
}

function noGuidance(value: unknown): void {
  if (value === null || typeof value !== "object" || value instanceof Uint8Array) return;
  for (const [key, child] of Object.entries(value)) {
    expect(["next_action", "next_call", "required_next_call", "NextAction"]).not.toContain(key); noGuidance(child);
  }
}


// A real three-round public lifecycle supplies the state and history observations.
const READVIEW_FLOW_PLANNER = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
const prd='[PRD]-product',root='[FSD]-product',leaf='[FSD]-product-engine';
const rootTest='[TDD]-product_root_tests',leafTest='[TDD]-product_leaf_tests',greet='[TDD]-product_greeting',obsolete='[TDD]-product_obsolete';
const fileOf=id=>(id.startsWith('[PRD]')?'prd/':id.startsWith('[FSD]')?'fsd/':'tdd/')+id+'.md';
const targets={[rootTest]:'tests/root_module.test.mjs',[leafTest]:'tests/leaf_module.test.mjs',[greet]:'src/greeting.mjs',[obsolete]:'src/obsolete.mjs'};
function graph(){return {nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};}
function node(id,file,layer,parent,role){return {id,file,layer,containing_chunk:parent,role};}
function spec(id,title,text,fsd=false){return '<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(fsd?'### 对外接口\n':'');}
function testCriteria(id){
  const owner=id.replace(/:TEST$/,''),isRoot=owner===root||owner===rootTest,isLeaf=owner===leaf||owner===leafTest;
  if(owner===greet)return '1. WHEN greet("Ada") is called THEN assert the exact current greeting, its string result, and the final exclamation suffix.\n2. WHEN a number, "closed", or "resume" is supplied THEN assert USAGE_ERROR, PHASE_NOT_OPEN, or RECOVERY_PENDING respectively; no success value is substituted.\n3. Run unit_greeting from the independent leaf test artifact against this one implementation file.';
  if(owner===obsolete)return '1. WHEN oldGreeting("Ada") is called in the initial product THEN assert "old Ada" and the unique oldGreeting export.\n2. WHEN invalid type, closed state, or pending request is supplied THEN assert the exact USAGE_ERROR, PHASE_NOT_OPEN, or RECOVERY_PENDING code.\n3. The unmodified src/obsolete.mjs remains available to its unit case across iterations.';
  if(isRoot||isLeaf)return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in its own filtered Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and unit_greeting')+' as separate required runs against the real greeting implementation; assert exact success and all three rejection boundaries.\n3. '+'Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its one-file contract. For greet("Ada"), require '+(round===1?'Hello, Ada!':'Welcome, Ada!')+'.'+'\n4. A child module passing does not substitute for this module process; the root independent case repeats the public contract and verifies calls leave the real source bytes unchanged.';
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target){const fence=String.fromCharCode(96).repeat(3),owner=id.replace(/:TEST$/,'');return spec(id,title,id.endsWith(':TEST')?testCriteria(id):'The only output is '+target+'. '+(owner===greet?'Export greet(name: string): string with exact '+(round===1?'Hello, ':'Welcome, ')+'name! output and USAGE_ERROR / PHASE_NOT_OPEN / RECOVERY_PENDING rejection.':owner===obsolete?'Export oldGreeting(name: string): string; successful Ada returns old Ada; reject invalid type, closed and resume with USAGE_ERROR / PHASE_NOT_OPEN / RECOVERY_PENDING.':'Generate real named quality, module and contract test cases, using the shared export/error assertion helpers and exact per-run collection filters. No business success is stubbed.')+'\n'+fence+'yaml\ntarget_file: '+target+'\n'+fence);}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function fixtureInterface(api){
  assert.ok(api==='greet'||api==='oldGreeting');const old=api==='oldGreeting',module=old?'obsolete':'greeting',prefix=old?'old ':round===1?'Hello, ':'Welcome, ',suffix=old?'':'!',success=prefix+'Ada'+suffix;
  const rejected=(name,message,code)=>JSON.stringify({settled:'rejected',error:{name,message,code}});
  return [
    '#### '+api+'(name)',
    '| 项目 | 本接口契约 |','| --- | --- |',
    '| 入口与环境 | Node.js >=22 的同步 ES module 命名导出 '+api+'；制品为 src/'+module+'.mjs；测试从 tests/ 以 import { '+api+' } from "../src/'+module+'.mjs" 获取，项目根调用方用 "./src/'+module+'.mjs"。无第三方依赖、全局初始化、连接或释放步骤；先完成本版本 TDD、codegen 与真实 receipt，才消费该文件。 |',
    '| 签名 | export function '+api+'(name: string): string; 直接调用并同步返回，不是 Promise、工厂或结果信封。 |',
    '| 输入 | name 是必填 string，无默认值；省略/undefined、null、number、boolean、array 和 object 都以 typeof name !== "string" 拒绝。空串合法；字符串除 "closed" 和 "resume" 两个精确哨兵外均按原值保留，不 trim、不限制长度或字符，也不解析 ID、路径、URL 或凭证。 |',
    '| 类型 | 唯一参数为 JavaScript string，成功值为 string；失败同步抛出 Error 或 TypeError，稳定 code 为 Error 实例的 string 属性，另有标准 name/message。无回调、嵌套对象、联合返回或隐藏依赖类型。 |',
    '| 结果 | 成功精确等于 '+JSON.stringify(prefix)+' + name + '+JSON.stringify(suffix)+'；例如 '+api+'("Ada") 返回 '+JSON.stringify(success)+'，'+api+'("") 返回 '+JSON.stringify(prefix+suffix)+'。此返回只证明本次函数求值，不能证明 AIT 生成、receipt 或完整验收通过。 |',
    '| 非法输入 | typeof name !== "string" 时抛 TypeError，message="string required"，code="USAGE_ERROR"；先于任何字符串哨兵判断；例如 '+api+'(42)。 |',
    '| 状态边界 | name 精确等于 "closed" 时抛 Error，message="closed"，code="PHASE_NOT_OPEN"；这是此夹具的输入哨兵，不读取或改变 AIT phase 或任何持久状态。 |',
    '| 失败恢复 | name 精确等于 "resume" 时抛 Error，message="pending"，code="RECOVERY_PENDING"；调用方捕获后停止本次函数调用，不自动重试或换身份；相同参数重复仍抛同码，没有隐藏任务可续办。该函数不接收 mutationId/contextToken，不用此错误伪造 AIT 事务恢复。 |',
    '| 状态顺序 | 在声明制品实际存在后 import，再以所选字符串调用；每次求值独立且不改变状态。成功后可继续另一次调用；抛错不会产生成功值。AIT 的 PRD/FSD/TDD 确认、生成回执、真实验收和 merge 仍逐步由公共 API 完成，函数调用不能代替它们。 |',
    '| 副作用 | 函数不写文件、图或配置，不启动进程或 Git，不访问网络/远端，不修改入参或共享状态；成功和三个抛错分支均无外部效果，因此无需补偿或持久恢复记录。 |',
    '| 重复与并发 | 同参数同版本得到同返回或同错误；多个调用互不影响，没有 callback、进度事件、取消、超时或重入写入。同项目 AIT 写调用仍由宿主串行 await，不能把纯函数可并发推广为 AIT 多写安全。 |',
    '| 版本与载体 | '+(old?'旧版问候按原 obsolete TDD 承接，后续版本继续通过同一出口返回相同值。':'初始 round=1 使用 "Hello, " 前缀；后续本夹具演进版本使用 "Welcome, "；最终 "!" 与参数规则不变。')+' 这是 Node 内存函数接口，无 CLI、文件结果、取消参数或自动兼容回退。 |',
    '| 完整走查 | 先 import 上述真实模块；try 调用 '+api+'("Ada") 并比较上表精确字符串；再分别调用 42、"closed"、"resume" 并在 catch 中检查 error.code；失败分支停止该次调用，后续独立合法参数可重新求值。以下每行是可直接构造的 input JSON 和期望 JSON。 |',
    '| 场景 | input JSON | expected JSON | 后续 |','| --- | --- | --- | --- |',
    '| success | "Ada" | '+JSON.stringify(success)+' | 比较精确字符串后继续独立调用。 |',
    '| invalid_input | 42 | '+rejected('TypeError','string required','USAGE_ERROR')+' | catch 后停止本次调用。 |',
    '| state_boundary | "closed" | '+rejected('Error','closed','PHASE_NOT_OPEN')+' | catch 后停止本次调用，不改变阶段。 |',
    '| failure_recovery | "resume" | '+rejected('Error','pending','RECOVERY_PENDING')+' | catch 后停止本次调用，不自动重试。 |',
    '| compatibility | "Ada" | '+JSON.stringify(success)+' | 依据本版本制品契约比较，不静默改用另一版本。 |',
  ].join('\n')+'\n';
}
function reviewFixtureInterfaces(context){
  const rules=[
    ['D19.01','入口与环境',['Node.js >=22','import {','无第三方依赖','receipt']],
    ['D19.02','输入',['必填 string','无默认值','null','空串合法','"closed"']],
    ['D19.03','类型',['JavaScript string','Error 或 TypeError','name/message','无回调']],
    ['D19.04','结果',['成功精确等于','返回','不能证明 AIT']],
    ['D19.05','非法输入',['TypeError','message="string required"','code="USAGE_ERROR"']],
    ['D19.06','状态顺序',['每次求值独立','抛错不会产生成功值','公共 API']],
    ['D19.07','副作用',['不写文件','不启动进程','均无外部效果']],
    ['D19.08','失败恢复',['"resume"','RECOVERY_PENDING','不自动重试或换身份','相同参数重复']],
    ['D19.09','完整走查',['先 import','"Ada"','42','"closed"','"resume"','error.code']],
    ['D19.10','重复与并发',['互不影响','没有 callback','宿主串行 await']],
    ['D19.11','版本与载体',['Node 内存函数接口','无 CLI','自动兼容回退']],
    ['D19.12','完整走查',['input JSON','期望 JSON','失败分支停止']],
  ];
  return {protocol:'interface-review/1',mutationId:nextId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{
    const candidates=context.sources.filter(source=>source.chunk_id===target.target_chunk&&source.content.includes('export function')).sort((a,b)=>a.content.length-b.content.length),source=candidates[0];assert.ok(source);
    assert.equal(createHash('sha256').update(source.content).digest('hex'),source.hash);const lines=source.content.split('\n'),api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);
    const anchor=index=>({sourceId:source.source_id,startLine:index+1,endLine:index+1});
    const row=label=>lines.findIndex(line=>line.startsWith('| '+label+' |'));
    const scenarioRows=new Map();for(const kind of ['success','invalid_input','state_boundary','failure_recovery','compatibility']){const index=row(kind);if(index>=0){const parts=lines[index].split('|').map(value=>value.trim());try{scenarioRows.set(kind,{index,input:JSON.parse(parts[2]),expected:JSON.parse(parts[3]),continuation:parts[4]});}catch{ /* malformed public examples remain blocked */ }}}
    const expectedLines=fixtureInterface(api).split('\n');
    const checks=target.criteria.map(criterion=>{const rule=rules.find(item=>item[0]===criterion);assert.ok(rule);const labels=[rule[1],...(criterion==='D19.05'?['状态边界','失败恢复']:[]),...(criterion==='D19.12'?target.required_scenario_kinds:[])],indexes=labels.map(row),index=indexes[0],text=index<0?'':lines[index],examples=criterion!=='D19.12'||target.required_scenario_kinds.every(kind=>scenarioRows.has(kind)),supported=indexes.every((value,i)=>value>=0&&lines[value]===expectedLines.find(line=>line.startsWith('| '+labels[i]+' |')))&&rule[2].every(value=>text.includes(value))&&examples;
      return {criterion,verdict:supported?'supported':'blocked',rationale:supported?'逐行核对本接口的'+rule[1]+'具体契约及适用分支；精确值与本夹具已声明的程序/TEST预期一致。':'当前接口缺少或不完整：'+rule[1]+'；禁止从实现、宿主记忆或别的 chunk 补为通过。',anchors:indexes.filter(value=>value>=0).map(anchor)};});
    const scenarios=target.required_scenario_kinds.flatMap((kind,index)=>{const found=scenarioRows.get(kind);return found===undefined?[]:[{id:kind+'_'+index,kind,api,inputJson:JSON.stringify(found.input),expectedResultJson:JSON.stringify(found.expected),continuation:found.continuation,basis:[anchor(found.index)]}];});
    return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks,scenarios};
  })};
}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[leaf+':greeting',leaf+':obsolete'],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,run){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:testRoot,scenario_chunk:null}]};}
let round=1;
const nextId=()=>randomUUID().replaceAll('-','_');
function graphFacts(graph){
  assert.ok(Array.isArray(graph.specs)&&Array.isArray(graph.edges),'Read the actual public graph projection');
  const facts=new Map(),uris=new Map();for(const entry of graph.specs){assert.equal(entry.metadata.source,'spec-evolution/1');assert.ok(!facts.has(entry.chunk_id));assert.equal(typeof entry.metadata.role,'string');assert.ok(entry.metadata.containingChunk===null||typeof entry.metadata.containingChunk==='string');facts.set(entry.chunk_id,{id:entry.chunk_id,file:entry.file,layer:entry.type,containing_chunk:entry.metadata.containingChunk,role:entry.metadata.role});uris.set(entry.uri,entry.chunk_id);}
  const edges=graph.edges.map(edge=>{assert.ok(uris.has(edge.src)&&uris.has(edge.dst));return {src:uris.get(edge.src),dst:uris.get(edge.dst),rel:edge.rel};});
  const tests=graph.specs.filter(entry=>entry.metadata.test_coverage!==undefined).map(entry=>{const value=entry.metadata.test_coverage;const rootFor=file=>{const roots=[...facts.values()].filter(fact=>fact.file===file&&fact.role==='root');assert.equal(roots.length,1);return roots[0].id};return {test_chunk:value.test,kind:value.kind,test_tdd_roots:value.testTdds.map(rootFor),subjects:value.subjects,child_tests:value.childTests,unit_targets:value.unitTargets,runs:value.requiredRuns.map(run=>({id:run.id,test_tdd_root:rootFor(run.testTdd),scenario_chunk:run.scenario}))};});
  const artifacts=graph.specs.filter(entry=>entry.metadata.artifact_binding!==undefined).map(entry=>{const value=entry.metadata.artifact_binding;return {tdd_root:value.owner,target_file:value.target}});
  return {facts,edges,tests,artifacts};
}
function canonicalFact(value){if(Array.isArray(value))return '['+value.map(canonicalFact).join(',')+']';if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalFact(value[key])).join(',')+'}';return JSON.stringify(value);}
function canonicalCoverage(value){return canonicalFact({...value,test_tdd_roots:[...value.test_tdd_roots].sort(),subjects:[...value.subjects].sort(),child_tests:[...value.child_tests].sort(),unit_targets:[...value.unit_targets].sort(),runs:[...value.runs].sort((a,b)=>a.id.localeCompare(b.id))});}
function selectedTddInput(task,actualGraph){
  const actual=graphFacts(actualGraph),current=actual.facts.get(task.id);
  assert.ok(!(actualGraph.pending_origins??[]).some(origin=>origin.root_id===task.id),'Ordinary sparse writes preserve current ownership');
  if(current!==undefined){assert.equal(current.layer,'tdd');assert.equal(current.role,'root');const parents=actual.edges.filter(edge=>edge.rel==='details'&&edge.dst===task.id);assert.equal(parents.length,1);return {intent:{id:task.id,file:current.file,parent:parents[0].src},origin:null,deleting:false};}

  return {intent:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent})},origin:null,deleting:false};
}
function draft(context,actualGraph,moduleTest){
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],actual=graphFacts(actualGraph);
  const put=(id,content,parent,role)=>wanted.push({id,content,fact:node(id,f,c.scope.layer,parent,role)});
  const required=new Map(c.required_decisions.map(item=>[item.id,item]));
  if(moduleTest!==undefined){
    assert.equal(c.scope.layer,'fsd');
    assert.equal(moduleTest,c.scope.root_id+':TEST');
    assert.equal(required.has(moduleTest),false,'The module TEST has no independent confirmed-source obligation');
  }
  const addEdge=(src,dst,rel)=>{if(!actual.edges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.add.push({src,dst,rel});};
  if(c.scope.layer==='prd'){
    put(prd,spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。'),null,'root');
    put(prd+':greeting',requirement(prd+':greeting',round===1?'可验证问候':'保留原身份的问候改进'),prd,'responsibility');
    put(prd+':obsolete',requirement(prd+':obsolete','保留旧版问候能力'),prd,'responsibility');
    if(round!==1)put(prd+':suffix',requirement(prd+':suffix','新增但复用原模块的能力'),prd,'responsibility');
  }else if(c.scope.layer==='fsd'){
    const isRoot=f===fileOf(root),owner=isRoot?root:leaf;
    put(owner,fsd(owner,isRoot?'根模块':'问候子模块'),null,'root');
    if(isRoot){
      put(root+':engine',fsd(root+':engine','问候边界',fixtureInterface('greet')),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');addEdge(prd+':obsolete',root+':engine','derives');
      if(round!==1)addEdge(prd+':suffix',root+':engine','derives');
    }else{
      put(leaf+':greeting',fsd(leaf+':greeting','可复用问候',fixtureInterface('greet')),leaf,'responsibility');
      put(leaf+':obsolete',fsd(leaf+':obsolete','保留旧版问候',fixtureInterface('oldGreeting')),leaf,'responsibility');
      addEdge(root+':engine',leaf,'decomposes');
    }
    put(owner+':TEST',fsd(owner+':TEST','完整模块TEST'),owner,'test');
  }else{
    const owner=c.scope.root_id;
    put(owner,tdd(owner,'唯一制品设计',targets[owner]),null,'root');
    put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',targets[owner]),owner,'test');
    const parent=owner===rootTest?root+':TEST':owner===leafTest?leaf+':TEST':owner===greet?leaf+':greeting':leaf+':obsolete';
    addEdge(parent,owner,'details');
    if(!actual.facts.has(owner)){
      delta.artifacts.set.push({tdd_root:owner,target_file:targets[owner]});
      if(owner===rootTest||owner===leafTest){
        delta.tests.set.push(unitBinding(owner,owner,owner===rootTest?'quality_root':'quality_leaf'));
        const module=owner===rootTest?root:leaf,previous=actual.tests.find(test=>test.test_chunk===module+':TEST');
        delta.tests.set.push(moduleBinding(module,previous?.unit_targets??[],previous));
      }else{
        delta.tests.set.push(unitBinding(owner,leafTest,owner===greet?'unit_greeting':'unit_obsolete'));
        const previous=actual.tests.find(test=>test.test_chunk===leaf+':TEST');
        delta.tests.set.push(moduleBinding(leaf,[...new Set([...(previous?.unit_targets??[]),owner+':TEST'])],previous));
      }
    }else{
      assert.deepEqual(actual.artifacts.filter(binding=>binding.tdd_root===owner),
        [{tdd_root:owner,target_file:targets[owner]}],'Current TDD retains its actual one-file binding');
    }
  }
  assert.ok(c.required_decisions.every(item=>wanted.some(value=>value.id===item.id)),'The fixture considers each discussed current chunk');
  const decisions=[];
  let after=null;
  for(const {id,content,fact} of wanted){
    const previous=after;
    after=id;
    const current=actual.facts.get(id),selection=required.get(id);
    if(current===undefined){
      assert.equal(selection,undefined,'A new chunk cannot have a current decision hash');
      assert.notEqual(id,moduleTest,'An accompanying module TEST must already exist');
      decisions.push({id,action:'add',reason:'确属缺少的新规划块',content,placement:{file:f,after_chunk:previous}});
      delta.nodes.set.push(fact);
      continue;
    }
    assert.deepEqual(current,fact,'An existing chunk preserves its authoritative identity and placement');
    if(selection===undefined&&id!==moduleTest)continue;
    const candidates=new Map(),marker='<!-- @id:'+id+' -->\n';
    for(const source of c.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===f)){
      const start=source.content.indexOf(marker);
      if(start<0)continue;
      const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);
      const hash=createHash('sha256').update(raw).digest('hex');
      const matchesIncludedTest=id===moduleTest&&(
        (source.id===id&&source.hash===hash)||
        source.covered_chunks.some(chunk=>chunk.id===id&&chunk.file===f&&chunk.hash===hash));
      if(selection?.before_hash===hash||matchesIncludedTest)candidates.set(hash,raw);
    }
    assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);
    const [[before_hash,before]]=candidates;
    if(before.trimEnd()!==content.trimEnd()){
      decisions.push({id,action:'modify',reason:'Apply the actual contract change under its original identity',before_hash,content});
    }
  }
  delta.artifacts.set=delta.artifacts.set.filter(binding=>!actual.artifacts.some(previous=>canonicalFact(previous)===canonicalFact(binding)));
  delta.tests.set=delta.tests.set.filter(binding=>!actual.tests.some(previous=>canonicalCoverage(previous)===canonicalCoverage(binding)));
  return {decisions,graph:delta};
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return 'export function greet(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="resume")throw Object.assign(Error("pending"),{code:"RECOVERY_PENDING"});return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+name+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="resume")throw Object.assign(Error("pending"),{code:"RECOVERY_PENDING"});return "old "+name;}\n';
  const isRoot=delivery.target_file.includes('root_module'),expected=round===1?'Hello, Ada!':'Welcome, Ada!',quality=isRoot?'quality_root':'quality_leaf';
  const lines=['import test from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import * as api from "../src/greeting.mjs";',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet("closed"),"PHASE_NOT_OPEN");expectCode(()=>api.greet("resume"),"RECOVERY_PENDING");}',
    'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting("closed"),"PHASE_NOT_OPEN");expectCode(()=>old.oldGreeting("resume"),"RECOVERY_PENDING");}',
    'test('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{'+(isRoot?'assert.equal(fs.existsSync(new URL("../fail-parent",import.meta.url)),false,"requested parent failure");':'')+'greetingContract();await legacyContract();});'];
  if(isRoot)lines.push('test("module_root_independent",async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  else{lines.push('test("unit_greeting",()=>greetingContract());');lines.push('test("unit_obsolete",async()=>legacyContract());');}
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" --test --test-name-pattern="^'+run.id+'$" "'+target+'"';}
const host={
  async propose(context,current,moduleTest){
    assert.ok(context.context_token);assert.ok(context.evolution);
    const graph=current??await host.readGraph(context.version).then(result=>{
      assert.equal(result.ok,true,JSON.stringify(result));return result.data;
    });
    return draft(context,graph,moduleTest);
  },
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){const tasks=[{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},{id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];return [...tasks,{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'}];},
  async review(context){return reviewFixtureInterfaces(context);},
  async generate(delivery){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.ok(delivery.content.includes(delivery.tdd_root));assert.ok(delivery.content.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));},
};
`;
const READVIEW_FLOW_CONTROLLER = String.raw`const {createCoreApi}=await import(process.argv[2]);
const {queryProjectState,queryHistory}=await import(new URL('./orchestration/session-context.js',process.argv[2]).href);
const {readVersionHeader,readVersionSnapshot}=await import(new URL('./versioning/version-manager.js',process.argv[2]).href);
const {readMutationSnapshot}=await import(new URL('./specgraph/snapshot.js',process.argv[2]).href);
const {bindSources}=await import(new URL('./evidence/registry.js',process.argv[2]).href);
const {homedir}=await import('node:os');
const {spawnSync}=await import('node:child_process');
const project=JSON.parse(process.argv[3]),api=createCoreApi(),observations=[],reports=[];
const unwrap=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const call=(method,input)=>{const[group,name]=method.split('.');return api[group][name](input);};
const ok=async(method,input)=>unwrap(await call(method,input));
const ownerReaders={queryProjectState,queryHistory,readVersionSnapshot};
const read=(method,input)=>ownerReaders[method](input);
host.readGraph=version=>call('graph.export',{version,includePendingOrigins:true});
function git(directory,args){const value=spawnSync('git',['--no-optional-locks',...args],{cwd:directory,encoding:'utf8',windowsHide:true,env:process.env});assert.equal(value.status,0,value.stderr);return value.stdout.trim();}
function tree(directory){const output={};if(!fs.existsSync(directory))return output;function visit(current){for(const item of fs.readdirSync(current,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){assert.equal(item.isSymbolicLink(),false);const full=path.join(current,item.name);if(item.isDirectory()){if(item.name!=='.git')visit(full);}else output[path.relative(directory,full).replaceAll('\\','/')]=createHash('sha256').update(fs.readFileSync(full)).digest('hex');}}visit(directory);return output;}
const heads=()=>[process.cwd(),path.resolve('project-docs')].map(directory=>git(directory,['rev-parse','HEAD']));
const bytes=()=>tree(path.resolve('project-docs'));
function noGuidance(value){if(value===null||typeof value!=='object'||value instanceof Uint8Array)return;for(const [key,child]of Object.entries(value)){assert.ok(!['next_action','next_call','required_next_call','NextAction'].includes(key),key);noGuidance(child);}}
const phasesByLayer=['prd','fsd','tdd'];
const changesByRound=[
  {
    [prd]:[prd,prd+':greeting',prd+':obsolete'],
    [root]:[root,root+':engine',root+':TEST'],
    [leaf]:[leaf,leaf+':greeting',leaf+':obsolete',leaf+':TEST'],
    [rootTest]:[rootTest,rootTest+':TEST'], [leafTest]:[leafTest,leafTest+':TEST'],
    [greet]:[greet,greet+':TEST'], [obsolete]:[obsolete,obsolete+':TEST'],
  },
  {
    [prd]:[prd+':greeting',prd+':suffix'],
    [root]:[root+':engine',root+':TEST'], [leaf]:[leaf+':greeting',leaf+':TEST'],
    [rootTest]:[rootTest+':TEST'], [leafTest]:[leafTest+':TEST'], [greet]:[greet],
  },
  {},
];
let fixtureChanges,projections,previousPhase,expectedBase,baselineEmpty;
const compareById=(left,right)=>left.id.localeCompare(right.id);
function expectedLayers(){
  return phasesByLayer.map(layer=>{
    const result={layer,working:[],staged:[],committed:[]};
    for(const chunk of projections.values())if(chunk.layer===layer)result[chunk.state].push(chunk.id);
    for(const state of ['working','staged','committed'])result[state].sort();
    return result;
  });
}
async function observe(version,phase,label){
  const summary=await ok('session.get');
  const state=unwrap(await readVersionSnapshot({project,version}));
  assert.equal(state.version,version,label);assert.equal(state.phase,phase,label);
  assert.equal(state.basedOn,expectedBase,label);
  assert.deepEqual([...state.chunkStates].sort(compareById),[...projections.values()].sort(compareById),label);
  assert.equal(summary.project_root,project.cwd,label);assert.equal(summary.active_version,version,label);
  assert.equal(summary.phase,phase==='version-confirmed'?'tdd-confirm':phase,label);
  assert.equal(summary.baseline_empty,baselineEmpty,label);assert.deepEqual(summary.pending_origins??[],[],label);
  const layers=expectedLayers();
  for(const row of layers)assert.deepEqual(summary.layers[row.layer],{working:row.working.length,staged:row.staged.length,committed:row.committed.length},label+' '+row.layer);
  noGuidance(state);noGuidance(summary);
  previousPhase=phase;
  observations.push({version,phase,label,layers});return state;
}
async function observeApply(version,layer,task,applied,ids,proposal){
  const phase=layer+'-creating',label='applied '+layer+' '+task.id;
  const expected=ids.map(id=>({id,action:round===1||id===prd+':suffix'?'add':'modify'}));
  assert.equal(applied.mode,'written',label);
  assert.deepEqual([...applied.evolution.decisions].sort(compareById),expected.sort(compareById),label);
  const affected=expected.map(item=>({...item,layer,state:'working'}));
  for(const item of affected)projections.set(item.id,item);
  if(previousPhase!==phase){await observe(version,phase,label);return;}
  if(affected.length===0)return;
  const file=task.file??fileOf(task.id);
  assert.equal(applied.file,file,label);
  const body=fs.readFileSync(path.join(project.cwd,'project-docs','versions',version,file),'utf8');
  for(const id of ids){
    const marker='<!-- @id:'+id+' -->\n',start=body.indexOf(marker);
    assert.ok(start>=0&&body.lastIndexOf(marker)===start,label+' '+id);
    const next=body.indexOf('\n<!-- @id:',start+marker.length);
    const expected=proposal.decisions.find(item=>item.id===id).content;
    assert.equal(body.slice(start,next<0?undefined:next+1).trimEnd(),expected.trimEnd(),label+' '+id);
  }
}
async function observeConfirmation(version,layer,result){
  assert.equal(result.version,version);
  const currentIds = layer==='prd' ? [prd, prd+':greeting', prd+':obsolete', ...(version===versionA ? [] : [prd+':suffix'])] :
    layer==='fsd' ? [root, root+':TEST', root+':engine', leaf, leaf+':TEST', leaf+':greeting', leaf+':obsolete'] :
    [rootTest, rootTest+':TEST', leafTest, leafTest+':TEST', greet, greet+':TEST', obsolete, obsolete+':TEST'];
  assert.deepEqual([...result.confirmed].sort(),currentIds.sort());
  for(const row of projections.values())if(row.layer===layer)row.state='committed';
  return await observe(version,layer+'-confirm','confirmed '+layer.toUpperCase()+' '+version);
}
async function noActive(){const before=bytes(),state=unwrap(await read('queryProjectState',{project}));assert.equal(state.version,null);assert.equal(state.project.specificationState,'populated');assert.deepEqual(state.layers,[]);assert.equal(state.generation,null);assert.equal(state.acceptance,null);const session=await ok('session.get');assert.equal(session.active_version,null);assert.equal(session.phase,null);assert.equal(session.baseline_empty,false);for(const layer of Object.values(session.layers))assert.deepEqual(layer,{working:0,staged:0,committed:0});noGuidance(state);assert.deepEqual(bytes(),before);return state;}
async function write(layer,task,request,version,{moduleTest,unchangedTargets}={}){
  const decomposing=task.parentSplit!==undefined,method=decomposing?'fsd.decompose':layer+'.create';
  const current=layer==='tdd'?await ok('graph.export',{version,includePendingOrigins:true}):null;
  const selection=current===null?null:selectedTddInput(task,current);
  const intent=selection!==null?selection.intent:decomposing?{parentSplit:task.parentSplit,childRootId:task.childRootId,...(task.file===undefined?{}:{file:task.file})}:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent}),...(task.file===undefined?{}:{file:task.file})};
  const sourceOptions={...(layer==='prd'?{userRequest:request}:{}),...(moduleTest===undefined?{}:{includeChunkIds:[moduleTest]})};
  const context=await ok(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...sourceOptions}});
  assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,request);
  if(unchangedTargets!==undefined){
    const required=context.evolution.required_decisions.map(({id})=>id).sort();
    assert.deepEqual(required,unchangedTargets.map(({id})=>id).sort());
    const discussed=context.evolution.pending.filter(({file})=>file===context.evolution.scope.file)
      .flatMap(({targets=[]})=>targets).sort(compareById);
    assert.deepEqual(discussed,unchangedTargets,'The fresh discussion selects the inspected targets and their actual sources');
    for(const target of discussed){
      assert.ok(context.evolution.upstream_changes.some(change=>change.target_ids.includes(target.id)&&
        (change.before!==null||change.after!==null)),'An unchanged leaf target must have actual upstream material: '+target.id);
    }
  }
  const proposal=await host.propose(context,current,moduleTest);
  if(unchangedTargets!==undefined){
    assert.deepEqual(proposal.decisions,[],'The leaf targets close their source obligations without body changes');
    assert.deepEqual(proposal.graph,graph());
  }
  const applied=await ok(method,{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...sourceOptions,...proposal}});
  const ids=unchangedTargets===undefined?fixtureChanges[task.id]??[]:[];
  await observeApply(version,layer,task,applied,ids,proposal);
  if(unchangedTargets===undefined)delete fixtureChanges[task.id];
}
async function reviewUnchangedFsdLeafTargets(version,request,task){
  const inspection=await ok('version.inspect',{version});
  const pending=inspection.evolution.pending.filter(item=>item.layer==='fsd'&&item.file===fileOf(leaf));
  const expected=[leaf,leaf+':obsolete'];
  assert.deepEqual(pending.flatMap(({causes})=>causes).sort(),expected);
  const unchangedTargets=pending.flatMap(({targets=[]})=>targets).sort(compareById);
  assert.deepEqual(unchangedTargets.map(({id,state,blocked_by})=>({id,state,blocked_by})),
    expected.map(id=>({id,state:'ready',blocked_by:[]})));
  const versionRef={kind:'version',id:version};
  const {history}=unwrap(await readMutationSnapshot({project,version:versionRef}));
  assert.deepEqual(history.batches.map(batch=>batch.changes.decisions.map(({id,action})=>[id,action])),[
    [[prd+':greeting','modify'],[prd+':suffix','add']],
    [[root+':engine','modify'],[root+':TEST','modify']],
    [[leaf+':greeting','modify'],[leaf+':TEST','modify']],
  ]);
  const [,parentBatch]=history.batches;
  for(const target of unchangedTargets){
    assert.deepEqual(target.sources.map(({source_id})=>source_id).sort(),[prd+':greeting',prd+':suffix']);
    assert.ok(target.sources.every(({confirmation_id,batch_id})=>confirmation_id!==null&&batch_id===parentBatch.id),
      'Each leaf target inherits the confirmed requirements through the actual parent batch');
  }
  const documents=()=>({baseline:tree(path.resolve('project-docs','docs','fsd')),current:tree(path.resolve('project-docs','versions',version,'fsd'))});
  const before=documents();
  await write('fsd',task,request,version,{unchangedTargets});
  assert.deepEqual(documents(),before,'Reviewing the unchanged leaf targets preserves all FSD document bytes');
  assert.deepEqual(unwrap(await readMutationSnapshot({project,version:versionRef})).history,history,
    'An empty review adds no design batch');
}
async function closeCurrentTddTests(version,request){
  const inspection=await ok('version.inspect',{version}),beforeGraph=await ok('graph.export',{version,includePendingOrigins:true}),actual=graphFacts(beforeGraph),files=new Map();
  for(const pending of inspection.evolution.pending.filter(item=>item.layer==='tdd')){
    const roots=[...actual.facts.values()].filter(fact=>fact.file===pending.file&&fact.layer==='tdd'&&fact.role==='root');
    assert.equal(roots.length,1,'Current TEST closure requires a unique actual current TDD file');assert.equal(roots[0].id,pending.root_id);
    assert.ok(pending.causes.length>0&&pending.causes.every(id=>{const fact=actual.facts.get(id);return fact?.file===pending.file&&fact.layer==='tdd'&&fact.role==='test';}),
      'Finite closure only consumes actual current TDD TEST obligations');
    assert.ok(pending.targets?.length>0&&pending.targets.every(target=>target.state==='ready'&&target.sources.length>0),
      'A TDD TEST review needs a ready target with an actual upstream source');
    files.set(pending.file,{id:roots[0].id,file:pending.file});
  }
  const documents=()=>({baseline:tree(path.resolve('project-docs','docs')),prd:tree(path.resolve('project-docs','versions',version,'prd')),
    fsd:tree(path.resolve('project-docs','versions',version,'fsd')),tdd:tree(path.resolve('project-docs','versions',version,'tdd'))});
  const beforeDocuments=documents(),tasks=[...files.values()].sort((a,b)=>a.file.localeCompare(b.file));
  assert.ok(tasks.length<=Object.keys(targets).length,'One finite pass cannot exceed this fixture current TDD files');
  for(const task of tasks){
    const current=await ok('graph.export',{version,includePendingOrigins:true});
    const selection=selectedTddInput(task,current);
    assert.equal(selection.origin,null);assert.equal(selection.intent.file,task.file);
    const context=await ok('tdd.create',{...selection.intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,request);
    const proposal=await host.propose(context,current);
    assert.deepEqual(proposal.decisions,[],'The current TDD closes its obligation without a body change');
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()),'TEST closure cannot alter graph');
    const applied=await ok('tdd.create',{...selection.intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...proposal}});
    await observeApply(version,'tdd',task,applied,[],proposal);
  }
  assert.deepEqual(documents(),beforeDocuments,'Finite TDD TEST closure preserves all specification document bytes');
  const afterGraph=await ok('graph.export',{version,includePendingOrigins:true});
  assert.equal(canonicalFact(afterGraph),canonicalFact(beforeGraph),'Finite TDD TEST closure preserves exact current graph facts');
  const after=await ok('version.inspect',{version});
  assert.equal(after.evolution.pending.filter(item=>item.layer==='tdd'||item.layer==='fsd').length,0,'One bounded pass closes all actual same-layer pending');
}
const versionA='v0.2',versionB='v0.10',versionC='v0.3';
async function readSameLayerTestPending(version){
  const inspection=await ok('version.inspect',{version});
  assert.equal(inspection.version,version);
  assert.equal(inspection.phase,'tdd-creating');
  const selected=inspection.evolution.pending.flatMap(({file,root_id,layer,causes,targets=[]})=>
    targets.flatMap(({id,state,blocked_by,sources})=>sources.filter(({confirmation_id})=>confirmation_id===null)
      .map(source=>({file,root_id,layer,causes,id,state,blocked_by,source}))));
  // Structural and coverage diagnostics can cite the same selected source for one target.
  return [...new Map(selected.map(item=>[canonicalFact(item),item])).values()];
}
async function design(version,iteration){
  round=iteration===1?1:2;
  const request=iteration===1?'建立完整只读状态产品与父子验收':iteration===2?'保留身份、修改问候并新增共享需求':'分析完整需求，沿用已满足的现行设计';
  fixtureChanges={...changesByRound[iteration-1]};
  projections=new Map();previousPhase=null;
  expectedBase=iteration===1?null:iteration===2?versionA:versionB;baselineEmpty=iteration===1;
  assert.equal((await ok('version.create',{version})).graph_schema,'ait-specgraph/1');
  await observe(version,'empty','opened '+version);
  if(iteration===2){
    const metadata=path.join(project.metaRoot,'versions',versionA+'.yaml'),original=fs.readFileSync(metadata);
    // Deliberate historical fault: valid identity fields with a large invalid changes value.
    const large='changes: |\n'+('  an archived analysis payload does not describe the current phase\n').repeat(8192);
    const text=original.toString('utf8');
    fs.writeFileSync(metadata,/^changes:.*$/m.test(text)?text.replace(/^changes:.*$/m,()=>large.trimEnd()):text.trimEnd()+'\n'+large);
    try{
      const before=bytes(),header=unwrap(await readVersionHeader({project}));
      assert.equal(header.version,versionB);assert.equal(header.phase,'empty');assert.equal(header.basedOn,versionA);
      const summary=await ok('session.get');
      assert.equal(summary.active_version,versionB);assert.equal(summary.phase,'empty');assert.equal(summary.baseline_empty,false);
      const selected=await readVersionSnapshot({project,version:versionA});
      assert.equal(selected.ok,false);assert.equal(selected.code,'SOURCE_INVALID');assert.deepEqual(bytes(),before);
    }finally{fs.writeFileSync(metadata,original);}
  }
  await write('prd',{id:prd},request,version);
  const prdState=await observeConfirmation(version,'prd',await ok('prd.confirm'));
  const expected=iteration===1?[[prd,'add'],[prd+':greeting','add'],[prd+':obsolete','add']]:
    iteration===2?[[prd+':greeting','modify'],[prd+':suffix','add']]:[];
  assert.deepEqual(prdState.chunkStates.map(item=>[item.id,item.action,item.state]).sort(),
    expected.map(([id,action])=>[id,action,'committed']).sort());
  for(const task of await host.modules()){
    await write('fsd',task,request,version,iteration===2?{moduleTest:task.id+':TEST'}:{});
    if(iteration===2&&task.id===leaf)await reviewUnchangedFsdLeafTargets(version,request,task);
  }
  const fsdPending=(await ok('version.inspect',{version})).evolution.pending.filter(item=>item.layer==='fsd');
  assert.deepEqual(fsdPending,[],'FSD confirmation requires all actual design obligations to be reviewed');
  const context=await ok('fsd.confirm',{reviewContext:true}),submission=await host.review(context);
  assert.ok(submission.items.every(item=>{
    const target=context.targets.find(target=>target.target_chunk===item.targetChunk);
    return target!==undefined&&item.checks.length===target.criteria.length&&item.checks.every(check=>check.verdict==='supported')&&
      canonicalFact(item.scenarios.map(scenario=>scenario.kind).sort())===canonicalFact([...target.required_scenario_kinds].sort());
  }),'Every applicable criterion and actual required scenario must match complete source lines');
  const fsdState=await observeConfirmation(version,'fsd',await ok('fsd.confirm',{review:submission}));
  assert.deepEqual(fsdState.chunkStates.filter(row=>row.layer==='fsd'&&row.state==='committed').map(row=>row.id).sort(),
    (iteration===1?[root,root+':TEST',root+':engine',leaf,leaf+':TEST',leaf+':greeting',leaf+':obsolete']:
      iteration===2?[root+':TEST',root+':engine',leaf+':TEST',leaf+':greeting']:[]).sort());
  let lateTestPending;
  for(const task of await host.tdds()){
    const observeLeaf=iteration===2&&task.id===leafTest;
    if(observeLeaf&&lateTestPending!==undefined){
      assert.deepEqual(await readSameLayerTestPending(version),lateTestPending,
        'Unrelated TDD writes leave the leaf TEST source pending until its own review');
    }
    await write('tdd',task,request,version);
    if(observeLeaf){
      assert.deepEqual(await readSameLayerTestPending(version),[],
        'The accepted leaf TEST has no same-layer source pending');
    }else if(iteration===2&&task.id===greet){
      const {history}=unwrap(await readMutationSnapshot({project,version:{kind:'version',id:version}}));
      const batch=history?.batches.at(-1);
      assert.ok(batch,'The late implementation change has an actual saved batch');
      assert.equal(batch.validation.stage,'tdd');
      assert.deepEqual(batch.changes.decisions.map(({id,action})=>({id,action})),[{id:greet,action:'modify'}]);
      lateTestPending=[{
        file:fileOf(leafTest),root_id:leafTest,layer:'tdd',causes:[leafTest],id:leafTest,state:'ready',blocked_by:[],
        source:{source_id:greet,batch_id:batch.id,confirmation_id:null},
      }];
      assert.deepEqual(await readSameLayerTestPending(version),lateTestPending,
        'Only the TEST covering the changed implementation receives its actual same-layer batch');
    }
  }
  await closeCurrentTddTests(version,request);
  const tddState=await observeConfirmation(version,'tdd',await ok('tdd.confirm'));
  assert.deepEqual(fixtureChanges,{},'Each independently expected sparse change was applied');
  const changedRoots=iteration===1?[rootTest,leafTest,greet,obsolete]:iteration===2?[rootTest,leafTest,greet]:[];
  for(const change of tddState.chunkStates)assert.ok(['add','modify'].includes(change.action),change.id);
  assert.deepEqual(tddState.chunkStates.filter(row=>row.layer==='tdd'&&row.state==='committed').map(row=>row.id).sort(),
    (iteration===1?changedRoots.flatMap(id=>[id,id+':TEST']):iteration===2?[rootTest+':TEST',leafTest+':TEST',greet]:[]).sort());
  assert.deepEqual((await ok('version.status',{version})).by_action,iteration===1?{add:18}:iteration===2?{add:1,modify:8}:{});
  return changedRoots;
}
async function corruptions(version){
  const candidates=[['active metadata YAML',path.join(project.metaRoot,'versions',version+'.yaml'),'[broken\n'],['active metadata schema',path.join(project.metaRoot,'versions',version+'.yaml'),'phase: invented-phase\n'],['missing active index',path.join(project.metaRoot,'chunks-index-'+version+'.yaml'),null],['damaged active index',path.join(project.metaRoot,'chunks-index-'+version+'.yaml'),'chunks: invalid\n'],['damaged baseline index',path.join(project.metaRoot,'chunks-index.yaml'),'chunks: invalid\n']];
  for(const [label,file,damage]of candidates){const original=fs.readFileSync(file);try{if(damage===null)fs.unlinkSync(file);else fs.writeFileSync(file,damage);const before=bytes(),state=await read('queryProjectState',{project}),history=await read('queryHistory',{project});for(const result of[state,history]){assert.equal(result.ok,false,label);assert.notEqual(result.code,'NO_ACTIVE_VERSION',label);assert.ok(typeof result.error==='string'&&result.error.length>0,label);}assert.deepEqual(bytes(),before);}finally{fs.writeFileSync(file,original);}}
}
async function generate(version,roots){
  for(const owner of roots){const delivery=await ok('delivery.prepare',{version,tddRootId:owner});await host.generate(delivery);await ok('generation.registerReceipt',{generationToken:delivery.generation_token});}
  assert.equal((await ok('generation.verifyReceipts',{version})).passed,true);
  const before=bytes(),state=unwrap(await queryProjectState({project,version}));
  assert.equal(state.version.version,version);assert.equal(state.version.phase,'tdd-confirm');
  assert.deepEqual(state.layers,expectedLayers());assert.equal(state.generation.check.passed,true);
  const selected={kind:'version',id:version};
  const deliveries=state.generation.deliveries.filter(item=>item.active&&item.version.id===version);
  const receipts=state.generation.receipts.filter(item=>item.active&&item.version.id===version);
  assert.deepEqual(deliveries.map(item=>item.target).sort(),roots.map(id=>targets[id]).sort());
  assert.deepEqual(receipts.map(item=>item.target).sort(),roots.map(id=>targets[id]).sort());
  for(const owner of roots){
    const target=targets[owner],delivery=deliveries.find(item=>item.target===target),receipt=receipts.find(item=>item.target===target);
    assert.deepEqual(delivery.version,selected);assert.deepEqual(receipt.version,selected);
    assert.equal(delivery.tdd,fileOf(owner));assert.equal(receipt.tdd,fileOf(owner));
    assert.equal(receipt.deliveryId,delivery.id);assert.equal(receipt.artifactAction,'write');
    assert.equal(receipt.artifactSha256,createHash('sha256').update(fs.readFileSync(target)).digest('hex'));
  }
  assert.deepEqual(unwrap(await queryProjectState({project,version})),state);
  noGuidance(state);assert.deepEqual(bytes(),before);
}
function fixtureCodeFingerprint(){
  const artifacts=Object.values(targets).sort((a,b)=>a.localeCompare(b)).map(file=>({
    path:file,sha256:createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  }));
  return createHash('sha256').update(canonicalFact(artifacts)).digest('hex');
}
function storedExecution(record,version,codeFingerprint){
  assert.ok(record,'Expected the original execution in the acceptance ledger');
  assert.equal(record.kind,'acceptance');assert.equal(record.schema,'acceptance/1');assert.equal(record.version,version);
  const bytes=Buffer.from(record.payload),payload=JSON.parse(bytes.toString('utf8'));
  assert.equal(record.payloadHash,createHash('sha256').update(bytes).digest('hex'),record.id);
  assert.deepEqual(Object.keys(payload).sort(),['command','evidence','materialFingerprint','schema'],record.id);
  assert.equal(payload.schema,'ait-acceptance-result/1');
  assert.equal(payload.evidence.id,record.id);assert.equal(payload.evidence.logRef,null);
  assert.match(payload.materialFingerprint,/^[a-f0-9]{64}$/);
  const sources=record.manifest.sources.filter(source=>source.id.startsWith('acceptance-round:'));
  assert.equal(sources.length,1,record.id);
  const [source]=sources;
  const identity=/^acceptance-round:(acceptance\.run|version\.confirm):([A-Za-z0-9_-]{8,128})$/.exec(source.id);
  assert.ok(identity,source.id);
  assert.deepEqual(source,{kind:'command',id:source.id,view:'current',projection:'record',
    version:{kind:'version',id:version},state:'loaded',sha256:codeFingerprint},record.id);
  return {payload,source,purpose:identity[1],roundId:identity[2]};
}
function assertSuccessfulRound(ledger,observed,version,codeFingerprint,purpose){
  const roundIds=new Set();
  for(const item of observed){
    const execution=storedExecution(ledger.find(record=>record.id===item.evidence_id),version,codeFingerprint);
    assert.equal(execution.purpose,purpose,item.run_id);
    assert.equal(execution.payload.evidence.runId,item.run_id);
    assert.equal(execution.payload.evidence.status,'passed');
    roundIds.add(execution.roundId);
  }
  assert.equal(roundIds.size,1);
  return [...roundIds][0];
}
async function finish(version,first){
  const required=(await ok('version.inspect',{version})).acceptance.required_runs,runs=required.map(run=>({id:run.id,testChunkId:run.test_chunk,command:runCommand(run),after:[],timeoutMs:20000}));
  assert.equal((await ok('version.status',{version})).graph_schema,'ait-specgraph/1');
  const parent=runs.find(run=>run.id==='module_root'),child=runs.find(run=>run.id==='module_leaf');
  const dependent=runs.find(run=>run.id==='module_root_independent');
  assert.ok(parent&&child&&dependent);parent.after=[child.id];dependent.after=[parent.id];
  if(first){
    const missing=await call('version.confirm',{version});assert.equal(missing.ok,false);assert.match(JSON.stringify(missing),/acceptance|test/i);
    const failing=runs.map(run=>run.id===parent.id?{...run,command:'"'+process.execPath+'" -e "process.exit(7)"'}:run);
    await ok('acceptance.set',{command:'node --test',plan:{protocol:'spec-evolution/1',version,runs:failing}});const failed=await ok('acceptance.run');assert.equal(failed.passed,false);assert.equal(failed.ran,true);assert.equal(failed.exitCode,7);
    const before=bytes(),state=unwrap(await read('queryProjectState',{project})),history=unwrap(await read('queryHistory',{project,version}));
    for(const records of [state.acceptance,history.acceptance]){
      assert.equal(records.check.passed,false);
      assert.ok(records.evidence.some(item=>item.runId===child.id&&item.status==='passed'));
      assert.ok(records.evidence.some(item=>item.runId===parent.id&&item.status==='failed'&&item.exitCode===7));
      const skipped=records.evidence.find(item=>item.runId===dependent.id);
      assert.equal(skipped?.status,'not-run');assert.equal(skipped.startedAt,null);assert.equal(skipped.exitCode,null);
      assert.match(skipped.reason,/prerequisite/i);
    }
    noGuidance(state);noGuidance(history);assert.deepEqual(bytes(),before);observations.push({version,label:'parent failed while child passed',parent:parent.id,child:child.id});
    const rejected=await call('version.confirm',{version});assert.equal(rejected.ok,false);assert.match(JSON.stringify(rejected),/acceptance|test/i);
  }
  await ok('acceptance.set',{command:'node --test',plan:{protocol:'spec-evolution/1',version,runs}});
  const expectedRuns=['module_leaf','module_root','module_root_independent','quality_leaf','quality_root','unit_greeting','unit_obsolete'];
  function successfulRun(outcome){
    assert.equal(outcome.ran,true);assert.equal(outcome.passed,true);assert.equal(outcome.exitCode,0);assert.equal(outcome.layered.complete,true);
    assert.deepEqual(outcome.layered.evidence.map(item=>item.run_id).sort(),expectedRuns);
    for(const item of outcome.layered.evidence){
      assert.equal(item.status,'passed');assert.equal(item.exit_code,0);assert.equal(item.signal,null);assert.equal(item.log_ref,null);
      assert.ok(Number.isFinite(Date.parse(item.started_at))&&Date.parse(item.finished_at)>=Date.parse(item.started_at));
    }
    return outcome.layered.evidence;
  }
  const codeFingerprint=fixtureCodeFingerprint();
  const independent=version===versionC?[]:successfulRun(await ok('acceptance.run'));
  const initial=successfulRun((await ok('version.confirm',{version})).acceptance);
  assert.ok(initial.every(item=>!independent.some(previous=>previous.evidence_id===item.evidence_id)), 'The final confirmation runs its own TEST set');
  const initialLedger=unwrap(await queryProjectState({project,version})).acceptance.ledger.records;
  const initialRound=assertSuccessfulRound(initialLedger,initial,version,codeFingerprint,'version.confirm');
  if(independent.length>0){
    const independentRound=assertSuccessfulRound(initialLedger,independent,version,codeFingerprint,'acceptance.run');
    assert.notEqual(initialRound,independentRound);
  }
  let final=initial,finalRound=initialRound;
  if(first){
    let failedExecution;
    let failedEvidence;
    // Use the same confirmed plan. Its real parent TEST fails when the fixture marker is present.
    fs.writeFileSync('fail-parent','fail this run only\n');
    try {
      const rejected=await call('version.confirm',{version});
      assert.equal(rejected.ok,false);assert.match(JSON.stringify(rejected),/acceptance|test/i);
      const state=unwrap(await read('queryProjectState',{project}));
      assert.equal(state.version.confirmationToken,null);
      const failed=state.acceptance.evidence.find(item=>item.runId===parent.id&&item.status==='failed'&&item.exitCode===1);
      assert.ok(failed);assert.equal(state.acceptance.check.passed,false);
      const ledger=state.acceptance.ledger.records;
      failedExecution=storedExecution(ledger.find(record=>record.id===failed.id),version,codeFingerprint);
      assert.equal(failedExecution.purpose,'version.confirm');assert.deepEqual(failedExecution.payload.evidence,failed);
      assert.notEqual(failedExecution.roundId,initialRound);
      const failedExecutions=ledger.map(record=>storedExecution(record,version,codeFingerprint))
        .filter(item=>item.source.id===failedExecution.source.id).map(item=>item.payload.evidence);
      failedEvidence=new Map(failedExecutions.map(item=>[item.runId,item]));
      assert.deepEqual([...failedEvidence.keys()].sort(),expectedRuns);
      assert.ok(failedExecutions.every(item=>!initial.some(previous=>previous.evidence_id===item.id)), 'A fresh confirmation after success starts a new TEST round');
      const skipped=failedEvidence.get(dependent.id);
      assert.equal(skipped.status,'not-run');assert.equal(skipped.startedAt,null);assert.match(skipped.reason,/prerequisite/i);
      for(const id of expectedRuns.filter(id=>id!==parent.id&&id!==dependent.id))assert.equal(failedEvidence.get(id).status,'passed',id);
      const attemptedMerge=await call('version.merge',{version});
      assert.equal(attemptedMerge.ok,false);
    }finally{fs.unlinkSync('fail-parent');}
    final=successfulRun((await ok('version.confirm',{version})).acceptance);
    const rerun=[parent.id,dependent.id].sort();
    assert.deepEqual(final.filter(item=>item.evidence_id!==failedEvidence.get(item.run_id).id).map(item=>item.run_id).sort(),rerun);
    const ledger=unwrap(await queryProjectState({project,version})).acceptance.ledger.records;
    finalRound=assertSuccessfulRound(ledger,final,version,codeFingerprint,'version.confirm');
    assert.equal(finalRound,failedExecution.roundId);
    const actual=ledger.map(record=>storedExecution(record,version,codeFingerprint))
      .filter(item=>item.source.id===failedExecution.source.id).map(item=>item.payload.evidence);
    assert.deepEqual(actual.filter(item=>item.id!==failedEvidence.get(item.runId).id).map(item=>item.runId).sort(),rerun);
    for(const item of final.filter(item=>!rerun.includes(item.run_id))){
      const retained=failedEvidence.get(item.run_id);
      assert.equal(item.started_at,retained.startedAt,item.run_id);
      assert.equal(item.finished_at,retained.finishedAt,item.run_id);
    }
    assert.ok(actual.some(item=>item.id===failedEvidence.get(parent.id).id&&item.status==='failed'));
    assert.ok(actual.some(item=>item.id===failedEvidence.get(dependent.id).id&&item.status==='not-run'));
  }
  const confirmed=await observe(version,'version-confirmed','final confirmation '+version);
  assert.equal(typeof confirmed.confirmationToken,'string');
  const hostBeforeMerge=heads()[0];
  assert.equal(confirmed.binding.hostCommit,hostBeforeMerge);
  assert.equal(confirmed.binding.docsAnchor,version);
  assert.equal((await ok('version.merge',{version})).git,'committed');
  assert.equal(heads()[0],hostBeforeMerge);
  const docs=path.resolve('project-docs'),docsCommit=heads()[1];
  const committedMetadata=git(docs,['show',docsCommit+':.meta/versions/'+version+'.yaml']);
  const docsRef=/^  docs_ref:\s*["']?(v\d+\.\d+)["']?\s*$/m.exec(committedMetadata)?.[1];
  assert.equal(docsRef,version);assert.equal(git(docs,['rev-parse','refs/tags/'+docsRef]),docsCommit);
  await noActive();
  const before=bytes(),selected=unwrap(await read('queryHistory',{project,version}));
  const merged=selected.versions.find(item=>item.version===version);
  assert.equal(merged.phase,'merged');assert.equal(merged.basedOn,expectedBase);
  assert.deepEqual(merged.binding,{docsCommit:null,hostCommit:hostBeforeMerge,docsAnchor:version,codeBase:confirmed.binding.codeBase});
  assert.equal(selected.acceptance.check.passed,true);
  const historicalInspection=await ok('version.inspect',{version});
  assert.deepEqual(historicalInspection.acceptance.required_runs,required);
  assert.ok(historicalInspection.acceptance.complete);
  const oldTest=(await ok('generation.status',{version})).items.find(item=>item.target_file===targets[rootTest]);
  assert.equal(oldTest.tdd_root,rootTest);
  assert.equal(Object.hasOwn(oldTest,'owner_chunk_id'),false);
  assert.deepEqual(selected.acceptance.evidence.map(item=>item.id).sort(),final.map(item=>item.evidence_id).sort());
  assert.equal(assertSuccessfulRound(selected.acceptance.ledger.records,final,version,codeFingerprint,'version.confirm'),finalRound);
  assert.ok(selected.acceptance.evidence.every(item=>item.status==='passed'&&item.exitCode===0&&item.logRef===null));
  noGuidance(selected);assert.deepEqual(bytes(),before);reports.push({version,requiredRuns:required.length,merged:true});
  return selected;
}
fs.writeFileSync('.gitignore','project-docs/\n');
for(const directory of [process.cwd(),path.resolve('project-docs')]){if(!fs.existsSync(path.join(directory,'.git')))git(directory,['init','--initial-branch=main','--template=']);git(directory,['config','user.name','readview-fixture']);git(directory,['config','user.email','readview@example.invalid']);git(directory,['config','commit.gpgSign','false']);git(directory,['config','tag.gpgSign','false']);git(directory,['config','core.autocrlf','false']);git(directory,['add','-A']);if(git(directory,['status','--porcelain']))git(directory,['commit','-m','readview fixture baseline']);}
async function relocatedHistory(updated,unchanged){
  const cwd=path.join(homedir(),'historical copy 空格');
  fs.cpSync(project.cwd,cwd,{recursive:true,filter:file=>path.basename(file)!=='.git'});
  const copy={cwd,docsRoot:path.join(cwd,'project-docs','docs'),metaRoot:path.join(cwd,'project-docs','.meta')};
  const copied=tree(cwd);
  for(const [version,expected] of [[versionB,updated],[versionC,unchanged]]){
    const history=unwrap(await queryHistory({project:copy,version}));
    assert.equal(history.acceptance.check.passed,true);
    assert.deepEqual(history.acceptance.evidence,expected.acceptance.evidence);
    assert.ok(history.acceptance.evidence.every(item=>item.logRef===null));
    assert.equal(fs.existsSync(path.join(copy.metaRoot,'acceptance',version,'logs')),false);
  }
  assert.deepEqual(tree(cwd),copied);

  // Model an archived result and an archived reference using genuine executions from the copied project.
  const original=updated.acceptance.evidence.find(item=>item.runId==='module_root');
  const later=unchanged.acceptance.evidence.find(item=>item.runId===original.runId);
  const codeFingerprint=fixtureCodeFingerprint();
  function physical(records,version,id){
    const execution=storedExecution(records.ledger.records.find(item=>item.id===id),version,codeFingerprint);
    assert.equal(execution.purpose,'version.confirm');
    return execution;
  }
  const originalPayload=physical(updated.acceptance,versionB,original.id).payload;
  const laterPayload=physical(unchanged.acceptance,versionC,later.id).payload;
  assert.equal(originalPayload.materialFingerprint,laterPayload.materialFingerprint);
  const logRef=path.join(project.metaRoot,'acceptance',versionB,'logs','module_root.log');
  const logSha256=createHash('sha256').update('Archived parent TEST output unavailable on this machine\n').digest('hex');
  assert.equal(fs.existsSync(logRef),false);
  const legacy={...original,logRef};
  const digest=value=>createHash('sha256').update(value).digest('hex');
  function replaceArchive(records,version,id,payload,evidence){
    const indexFile=path.join(copy.cwd,records.ledger.index.path);
    const recordFile=path.join(path.dirname(indexFile),'records',digest(id)+'.json');
    const envelope=JSON.parse(fs.readFileSync(recordFile,'utf8')),index=JSON.parse(fs.readFileSync(indexFile,'utf8'));
    assert.equal(envelope.record.id,id);
    const {source}=physical(records,version,id),manifest=envelope.record.manifest;
    const legacySources=manifest.sources.filter(entry=>entry.id!==source.id);
    assert.equal(legacySources.length,manifest.sources.length-1,id);
    envelope.record.manifest=unwrap(bindSources({policyVersion:manifest.policyVersion,sources:legacySources}));
    const payloadBytes=Buffer.from(canonicalFact(payload)+'\n'),payloadHash=digest(payloadBytes);
    envelope.record.payloadBase64=payloadBytes.toString('base64');envelope.record.payloadHash=payloadHash;
    const envelopeBytes=Buffer.from(canonicalFact(envelope)+'\n');
    index.records.find(item=>item.id===id).sha256=digest(envelopeBytes);
    fs.writeFileSync(recordFile,envelopeBytes);fs.writeFileSync(indexFile,canonicalFact(index)+'\n');
    const confirmationFile=path.join(copy.metaRoot,'spec-confirmations',version+'.json');
    const confirmation=JSON.parse(fs.readFileSync(confirmationFile,'utf8'));
    if(confirmation.schema==='ait-final-confirmation/2'){
      const {instanceId,...request}=confirmation.request;
      confirmation.schema='ait-final-confirmation/1';confirmation.request={...request,creationMutationId:instanceId};
    }
    confirmation.result.acceptance.evidence=confirmation.result.acceptance.evidence.map(item=>item.id===id?evidence:item);
    fs.writeFileSync(confirmationFile,canonicalFact(confirmation)+'\n');
    return {payloadHash,recordFile};
  }
  // All selected results in a legacy confirmation belong to the legacy format.
  // Keep each actual run and its timestamps, hash and version binding from the copied fixture.
  for(const [version,history,selected] of [[versionB,updated,original],[versionC,unchanged,later]]){
    for(const item of history.acceptance.evidence.filter(item=>item.id!==selected.id)){
      replaceArchive(history.acceptance,version,item.id,physical(history.acceptance,version,item.id).payload,item);
    }
  }
  const saved=replaceArchive(updated.acceptance,versionB,original.id,{...originalPayload,evidence:{...legacy,attempt:1},logSha256},legacy);
  const pointer={version:versionB,recordId:original.id,payloadHash:saved.payloadHash};
  const inherited={...legacy,sourceFingerprint:later.sourceFingerprint,reason:'Reused from merged baseline '+versionB+' ('+later.id+')'};
  replaceArchive(unchanged.acceptance,versionC,later.id,{schema:'acceptance-reference/1',source:pointer,original:pointer,
    runId:later.runId,target:later.target,sourceFingerprint:later.sourceFingerprint,materialFingerprint:originalPayload.materialFingerprint,logSha256},inherited);
  const archived=tree(cwd);
  const source=unwrap(await queryHistory({project:copy,version:versionB}));
  const reference=unwrap(await queryHistory({project:copy,version:versionC}));
  assert.equal(source.acceptance.check.passed,true);assert.equal(reference.acceptance.check.passed,true);
  assert.deepEqual(source.acceptance.evidence.find(item=>item.runId===legacy.runId),legacy);
  assert.deepEqual(reference.acceptance.evidence.find(item=>item.runId===inherited.runId),inherited);
  assert.deepEqual(tree(cwd),archived);assert.equal(fs.existsSync(logRef),false);

  // A corrupt selected historical payload remains a real error, independently of its absent console output.
  fs.writeFileSync(saved.recordFile,'[broken historical execution record\n');
  const damaged=tree(cwd),bad=await queryHistory({project:copy,version:versionB});
  assert.equal(bad.ok,false);assert.equal(bad.code,'SOURCE_INVALID');assert.deepEqual(tree(cwd),damaged);
}

let roots=await design(versionA,1);await corruptions(versionA);await generate(versionA,roots);
const unrelated='untouched-by-ait.txt',unrelatedBytes='unrelated worktree content\n';
fs.writeFileSync(unrelated,unrelatedBytes);git(process.cwd(),['add','--',unrelated]);
await finish(versionA,true);
assert.equal(fs.readFileSync(unrelated,'utf8'),unrelatedBytes);
assert.equal(git(process.cwd(),['diff','--cached','--name-only']),unrelated);
assert.equal(git(process.cwd(),['ls-tree','HEAD','--',unrelated]),'');
const a={heads:heads(),docs:tree(path.resolve('project-docs','docs')),src:tree(path.resolve('src')),graph:await ok('graph.export')};
roots=await design(versionB,2);await generate(versionB,roots);const bHistory=await finish(versionB,false);
const b={heads:heads(),docs:tree(path.resolve('project-docs','docs')),src:tree(path.resolve('src')),graph:await ok('graph.export')};
assert.notDeepEqual(b.docs,a.docs);assert.notDeepEqual(b.src,a.src);
assert.equal(b.src['obsolete.mjs'],a.src['obsolete.mjs']);
roots=await design(versionC,3);assert.deepEqual(roots,[]);await generate(versionC,roots);const cHistory=await finish(versionC,false);
assert.equal(heads()[0],b.heads[0]);
assert.deepEqual(tree(path.resolve('project-docs','docs')),b.docs);assert.deepEqual(tree(path.resolve('src')),b.src);
await relocatedHistory(bHistory,cHistory);
let before=bytes(),history=unwrap(await read('queryHistory',{project}));
assert.deepEqual(history.versions.map(item=>item.version),[versionA,versionC,versionB]);
assert.equal(history.generation,null);assert.equal(history.acceptance,null);noGuidance(history);assert.deepEqual(bytes(),before);
const preview=await ok('version.revert',{version:versionA,preview:true});
assert.deepEqual(bytes(),before);assert.equal(preview.binding.docs_ref,versionA);
const restored=await ok('version.revert',{version:versionA,confirm:true,expectedFingerprint:preview.fingerprint});
assert.equal(restored.rollback.remote_changed,false);assert.deepEqual(heads(),a.heads);
assert.deepEqual(tree(path.resolve('project-docs','docs')),a.docs);assert.deepEqual(tree(path.resolve('src')),a.src);assert.deepEqual(await ok('graph.export'),a.graph);
assert.equal(fs.readFileSync(unrelated,'utf8'),unrelatedBytes);assert.equal(git(process.cwd(),['diff','--cached','--name-only']),unrelated);
for(const later of [versionB,versionC])assert.match(git(path.resolve('project-docs'),['rev-parse','refs/tags/'+later]),/^[a-f0-9]{40,64}$/);
await noActive();before=bytes();history=unwrap(await read('queryHistory',{project}));assert.deepEqual(history.versions.map(item=>item.version),[versionA]);
for(const later of [versionB,versionC]){
  assert.equal((await read('queryProjectState',{project,version:later})).code,'VERSION_NOT_FOUND');
  assert.equal((await read('queryHistory',{project,version:later})).code,'VERSION_NOT_FOUND');
}
assert.deepEqual(bytes(),before);
const returned=unwrap(await read('queryProjectState',{project,version:versionA}));
assert.equal(returned.version.phase,'merged');assert.equal(returned.acceptance.check.passed,true);assert.equal(returned.generation.check.passed,true);
assert.deepEqual(returned.generation,unwrap(await read('queryHistory',{project,version:versionA})).generation);
const next=await ok('version.create',{version:'v0.4'});assert.equal(next.version,'v0.4');
const active=unwrap(await readVersionHeader({project}));assert.equal(active.basedOn,versionA);
console.log(JSON.stringify({ok:true,reports,observations,returnedToA:true,retainedLaterTagNotActive:true,
  numericHistory:[versionA,versionC,versionB],corruptionCases:5,parentAndChildIndependent:true,relocatedHistory:true}));
`;

async function runReadviewLifecycle(script: string, project: Protocol.ProjectContext): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, pathToFileURL(path.join(SOURCE_ROOT, "dist", "src", "index.js")).href, JSON.stringify(project)], {
      cwd: project.cwd, env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    let stdout = "", stderr = "";
    child.stdout!.setEncoding("utf8"); child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (value: string) => { stdout += value; });
    child.stderr!.on("data", (value: string) => { stderr += value; });
    child.once("error", (error) => { activeChildren.delete(child); reject(error); });
    child.once("close", (status) => { activeChildren.delete(child); resolve({ status, stdout, stderr }); });
  });
}

describe("quality_version_readview_tests", () => {
  it("collects real quality and state groups without disabled tests and isolates its native project", { timeout: 120_000 }, async () => {
    const source = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
    expect(source).toContain('describe("unit_session_context"');
    expect(source).toMatch(/^describe\("module_versioning_version_readview_tests", \(\) => \{/m);
    expect(source).not.toMatch(/\b(?:it|describe)\.(?:skip|only|todo)\s*\(/);
    await fixture(async ({ root, home, project }) => {
      const relative = path.relative(SOURCE_ROOT, root);
      expect(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)).toBe(true); expect(os.homedir()).toBe(home);
      const before = tree(root);
      expect(await queryProjectState({ project, unknown: true } as Parameters<typeof queryProjectState>[0])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expect(tree(root)).toEqual(before);
    });
  });
});

describe("module_versioning_version_readview_tests", () => {
  it("reads all actual layer phases, independent parent failure, merged numeric history and rollback despite a retained later tag", { timeout: 600_000 }, async () => {
    await fixture(async ({ root, home, project }) => {
      useOriginalGraph(project);
      const script = path.join(home, "readview-lifecycle.mjs");
      fs.writeFileSync(script, READVIEW_FLOW_PLANNER + "\n" + READVIEW_FLOW_CONTROLLER);
      const result = await runReadviewLifecycle(script, project);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const report = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!);
      expect(report).toMatchObject({ ok: true, returnedToA: true, retainedLaterTagNotActive: true,
        numericHistory: ["v0.2", "v0.3", "v0.10"], corruptionCases: 5, parentAndChildIndependent: true, relocatedHistory: true });
      expect(report.reports.map((entry: { version: string }) => entry.version)).toEqual(["v0.2", "v0.10", "v0.3"]);
      for (const version of ["v0.2", "v0.10", "v0.3"]) {
        for (const phase of ["empty", "prd-creating", "prd-confirm", "fsd-creating", "fsd-confirm", "tdd-creating", "tdd-confirm", "version-confirmed"]) {
          expect(report.observations.some((entry: { version: string; phase?: string }) => entry.version === version && entry.phase === phase), version + ":" + phase).toBe(true);
        }
      }
      expect(fs.existsSync(path.join(root, "project-docs", "docs", "prd", "[PRD]-product.md"))).toBe(true);
    });
  });
  it("reads exact sources and actions for two same-file FSD targets across two PRD confirmations", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      const version = { kind: "version", id: VERSION } as const;
      useOriginalGraph(project);
      const prd = "[PRD]-readview_targets", fsd = "[FSD]-readview_targets";
      const consumerSource = prd + ":consumer", providerSource = prd + ":provider";
      const consumer = fsd + ":consumer", provider = fsd + ":provider", test = fsd + ":TEST";
      const prdIds = [prd, consumerSource, providerSource], fsdIds = [fsd, consumer, provider, test];
      const scopes = { prd: { kind: "prd", file: "prd/" + prd + ".md" },
        fsd: { kind: "fsd", file: "fsd/" + fsd + ".md", parent: prd } } as const;
      const request = "核对同一模块中提供方和使用方各自的确认来源与设计状态。";
      const emptyGraph = (): Specs.GraphDelta => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
        artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
        interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } });
      const snapshot = async () => data(await readMutationSnapshot({ project, version }), "read the current design and batch history");
      const review = async (layer: "prd" | "fsd") => data(await reviewLayer({ project, layer, scope: scopes[layer], request }),
        "discuss the actual " + layer + " file");
      const apply = async (layer: "prd" | "fsd", contextToken: string, decisions: Specs.Decision[], graph = emptyGraph()) => {
        const result = await applyLayerDecision({ project, layer, request, contextToken, changes: { decisions, graph } });
        return data(result, result.ok ? "apply " + layer + " decisions" : "apply " + layer + " decisions " + JSON.stringify(result.details?.issues));
      };
      const birth = async (layer: "prd" | "fsd", ids: string[], bodies: string[], graph: Specs.GraphDelta) => {
        const { file } = scopes[layer];
        graph.nodes.set = ids.map((id, index) => ({ id, file, layer, containingChunk: index === 0 ? null : ids[0]!,
          role: index === 0 ? "root" : id === test ? "test" : "responsibility" }));
        await apply(layer, (await review(layer)).contextToken, ids.map((id, index) => ({ id, action: "add",
          reason: "Establish an independently reviewable requirement or responsibility",
          content: "<!-- @id:" + id + " -->\n" + bodies[index], placement: { file, after: ids[index - 1] ?? null } })), graph);
      };
      const modify = (taken: Specs.MutationSnapshot, id: string, note: string, content?: string): Specs.Decision => {
        const chunk = taken.semantic.chunks.find((entry) => entry.id === id)!;
        const document = taken.semantic.documents.find(({ file }) => file === chunk.file)!;
        return { id, action: "modify", reason: note, before: { file: document.file, documentSha256: document.sha256,
          range: document.chunks.find((entry) => entry.id === id)! }, content: content ?? (chunk.content + "\n" + note + "\n") };
      };
      const body = (taken: Specs.MutationSnapshot, id: string) => taken.semantic.chunks.find((entry) => entry.id === id)!.content;
      const requirement = (title: string, responsibility: string) => "## " + title + "\n" +
        "**用户故事:** 作为维护者，我希望" + responsibility + "，以便保留独立的验收依据。\n" +
        "### 验收标准\n1. WHEN 查询该职责 THEN 系统 SHALL 返回其对应的确认来源。\n";
      const design = (title: string, symbol: string, text: string) =>
        "## " + title + "\n" + text + "\n### 对外接口\nexport function " + symbol + "(input: string): Promise<string>;\n";
      data(await openVersion({ project, version: VERSION }), "open the real version");
      await birth("prd", prdIds, ["## 来源产品\n展示真实的确认前后值。\n", requirement("使用方需求", "核对使用方的确认"),
        requirement("提供方需求", "核对提供方的确认")], emptyGraph());
      data(await confirmLayer({ project, layer: "prd" }), "confirm the initial requirements");
      const graph = emptyGraph();
      graph.add.push({ src: prd, dst: fsd, rel: "derives" }, { src: consumerSource, dst: consumer, rel: "derives" },
        { src: providerSource, dst: provider, rel: "derives" }, { src: consumer, dst: provider, rel: "depends_on" });
      const providerExport = { boundary: provider, symbol: "readConfirmation", definition: provider, implementation: provider };
      graph.interfaceExports.set.push(providerExport);
      graph.dependencyUses.set.push({ consumer, provider, symbols: ["readConfirmation"], boundaryConsumer: consumer, boundaryProvider: provider });
      await birth("fsd", fsdIds, [design("同文件的职责", "readModule", "定义两项可独立受理的职责。"),
        design("使用方职责", "readConsumer", "使用提供方契约核对确认来源。"),
        design("提供方职责", "readConfirmation", "提供所选确认的来源事实。"),
        design("模块 TEST", "verifyModule", "1. WHEN 分别受理两项职责 THEN 系统 SHALL 保留各自的来源与等待状态。")], graph);

      const sourceQuery = { project, version: VERSION, layer: "prd" } as const;
      const readBodies = (confirmationId: string) => readLayerConfirmations({ ...sourceQuery,
        sources: [{ confirmationId, sourceIds: [consumerSource, providerSource] }] });
      const confirmRequirements = async (consumerNote: string, providerNote: string) => {
        const before = await snapshot();
        data(await reopenLayer({ project, layer: "prd" }), "reopen the requirements with their bodies intact");
        await apply("prd", (await review("prd")).contextToken, [modify(before, consumerSource, consumerNote)]);
        const afterConsumer = await snapshot();
        await apply("prd", (await review("prd")).contextToken, [modify(afterConsumer, providerSource, providerNote)]);
        const after = await snapshot();
        const consumerBatch = afterConsumer.history!.batches.at(-1)!.id;
        const providerBatch = after.history!.batches.at(-1)!.id;
        expect(consumerBatch).not.toBe(providerBatch);
        data(await confirmLayer({ project, layer: "prd" }), "confirm the two independently applied requirements");
        const bytes = tree(root);
        const confirmations = data(await readLayerConfirmations({ ...sourceQuery, projection: "identities" }), "confirmed PRD identities");
        const confirmation = confirmations.at(-1)!;
        expect(confirmation.batchIds).toEqual([consumerBatch, providerBatch]);
        expect(confirmation.changedChunks).toEqual([consumerSource, providerSource]);
        const sources = data(await readBodies(confirmation.id), "read exact selected confirmation bodies");
        expect(sources).toHaveLength(1);
        const selected = sources[0]!;
        expect(selected.id).toBe(confirmation.id);
        const ids = [consumerSource, providerSource];
        expect(selected.before.chunks.map(({ id, content }) => [id, content])).toEqual(ids.map((id) => [id, body(before, id)]));
        expect(selected.after.chunks.map(({ id, content }) => [id, content])).toEqual(ids.map((id) => [id, body(after, id)]));
        expect(selected.after.chunks[0]!.content).toContain(consumerNote);
        expect(selected.after.chunks[1]!.content).toContain(providerNote);
        expect(tree(root)).toEqual(bytes);
        return { confirmation, selected, consumerBatch, providerBatch };
      };

      type Target = NonNullable<PendingScope["targets"]>[number];
      const observe = async (phase: "prd-confirm" | "fsd-creating", providerAction: "add" | "modify", expected: Target[]) => {
        const bytes = tree(root);
        const state = data(await queryProjectState({ project }), "query detailed project state");
        const detailed = data(await readVersionSnapshot({ project, version: VERSION }), "query recorded chunk actions");
        const session = await executeOperation(root, "session.get", undefined);
        const inspection = await executeOperation(root, "version.inspect", { version: VERSION }) as VersionInspection & EvolutionInspection;
        expect(detailed).toMatchObject({ version: VERSION, phase, basedOn: null });
        expect(state.version?.chunkStates).toEqual(detailed.chunkStates);
        expect(detailed.chunkStates.map(({ id, layer, action }) => ({ id, layer, action })).sort((a, b) => a.id.localeCompare(b.id)))
          .toEqual([{ id: prd, layer: "prd", action: "add" }, { id: consumerSource, layer: "prd", action: "modify" },
            { id: providerSource, layer: "prd", action: "modify" }, ...fsdIds.map((id) => ({ id, layer: "fsd", action: id === provider ? providerAction : "add" }))]
            .sort((a, b) => a.id.localeCompare(b.id)));
        expect(state.layers.find(({ layer }) => layer === "prd")?.committed).toEqual(expect.arrayContaining([consumerSource, providerSource]));
        expect(state.layers.find(({ layer }) => layer === "fsd")).toEqual({ layer: "fsd", working: [...fsdIds].sort(), staged: [], committed: [] });
        for (const row of state.layers) {
          for (const actionState of ["working", "staged", "committed"] as const) {
            const ids = detailed.chunkStates.filter(({ layer, state }) => layer === row.layer && state === actionState).map(({ id }) => id);
            expect(row[actionState]).toEqual(ids.sort());
          }
        }
        const counts = Object.fromEntries(state.layers.map(({ layer, working, staged, committed }) =>
          [layer, { working: working.length, staged: staged.length, committed: committed.length }]));
        expect(session).toMatchObject({ active_version: VERSION, phase, baseline_empty: true });
        expect(session).toHaveProperty("layers", counts);
        expect(inspection).toMatchObject({ version: VERSION, phase, based_on: null });
        expect(inspection.evolution!.pending.filter(({ file, targets }) => file === scopes.fsd.file && targets !== undefined)
          .map(({ file, root_id, layer, causes, targets }) => ({ file, root_id, layer, causes, targets })))
          .toEqual(expected.map((target) => ({ file: scopes.fsd.file, root_id: fsd, layer: "fsd", causes: [target.id], targets: [target] })));
        expect(tree(root)).toEqual(bytes);
        return detailed.chunkStates;
      };
      const targets = ({ confirmation, consumerBatch, providerBatch }: Awaited<ReturnType<typeof confirmRequirements>>): [Target, Target] => [
        { id: consumer, state: "blocked", blocked_by: [provider], sources: [
          { source_id: consumerSource, confirmation_id: confirmation.id, batch_id: consumerBatch }] },
        { id: provider, state: "ready", blocked_by: [], sources: [
          { source_id: providerSource, confirmation_id: confirmation.id, batch_id: providerBatch }] },
      ];
      const ready = (target: Target): Target => ({ ...target, state: "ready", blocked_by: [] });
      const accept = async (id: string, decisions: Specs.Decision[], graph = emptyGraph()) => {
        const discussion = await review("fsd");
        expect(discussion.input.requiredDecisions).toEqual([id]);
        await apply("fsd", discussion.contextToken, decisions, graph);
      };

      const first = await confirmRequirements("Use the first independent consumer criterion.", "Publish the first provider criterion.");
      const [firstConsumer, firstProvider] = targets(first);
      await observe("prd-confirm", "add", [firstConsumer, firstProvider]);
      const beforeProvider = await snapshot();
      const originalSignature = "export function readConfirmation(input: string): Promise<string>;";
      const revisedSignature = 'export function readConfirmation(input: string, projection?: "identities" | "bodies"): Promise<string>;';
      const providerText = body(beforeProvider, provider);
      expect(providerText).toContain(originalSignature + "\n");
      expect(beforeProvider.semantic.interfaceExports).toEqual([{ ...providerExport, contractSha256: hash(Buffer.from(originalSignature + "\n")) }]);
      const revisedGraph = emptyGraph();
      revisedGraph.interfaceExports.set.push(providerExport);
      await accept(provider, [modify(beforeProvider, provider, "Publish the accepted provider signature.",
        providerText.replace(originalSignature, revisedSignature))], revisedGraph);
      const afterProvider = await snapshot();
      expect(body(afterProvider, provider)).toContain(revisedSignature + "\n");
      expect(afterProvider.semantic.interfaceExports).toEqual([{ ...providerExport, contractSha256: hash(Buffer.from(revisedSignature + "\n")) }]);
      expect(afterProvider.semantic.dependencyUses).toEqual(beforeProvider.semantic.dependencyUses);
      const firstActions = await observe("fsd-creating", "modify", [ready(firstConsumer)]);
      await accept(consumer, []);
      expect(await observe("fsd-creating", "modify", [])).toEqual(firstActions);

      const second = await confirmRequirements("Use the second independent consumer criterion.", "Publish the second provider criterion.");
      expect(second.confirmation.id).not.toBe(first.confirmation.id);
      expect(second.selected.before.chunks.map(({ id, content }) => [id, content]))
        .toEqual(first.selected.after.chunks.map(({ id, content }) => [id, content]));
      const bytes = tree(root);
      expect(data(await readBodies(first.confirmation.id), "first confirmation still selects its own historical source")).toEqual([first.selected]);
      expect(tree(root)).toEqual(bytes);
      const [secondConsumer, secondProvider] = targets(second);
      const secondActions = await observe("prd-confirm", "modify", [secondConsumer, secondProvider]);
      await accept(provider, []);
      expect(await observe("fsd-creating", "modify", [ready(secondConsumer)])).toEqual(secondActions);
      await accept(consumer, []);
      expect(await observe("fsd-creating", "modify", [])).toEqual(secondActions);
    });
  });
  it("reads direct file owners and sparse changes from the selected working and merged graphs", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      const prd = "[PRD]-readview_roles", requirement = prd + ":format";
      const parent = "[FSD]-readview_roles", parentDuty = parent + ":display", parentTest = parent + ":TEST";
      const leaf = "[FSD]-readview_roles-display", leafDuty = leaf + ":format", leafTest = leaf + ":TEST";
      const implementation = "[TDD]-readview_format", format = implementation + ":format", unitTest = implementation + ":TEST";
      const prdFile = "prd/" + prd + ".md", parentFile = "fsd/" + parent + ".md";
      const leafFile = "fsd/" + leaf + ".md", tddFile = "tdd/" + implementation + ".md";
      const implementationPath = "src/readview-format.cjs", unitPath = "tests/readview-format-unit.cjs";
      const leafPath = "tests/readview-display-module.cjs", parentPath = "tests/readview-root-module.cjs";
      const request = "对普通制品、文件单测和两层模块验收分别核对实际文件、状态及历史。";
      const version = { kind: "version", id: VERSION } as const;
      const work = { kind: "version", id: "v1.1" } as const;
      const baseline = { kind: "baseline" } as const;
      const snapshot = async (selected: Protocol.VersionRef) =>
        data(await readSpecSnapshot({ project, version: selected }), "read graph for " + JSON.stringify(selected));
      const emptyGraph = (): Specs.GraphDelta => ({ nodes: { set: [], remove: [] }, add: [], remove: [],
        artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
        interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } });
      const coverage = (test: string, kind: Specs.TestCoverage["kind"], subject: string, run: string): Specs.TestCoverage => ({
        test, kind, subjects: [subject], testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: run, scenario: null }],
      });
      const writeDesign = async (scope: Parameters<typeof reviewLayer>[0]["scope"], graph: Specs.GraphDelta,
        chunks: { id: string; role: Specs.NodeFact["role"]; body: string }[]) => {
        const layer = scope.kind === "decompose" ? "fsd" : scope.kind;
        const input = { project, layer, request };
        const discussion = data(await reviewLayer({ ...input, scope }), "discuss " + scope.file);
        graph.nodes.set = chunks.map(({ id, role }) => ({ id, file: scope.file, layer, role,
          containingChunk: role === "root" ? null : chunks[0]!.id }));
        const decisions: Specs.Decision[] = chunks.map(({ id, body }, index) => ({ id, action: "add", reason: request,
          placement: { file: scope.file, after: chunks[index - 1]?.id ?? null }, content: "<!-- @id:" + id + " -->\n" + body + "\n" }));
        data(await applyLayerDecision({ ...input, contextToken: discussion.contextToken, changes: { graph, decisions } }),
          "apply " + scope.file);
      };
      const confirm = async (layer: Protocol.Layer) => {
        expect(data(await confirmLayer({ project, layer }), "confirm " + layer).phase).toBe(layer + "-confirm");
      };
      const versionStatus = (id: string) => executeOperation(root, "version.status", { version: id }) as Promise<VersionStatus>;
      const generationStatus = (id: string) => executeOperation(root, "generation.status", { version: id }) as Promise<GenerationStatus>;
      const inspect = (id: string) => executeOperation(root, "version.inspect", { version: id }) as Promise<VersionInspection & EvolutionInspection>;

      expect(await snapshot(baseline)).toMatchObject({ graphSchema: "ait-specgraph/2", chunks: [], artifacts: [], testCoverage: [] });
      data(await openVersion({ project, version: VERSION }), "open the new-format project");
      await writeDesign({ kind: "prd", file: prdFile }, emptyGraph(), [
        { id: prd, role: "root", body: "## 规格状态产品\n按实际文件展示来源。" },
        { id: requirement, role: "responsibility", body: "## 显示阶段\n**用户故事:** 作为维护者，我希望读取阶段与其证明文件。\n### 验收标准\n1. WHEN 阶段已确认 THEN 系统 SHALL 显示其实际状态。" },
      ]);
      await confirm("prd");
      const parentCoverage = coverage(parentTest, "module", parentDuty, "readview_parent");
      const parentGraph = emptyGraph();
      parentGraph.add.push({ src: prd, dst: parent, rel: "derives" });
      parentGraph.artifactBindings.set.push({ owner: parentTest, target: parentPath });
      parentGraph.testCoverage.set.push(parentCoverage);
      await writeDesign({ kind: "fsd", file: parentFile, parent: prd }, parentGraph, [
        { id: parent, role: "root", body: "## 版本状态模块\n### 对外接口\n" },
        { id: parentDuty, role: "responsibility", body: "## 展示子模块\n子模块负责格式化阶段。\n### 对外接口\n" },
        { id: parentTest, role: "test", body: "## TEST 根模块验收\n1. WHEN 组合阶段显示 THEN 验收 SHALL 核对两个阶段的完整输出顺序。\n### 对外接口\n" },
      ]);
      const leafCoverage = coverage(leafTest, "module", leafDuty, "readview_leaf");
      const leafGraph = emptyGraph();
      leafGraph.add.push({ src: parentDuty, dst: leaf, rel: "decomposes" });
      leafGraph.artifactBindings.set.push({ owner: leafTest, target: leafPath });
      leafGraph.testCoverage.set.push(leafCoverage, { ...parentCoverage, childTests: [leafTest] });
      await writeDesign({ kind: "decompose", file: leafFile, parent: parentDuty, childRoot: leaf }, leafGraph, [
        { id: leaf, role: "root", body: "## 显示模块\n### 对外接口\n" },
        { id: leafDuty, role: "responsibility", body: "## 阶段格式\n显示已确认或工作中的阶段。\n### 对外接口\n" },
        { id: leafTest, role: "test", body: "## TEST 叶模块验收\n1. WHEN 格式化阶段 THEN 验收 SHALL 核对阶段文本及非法输入。\n### 对外接口\n" },
      ]);
      await confirm("fsd");
      const tddGraph = emptyGraph();
      tddGraph.add.push({ src: leafDuty, dst: implementation, rel: "details" });
      tddGraph.artifactBindings.set.push({ owner: implementation, target: implementationPath }, { owner: unitTest, target: unitPath });
      tddGraph.testCoverage.set.push(coverage(unitTest, "unit", implementation, "readview_unit"), { ...leafCoverage, unitTargets: [unitTest] });
      const tddScope = { kind: "tdd", file: tddFile, parent: leafDuty } as const;
      await writeDesign(tddScope, tddGraph, [
        { id: implementation, role: "root", body: "## 阶段显示文件\n严格接收字符串阶段名称。" },
        { id: format, role: "responsibility", body: "## 结果格式\n返回 stage: 前缀和原阶段名称。" },
        { id: unitTest, role: "test", body: "## TEST 文件验证\n1. WHEN 输入 confirmed THEN 单测 SHALL 核对精确的 stage:confirmed 输出。" },
      ]);
      // The implementation birth supplies unit coverage for the existing leaf TEST. Confirm the affected designs through their own scopes.
      data(await reopenLayer({ project, layer: "fsd" }), "reopen module coverage for its newly linked unit");
      await writeDesign({ kind: "fsd", file: parentFile, parent: prd }, emptyGraph(), []);
      await writeDesign({ kind: "decompose", file: leafFile, parent: parentDuty, childRoot: leaf }, emptyGraph(), []);
      await confirm("fsd");
      await writeDesign(tddScope, emptyGraph(), []);
      await confirm("tdd");

      const subjects = [prd, requirement, parent, parentDuty, parentTest, leaf, leafDuty, leafTest, implementation, format, unitTest].sort();
      const working = data(await queryProjectState({ project }), "working version state after design");
      expect(working.version?.chunkStates.map(({ id, state, action }) => [id, state, action]).sort())
        .toEqual(subjects.map((id) => [id, "committed", "add"]));
      const workingStatus = await versionStatus(VERSION);
      expect(workingStatus).toMatchObject({ phase: "tdd-confirm", graph_schema: "ait-specgraph/2" });
      expect(workingStatus.by_action).toEqual({ add: 11 });
      expect([...workingStatus.committed].sort()).toEqual(subjects);
      const activeGraph = await snapshot(version);
      expect(activeGraph.edges).toEqual(expect.arrayContaining([
        { src: prd, dst: parent, rel: "derives" }, { src: parentDuty, dst: leaf, rel: "decomposes" },
        { src: leafDuty, dst: implementation, rel: "details" },
      ]));
      expect(activeGraph.edges).toHaveLength(3);
      expect(activeGraph.chunks.filter(({ file }) => file === tddFile).map(({ id, role, containingChunk }) => ({ id, role, containingChunk })))
        .toEqual(expect.arrayContaining([
          { id: implementation, role: "root", containingChunk: null }, { id: format, role: "responsibility", containingChunk: implementation },
          { id: unitTest, role: "test", containingChunk: implementation },
        ]));
      expect(activeGraph.testCoverage).toEqual(expect.arrayContaining([
        { ...parentCoverage, childTests: [leafTest] }, { ...leafCoverage, unitTargets: [unitTest] },
        coverage(unitTest, "unit", implementation, "readview_unit"),
      ]));
      expect(activeGraph.testCoverage).toHaveLength(3);
      const artifacts = [
        { id: implementation, file: tddFile, target: implementationPath, kind: "tdd-root", bytes:
          "exports.format = stage => { if (typeof stage !== 'string') throw new TypeError('stage'); return 'stage:' + stage; };\n" },
        { id: unitTest, file: tddFile, target: unitPath, kind: "tdd-test", bytes:
          "require('node:assert/strict').equal(require('../src/readview-format.cjs').format('confirmed'), 'stage:confirmed');\n" },
        { id: leafTest, file: leafFile, target: leafPath, kind: "fsd-test", bytes:
          "const assert = require('node:assert/strict'); const { format } = require('../src/readview-format.cjs'); assert.equal(format('working'), 'stage:working'); assert.throws(() => format(null), TypeError);\n" },
        { id: parentTest, file: parentFile, target: parentPath, kind: "fsd-test", bytes:
          "const assert = require('node:assert/strict'); const { format } = require('../src/readview-format.cjs'); assert.equal(['working', 'confirmed'].map(format).join(' / '), 'stage:working / stage:confirmed');\n" },
      ] as const;
      const ownerFields = (artifact: (typeof artifacts)[number]) => ({ owner_chunk_id: artifact.id, owner_file: artifact.file,
        owner_kind: artifact.kind, target_file: artifact.target });
      const assertGeneration = async (id: string, generated: boolean) => {
        const status = await generationStatus(id);
        expect(status.items).toHaveLength(artifacts.length);
        for (const artifact of artifacts) {
          const item = status.items.find(({ target_file }) => target_file === artifact.target);
          expect(item).toMatchObject({ ...ownerFields(artifact), receipt_present: generated,
            delivery_present: generated, artifact_state: generated ? "loaded" : "absent" });
          if (artifact.kind === "tdd-root") expect(item).toHaveProperty("tdd_root", implementation);
          else expect(item).not.toHaveProperty("tdd_root");
        }
      };
      await assertGeneration(VERSION, false);
      for (const artifact of artifacts) {
        const delivery = await executeOperation(root, "delivery.prepare", { version: VERSION, ownerChunkId: artifact.id }) as MemoryDelivery;
        expect(delivery).toMatchObject(ownerFields(artifact));
        const target = path.join(root, artifact.target);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, artifact.bytes);
        const receipt = await executeOperation(root, "generation.registerReceipt", { generationToken: delivery.generation_token });
        expect(receipt).toMatchObject({ ...ownerFields(artifact), artifact_sha256: hash(Buffer.from(artifact.bytes)) });
      }
      await assertGeneration(VERSION, true);
      const current = data(await queryProjectState({ project }), "current evidence for direct owners");
      expect(current.generation?.receipts.map(({ owner, ownerFile, target, artifactAction }) => ({ owner, ownerFile, target, artifactAction })))
        .toEqual(expect.arrayContaining(artifacts.map(({ id, file, target }) => ({ owner: id, ownerFile: file, target, artifactAction: "write" }))));
      expect(current.generation?.receipts).toHaveLength(artifacts.length);
      const runs = [
        { id: "readview_unit", testChunkId: unitTest, target: unitPath },
        { id: "readview_leaf", testChunkId: leafTest, target: leafPath },
        { id: "readview_parent", testChunkId: parentTest, target: parentPath },
      ];
      const requiredRuns = runs.map(({ id, testChunkId }) => ({ id, test_chunk: testChunkId, scenario_chunk: null }));
      const currentRuns = (await inspect(VERSION)).acceptance?.required_runs;
      expect(currentRuns).toEqual(expect.arrayContaining(requiredRuns));
      expect(currentRuns).toHaveLength(runs.length);
      expect(currentRuns?.every((run) => !Object.hasOwn(run, "test_tdd_root"))).toBe(true);
      await executeOperation(root, "acceptance.set", { command: "node", plan: { protocol: "spec-evolution/1", version: VERSION,
        runs: runs.map(({ id, testChunkId, target }) => ({ id, testChunkId, command: '"' + process.execPath + '" "' + target + '"' })) } });
      expect(await executeOperation(root, "version.confirm", { version: VERSION })).toMatchObject({
        acceptance: { ran: true, passed: true, exitCode: 0 },
      });
      await executeOperation(root, "version.merge", { version: VERSION });
      expect((await snapshot(baseline)).artifacts).toEqual(activeGraph.artifacts);
      data(await openVersion({ project, version: work.id }), "open a working version from the merged direct graph");
      const opened = await versionStatus(work.id);
      expect(opened).toMatchObject({ phase: "empty", graph_schema: "ait-specgraph/2", working: [], committed: [] });
      expect(opened.by_action).toEqual({});
      const inherited = await snapshot(work);
      const priorChunk = inherited.chunks.find(({ id }) => id === requirement);
      const priorDocument = inherited.documents.find(({ file }) => file === prdFile);
      const range = priorDocument?.chunks.find(({ id }) => id === requirement);
      if (priorChunk === undefined || priorDocument === undefined || range === undefined) {
        throw new Error("The selected parent has no exact source for the requirement");
      }
      const nextRequest = "在原需求身份上补充工作阶段的表现。";
      const discussion = data(await reviewLayer({ project, layer: "prd", request: nextRequest, scope: { kind: "prd", file: prdFile } }),
        "discuss the inherited requirement in the next version");
      data(await applyLayerDecision({ project, layer: "prd", request: nextRequest, contextToken: discussion.contextToken, changes: {
        decisions: [{ id: requirement, action: "modify", reason: nextRequest,
          before: { file: prdFile, documentSha256: priorDocument.sha256, range },
          content: priorChunk.content + "\n明确保留工作阶段的原名称。\n" }], graph: emptyGraph(),
      } }), "modify only the concrete requirement");
      const readBefore = tree(root);
      const nextStatus = await versionStatus(work.id);
      expect(nextStatus).toMatchObject({ phase: "prd-creating", graph_schema: "ait-specgraph/2", working: [requirement], committed: [] });
      expect(nextStatus.by_action).toEqual({ modify: 1 });
      const mergedStatus = await versionStatus(VERSION);
      expect(mergedStatus).toMatchObject({ phase: "merged", graph_schema: "ait-specgraph/2" });
      expect(mergedStatus.by_action).toEqual({ add: 11 });
      expect([...mergedStatus.committed].sort()).toEqual(subjects);
      const currentGraph = await snapshot(work), archivedGraph = await snapshot(version);
      expect(currentGraph.artifacts).toEqual(activeGraph.artifacts);
      expect(archivedGraph.testCoverage).toEqual(activeGraph.testCoverage);
      expect(currentGraph.chunks.find(({ id }) => id === requirement)?.content).toContain("明确保留工作阶段的原名称。");
      expect(archivedGraph.chunks.find(({ id }) => id === requirement)?.content).toBe(priorChunk.content);
      expect(data(await queryProjectState({ project }), "active inherited version").version).toMatchObject({ version: work.id, basedOn: VERSION });
      const historical = data(await queryHistory({ project, version: VERSION }), "explicit history while another version is active");
      expect(historical.versions.find(({ version: id }) => id === VERSION)).toMatchObject({ phase: "merged", basedOn: null });
      expect(historical.generation?.receipts).toEqual(current.generation?.receipts);
      expect((await inspect(VERSION)).acceptance).toMatchObject({ complete: true, required_runs: expect.arrayContaining(requiredRuns),
        evidence: expect.arrayContaining(runs.map(({ id, testChunkId }) => expect.objectContaining({
          run_id: id, test_chunk: testChunkId, status: "passed", exit_code: 0,
        }))),
      });
      await assertGeneration(VERSION, true);
      const inheritedArtifacts = (await generationStatus(work.id)).items;
      expect(inheritedArtifacts).toHaveLength(artifacts.length);
      for (const artifact of artifacts) {
        expect(inheritedArtifacts.find(({ target_file }) => target_file === artifact.target)).toMatchObject(ownerFields(artifact));
      }
      expect(tree(root)).toEqual(readBefore);
    });
  });
});

describe("unit_session_context", () => {
  it("returns an explicit empty no-active state and lightweight empty history without creating a panel", { timeout: 120_000 }, async () => {
    await fixture(async ({ root, project }) => {
      const before = tree(root), state = data(await queryProjectState({ project }), "no-active state");
      expect(state).toMatchObject({ project: { projectModel: "spec-evolution/1", specificationState: "empty" }, version: null,
        layers: [], generation: null, acceptance: null });
      expect(await queryProjectState({ project })).toEqual({ ok: true, data: state });
      expect(await executeOperation(root, "session.get", undefined)).toMatchObject({ active_version: null,
        phase: null, baseline_empty: true, layers: Object.fromEntries(["prd", "fsd", "tdd"].map(
          (layer) => [layer, { working: 0, staged: 0, committed: 0 }])) });
      expect(await queryHistory({ project })).toEqual({ ok: true, data: { versions: [], generation: null, acceptance: null } });
      noGuidance(state); expect(tree(root)).toEqual(before); expect(before.some(([file]) => file.endsWith("/state.md"))).toBe(false);
    });
  });

  it("selects actual version metadata and ignores large unregistered archived payloads rather than choosing the largest directory", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      data(await openVersion({ project, version: "v0.2" }), "actual low-number active version");
      const archiveRoot = path.join(root, "project-docs", "versions", "v999.999", "legacy-analysis-residue");
      fs.mkdirSync(archiveRoot, { recursive: true });
      const body = "unregistered archive is not a version header 雪\n".repeat(8192);
      for (let index = 0; index < 8; index++) fs.writeFileSync(path.join(archiveRoot, "payload-" + index + ".json"), body + String(index));
      const before = tree(root), originalOpen = fs.promises.open.bind(fs.promises), reads: string[] = [];
      const originalRead = fs.readFileSync;
      const syncRead = vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
        if (path.resolve(String(args[0])).startsWith(archiveRoot + path.sep)) reads.push(String(args[0]));
        return Reflect.apply(originalRead, fs, args);
      }) as typeof fs.readFileSync);
      const spy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
        if (path.resolve(String(args[0])).startsWith(archiveRoot + path.sep)) reads.push(String(args[0]));
        return originalOpen(...args);
      });
      try {
        const state = data(await queryProjectState({ project }), "actual selected metadata version");
        expect(state.version?.version).toBe("v0.2"); expect(state.layers).toEqual(["prd", "fsd", "tdd"].map((layer) => ({ layer, working: [], staged: [], committed: [] })));
        expect(data(await queryHistory({ project }), "history ignores unregistered residue").versions.map((entry) => entry.version)).toEqual(["v0.2"]);
        expect(reads).toEqual([]);
      } finally { spy.mockRestore(); syncRead.mockRestore(); }
      expect(tree(root)).toEqual(before);
      expect(await queryProjectState({ project, version: "v9.0" })).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND" });
      expect(await queryHistory({ project, version: "v9.0" })).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND" });
      expect(tree(root)).toEqual(before);
    });
  });

  it("defers generation and acceptance ledgers in default history while explicit selected history reads real evidence", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      data(await openVersion({ project, version: VERSION }), "actual selected history source");
      const before = tree(root), spy = vi.spyOn(Registry, "readRecords");
      // A real empty ledger returns without opening a file; observe its read provider.
      const selectedEvidence = (input: Parameters<typeof Registry.readRecords>[0]) => input.version === VERSION && (input.kind === "generation" || input.kind === "acceptance");
      try {
        const summary = data(await queryHistory({ project }), "default lightweight owner history");
        expect(summary.versions.map((entry) => entry.version)).toEqual([VERSION]); expect(summary.generation).toBeNull(); expect(summary.acceptance).toBeNull();
        expect(spy.mock.calls.filter(([input]) => selectedEvidence(input))).toEqual([]);
        const session = await executeOperation(root, "session.get", undefined);
        expect(session).toMatchObject({ project_root: root, active_version: VERSION, phase: "empty", baseline_empty: true,
          layers: { prd: { working: 0, staged: 0, committed: 0 }, fsd: { working: 0, staged: 0, committed: 0 }, tdd: { working: 0, staged: 0, committed: 0 } } });
        expect(session).not.toHaveProperty("pending_origins");
        expect(await executeOperation(root, "session.get", undefined)).toEqual(session);
        expect(spy.mock.calls.filter(([input]) => selectedEvidence(input))).toEqual([]); spy.mockClear();
        const selected = data(await queryHistory({ project, version: VERSION }), "explicit complete selected evidence");
        expect(selected.generation).not.toBeNull(); expect(selected.acceptance).not.toBeNull();
        expect(spy.mock.calls.some(([input]) => selectedEvidence(input))).toBe(true); spy.mockClear();
        const state = data(await queryProjectState({ project }), "explicit detailed state at the same active version");
        expect(state.version?.version).toBe(VERSION);
        expect(state.generation).not.toBeNull(); expect(state.acceptance).not.toBeNull();
        expect(spy.mock.calls.filter(([input]) => selectedEvidence(input)).map(([input]) => input.kind))
          .toEqual(expect.arrayContaining(["generation", "acceptance"]));
        noGuidance(selected);
      } finally { spy.mockRestore(); }
      expect(tree(root)).toEqual(before);
    });
  });

  it("projects real working and committed PRD decisions and preserves current bodies when reopened", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      data(await openVersion({ project, version: VERSION }), "actual PRD version");
      const prd = "[PRD]-readview", requirement = prd + ":need", file = "prd/[PRD]-readview.md", request = "完整讨论并逐项核对只读版本事实和分层状态。";
      const graph: Specs.GraphDelta = { nodes: { set: [{ id: prd, file, layer: "prd", containingChunk: null, role: "root" },
        { id: requirement, file, layer: "prd", containingChunk: prd, role: "responsibility" }], remove: [] }, add: [], remove: [],
        artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] }, interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } };
      const discussion = data(await reviewLayer({ project, layer: "prd", request, scope: { kind: "prd", file } }), "actual full PRD discussion");
      data(await applyLayerDecision({ project, layer: "prd", request, contextToken: discussion.contextToken,
        changes: { graph, decisions: [{ id: prd, action: "add", reason: "定义实际产品边界", placement: { file, after: null }, content: "<!-- @id:" + prd + " -->\n## 版本事实产品\n只读展示真实版本和来源。\n" },
          { id: requirement, action: "add", reason: "逐项定义可观察状态", placement: { file, after: prd }, content: "<!-- @id:" + requirement + " -->\n## 状态需求\n**用户故事:** 作为维护者，我希望读取真实层状态，以便区分未完成工作。\n### 验收标准\n1. WHEN 查询版本 THEN 系统 SHALL 保留真实 working 与 committed 状态。\n" }] } }), "apply actual complete PRD decisions");
      const working = data(await queryProjectState({ project }), "working PRD facts");
      expect(working.version?.phase).toBe("prd-creating"); expect(working.layers.find((row) => row.layer === "prd")).toEqual({ layer: "prd", working: [prd, requirement], staged: [], committed: [] });
      data(await confirmLayer({ project, layer: "prd" }), "actual PRD confirmation");
      const before = tree(root), committed = data(await queryProjectState({ project }), "committed real PRD facts");
      expect(committed.version?.phase).toBe("prd-confirm"); expect(committed.layers.find((row) => row.layer === "prd")).toEqual({ layer: "prd", working: [], staged: [], committed: [prd, requirement] });
      expect(committed.generation?.deliveries).toEqual([]); expect(committed.generation?.receipts).toEqual([]);
      expect(committed.acceptance?.check.passed).toBe(false);
      const actual = data(await readMutationSnapshot({ project, version: { kind: "version", id: VERSION } }), "actual graph layer source");
      for (const row of committed.layers) for (const id of [...row.working, ...row.staged, ...row.committed])
        expect(actual.semantic.chunks.find((chunk) => chunk.id === id)?.layer).toBe(row.layer);
      noGuidance(committed); expect(tree(root)).toEqual(before);
      const currentPath = path.join(root, "project-docs", "versions", VERSION, file), currentBody = fs.readFileSync(currentPath);
      const unlocked = data(await reopenLayer({ project, layer: "prd" }), "actual PRD reopen");
      expect(unlocked.restoredFiles).toEqual([]); expect(fs.readFileSync(currentPath)).toEqual(currentBody);
      const reopened = data(await queryProjectState({ project }), "reopened actual batch facts");
      expect(reopened.version?.phase).not.toBe("prd-confirm"); expect(reopened.layers.find((row) => row.layer === "prd")?.committed).toEqual([]);
    });
  });

  it("rejects multiple active and corrupt metadata instead of returning an empty or arbitrary project", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      data(await openVersion({ project, version: VERSION }), "actual source before negative header corruption");
      const metadata = path.join(project.metaRoot, "versions", VERSION + ".yaml"), original = fs.readFileSync(metadata), other = path.join(project.metaRoot, "versions", "v2.0.yaml");
      try {
        const copied = original.toString("utf8").replace(/^version:.*$/m, "version: v2.0"); expect(copied).not.toBe(original.toString("utf8"));
        fs.writeFileSync(other, copied);
        const conflicted = tree(root);
        expect(await queryProjectState({ project })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT" });
        await expect(executeOperation(root, "session.get", undefined)).rejects.toMatchObject({ code: "ACTIVE_VERSION_CONFLICT" });
        expect(tree(root)).toEqual(conflicted);
      } finally { if (fs.existsSync(other)) fs.unlinkSync(other); }
      try {
        fs.writeFileSync(metadata, "negative fault: [broken metadata\n"); const corrupted = tree(root);
        expect((await queryProjectState({ project })).ok).toBe(false); expect((await queryHistory({ project })).ok).toBe(false);
        await expect(executeOperation(root, "session.get", undefined)).rejects.toMatchObject({ code: "SOURCE_INVALID" });
        expect(tree(root)).toEqual(corrupted);
      } finally { fs.writeFileSync(metadata, original); }
      // Negative source fault: pending-origin metadata is relevant even to the lightweight summary.
      const pending = path.join(project.metaRoot, "spec-retiring", VERSION + ".json");
      const previous = fs.existsSync(pending) ? fs.readFileSync(pending) : null;
      fs.mkdirSync(path.dirname(pending), { recursive: true });
      try {
        fs.writeFileSync(pending, JSON.stringify({ schema: "ait-spec-retiring/2", continuation: { origins: "invalid" } }));
        const corrupted = tree(root);
        await expect(executeOperation(root, "session.get", undefined)).rejects.toMatchObject({ code: "SOURCE_INVALID" });
        expect(tree(root)).toEqual(corrupted);
      } finally {
        if (previous === null) fs.unlinkSync(pending); else fs.writeFileSync(pending, previous);
      }
      expect(data(await readVersionSnapshot({ project }), "original source restored after negative fault").version).toBe(VERSION);
    });
  });

  it("counts all three persisted legacy index states and preserves its recorded actions", async () => {
    // A schema-valid legacy reader unit fixture. New lifecycle phases are
    // exercised separately above; this does not forge merged or passed facts.
    const cwd = fs.mkdtempSync(path.join(TEMP, "ait-readview-legacy-")); owned.add(cwd);
    const root = { cwd, root: path.join(cwd, "project-docs"), docs: path.join(cwd, "project-docs", "docs"), meta: path.join(cwd, "project-docs", ".meta") };
    for (const layer of ["prd", "fsd", "tdd"]) fs.mkdirSync(path.join(root.docs, layer), { recursive: true });
    fs.mkdirSync(path.join(root.meta, "versions"), { recursive: true });
    const indexes = new IndexManager(root); indexes.rebuildBaseline();
    new VersionManager(root).versionCreate(VERSION);
    const index = indexes.loadVersionIndex(VERSION);
    index.chunks = VersionIndexSchema.parse({ version_name: VERSION, chunks: (["prd", "fsd", "tdd"] as const).flatMap((layer) =>
      (["working", "staged", "committed"] as const).map((state) => {
        const id = "[" + layer.toUpperCase() + "]-readview_legacy_" + state, file = layer + "/" + id;
        const source = path.join(root.root, "versions", VERSION, file + ".md");
        fs.mkdirSync(path.dirname(source), { recursive: true });
        fs.writeFileSync(source, "<!-- @id:" + id + " -->\n## " + id + "\nHistorical reader source.\n");
        const action = layer === "tdd" && state === "committed" ? "delete" : layer === "fsd" ? "modify" : "add";
        return { id, action, state, ...(action === "delete" ? { file: null, heading: null, level: null } : { file, heading: id, level: 2 }) };
      })) }).chunks;
    indexes.saveVersionIndex(index);
    const before = tree(cwd), first = getSessionContext(root);
    expect(first).toMatchObject({ active_version: VERSION, phase: "empty", baseline_empty: true, layers: {
      prd: { working: 1, staged: 1, committed: 1 }, fsd: { working: 1, staged: 1, committed: 1 }, tdd: { working: 1, staged: 1, committed: 1 },
    } });
    const historical = data(await readVersionSnapshot({ project: { cwd, docsRoot: root.docs, metaRoot: root.meta }, version: VERSION }),
      "legacy records preserve their original actions");
    expect(historical.chunkStates.map(({ action, id }) => [id, action]).sort()).toEqual([
      ["[PRD]-readview_legacy_working", "add"], ["[PRD]-readview_legacy_staged", "add"], ["[PRD]-readview_legacy_committed", "add"],
      ["[FSD]-readview_legacy_working", "modify"], ["[FSD]-readview_legacy_staged", "modify"], ["[FSD]-readview_legacy_committed", "modify"],
      ["[TDD]-readview_legacy_working", "add"], ["[TDD]-readview_legacy_staged", "add"], ["[TDD]-readview_legacy_committed", "delete"],
    ].sort());
    expect(getSessionContext(root)).toEqual(first); noGuidance(first); expect(tree(cwd)).toEqual(before);
  });

  it("reads all four original actions from saved spec-evolution history", { timeout: 120_000 }, async () => {
    await fixture(async ({ root, project }) => {
      // A merged archive input for the historical reader. Current writes are exercised separately.
      const baseline = { kind: "baseline" } as const;
      const version = { kind: "version", id: VERSION } as const;
      const prd = "[PRD]-archived_actions", file = "prd/[PRD]-archived_actions.md";
      const added = prd + ":added", changed = prd + ":changed", deleted = prd + ":deleted";
      const rootText = "<!-- @id:" + prd + " -->\n## Archived requirements\n";
      const requirementText = (id: string, title: string, outcome: string) =>
        "<!-- @id:" + id + " -->\n## " + title + "\n" +
        "**用户故事:** 作为维护者，我希望读取当前的需求结果。\n" +
        "### 验收标准\n1. WHEN 查看需求 THEN 系统 SHALL " + outcome + "。\n";
      const baseText = rootText + requirementText(changed, "Original requirement", "显示原规则") +
        requirementText(deleted, "Old requirement", "显示旧条目");
      const addedText = requirementText(added, "New requirement", "显示新增条目");
      const changedText = requirementText(changed, "Revised requirement", "显示修订后的规则");
      const writeOriginal = (selected: Protocol.VersionRef, content: string): Specs.Snapshot => {
        const { document, chunks } = data(parseSpecDocument({ file, version: selected, content }), "parse the historical fixture document");
        const semantic: Omit<Specs.Snapshot, "revision"> = {
          profile: "spec-evolution/1", project, version: selected, documents: [document], edges: [], artifacts: [],
          testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [],
          chunks: chunks.map((entry) => ({ ...entry, file, layer: "prd", containingChunk: entry.id === prd ? null : prd,
            role: entry.id === prd ? "root" : "responsibility" })),
        };
        const revision = data(hashSnapshot(semantic), "hash the original-format fixture snapshot");
        const { index, graph } = data(projectIndexedDeltaBase({ ...semantic, revision }), "project the archived graph and index");
        const suffix = selected.kind === "baseline" ? "" : "-" + selected.id;
        const docsRoot = selected.kind === "baseline" ? project.docsRoot : path.join(path.dirname(project.docsRoot), "versions", selected.id);
        const documentPath = path.join(docsRoot, file);
        fs.mkdirSync(path.dirname(documentPath), { recursive: true });
        fs.writeFileSync(documentPath, content);
        fs.writeFileSync(path.join(project.metaRoot, "specgraph" + suffix + ".yaml"),
          data(encodeIndexedGraph(graph), "encode the original graph"));
        fs.writeFileSync(path.join(project.metaRoot, "chunks-index" + suffix + ".yaml"),
          data(encodeIndexedIndex(index), "encode the original document index"));
        return { ...semantic, revision };
      };
      const timestamp = "2025-01-02T03:04:05.000Z";
      const metadata = data(versionMetadataLayout({ version: VERSION }), "locate the archive version metadata");
      const metadataPath = path.join(project.cwd, metadata.projectPath);
      const retiring = path.join(project.metaRoot, "spec-retiring");
      fs.copyFileSync(path.join(retiring, "baseline.json"), path.join(retiring, VERSION + ".json"));
      fs.writeFileSync(metadataPath, ["version: " + VERSION, "phase: empty", "created_at: " + JSON.stringify(timestamp), ""].join("\n"));
      writeOriginal(baseline, baseText);
      writeOriginal(version, baseText);
      const original = data(await readMutationSnapshot({ project, version }), "read the actual archive prestate");
      const originalDocument = original.semantic.documents.find((document) => document.file === file);
      if (originalDocument === undefined) throw new Error("Archived fixture is missing the prestate document");
      const oldSource = (id: string): Specs.ChunkSourceRef => {
        const range = originalDocument.chunks.find((entry) => entry.id === id);
        if (range === undefined) throw new Error("Archived fixture is missing " + id);
        return { file, documentSha256: originalDocument.sha256, range };
      };
      const archivedText = rootText + changedText + addedText;
      const candidate = writeOriginal(version, archivedText);
      writeOriginal(baseline, archivedText);
      const validation: Specs.ValidationInput = { stage: "prd", required: [prd, changed, added], pendingAllowed: true, policy: original.policy };
      const report = data(validateSpec({ snapshot: candidate, validation }), "validate the archived PRD result");
      expect(report.passed, JSON.stringify(report.issues)).toBe(true);
      const batch: Omit<Specs.ChangeBatch, "id"> = {
        baseRevision: original.revision, candidateSemanticRevision: candidate.revision, reportFingerprint: report.fingerprint, validation,
        changes: { decisions: [
          { id: prd, action: "keep", reason: "Original root already covered the request", before: oldSource(prd) },
          { id: changed, action: "modify", reason: "Revised the original requirement", before: oldSource(changed), content: changedText },
          { id: deleted, action: "delete", reason: "Retired the old requirement under the archived rules", before: oldSource(deleted) },
          { id: added, action: "add", reason: "Added the new requirement", content: addedText, placement: { file, after: changed } },
        ], graph: { nodes: { set: [{ id: added, file, layer: "prd", containingChunk: prd, role: "responsibility" }], remove: [deleted] },
          add: [], remove: [], artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
          interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } } },
      };
      const id = "chg-" + data(hashChangeBatch(batch), "historical change fingerprint");
      const archivedHistory: Specs.ChangeHistory = { protocol: "spec-change/1", basedOnRevision: original.revision, batches: [{ id, ...batch }] };
      const historyRoot = path.join(project.metaRoot, "spec-history");
      fs.mkdirSync(historyRoot, { recursive: true });
      fs.writeFileSync(path.join(historyRoot, VERSION + ".json"), data(encodeIndexedHistory(archivedHistory), "encode the four archived actions"));
      const archived = data(await readMutationSnapshot({ project, version }), "read the encoded archive and its mutation revision");
      expect(archived.semantic.revision).toBe(candidate.revision);
      expect(archived.history?.batches.map((entry) => entry.id)).toEqual([id]);
      fs.writeFileSync(metadataPath, [
        "version: " + VERSION, "phase: merged", "created_at: " + JSON.stringify(timestamp), "merged_at: " + JSON.stringify(timestamp),
        "lifecycle:", "  protocol: spec-lifecycle/1", "  mutationRevision: " + archived.revision,
        "  committedBatchIds:", "    - " + id, "  invalidatedBatchIds: []", "  startCheckpoint: " + original.revision, "  checkpoints: {}", "",
      ].join("\n"));

      const before = tree(root);
      const graph = data(await readSpecSnapshot({ project, version }), "read the complete selected historical source");
      expect(graph.graphSchema).toBeUndefined();
      expect(graph.version).toEqual(version);
      expect(graph.documents.map(({ file: sourceFile, content }) => [sourceFile, content])).toEqual([[file, archivedText]]);
      const snapshot = data(await readVersionSnapshot({ project, version: VERSION }), "selected archived changes");
      expect(snapshot).toMatchObject({ phase: "merged", version: VERSION, revision: archived.revision });
      expect(snapshot.chunkStates).toEqual([
        { id: prd, layer: "prd", state: "committed", action: "keep" },
        { id: changed, layer: "prd", state: "committed", action: "modify" },
        { id: deleted, layer: "prd", state: "committed", action: "delete" },
        { id: added, layer: "prd", state: "committed", action: "add" },
      ]);
      expect(data(await queryHistory({ project }), "archived version history")).toEqual({ versions: [snapshot], generation: null, acceptance: null });
      expect(tree(root)).toEqual(before);
    });
  });
});
