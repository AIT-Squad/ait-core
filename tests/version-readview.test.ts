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
import { getSessionContext, queryHistory, queryProjectState } from "../src/orchestration/session-context.js";
import { openVersion, readVersionSnapshot, VersionManager } from "../src/versioning/version-manager.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import * as Registry from "../src/evidence/registry.js";
import type * as Protocol from "../src/protocol/types.js";
import { hashChangeBatch, VersionIndexSchema, type Specs } from "../src/doc-model/schemas.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import { IndexManager } from "../src/indexing/index-manager.js";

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
function currentFsdClosureTasks(inspection,actualGraph){
  assert.equal(inspection.evolution.protocol,'spec-evolution/1');const actual=graphFacts(actualGraph),files=new Map();
  for(const pending of inspection.evolution.pending.filter(item=>item.layer==='fsd')){
    const roots=[...actual.facts.values()].filter(fact=>fact.file===pending.file&&fact.layer==='fsd'&&fact.role==='root');
    assert.equal(roots.length,1,'Same-layer closure requires a genuine current complete module');assert.equal(roots[0].id,pending.root_id);
    assert.ok(pending.causes.length>0&&pending.causes.every(id=>{const fact=actual.facts.get(id);return fact?.file===pending.file&&fact.layer==='fsd'&&fact.role==='test';}),'This closure only reviews actual current FSD TEST obligations');
    const root=roots[0],decomposes=actual.edges.filter(edge=>edge.rel==='decomposes'&&edge.dst===root.id);
    let task;
    if(decomposes.length){assert.equal(decomposes.length,1);assert.equal(actual.facts.get(decomposes[0].src)?.layer,'fsd');task={id:root.id,file:root.file,parentSplit:decomposes[0].src,childRootId:root.id};}
    else{const parents=actual.edges.filter(edge=>edge.rel==='derives'&&edge.dst===root.id&&actual.facts.get(edge.src)?.layer==='prd'&&actual.facts.get(edge.src)?.role==='root');assert.equal(parents.length,1);task={id:root.id,file:root.file,parent:parents[0].src};}
    files.set(root.file,task);
  }
  return [...files.values()].sort((a,b)=>a.file.localeCompare(b.file));
}
function draft(context,actualGraph){
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],actual=graphFacts(actualGraph);
  const put=(id,content,parent,role)=>wanted.push({id,content,fact:node(id,f,c.scope.layer,parent,role)});
  const has=id=>c.required_decisions.some(item=>item.id===id);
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
    if(!has(owner)){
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
      assert.ok(c.bindings.artifacts.some(binding=>binding.tdd_root===owner&&binding.target_file===targets[owner]),'Current TDD retains its actual one-file binding');
    }
  }
  assert.ok(c.required_decisions.every(item=>wanted.some(value=>value.id===item.id)),'The fixture considers each discussed current chunk');
  const decisions=[];
  let after=null;
  for(const {id,content,fact} of wanted){
    const existing=c.required_decisions.find(item=>item.id===id);
    if(existing===undefined){
      assert.equal(actual.facts.has(id),false);
      decisions.push({id,action:'add',reason:'确属缺少的新规划块',content,placement:{file:f,after_chunk:after}});
      delta.nodes.set.push(fact);
    }else{
      assert.deepEqual(actual.facts.get(id),fact,'An existing chunk preserves its authoritative identity and placement');
      const candidates=new Set(),marker='<!-- @id:'+id+' -->\n';
      for(const source of c.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===f)){
        const start=source.content.indexOf(marker);
        if(start<0)continue;
        const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);
        if(createHash('sha256').update(raw).digest('hex')===existing.before_hash)candidates.add(raw);
      }
      assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);
      if([...candidates][0].trimEnd()!==content.trimEnd()){
        decisions.push({id,action:'modify',reason:'Apply the actual contract change under its original identity',before_hash:existing.before_hash,content});
      }
    }
    after=id;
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
  async propose(context){assert.ok(context.context_token);assert.ok(context.evolution);const result=await host.readGraph(context.version);assert.equal(result.ok,true,JSON.stringify(result));return draft(context,result.data);},
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){const tasks=[{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},{id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];return [...tasks,{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'}];},
  async review(context){return reviewFixtureInterfaces(context);},
  async generate(delivery){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.ok(delivery.content.includes(delivery.tdd_root));assert.ok(delivery.content.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));},
};
`;
const READVIEW_FLOW_CONTROLLER = String.raw`const {createCoreApi}=await import(process.argv[2]);
const {queryProjectState,queryHistory}=await import(new URL('./orchestration/session-context.js',process.argv[2]).href);
const {readVersionHeader,readVersionSnapshot}=await import(new URL('./versioning/version-manager.js',process.argv[2]).href);
const {homedir}=await import('node:os');
const {readMutationSnapshot}=await import(new URL('./specgraph/snapshot.js',process.argv[2]).href);
const {spawnSync}=await import('node:child_process');
const project=JSON.parse(process.argv[3]),api=createCoreApi(),observations=[],reports=[];
const unwrap=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const call=(method,input)=>{const[group,name]=method.split('.');return api[group][name](input);};
const ok=async(method,input)=>unwrap(await call(method,input));
const ownerReaders={queryProjectState,queryHistory,readVersionSnapshot,readMutationSnapshot};
const read=(method,input)=>ownerReaders[method](input);
host.readGraph=version=>call('graph.export',{version,includePendingOrigins:true});
function git(directory,args){const value=spawnSync('git',['--no-optional-locks',...args],{cwd:directory,encoding:'utf8',windowsHide:true,env:process.env});assert.equal(value.status,0,value.stderr);return value.stdout.trim();}
function tree(directory){const output={};if(!fs.existsSync(directory))return output;function visit(current){for(const item of fs.readdirSync(current,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){assert.equal(item.isSymbolicLink(),false);const full=path.join(current,item.name);if(item.isDirectory()){if(item.name!=='.git')visit(full);}else output[path.relative(directory,full).replaceAll('\\','/')]=createHash('sha256').update(fs.readFileSync(full)).digest('hex');}}visit(directory);return output;}
const heads=()=>[process.cwd(),path.resolve('project-docs')].map(directory=>git(directory,['rev-parse','HEAD']));
const bytes=()=>tree(path.resolve('project-docs'));
function noGuidance(value){if(value===null||typeof value!=='object'||value instanceof Uint8Array)return;for(const [key,child]of Object.entries(value)){assert.ok(!['next_action','next_call','required_next_call','NextAction'].includes(key),key);noGuidance(child);}}
async function observe(version,phase,label){
  const before=bytes(),state=unwrap(await read('queryProjectState',{project})),actual=unwrap(await read('readVersionSnapshot',{project,version}));
  assert.equal(state.version.version,version);assert.equal(state.version.phase,phase);assert.deepEqual(state.version,actual);
  const source=unwrap(await read('readMutationSnapshot',{project,version:{kind:'version',id:version}})),layers=new Map(source.semantic.retiring.flatMap(slice=>slice.chunks).map(chunk=>[chunk.id,chunk.layer]));
  for(const chunk of source.semantic.chunks)layers.set(chunk.id,chunk.layer);
  const expected=['prd','fsd','tdd'].map(layer=>({layer,working:[],staged:[],committed:[]}));
  for(const chunk of actual.chunkStates){const row=expected.find(item=>item.layer===layers.get(chunk.id));assert.ok(row,'Actual graph layer for '+chunk.id);row[chunk.state].push(chunk.id);}
  for(const row of expected)for(const state of ['working','staged','committed'])row[state].sort();
  assert.deepEqual(state.layers,expected);assert.deepEqual(unwrap(await read('queryProjectState',{project})),state);
  const session=await ok('session.get');assert.equal(session.active_version,version);assert.equal(session.phase,phase==='version-confirmed'?'tdd-confirm':phase);
  for(const row of expected)assert.deepEqual(session.layers[row.layer],{working:row.working.length,staged:row.staged.length,committed:row.committed.length});
  noGuidance(state);noGuidance(session);assert.deepEqual(bytes(),before);
  observations.push({version,phase,label,layers:expected});return state;
}
async function noActive(){const before=bytes(),state=unwrap(await read('queryProjectState',{project}));assert.equal(state.version,null);assert.equal(state.project.specificationState,'populated');assert.deepEqual(state.layers,[]);assert.equal(state.generation,null);assert.equal(state.acceptance,null);const session=await ok('session.get');assert.equal(session.active_version,null);assert.equal(session.baseline_empty,false);for(const layer of Object.values(session.layers))assert.deepEqual(layer,{working:0,staged:0,committed:0});noGuidance(state);assert.deepEqual(bytes(),before);return state;}
async function write(layer,task,request,version,emptyOnly=false){
  const decomposing=task.parentSplit!==undefined,method=decomposing?'fsd.decompose':layer+'.create',selection=layer==='tdd'?selectedTddInput(task,await ok('graph.export',{version,includePendingOrigins:true})):null;
  const intent=selection!==null?selection.intent:decomposing?{parentSplit:task.parentSplit,childRootId:task.childRootId,...(task.file===undefined?{}:{file:task.file})}:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent}),...(task.file===undefined?{}:{file:task.file})};
  const context=await ok(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...(layer==='prd'?{userRequest:request}:{})}});
  assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,request);const proposal=await host.propose(context);
  if(emptyOnly){assert.equal(layer,'fsd');assert.deepEqual(proposal.decisions,[],'The current module closes its obligation without a body change');assert.deepEqual(proposal.graph,graph());}
  await ok(method,{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...(layer==='prd'?{userRequest:request}:{}),...proposal}});
  await observe(version,layer+'-creating','applied '+layer+' '+task.id);
}
async function closeCurrentFsdTests(version,request){
  const before=await ok('version.inspect',{version}),actualGraph=await ok('graph.export',{version,includePendingOrigins:true}),tasks=currentFsdClosureTasks(before,actualGraph);
  const documents=()=>({baseline:tree(path.resolve('project-docs','docs','fsd')),current:tree(path.resolve('project-docs','versions',version,'fsd'))}),bytesBefore=documents();
  for(const task of tasks)await write('fsd',task,request,version,true);
  assert.deepEqual(documents(),bytesBefore,'The bounded TEST review consumes actual pending without document byte changes');
  const after=await ok('version.inspect',{version});assert.equal(after.evolution.pending.filter(item=>item.layer==='fsd').length,0,'A finite review must close every actual current same-layer TEST obligation');
}
async function closeCurrentTddTests(version,request){
  const inspection=await ok('version.inspect',{version}),beforeGraph=await ok('graph.export',{version,includePendingOrigins:true}),actual=graphFacts(beforeGraph),files=new Map();
  for(const pending of inspection.evolution.pending.filter(item=>item.layer==='tdd')){
    const roots=[...actual.facts.values()].filter(fact=>fact.file===pending.file&&fact.layer==='tdd'&&fact.role==='root');
    assert.equal(roots.length,1,'Current TEST closure requires a unique actual current TDD file');assert.equal(roots[0].id,pending.root_id);
    assert.ok(pending.causes.length>0&&pending.causes.every(id=>{const fact=actual.facts.get(id);return fact?.file===pending.file&&fact.layer==='tdd'&&fact.role==='test';}),
      'Finite closure only consumes actual current TDD TEST obligations');
    files.set(pending.file,{id:roots[0].id,file:pending.file});
  }
  const documents=()=>({baseline:tree(path.resolve('project-docs','docs')),prd:tree(path.resolve('project-docs','versions',version,'prd')),
    fsd:tree(path.resolve('project-docs','versions',version,'fsd')),tdd:tree(path.resolve('project-docs','versions',version,'tdd'))});
  const beforeDocuments=documents(),tasks=[...files.values()].sort((a,b)=>a.file.localeCompare(b.file));
  assert.ok(tasks.length<=Object.keys(targets).length,'One finite pass cannot exceed this fixture current TDD files');
  for(const task of tasks){
    const selection=selectedTddInput(task,await ok('graph.export',{version,includePendingOrigins:true}));
    assert.equal(selection.origin,null);assert.equal(selection.intent.file,task.file);
    const context=await ok('tdd.create',{...selection.intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,request);
    const proposal=await host.propose(context);
    assert.deepEqual(proposal.decisions,[],'The current TDD closes its obligation without a body change');
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()),'TEST closure cannot alter graph');
    await ok('tdd.create',{...selection.intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...proposal}});
    await observe(version,'tdd-creating','unchanged current TDD TEST '+task.id);
  }
  assert.deepEqual(documents(),beforeDocuments,'Finite TDD TEST closure preserves all specification document bytes');
  const afterGraph=await ok('graph.export',{version,includePendingOrigins:true});
  assert.equal(canonicalFact(afterGraph),canonicalFact(beforeGraph),'Finite TDD TEST closure preserves exact current graph facts');
  const after=await ok('version.inspect',{version});
  assert.equal(after.evolution.pending.filter(item=>item.layer==='tdd'||item.layer==='fsd').length,0,'One bounded pass closes all actual same-layer pending');
}
const versionA='v0.2',versionB='v0.10',versionC='v0.3';
async function design(version,iteration){
  round=iteration===1?1:2;
  const request=iteration===1?'建立完整只读状态产品与父子验收':iteration===2?'保留身份、修改问候并新增共享需求':'分析完整需求，沿用已满足的现行设计';
  await ok('version.create',{version});
  const opened=await observe(version,'empty','opened '+version);
  assert.equal(opened.version.basedOn,iteration===1?null:iteration===2?versionA:versionB);
  if(iteration===2){
    const metadata=path.join(project.metaRoot,'versions',versionA+'.yaml'),original=fs.readFileSync(metadata);
    // Deliberate historical fault: valid identity fields with a large invalid changes value.
    const large='changes: |\n'+('  an archived analysis payload does not describe the current phase\n').repeat(8192);
    const text=original.toString('utf8');
    fs.writeFileSync(metadata,/^changes:.*$/m.test(text)?text.replace(/^changes:.*$/m,()=>large.trimEnd()):text.trimEnd()+'\n'+large);
    try{
      const before=bytes(),header=unwrap(await readVersionHeader({project}));
      assert.equal(header.version,versionB);assert.equal(header.phase,'empty');assert.equal(header.basedOn,versionA);
      const selected=await readVersionSnapshot({project,version:versionA});
      assert.equal(selected.ok,false);assert.equal(selected.code,'SOURCE_INVALID');assert.deepEqual(bytes(),before);
    }finally{fs.writeFileSync(metadata,original);}
  }
  await write('prd',{id:prd},request,version);await ok('prd.confirm');
  const prdState=await observe(version,'prd-confirm','confirmed PRD '+version);
  const expected=iteration===1?[[prd,'add'],[prd+':greeting','add'],[prd+':obsolete','add']]:
    iteration===2?[[prd+':greeting','modify'],[prd+':suffix','add']]:[];
  assert.deepEqual(prdState.version.chunkStates.map(item=>[item.id,item.action,item.state]).sort(),
    expected.map(([id,action])=>[id,action,'committed']).sort());
  for(const task of await host.modules())await write('fsd',task,request,version);await closeCurrentFsdTests(version,request);
  const context=await ok('fsd.confirm',{reviewContext:true}),submission=await host.review(context);
  assert.ok(submission.items.every(item=>{
    const target=context.targets.find(target=>target.target_chunk===item.targetChunk);
    return target!==undefined&&item.checks.length===target.criteria.length&&item.checks.every(check=>check.verdict==='supported')&&
      canonicalFact(item.scenarios.map(scenario=>scenario.kind).sort())===canonicalFact([...target.required_scenario_kinds].sort());
  }),'Every applicable criterion and actual required scenario must match complete source lines');
  await ok('fsd.confirm',{review:submission});
  const fsdState=await observe(version,'fsd-confirm','confirmed FSD '+version);
  assert.deepEqual(fsdState.layers.find(row=>row.layer==='fsd').committed,
    (iteration===1?[root,root+':TEST',root+':engine',leaf,leaf+':TEST',leaf+':greeting',leaf+':obsolete']:
      iteration===2?[root+':TEST',root+':engine',leaf+':TEST',leaf+':greeting']:[]).sort());
  for(const task of await host.tdds())await write('tdd',task,request,version);await closeCurrentTddTests(version,request);
  await ok('tdd.confirm');
  const tddState=await observe(version,'tdd-confirm','confirmed TDD '+version);
  const changedRoots=iteration===1?[rootTest,leafTest,greet,obsolete]:iteration===2?[rootTest,leafTest,greet]:[];
  for(const change of tddState.version.chunkStates)assert.ok(['add','modify'].includes(change.action),change.id);
  assert.deepEqual(tddState.layers.find(row=>row.layer==='tdd').committed,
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
}
async function finish(version,first){
  const required=(await ok('version.inspect',{version})).acceptance.required_runs,runs=required.map(run=>({id:run.id,testChunkId:run.test_chunk,command:runCommand(run),after:[],timeoutMs:20000}));
  const parent=runs.find(run=>run.id==='module_root'),child=runs.find(run=>run.id==='module_leaf');assert.ok(parent&&child);parent.after=[child.id];
  if(first){
    const missing=await call('version.confirm',{version});assert.equal(missing.ok,false);assert.match(JSON.stringify(missing),/acceptance|test/i);
    const failing=runs.map(run=>run.id===parent.id?{...run,command:'"'+process.execPath+'" -e "process.exit(7)"'}:run);
    await ok('acceptance.set',{command:'node --test',plan:{protocol:'spec-evolution/1',version,runs:failing}});const failed=await ok('acceptance.run');assert.equal(failed.passed,false);assert.equal(failed.ran,true);assert.equal(failed.exitCode,7);
    const before=bytes(),state=unwrap(await read('queryProjectState',{project})),history=unwrap(await read('queryHistory',{project,version}));
    for(const records of [state.acceptance,history.acceptance]){assert.equal(records.check.passed,false);assert.ok(records.evidence.some(item=>item.runId===child.id&&item.status==='passed'));assert.ok(records.evidence.some(item=>item.runId===parent.id&&item.status==='failed'&&item.exitCode===7));}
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
  const independent=version===versionC?[]:successfulRun(await ok('acceptance.run'));
  const initial=successfulRun((await ok('version.confirm',{version})).acceptance);
  assert.ok(initial.every(item=>!independent.some(previous=>previous.evidence_id===item.evidence_id)), 'The final confirmation runs its own TEST set');
  let final=initial;
  if(first){
    // Use the same confirmed plan. Its real parent TEST fails when the fixture marker is present.
    fs.writeFileSync('fail-parent','fail this run only\n');
    try {
      const rejected=await call('version.confirm',{version});
      assert.equal(rejected.ok,false);assert.match(JSON.stringify(rejected),/acceptance|test/i);
      const state=unwrap(await read('queryProjectState',{project}));
      assert.equal(state.version.confirmationToken,null);
      assert.ok(state.acceptance.evidence.some(item=>item.runId===parent.id&&item.status==='failed'&&item.exitCode===1));
      const attemptedMerge=await call('version.merge',{version});
      assert.equal(attemptedMerge.ok,false);
    }finally{fs.unlinkSync('fail-parent');}
    final=successfulRun((await ok('version.confirm',{version})).acceptance);
    assert.ok(final.every(item=>!initial.some(previous=>previous.evidence_id===item.evidence_id)),'Retry must execute every required TEST again');
  }
  const confirmed=await observe(version,'version-confirmed','final confirmation '+version);
  assert.equal(typeof confirmed.version.confirmationToken,'string');
  const hostBeforeMerge=heads()[0];
  assert.equal((await ok('version.merge',{version})).git,'committed');
  assert.equal(heads()[0],hostBeforeMerge);
  const docs=path.resolve('project-docs'),docsCommit=heads()[1];
  const committedMetadata=git(docs,['show',docsCommit+':.meta/versions/'+version+'.yaml']);
  const docsRef=/^  docs_ref:\s*["']?(v\d+\.\d+)["']?\s*$/m.exec(committedMetadata)?.[1];
  assert.equal(docsRef,version);assert.equal(git(docs,['rev-parse','refs/tags/'+docsRef]),docsCommit);
  await noActive();
  const before=bytes(),selected=unwrap(await read('queryHistory',{project,version}));
  assert.equal(selected.versions.find(item=>item.version===version).phase,'merged');assert.equal(selected.acceptance.check.passed,true);
  assert.deepEqual(selected.acceptance.evidence.map(item=>item.id).sort(),final.map(item=>item.evidence_id).sort());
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
  const physical=(records,id)=>JSON.parse(Buffer.from(records.ledger.records.find(item=>item.id===id).payload).toString('utf8'));
  const originalPayload=physical(updated.acceptance,original.id),laterPayload=physical(unchanged.acceptance,later.id);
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
    const payloadBytes=Buffer.from(canonicalFact(payload)+'\n'),payloadHash=digest(payloadBytes);
    envelope.record.payloadBase64=payloadBytes.toString('base64');envelope.record.payloadHash=payloadHash;
    const envelopeBytes=Buffer.from(canonicalFact(envelope)+'\n');
    index.records.find(item=>item.id===id).sha256=digest(envelopeBytes);
    fs.writeFileSync(recordFile,envelopeBytes);fs.writeFileSync(indexFile,canonicalFact(index)+'\n');
    const confirmationFile=path.join(copy.metaRoot,'spec-confirmations',version+'.json');
    const confirmation=JSON.parse(fs.readFileSync(confirmationFile,'utf8'));
    const {instanceId,...request}=confirmation.request;
    confirmation.schema='ait-final-confirmation/1';confirmation.request={...request,creationMutationId:instanceId};
    confirmation.result.acceptance.evidence=confirmation.result.acceptance.evidence.map(item=>item.id===id?evidence:item);
    fs.writeFileSync(confirmationFile,canonicalFact(confirmation)+'\n');
    return {payloadHash,recordFile};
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
});

describe("unit_session_context", () => {
  it("returns an explicit empty no-active state and lightweight empty history without creating a panel", { timeout: 120_000 }, async () => {
    await fixture(async ({ root, project }) => {
      const before = tree(root), state = data(await queryProjectState({ project }), "no-active state");
      expect(state).toMatchObject({ project: { projectModel: "spec-evolution/1", specificationState: "empty" }, version: null,
        layers: [], generation: null, acceptance: null });
      expect(await queryProjectState({ project })).toEqual({ ok: true, data: state });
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
        expect(spy.mock.calls.filter(([input]) => selectedEvidence(input))).toEqual([]); spy.mockClear();
        const selected = data(await queryHistory({ project, version: VERSION }), "explicit complete selected evidence");
        expect(selected.generation).not.toBeNull(); expect(selected.acceptance).not.toBeNull();
        expect(spy.mock.calls.some(([input]) => selectedEvidence(input))).toBe(true);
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
        const conflicted = tree(root); expect(await queryProjectState({ project })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT" }); expect(tree(root)).toEqual(conflicted);
      } finally { if (fs.existsSync(other)) fs.unlinkSync(other); }
      try {
        fs.writeFileSync(metadata, "negative fault: [broken metadata\n"); const corrupted = tree(root);
        expect((await queryProjectState({ project })).ok).toBe(false); expect((await queryHistory({ project })).ok).toBe(false);
        expect(tree(root)).toEqual(corrupted);
      } finally { fs.writeFileSync(metadata, original); }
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
      const prd = "[PRD]-archived_actions", file = "prd/[PRD]-archived_actions.md";
      const added = prd + ":added", changed = prd + ":changed", deleted = prd + ":deleted";
      const chunk = (id: string, title: string) => "<!-- @id:" + id + " -->\n## " + title + "\n";
      const baseText = chunk(prd, "Archived requirements") + chunk(changed, "Original requirement") + chunk(deleted, "Old requirement");
      const parsed = data(parseSpecDocument({ file, version: { kind: "baseline" }, content: baseText }), "original archived PRD bytes");
      const oldSource = (id: string): Specs.ChunkSourceRef => {
        const range = parsed.document.chunks.find((entry) => entry.id === id);
        if (range === undefined) throw new Error("Archived fixture is missing " + id);
        return { file, documentSha256: parsed.document.sha256, range };
      };
      const addedText = chunk(added, "New requirement"), changedText = chunk(changed, "Revised requirement");
      const baseRevision = hash(Buffer.from(baseText));
      const archivedText = chunk(prd, "Archived requirements") + changedText + addedText;
      const candidateSemanticRevision = hash(Buffer.from(archivedText));
      const timestamp = "2025-01-02T03:04:05.000Z";
      const batch: Omit<Specs.ChangeBatch, "id"> = {
        baseRevision, candidateSemanticRevision, reportFingerprint: hash(Buffer.from("historical validation report")),
        validation: { stage: "prd", required: [prd, changed, deleted], pendingAllowed: true,
          policy: { profile: "spec-evolution/1", strictCore: true, fingerprint: hash(Buffer.from("archive policy")),
            configuredPolicy: { generationReceipts: "report", targetFileExistence: "warn", derivesResidue: "warn", artifactScopes: [] } } },
        changes: { decisions: [
          { id: prd, action: "keep", reason: "Original root already covered the request", before: oldSource(prd) },
          { id: changed, action: "modify", reason: "Revised the original requirement", before: oldSource(changed), content: changedText },
          { id: deleted, action: "delete", reason: "Retired the old requirement under the archived rules", before: oldSource(deleted) },
          { id: added, action: "add", reason: "Added the new requirement", content: addedText, placement: { file, after: changed } },
        ], graph: { nodes: { set: [{ id: added, file, layer: "prd", containingChunk: prd, role: "responsibility" }], remove: [deleted] },
          add: [], remove: [], artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
          interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } } },
      };
      const id = data(hashChangeBatch(batch), "historical batch identity");
      const archivedHistory: Specs.ChangeHistory = { protocol: "spec-change/1", basedOnRevision: baseRevision, batches: [{ id, ...batch }] };
      const historyRoot = path.join(project.metaRoot, "spec-history");
      const metadataRoot = path.join(project.metaRoot, "versions");
      fs.mkdirSync(historyRoot, { recursive: true });
      fs.mkdirSync(metadataRoot, { recursive: true });
      fs.writeFileSync(path.join(historyRoot, VERSION + ".json"), JSON.stringify({ schema: "ait-spec-history/1", history: archivedHistory }));
      fs.writeFileSync(path.join(metadataRoot, VERSION + ".yaml"), [
        "version: " + VERSION, "phase: merged", "created_at: " + JSON.stringify(timestamp), "merged_at: " + JSON.stringify(timestamp),
        "lifecycle:", "  protocol: spec-lifecycle/1", "  mutationRevision: " + candidateSemanticRevision,
        "  committedBatchIds:", "    - " + id, "  invalidatedBatchIds: []", "  startCheckpoint: " + baseRevision, "  checkpoints: {}", "",
      ].join("\n"));

      const before = tree(root);
      const snapshot = data(await readVersionSnapshot({ project, version: VERSION }), "selected archived changes");
      expect(snapshot.phase).toBe("merged");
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
