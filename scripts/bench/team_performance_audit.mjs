#!/usr/bin/env node
/** Synthetic CPU-only audit. No React, browser, network, data-directory or product writes.
 * Run from repository root: node scripts/bench/team_performance_audit.mjs [--out report.json]
 * AST-selects production declarations and the actual replies useMemo callback; never copies their algorithms.
 * Requires this worktree's client/node_modules/typescript. Timings use UNINSTRUMENTED source;
 * a second independently compiled variant counts real findLast predicate calls and iterable spread yields.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'client/package.json'));
const ts = require('typescript');
const sourcePath = 'client/apps/desktop/src/renderer/features/team/issues/detail/Timeline.tsx';
const text = fs.readFileSync(path.join(root, sourcePath), 'utf8');
const source = ts.createSourceFile(sourcePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const wanted = new Set(['COALESCE_MS', 'NEVER_COALESCE', 'same', 'netNoop', 'VIA_ACTIONS', 'coalesceActivities', 'reuseGroups', 'HANDOFF_WINDOW_MS', 'mergeHandoffs', 'timelineBlocks']);
const declarations = [];
let replies;
function visit(node) {
  if (ts.isFunctionDeclaration(node) && wanted.has(node.name?.text)) declarations.push(node);
  if (ts.isVariableStatement(node)) {
    for (const decl of node.declarationList.declarations) {
      if (wanted.has(decl.name.getText(source))) declarations.push(node);
    }
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'replies' && node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(source) === 'useMemo') {
    assert.equal(replies, undefined, 'ambiguous replies callback');
    replies = node.initializer.arguments[0];
  }
  ts.forEachChild(node, visit);
}
visit(source);
assert.ok(replies && ts.isArrowFunction(replies), 'production replies useMemo not found');
assert.equal(declarations.length, wanted.size, 'production dependency changed: inspect extraction');
const printer = ts.createPrinter();
const selected = declarations.map(n => printer.printNode(ts.EmitHint.Unspecified, n, source).replace(/^export /, '')).join('\n');
const code = `${selected}\nfunction groupReplies(entries, repliesCache) { return (${printer.printNode(ts.EmitHint.Expression, replies, source)})(); }\nglobalThis.audit = {coalesceActivities, timelineBlocks, groupReplies};`;
function compile(instrumented) {
  const ctx = vm.createContext({exports:{}});
  vm.runInContext(`globalThis.counts = {findLastPredicates:0, spreadElements:0}; function* __spread(xs) { for (const x of xs) { counts.spreadElements++; yield x; } } function __predicate(p) { return (...a) => { counts.findLastPredicates++; return p(...a); }; }`, ctx);
  const transformer = context => {
    const f = context.factory;
    const walk = node => {
      if (ts.isSpreadElement(node)) return f.updateSpreadElement(node, f.createCallExpression(f.createIdentifier('__spread'), undefined, [ts.visitNode(node.expression, walk)]));
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'findLast') {
        return f.updateCallExpression(node, ts.visitNode(node.expression, walk), node.typeArguments,
          [f.createCallExpression(f.createIdentifier('__predicate'), undefined, [ts.visitNode(node.arguments[0], walk)])]);
      }
      return ts.visitEachChild(node, walk, context);
    };
    return node => ts.visitNode(node, walk);
  };
  const js = ts.transpileModule(code, {compilerOptions:{target:ts.ScriptTarget.ES2023, module:ts.ModuleKind.None}, transformers:instrumented ? {before:[transformer]} : undefined}).outputText;
  vm.runInContext(js, ctx);
  return ctx;
}
const plain = compile(false), counted = compile(true);
const sizes = [50,200,500,2000];
const records = [];
let sink = 0;
function percentile(sorted, p) { return sorted[Math.ceil(sorted.length*p)-1]; }
function bench(name, n, input, invoke) {
  for(let i=0;i<25;i++) invoke(plain.audit, input);
  // Batch small functions to reduce timer quantization; retain per-call latency, not throughput claim.
  const batch = n <= 200 ? 20 : 3;
  const samples = [];
  for(let s=0;s<61;s++) {
    const start = performance.now();
    for(let b=0;b<batch;b++) { const out = invoke(plain.audit, input); sink += out.size ?? out.length; }
    samples.push((performance.now()-start)/batch);
  }
  counted.counts.findLastPredicates=0; counted.counts.spreadElements=0;
  const actual = invoke(counted.audit,input), expected=invoke(plain.audit,input);
  assert.equal(JSON.stringify([...actual]), JSON.stringify([...expected]), 'instrumentation changed result');
  samples.sort((a,b)=>a-b);
  records.push({name,n,median_ms:percentile(samples,.5),p95_ms:percentile(samples,.95),samples:61,batch,
    output_groups: actual.size ?? actual.length, ...counted.counts});
}
const base = Date.parse('2026-01-01T00:00:00Z');
function activities(n, mode) {
  return Array.from({length:n},(_,i)=>({type:'activity',id:`acc-activity-${i}`,
    action:mode==='dense'?'status_changed':['status_changed','priority_changed','title_changed','due_date_changed'][i%4],
    actor_type:'member',actor_id:mode==='dense'?'acc-actor-0':`acc-actor-${Math.floor(i/4)%8}`,
    created_at:new Date(base+i*(mode==='dense'?100:60000)).toISOString(), details:{from:`acc-value-${i}`,to:`acc-value-${i+1}`}}));
}
function comments(n, mode) {
  return Array.from({length:n},(_,i)=>({type:'comment',id:`acc-comment-${i}`,thread_root_id:mode==='hot'?'acc-comment-0':`acc-comment-${Math.floor(i/11)*11}`,deleted_at:null,content:`acc-comment-${i}`}));
}
for(const n of sizes) {
  for(const mode of ['distributed','hot']) bench(`replies/${mode}`,n,comments(n,mode),(api,x)=>api.groupReplies(x,{current:new Map()}));
  for(const mode of ['sparse','dense']) bench(`coalesce/${mode}`,n,activities(n,mode),(api,x)=>api.coalesceActivities(x));
  // Same sparse events, but a root discussion every 10 activities resets the coalescing run.
  const mixed=activities(n,'sparse').flatMap((a,i)=>i%10===0?[{type:'comment',id:`acc-root-${i}`,thread_root_id:`acc-root-${i}`},a]:[a]);
  bench('blocks/sparse-interleaved-roots',n,mixed,(api,x)=>api.timelineBlocks(x));
}
const result={kind:'synthetic-production-AST-CPU-only',recorded_at:new Date().toISOString(),
  machine:{platform:os.platform(),release:os.release(),arch:os.arch(),cpu:os.cpus()[0].model,logical_cpus:os.cpus().length,node:process.version,typescript:ts.version},
  source:sourcePath,sha256:crypto.createHash('sha256').update(text).digest('hex'),
  extraction:{declarations:[...wanted],replies_callback_line:source.getLineAndCharacterOfPosition(replies.getStart(source)).line+1},
  boundaries:['Uninstrumented CPU wall-time, no React/UI/DOM/IPC/network', 'Warm JIT; 25 warmups; 61 timed batches; nearest-rank median/p95', 'n comments OR n activities; interleaved case adds ceil(n/10) roots', 'sparse = 8 members x 4 actions, one event/minute across up to ~33h; dense = same actor/status every 100ms (stress boundary)', 'replies distributed = up to 10 replies/root; hot = n-1 replies/root (skew boundary)', 'instrumentation separate: callback invocation and yielded array spread elements, not allocations or JS-engine bytes', 'fresh replies cache; same-array memo cache bypass and React lifecycle not measured'],records,sink};
const json=JSON.stringify(result,null,2)+'\n';
const out=process.argv.indexOf('--out');
if(out>=0) fs.writeFileSync(path.resolve(process.argv[out+1]),json);
console.log(json);
