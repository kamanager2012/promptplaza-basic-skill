import {createRequire,syncBuiltinESMExports} from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,stat,readdir,chmod,symlink,unlink,writeFile,readFile,link} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequestJournal} from '../scripts/session-store.mjs';
import {createCloudClient,executeCloud,refreshCloudInventory} from '../scripts/cloud-client.mjs';
const env={PROMPTPLAZA_TOKEN:'fixture-account'},schema='promptplaza-cloud-v1',id='12345678-1234-4123-8123-123456789abc',asset='22345678-1234-4123-8123-123456789abc';
const save={consent:'save-prompt-to-cloud-v1',request_id:'fixture-import-0001',project_id:id,project_title:'Project',asset_id:asset,expected_version:0,prompt:'selected text'};
const cap={ok:true,schema:'promptplaza-skill-capabilities-v1',execution:'NOT_RUN',cloud_assets_supported:true,cloud_schema:schema};
const response=x=>new Response(JSON.stringify(x));
function fixture(result,capability=cap){const trace=[];const fetchImpl=async(url,opts)=>{trace.push([url,opts]);if(url.endsWith('/capabilities'))return response(capability);const q=JSON.parse(opts.body);return response({ok:true,schema,operation:q.operation,result,execution:'NOT_RUN'});};return {trace,fetchImpl,client:createCloudClient({env,fetchImpl})};}
test('registered only; official origin; no guest, arbitrary origin or implicit upload',async()=>{for(const e of [{},{...env,PROMPTPLAZA_GUEST_TOKEN:'guest'},{PROMPTPLAZA_TOKEN:'ppg1_fixture'},{...env,PROMPTPLAZA_API_BASE:'https://example.org'}])assert.throws(()=>createCloudClient({env:e}));const f=fixture({asset_id:asset,version:1});for(const input of [{...save,consent:'no'},{...save,owner:'other'},{...save,prompt:'x'.repeat(32769)}])await assert.rejects(f.client.call('asset.save',input),{code:'SKILL_ASSET_INPUT_INVALID'});assert.equal(f.trace.length,0);});
test('capability gate before stdin, explicit save with matched receipt and unchanged request key',async()=>{const off=fixture({}, {...cap,cloud_assets_supported:false});let read=0;await assert.rejects(executeCloud(['asset.save','--input','-'],{env,fetchImpl:off.fetchImpl,readInput:async()=>{read++;return JSON.stringify(save);}}),{code:'SKILL_SERVICE_UNAVAILABLE'});assert.equal(read,0);const f=fixture({asset_id:asset,version:1});const r=await executeCloud(['asset.save','--input','-'],{env,fetchImpl:f.fetchImpl,input:JSON.stringify(save)});assert.equal(r.result.version,1);assert.equal(f.trace.length,2);assert.equal(f.trace[0][1].headers.Authorization,undefined);assert.equal(f.trace[1][1].headers.Authorization,'Bearer fixture-account');assert.equal(f.trace[1][1].redirect,'error');assert.deepEqual(JSON.parse(f.trace[1][1].body),{operation:'asset.save',input:save});await assert.rejects(fixture({asset_id:id,version:1}).client.call('asset.save',save),{code:'API_SKILL_CONTRACT_INVALID'});});
test('duplicate stdin keys rejected and no mutation sent',async()=>{const f=fixture({});await assert.rejects(executeCloud(['asset.read','--input','-'],{env,fetchImpl:f.fetchImpl,input:'{"asset_id":"a","asset_id":"b","version":1}'}),{code:'SKILL_ASSET_INPUT_INVALID'});assert.equal(f.trace.length,1);});
test('incremental sync rejects gaps and validates delete event',async()=>{const q={after:0,through:null,limit:1},event={seq:1,kind:'asset.deleted',entity_id:asset,revision:2},page={state:'PAGE',head:1,through:1,events:[event],next_after:1,has_more:false};assert.deepEqual(await fixture(page).client.call('sync.pull',q),page);await assert.rejects(fixture({...page,events:[{...event,seq:2}]}).client.call('sync.pull',q),{code:'API_SKILL_CONTRACT_INVALID'});});
const kinds=['projects','assets','versions','collections','project_refs','version_refs'];
function snapshot({bad=false,restart=false,wrongParent=false}={}){let calls=0;return {call:async(op,q)=>{calls++;if(op==='refresh.finish')return restart?{state:'RESTART_REQUIRED',head:9}:{state:'CURRENT',watermark:8};const n=kinds.indexOf(q.kind);const items=n===0?[{project_id:id,title:'P'}]:n===1?[{asset_id:asset,project_id:wrongParent?asset:id,version:1}]:n===2?[{asset_id:asset,version:bad?2:1,prompt_bytes:9}]:[];return {state:'PAGE',watermark:8,kind:q.kind,items,next:n===5?null:{kind:kinds[n+1],after:null}};},count:()=>calls};}
test('full refresh validates all six kinds, complete versions and final fence',async()=>{const f=snapshot();const r=await refreshCloudInventory(f,{limit:1});assert.equal(r.state,'CURRENT');assert.equal(r.watermark,8);assert.equal(f.count(),7);assert.equal(r.inventory.versions[0].version,1);for(const cfg of [{bad:true},{wrongParent:true}])await assert.rejects(refreshCloudInventory(snapshot(cfg),{limit:1}),{code:'API_SKILL_CONTRACT_INVALID'});const g=await refreshCloudInventory(snapshot({restart:true}),{limit:1});assert.deepEqual(g,{state:'RESTART_REQUIRED',head:9});});

test('offline card omits prompt and credentials; read-only receipt gated and scoped',async()=>{
 const offline=await executeCloud(['recovery-card','--input','-'],{input:JSON.stringify(save),fetchImpl:async()=>{throw Error('network');}});
 const card=JSON.parse(offline.result.card),q={request_id:save.request_id,asset_id:asset,version:1};
 assert.deepEqual(card,{schema:'promptplaza-save-recovery-v1',...q});
 const f=fixture({state:'COMMITTED',...q},{...cap,cloud_receipt_supported:true});
 assert.deepEqual((await executeCloud(['asset.receipt','--input','-'],{env,fetchImpl:f.fetchImpl,input:offline.result.card})).result,{state:'COMMITTED',...q});
 assert.deepEqual(JSON.parse(f.trace[1][1].body),{operation:'asset.receipt',input:q});
 const off=fixture({});await assert.rejects(off.client.call('asset.receipt',q),{code:'SKILL_SERVICE_UNAVAILABLE'});assert.equal(off.trace.length,1);
 for(const state of ['RETIRED','NOT_OBSERVED'])assert.deepEqual(await fixture({state,request_id:q.request_id},{...cap,cloud_receipt_supported:true}).client.call('asset.receipt',q),{state,request_id:q.request_id});
 await assert.rejects(fixture({state:'COMMITTED',...q,version:2},{...cap,cloud_receipt_supported:true}).client.call('asset.receipt',q),{code:'API_SKILL_CONTRACT_INVALID'});
});

test('explicit account scope capability and pinned operations; no automatic rebind or unscoped retry',async()=>{
 const scope='pcs1_'+'A'.repeat(43), other='pcs1_'+'B'.repeat(43), capability={...cap,cloud_account_scope_supported:true};
 const trace=[];let current=scope;
 const client=createCloudClient({env,fetchImpl:async(url,opts)=>{
  trace.push([url,opts]);if(url.endsWith('/capabilities'))return response(capability);
  const q=JSON.parse(opts.body);
  if(q.operation==='session.scope')return response({ok:true,schema,operation:q.operation,result:{scope:current},execution:'NOT_RUN'});
  if(opts.headers['X-PromptPlaza-Account-Scope']!==current)return new Response(JSON.stringify({ok:false,error:'SKILL_CLOUD_BINDING_MISMATCH'}),{status:409});
  return response({ok:true,schema,operation:q.operation,result:{asset_id:asset,version:1},execution:'NOT_RUN'});
 }});
 const bound=await client.bindAccount(scope);assert.equal(bound.scope,scope);
 assert.deepEqual(JSON.parse(trace[1][1].body),{operation:'session.scope',input:{}});
 assert.equal(trace[1][1].headers['X-PromptPlaza-Account-Scope'],undefined);
 await bound.call('asset.save',save);assert.equal(trace[2][1].headers['X-PromptPlaza-Account-Scope'],scope);
 current=other;await assert.rejects(bound.call('asset.save',save),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(trace.length,4);
 await assert.rejects(client.bindAccount(scope),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(trace.length,5);
 assert.equal((await client.bindAccount(other)).scope,other);
 await assert.rejects(client.bindAccount('bad'),{code:'SKILL_ASSET_INPUT_INVALID'});assert.equal(trace.length,6);
 const off=fixture({});await assert.rejects(off.client.accountScope(),{code:'SKILL_SERVICE_UNAVAILABLE'});assert.equal(off.trace.length,1);
 await assert.rejects(off.client.call('asset.save',save,{scope}),{code:'SKILL_SERVICE_UNAVAILABLE'});assert.equal(off.trace.length,1);
 await assert.rejects(fixture({scope:'bad'},capability).client.accountScope(),{code:'API_SKILL_CONTRACT_INVALID'});
 await assert.rejects(fixture({scope,owner:'unexpected'},capability).client.accountScope(),{code:'API_SKILL_CONTRACT_INVALID'});
});


test('opt-in journal stages without sending, pins account, claims before one send and retains uncertain receipts',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43),key=save.request_id;
 let current=scope,stored=null,claimed=false,sendCount=0,receiptState='NOT_OBSERVED';const events=[];
 const store={async stage(s,q){assert.equal(s,scope);stored=q;events.push('stage');return {created:true};},
  async read(s,k){assert.equal(s,scope);assert.equal(k,key);return stored;},
  async status(s,k){assert.equal(s,scope);assert.equal(k,key);return stored?{state:claimed?'DISPATCH_UNCONFIRMED':'STAGED',request_id:k,asset_id:asset,version:1}:null;},
  async forget(){throw Error('not exercised');},
  async claim(s,k,q){assert.equal(s,scope);assert.equal(k,key);assert.deepEqual(q,stored);if(claimed)return false;claimed=true;events.push('claim');return true;}};
 const fetchImpl=async(url,opts)=>{
  if(url.endsWith('/capabilities'))return response({...cap,cloud_receipt_supported:true,cloud_account_scope_supported:true});
  const q=JSON.parse(opts.body);if(q.operation==='session.scope')return response({ok:true,schema,operation:q.operation,result:{scope:current},execution:'NOT_RUN'});
  assert.equal(opts.headers['X-PromptPlaza-Account-Scope'],current);
  if(q.operation==='asset.save'){sendCount++;events.push('send');assert.equal(claimed,true);assert.deepEqual(q.input,stored);throw Error('lost reply');}
  assert.equal(q.operation,'asset.receipt');assert.deepEqual(q.input,{request_id:key,asset_id:asset,version:1});
  return response({ok:true,schema,operation:q.operation,result:{state:receiptState,request_id:key,...(receiptState==='COMMITTED'?{asset_id:asset,version:1}:{})},execution:'NOT_RUN'});
 };
 const invoke=(operation,input)=>executeCloud([operation,'--input','-'],{env,fetchImpl,input:JSON.stringify(input),journalStore:store});
 const stage={consent:'retain-save-request-locally-v1',input:save},handle={scope,request_id:key},submit={...handle,consent:'submit-retained-save-v1'};
 assert.deepEqual((await invoke('journal.stage',stage)).result,{state:'RETAINED',created:true,...handle});assert.equal(sendCount,0);
 current=other;await assert.rejects(invoke('journal.send',submit),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(claimed,false);
 current=scope;await assert.rejects(invoke('journal.send',submit),{code:'API_REQUEST_FAILED',request_id:key});assert.deepEqual(events,['stage','claim','send']);
 await assert.rejects(invoke('journal.send',submit),{code:'JOURNAL_DISPATCH_UNCONFIRMED'});assert.equal(sendCount,1);
 assert.deepEqual((await invoke('journal.receipt',handle)).result,{state:'NOT_OBSERVED',request_id:key});assert.equal(sendCount,1);
 receiptState='COMMITTED';assert.equal((await invoke('journal.receipt',handle)).result.state,'COMMITTED');
 assert.deepEqual((await invoke('journal.read',{...handle,consent:'read-retained-save-v1'})).result.input,save);
 await assert.rejects(invoke('journal.read',handle),{code:'SKILL_ASSET_INPUT_INVALID'});
});


test('native journal filesystem: concurrent immutable stage and claim, restart, scope and permissions',async t=>{
 if(process.platform!=='linux'){t.skip('Linux journal only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-journal-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const a='pcs1_'+'A'.repeat(43),b='pcs1_'+'B'.repeat(43),key=save.request_id;
 const j=createRequestJournal(root);
 const results=await Promise.all([j.stage(a,save),createRequestJournal(root).stage(a,save)]);
 assert.equal(results.filter(x=>x.created).length,1);
 assert.deepEqual(await createRequestJournal(root).read(a,key),save);
 assert.equal(await j.read(b,key),null);
 await assert.rejects(j.stage(a,{...save,prompt:'different'}),{code:'JOURNAL_CONFLICT'});
 const claims=await Promise.all(Array.from({length:8},()=>createRequestJournal(root).claim(a,key,save)));
 assert.equal(claims.filter(Boolean).length,1);
 assert.equal(await createRequestJournal(root).claim(a,key,save),false);
 const dir=join(root,'request-journal-v1',a);
 assert.equal((await stat(dir)).mode&0o777,0o700);
 const files=await readdir(dir);assert.equal(files.length,2);
 for(const file of files)assert.equal((await stat(join(dir,file))).mode&0o777,0o600);
 const intent=join(dir,files.find(f=>f.endsWith('.intent')));
 await chmod(intent,0o644);await assert.rejects(j.read(a,key),{code:'JOURNAL_UNSAFE'});
 await chmod(intent,0o600);await writeFile(intent,'{}');await assert.rejects(j.read(a,key),{code:'JOURNAL_INVALID'});
 await unlink(intent);await symlink(join(dir,files.find(f=>f.endsWith('.dispatch'))),intent);
 await assert.rejects(j.read(a,key),{code:'JOURNAL_UNSAFE'});
});


test('native journal retirement: erase body, keep receipt locator, block re-stage and dispatch',async t=>{
 if(process.platform!=='linux'){t.skip('Linux journal only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-journal-retire-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),j=createRequestJournal(root),id=save.request_id;
 assert.equal(await j.status(scope,id),null);
 await j.stage(scope,save);assert.deepEqual(await j.status(scope,id),{state:'STAGED',request_id:id,asset_id:asset,version:1});
 const result=await j.forget(scope,id);assert.deepEqual(result,{state:'RETIRED_LOCAL',request_id:id,asset_id:asset,version:1,dispatch_possible:false});
 assert.deepEqual(await createRequestJournal(root).forget(scope,id),result);
 await assert.rejects(j.read(scope,id),{code:'JOURNAL_RETIRED'});await assert.rejects(j.stage(scope,save),{code:'JOURNAL_RETIRED'});
 await assert.rejects(j.claim(scope,id,save),{code:'JOURNAL_RETIRED'});
 const q={...save,request_id:'fixture-import-0002'};await j.stage(scope,q);assert.equal(await j.claim(scope,q.request_id,q),true);
 const r=await Promise.all([j.forget(scope,q.request_id),createRequestJournal(root).forget(scope,q.request_id)]);
 assert.ok(r.every(x=>x.state==='RETIRED_LOCAL'&&x.dispatch_possible===true));
 const dir=join(root,'request-journal-v1',scope);for(const name of await readdir(dir)){
  if(name.endsWith('.intent')){const content=await readFile(join(dir,name),'utf8');assert.ok(!content.includes(save.prompt));assert.equal(JSON.parse(content).schema,'promptplaza-local-retired-v1');}
 }
});

test('journal status and forget never dispatch a cloud write, receipt works after redaction',async()=>{
 const scope='pcs1_'+'A'.repeat(43),handle={scope,request_id:save.request_id};let state='STAGED';const calls=[];
 const store={stage:async()=>{throw Error('unexpected');},read:async()=>{throw Error('body read');},claim:async()=>{throw Error('claim');},
  status:async()=>({state,request_id:save.request_id,asset_id:asset,version:1,...(state==='RETIRED_LOCAL'?{dispatch_possible:false}:{})}),
  forget:async()=>{state='RETIRED_LOCAL';return store.status();}};
 const fetchImpl=async(url,opts)=>{if(url.endsWith('/capabilities'))return response({...cap,cloud_receipt_supported:true,cloud_account_scope_supported:true});const q=JSON.parse(opts.body);calls.push(q.operation);
  if(q.operation==='session.scope')return response({ok:true,schema,operation:q.operation,result:{scope},execution:'NOT_RUN'});
  assert.equal(q.operation,'asset.receipt');return response({ok:true,schema,operation:q.operation,result:{state:'NOT_OBSERVED',request_id:save.request_id},execution:'NOT_RUN'});};
 const invoke=(op,q)=>executeCloud([op,'--input','-'],{env,fetchImpl,input:JSON.stringify(q),journalStore:store});
 assert.equal((await invoke('journal.status',handle)).result.state,'STAGED');
 await assert.rejects(invoke('journal.forget',handle),{code:'SKILL_ASSET_INPUT_INVALID'});
 const r=await invoke('journal.forget',{...handle,consent:'forget-local-save-v1'});assert.equal(r.result.local_body_removed,true);assert.equal(r.result.server_delete_performed,false);
 assert.equal((await invoke('journal.receipt',handle)).result.state,'NOT_OBSERVED');assert.deepEqual(calls,['session.scope','session.scope','session.scope','asset.receipt']);
});


test('account-bound metadata cache validates server fence and never serves stale inventory',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43),project='12345678-1234-4123-8123-123456789abc';
 let current=scope,head=8,saved=null,remoteCalls=[],localWrites=0;
 const ticket='12345678-1234-4123-8123-123456789abc';
 const store={cacheTicket:async()=>ticket,cacheRead:async()=>saved,cacheWrite:async(s,v,t)=>{assert.equal(s,scope);assert.equal(t,ticket);saved=v;localWrites++;return true;},cacheClear:async()=>{const had=saved!==null;saved=null;return had;}};
 const kinds=['projects','assets','versions','collections','project_refs','version_refs'];
 const fetchImpl=async(url,opts)=>{
  if(url.endsWith('/capabilities'))return response({...cap,cloud_account_scope_supported:true});
  const q=JSON.parse(opts.body);remoteCalls.push(q.operation);let result;
  if(q.operation==='session.scope')result={scope:current};
  else{
   assert.equal(opts.headers['X-PromptPlaza-Account-Scope'],current);
   if(q.operation==='refresh.finish')result=q.input.watermark===head?{state:'CURRENT',watermark:head}:{state:'RESTART_REQUIRED',head};
   else{
    assert.equal(q.operation,'refresh.page');const i=kinds.indexOf(q.input.kind);
    const items=i===0&&head===8?[{project_id:project,title:'Local project'}]:[];
    result={state:'PAGE',watermark:head,kind:q.input.kind,items,next:i===5?null:{kind:kinds[i+1],after:null}};
   }
  }
  return response({ok:true,schema,operation:q.operation,result,execution:'NOT_RUN'});
 };
 const invoke=(op,q)=>executeCloud([op,'--input','-'],{env,fetchImpl,input:JSON.stringify(q),journalStore:store});
 const refresh={scope,consent:'retain-cloud-inventory-v1',limit:10},read={scope,consent:'read-local-inventory-v1'};
 assert.deepEqual((await invoke('account.scope',{})).result,{scope});
 assert.deepEqual((await invoke('cache.read',read)).result,{state:'CACHE_MISSING'});
 assert.deepEqual((await invoke('cache.refresh',refresh)).result,{state:'CURRENT',watermark:8,cache_saved:true});
 assert.equal(localWrites,1);assert.equal((await invoke('cache.read',read)).result.inventory.projects[0].title,'Local project');
 current=other;await assert.rejects(invoke('cache.read',read),{code:'SKILL_CLOUD_BINDING_MISMATCH'});current=scope;
 head=9;const stale=await invoke('cache.read',read);assert.deepEqual(stale.result,{state:'REFRESH_REQUIRED',head:9});assert.ok(!JSON.stringify(stale).includes('Local project'));
 await invoke('cache.refresh',refresh);assert.equal((await invoke('cache.read',read)).result.inventory.projects.length,0);
 saved.inventory.projects=[{project_id:project,title:'x',prompt:'forbidden'}];await assert.rejects(invoke('cache.read',read),{code:'API_SKILL_CONTRACT_INVALID'});
 await assert.rejects(invoke('cache.clear',{scope}),{code:'SKILL_ASSET_INPUT_INVALID'});
 assert.deepEqual((await invoke('cache.clear',{scope,consent:'clear-local-inventory-v1'})).result,{state:'CLEARED',removed:true,server_delete_performed:false});
 assert.equal((await invoke('cache.read',read)).result.state,'CACHE_MISSING');
 assert.ok(remoteCalls.every(x=>['session.scope','refresh.page','refresh.finish'].includes(x)));
});

test('native metadata cache stores one atomic account-scoped snapshot and detects corruption',async t=>{
 if(process.platform!=='linux'){t.skip('Linux storage only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-cache-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43),j=createRequestJournal(root);
 const snapshot={state:'CURRENT',watermark:8,inventory:{projects:[],assets:[],versions:[],collections:[],project_refs:[],version_refs:[]}};
 assert.equal(await j.cacheRead(scope),null);const ticket=await j.cacheTicket(scope);assert.equal(await j.cacheWrite(scope,snapshot,ticket),true);
 assert.deepEqual(await createRequestJournal(root).cacheRead(scope),snapshot);assert.equal(await j.cacheRead(other),null);
 const file=join(root,'metadata-cache-v1',scope,'inventory.json');
 assert.equal((await stat(file)).mode&0o777,0o600);
 await writeFile(file,'{}');await assert.rejects(j.cacheRead(scope),{code:'JOURNAL_INVALID'});
 await assert.rejects(j.cacheWrite(scope,{...snapshot,watermark:9},ticket),{code:'JOURNAL_INVALID'});
 await j.cacheClear(scope);const next=await j.cacheTicket(scope);assert.equal(await j.cacheWrite(scope,{...snapshot,watermark:9},next),true);assert.equal((await j.cacheRead(scope)).watermark,9);
 assert.equal(await j.cacheClear(scope),true);assert.equal(await j.cacheRead(scope),null);assert.equal(await j.cacheClear(scope),false);
});


test('native journal claim versus forget race preserves dispatch evidence and blocks later claims',async t=>{
 if(process.platform!=='linux'){t.skip('Linux journal only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-journal-race-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),j=createRequestJournal(root);
 for(let i=0;i<20;i++){
  const q={...save,request_id:'fixture-race-'+String(i).padStart(4,'0')};await j.stage(scope,q);
  const [claim,forget]=await Promise.allSettled([createRequestJournal(root).claim(scope,q.request_id,q),j.forget(scope,q.request_id)]);
  assert.equal(forget.status,'fulfilled');
  const possible=claim.status==='fulfilled'&&claim.value===true;
  assert.equal(forget.value.dispatch_possible,possible);
  await assert.rejects(j.claim(scope,q.request_id,q),{code:'JOURNAL_RETIRED'});
 }
});


test('native cache tickets fence clear, reverse watermark publication and legacy cache',async t=>{
 if(process.platform!=='linux'){t.skip('Linux storage only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-cache-fence-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),j=createRequestJournal(root);
 const snapshot={state:'CURRENT',watermark:8,inventory:{projects:[],assets:[],versions:[],collections:[],project_refs:[],version_refs:[]}};
 const old=await j.cacheTicket(scope);assert.equal(await j.cacheWrite(scope,snapshot,old),true);
 assert.equal(await j.cacheClear(scope),true);assert.equal(await createRequestJournal(root).cacheWrite(scope,snapshot,old),false);
 assert.equal(await j.cacheRead(scope),null);
 const fresh=await j.cacheTicket(scope);assert.notEqual(fresh,old);
 assert.equal(await j.cacheWrite(scope,{...snapshot,watermark:9},fresh),true);
 assert.equal(await j.cacheWrite(scope,snapshot,fresh),false);
 assert.equal((await j.cacheRead(scope)).watermark,9);
 const dir=join(root,'metadata-cache-v1',scope);
 // Emulate a crash after epoch rotation and before old inventory unlink.
 const previous=await readFile(join(dir,'inventory.json'),'utf8');
 await j.cacheClear(scope);await writeFile(join(dir,'inventory.json'),previous,{mode:0o600});
 assert.equal(await j.cacheRead(scope),null);
 await writeFile(join(dir,'inventory.json'),JSON.stringify({schema:'promptplaza-local-inventory-v1'}),{mode:0o600});
 assert.equal(await j.cacheRead(scope),null);
});


test('journal list projects only metadata and binds original account',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43);let current=scope,calls=0;
 const store={stage:async()=>{},read:async()=>{},claim:async()=>{},status:async()=>{},forget:async()=>{},
  list:async(s,q)=>{calls++;assert.equal(s,scope);assert.deepEqual(q,{after:null,limit:1});
   return {items:[{state:'STAGED',request_id:save.request_id,asset_id:asset,version:1,prompt:'must not leak'}],next_after:null};}};
 const fetchImpl=async(url,opts)=>{
  if(url.endsWith('/capabilities'))return response({...cap,cloud_receipt_supported:true,cloud_account_scope_supported:true});
  assert.equal(JSON.parse(opts.body).operation,'session.scope');return response({ok:true,schema,operation:'session.scope',result:{scope:current},execution:'NOT_RUN'});
 };
 const invoke=q=>executeCloud(['journal.list','--input','-'],{env,fetchImpl,input:JSON.stringify(q),journalStore:store});
 const query={scope,after:null,limit:1};
 assert.deepEqual((await invoke(query)).result,{items:[{state:'STAGED',request_id:save.request_id,asset_id:asset,version:1}],next_after:null});
 current=other;await assert.rejects(invoke(query),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(calls,1);
 await assert.rejects(invoke({...query,after:'../bad'}),{code:'SKILL_ASSET_INPUT_INVALID'});
});

test('native journal list paginates scoped entries without body and includes retired locators',async t=>{
 if(process.platform!=='linux'){t.skip('Linux journal only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-journal-list-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43),j=createRequestJournal(root);
 const q={...save,request_id:'fixture-import-0002'};
 await j.stage(scope,save);await j.stage(scope,q);await j.forget(scope,q.request_id);
 assert.deepEqual(await j.list(other,{limit:1}),{items:[],next_after:null});
 const first=await j.list(scope,{limit:1});assert.equal(first.items.length,1);assert.match(first.next_after,/^[a-f0-9]{64}$/);
 const second=await j.list(scope,{limit:1,after:first.next_after});assert.equal(second.next_after,null);
 const items=[...first.items,...second.items];assert.equal(items.length,2);assert.equal(new Set(items.map(x=>x.request_id)).size,2);
 assert.equal(items.find(x=>x.request_id===q.request_id).state,'RETIRED_LOCAL');assert.ok(!JSON.stringify(items).includes(save.prompt));
 await assert.rejects(j.list(scope,{after:'../bad'}),{code:'JOURNAL_INVALID'});
});


test('journal usage is bounded metadata and verifies account',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43);let current=scope,reads=0;
 const u={records:2,intent_bytes:100,temporary_bytes:0,entries:4,max_records:512,max_intent_bytes:16777216};
 const store={stage:async()=>{},read:async()=>{},claim:async()=>{},status:async()=>{},forget:async()=>{},usage:async s=>{assert.equal(s,scope);reads++;return u;}};
 const fetchImpl=async(url,opts)=>url.endsWith('/capabilities')?response({...cap,cloud_receipt_supported:true,cloud_account_scope_supported:true}):response({ok:true,schema,operation:'session.scope',result:{scope:current},execution:'NOT_RUN'});
 const invoke=()=>executeCloud(['journal.usage','--input','-'],{env,fetchImpl,input:JSON.stringify({scope}),journalStore:store});
 assert.deepEqual((await invoke()).result,u);current=other;await assert.rejects(invoke(),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(reads,1);
});

test('native journal admission budget rejects new key but keeps existing recovery',async t=>{
 if(process.platform!=='linux'){t.skip('Linux journal only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-journal-budget-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),j=createRequestJournal(root);
 await j.stage(scope,save);
 const dir=join(root,'request-journal-v1',scope);
 // Synthetic sized files count against admission; no need to store real prompts.
 for(let i=0;i<511;i++)await writeFile(join(dir,i.toString(16).padStart(64,'0')+'.intent'),'{}',{mode:0o600});
 assert.equal((await j.usage(scope)).records,512);
 await assert.rejects(j.stage(scope,{...save,request_id:'fixture-budget-0001'}),{code:'JOURNAL_BUDGET_EXCEEDED'});
 assert.deepEqual(await j.stage(scope,save),{created:false});
 assert.deepEqual(await j.read(scope,save.request_id),save);
});

test('account export emits all exact versions only after final watermark, consent and scope checks',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43),project=save.project_id;
 let current=scope,head=8,mode='ok',finish=0,exports=0;
 const kinds=['projects','assets','versions','collections','project_refs','version_refs'];
 const data={projects:[{project_id:project,title:'P'}],assets:[{asset_id:asset,project_id:project,version:2}],versions:[{asset_id:asset,version:1,prompt_bytes:3},{asset_id:asset,version:2,prompt_bytes:3}],collections:[],project_refs:[],version_refs:[]};
 const fetchImpl=async(url,opts)=>{
  if(url.endsWith('/capabilities'))return response({...cap,cloud_account_scope_supported:true});
  const q=JSON.parse(opts.body);let result;
  if(q.operation==='session.scope')result={scope:current};
  else{
   assert.equal(opts.headers['X-PromptPlaza-Account-Scope'],current);
   if(q.operation==='refresh.page'){
    const k=q.input.kind,i=kinds.indexOf(k);result={state:'PAGE',watermark:head,kind:k,items:data[k],next:i===5?null:{kind:kinds[i+1],after:null}};
   }else if(q.operation==='refresh.finish'){
    finish++;result=mode==='stale'&&finish===2?{state:'RESTART_REQUIRED',head:9}:{state:'CURRENT',watermark:head};
   }else{
    assert.equal(q.operation,'asset.export');exports++;assert.deepEqual(q.input,{asset_id:asset,through_version:2,after_version:0,limit:4});
    result={asset_id:asset,through_version:2,items:[{version:1,prompt:'one'},{version:2,prompt:mode==='bad'?'wrong':'two'}],next_after:null};
   }
  }
  return response({ok:true,schema,operation:q.operation,result,execution:'NOT_RUN'});
 };
 const q={scope,consent:'export-cloud-assets-v1',limit:10};
 const invoke=(input=q)=>executeCloud(['account.export-assets','--input','-'],{env,fetchImpl,input:JSON.stringify(input)});
 await assert.rejects(invoke({...q,consent:'no'}),{code:'SKILL_ASSET_INPUT_INVALID'});assert.equal(exports,0);
 current=other;await assert.rejects(invoke(),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(exports,0);current=scope;
 const r=await invoke();assert.equal(r.result.schema,'promptplaza-cloud-assets-export-v1');assert.deepEqual(r.result.bodies,[{asset_id:asset,version:1,prompt:'one'},{asset_id:asset,version:2,prompt:'two'}]);assert.equal(finish,2);
 mode='bad';finish=0;await assert.rejects(invoke(),{code:'API_SKILL_CONTRACT_INVALID'});
 mode='stale';finish=0;assert.deepEqual((await invoke()).result,{state:'RESTART_REQUIRED',head:9});
});


test('explicit temporary cleanup binds original scope and never sends mutation',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43);let current=scope,cleans=0;
 const result={removed:1,removed_temp_bytes:24,skipped:2};
 const clean=async s=>{assert.equal(s,scope);cleans++;return result;};
 const store={stage:async()=>{},read:async()=>{},claim:async()=>{},status:async()=>{},forget:async()=>{},
  cacheTicket:async()=>{},cacheRead:async()=>{},cacheWrite:async()=>{},cacheClear:async()=>{},journalCleanup:clean,cacheCleanup:clean};
 const fetchImpl=async(url,opts)=>{
  if(url.endsWith('/capabilities'))return response({...cap,cloud_receipt_supported:true,cloud_account_scope_supported:true});
  assert.equal(JSON.parse(opts.body).operation,'session.scope');
  return response({ok:true,schema,operation:'session.scope',result:{scope:current},execution:'NOT_RUN'});
 };
 const q={scope,consent:'remove-aged-local-temporary-files-v1',older_clients_stopped:true};
 const invoke=(op,input=q)=>executeCloud([op,'--input','-'],{env,fetchImpl,input:JSON.stringify(input),journalStore:store});
 await assert.rejects(invoke('journal.cleanup',{...q,older_clients_stopped:false}),{code:'SKILL_ASSET_INPUT_INVALID'});
 assert.deepEqual((await invoke('journal.cleanup')).result,{...result,server_delete_performed:false});
 assert.deepEqual((await invoke('cache.cleanup')).result,{...result,server_delete_performed:false});
 current=other;await assert.rejects(invoke('journal.cleanup'),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(cleans,2);
});

test('native cleanup preserves recent temporary files, special paths and durable records',async t=>{
 if(process.platform!=='linux'){t.skip('Linux storage only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-journal-cleanup-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),j=createRequestJournal(root);await j.stage(scope,save);
 const dir=join(root,'request-journal-v1',scope),tmp=join(dir,'12345678-1234-4123-8123-123456789abc.tmp');
 await writeFile(tmp,'recent',{mode:0o600});
 const before=await readdir(dir);
 assert.deepEqual(await j.journalCleanup(scope),{removed:0,removed_temp_bytes:0,skipped:1});
 assert.deepEqual((await readdir(dir)).sort(),before.sort());assert.deepEqual(await j.read(scope,save.request_id),save);
 const linkPath=join(dir,'22345678-1234-4123-8123-123456789abc.tmp');await symlink(tmp,linkPath);
 assert.equal((await j.journalCleanup(scope)).skipped,2);assert.equal(await readFile(tmp,'utf8'),'recent');
 const snapshot={state:'CURRENT',watermark:1,inventory:{projects:[],assets:[],versions:[],collections:[],project_refs:[],version_refs:[]}};
 const ticket=await j.cacheTicket(scope);await j.cacheWrite(scope,snapshot,ticket);
 assert.deepEqual(await j.cacheCleanup(scope),{removed:0,removed_temp_bytes:0,skipped:0});
 assert.deepEqual(await j.cacheRead(scope),snapshot);
});


test('account changes pins scope and carries a bounded resumable feed window',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43);
 let current=scope,calls=0,reset=false;
 const fetchImpl=async(url,opts)=>{
  if(url.endsWith('/capabilities'))return response({...cap,cloud_account_scope_supported:true});
  const q=JSON.parse(opts.body);let result;
  if(q.operation==='session.scope')result={scope:current};
  else{
   calls++;assert.equal(q.operation,'sync.pull');assert.equal(opts.headers['X-PromptPlaza-Account-Scope'],scope);
   const {after,through,limit}=q.input;
   if(reset)result={state:'RESET_REQUIRED',head:5000,minimum_after:904};
   else{const end=through??3,n=Math.min(limit,end-after);
    result={state:'PAGE',head:through===null?3:4,through:end,events:Array.from({length:n},(_,i)=>({seq:after+i+1,kind:'asset.deleted',entity_id:asset,revision:1})),next_after:after+n,has_more:after+n<end};}
  }
  return response({ok:true,schema,operation:q.operation,result,execution:'NOT_RUN'});
 };
 const invoke=q=>executeCloud(['account.changes','--input','-'],{env,fetchImpl,input:JSON.stringify(q)});
 const base={scope,after:0,through:null,limit:2};
 await assert.rejects(invoke({...base,limit:51}),{code:'SKILL_ASSET_INPUT_INVALID'});assert.equal(calls,0);
 const first=(await invoke(base)).result;assert.equal(first.through,3);assert.equal(first.next_after,2);assert.equal(first.scope,scope);
 const next=(await invoke({...base,after:first.next_after,through:first.through})).result;assert.equal(next.head,4);assert.equal(next.next_after,3);assert.equal(next.has_more,false);
 current=other;await assert.rejects(invoke(base),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(calls,2);current=scope;reset=true;
 assert.deepEqual((await invoke(base)).result,{state:'RESET_REQUIRED',head:5000,minimum_after:904,scope});
});

test('cache sync detects unchanged, delete and reset without guessing event payloads',async()=>{
 const scope='pcs1_'+'A'.repeat(43),ticket=id;
 let head=8,saved={state:'CURRENT',watermark:8,inventory:{projects:[{project_id:id,title:'P'}],assets:[{asset_id:asset,project_id:id,version:1}],versions:[{asset_id:asset,version:1,prompt_bytes:3}],collections:[],project_refs:[],version_refs:[]}},reads=0,writes=0,reset=false,superseded=false;
 const store={cacheTicket:async()=>ticket,cacheRead:async()=>saved,cacheClear:async()=>false,
  cacheWrite:async(s,v,t)=>{assert.equal(s,scope);assert.equal(t,ticket);writes++;if(superseded)return false;saved=v;return true;}};
 const fetchImpl=async(url,opts)=>{
  if(url.endsWith('/capabilities'))return response({...cap,cloud_account_scope_supported:true});
  const q=JSON.parse(opts.body);let result;
  if(q.operation==='session.scope')result={scope};
  else{
   assert.equal(opts.headers['X-PromptPlaza-Account-Scope'],scope);
   if(q.operation==='sync.pull'){
    const {after}=q.input;assert.equal(q.input.limit,1);
    result=reset?{state:'RESET_REQUIRED',head,minimum_after:head-4096}:{state:'PAGE',head,through:head,events:head===after?[]:[{seq:after+1,kind:'asset.deleted',entity_id:asset,revision:1}],next_after:head===after?after:after+1,has_more:head>after+1};
   }else if(q.operation==='refresh.finish')result={state:'CURRENT',watermark:head};
   else{assert.equal(q.operation,'refresh.page');reads++;const i=kinds.indexOf(q.input.kind);result={state:'PAGE',watermark:head,kind:q.input.kind,items:[],next:i===5?null:{kind:kinds[i+1],after:null}};}
  }
  return response({ok:true,schema,operation:q.operation,result,execution:'NOT_RUN'});
 };
 const invoke=()=>executeCloud(['cache.sync','--input','-'],{env,fetchImpl,input:JSON.stringify({scope,consent:'retain-cloud-inventory-v1',limit:50}),journalStore:store});
 assert.deepEqual((await invoke()).result,{state:'CURRENT',watermark:8,cache_saved:false,sync_mode:'UNCHANGED'});assert.equal(reads,0);assert.equal(writes,0);
 head=9;assert.deepEqual((await invoke()).result,{state:'CURRENT',watermark:9,cache_saved:true,sync_mode:'FULL_REFRESH'});assert.equal(saved.inventory.assets.length,0);assert.equal(reads,6);
 head=5000;reset=true;assert.equal((await invoke()).result.sync_mode,'FULL_REFRESH');assert.equal(saved.watermark,5000);
 head=5001;reset=false;superseded=true;assert.deepEqual((await invoke()).result,{state:'CACHE_SUPERSEDED',cache_saved:false});assert.equal(saved.watermark,5000);
});

test('asset export index and resumable parts are fenced, no stale prompt returned',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43);let current=scope,head=8,changeAfter=false,malformed=false,parts=0;
 const data={projects:[{project_id:id,title:'P'}],assets:[{asset_id:asset,project_id:id,version:2}],versions:[{asset_id:asset,version:1,prompt_bytes:3},{asset_id:asset,version:2,prompt_bytes:3}],collections:[],project_refs:[],version_refs:[]};
 const fetchImpl=async(url,opts)=>{
  if(url.endsWith('/capabilities'))return response({...cap,cloud_account_scope_supported:true});
  const q=JSON.parse(opts.body);let result;
  if(q.operation==='session.scope')result={scope:current};
  else{
   assert.equal(opts.headers['X-PromptPlaza-Account-Scope'],scope);
   if(q.operation==='refresh.page'){const i=kinds.indexOf(q.input.kind);result={state:'PAGE',watermark:head,kind:q.input.kind,items:data[q.input.kind],next:i===5?null:{kind:kinds[i+1],after:null}};}
   else if(q.operation==='refresh.finish')result=q.input.watermark===head?{state:'CURRENT',watermark:head}:{state:'RESTART_REQUIRED',head};
   else{
    assert.equal(q.operation,'asset.export');parts++;const v=q.input.after_version+1;
    result={asset_id:asset,through_version:2,items:[{version:malformed?v+1:v,prompt:v===1?'one':'two'}],next_after:v===1?1:null};
    if(changeAfter)head++;
   }
  }
  return response({ok:true,schema,operation:q.operation,result,execution:'NOT_RUN'});
 };
 const invoke=(op,input)=>executeCloud([op,'--input','-'],{env,fetchImpl,input:JSON.stringify(input)});
 const index=(await invoke('account.export-index',{scope,consent:'export-cloud-assets-v1',limit:50})).result;
 assert.equal(index.state,'INDEX');assert.equal(index.inventory.versions.length,2);assert.equal(index.watermark,8);assert.equal(index.scope,scope);assert.equal(parts,0);
 const q={scope,consent:'export-cloud-assets-v1',watermark:index.watermark,asset_id:asset,through_version:2,after_version:0,limit:1};
 await assert.rejects(invoke('account.export-part',{...q,limit:5}),{code:'SKILL_ASSET_INPUT_INVALID'});assert.equal(parts,0);
 current=other;await assert.rejects(invoke('account.export-part',q),{code:'SKILL_CLOUD_BINDING_MISMATCH'});current=scope;
 const a=(await invoke('account.export-part',q)).result;assert.equal(a.state,'PART');assert.equal(a.after_version,0);assert.equal(a.items[0].prompt,'one');assert.equal(a.next_after,1);
 const b=(await invoke('account.export-part',{...q,after_version:a.next_after})).result;assert.equal(b.items[0].prompt,'two');assert.equal(b.next_after,null);assert.equal(b.watermark,a.watermark);
 malformed=true;await assert.rejects(invoke('account.export-part',q),{code:'API_SKILL_CONTRACT_INVALID'});malformed=false;
 changeAfter=true;assert.deepEqual((await invoke('account.export-part',q)).result,{state:'RESTART_REQUIRED',head:9});const n=parts;
 assert.deepEqual((await invoke('account.export-part',q)).result,{state:'RESTART_REQUIRED',head:9});assert.equal(parts,n);
});


test('native publication cannot report success if temporary unlink fails',async t=>{
 if(process.platform!=='linux'){t.skip('Linux storage only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-publication-fault-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),j=createRequestJournal(root),dir=join(root,'request-journal-v1',scope);
 const fs=createRequire(import.meta.url)('node:fs/promises'),original=fs.unlink;
 fs.unlink=async(path,...args)=>{
  if(typeof path==='string'&&path.startsWith(dir+'/')&&path.endsWith('.tmp'))throw Object.assign(new Error('injected temporary unlink failure'),{code:'EACCES'});
  return original(path,...args);
 };
 syncBuiltinESMExports();
 try{await assert.rejects(j.stage(scope,save),{code:'JOURNAL_UNSAFE'});}
 finally{fs.unlink=original;syncBuiltinESMExports();}
 const names=await readdir(dir),intent=names.find(x=>x.endsWith('.intent')),alias=names.find(x=>x.endsWith('.tmp'));
 assert.ok(intent&&alias);
 assert.equal((await stat(join(dir,intent))).ino,(await stat(join(dir,alias))).ino);
 assert.deepEqual(await j.read(scope,save.request_id),save);
});

test('native aged cleanup removes crashed body aliases and preserves canonical state and other accounts',async t=>{
 if(process.platform!=='linux'){t.skip('Linux storage only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-journal-aged-cleanup-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43),j=createRequestJournal(root);
 await j.stage(scope,save);await j.stage(other,save);
 const dir=join(root,'request-journal-v1',scope),otherDir=join(root,'request-journal-v1',other);
 const intent=join(dir,(await readdir(dir)).find(x=>x.endsWith('.intent')));
 const alias=join(dir,'12345678-1234-4123-8123-123456789abc.tmp'),otherTemp=join(otherDir,'12345678-1234-4123-8123-123456789abc.tmp');
 await link(intent,alias);await writeFile(otherTemp,'other',{mode:0o600});
 const oldBytes=(await stat(alias)).size;await j.forget(scope,save.request_id);
 assert.ok((await readFile(alias,'utf8')).includes(save.prompt));
 assert.equal((await j.journalCleanup(scope)).skipped,1);
 const future=Date.now()+2*86400000;t.mock.method(Date,'now',()=>future);
 try{
  assert.deepEqual(await j.journalCleanup(scope),{removed:1,removed_temp_bytes:oldBytes,skipped:0});
  assert.deepEqual(await j.journalCleanup(scope),{removed:0,removed_temp_bytes:0,skipped:0});
  assert.equal((await j.status(scope,save.request_id)).state,'RETIRED_LOCAL');
  await assert.rejects(j.stage(scope,save),{code:'JOURNAL_RETIRED'});
  assert.equal(await readFile(otherTemp,'utf8'),'other');assert.deepEqual(await j.read(other,save.request_id),save);
  assert.ok((await readdir(dir)).every(x=>x.endsWith('.intent')||x.endsWith('.dispatch')));
 }finally{t.mock.restoreAll();}
});


test('offline export assembly checks exact coverage, scopes, watermark, bytes and order',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43);
 const index={state:'INDEX',schema:'promptplaza-cloud-assets-index-v1',scope,watermark:8,inventory:{projects:[{project_id:id,title:'P'}],assets:[{asset_id:asset,project_id:id,version:2}],versions:[{asset_id:asset,version:1,prompt_bytes:3},{asset_id:asset,version:2,prompt_bytes:3}],collections:[],project_refs:[],version_refs:[]}};
 const a={state:'PART',schema:'promptplaza-cloud-assets-part-v1',scope,watermark:8,after_version:0,asset_id:asset,through_version:2,items:[{version:1,prompt:'one'}],next_after:1};
 const b={...a,after_version:1,items:[{version:2,prompt:'two'}],next_after:null};
 const q={consent:'assemble-retained-cloud-export-v1',index,parts:[b,a]};let calls=0;
 const invoke=input=>executeCloud(['account.assemble-export','--input','-'],{env:{},fetchImpl:async()=>{calls++;throw Error('no network');},input:JSON.stringify(input)});
 const r=(await invoke(q)).result;
 assert.equal(r.state,'ASSEMBLED_LOCAL');assert.equal(r.structural_coverage_verified,true);assert.equal(r.authenticity_verified,false);assert.equal(r.current_watermark_verified,false);
 assert.deepEqual(r.bodies,[{asset_id:asset,version:1,prompt:'one'},{asset_id:asset,version:2,prompt:'two'}]);
 for(const parts of [[a],[a,a,b],[a,{...b,scope:other}],[a,{...b,watermark:9}],[a,{...b,through_version:1}],[a,{...b,next_after:2}],[a,{...b,items:[{version:2,prompt:'wrong'}]}],[a,{...b,items:[{version:1,prompt:'two'}]}],[a,{...b,asset_id:id}],[a,{...b,items:[{version:2,prompt:'two',extra:true}]}]]){
  await assert.rejects(invoke({...q,parts}),{code:'CLOUD_EXPORT_ASSEMBLY_INVALID'});
 }
 await assert.rejects(invoke({...q,consent:'no'}),{code:'CLOUD_EXPORT_ASSEMBLY_INVALID'});
 const unicode=await invoke({...q,parts:[a,{...b,items:[{version:2,prompt:'字'}]}]});assert.equal(unicode.result.bodies[1].prompt,'字');
 const empty={...index,inventory:{projects:[],assets:[],versions:[],collections:[],project_refs:[],version_refs:[]}};
 assert.deepEqual((await invoke({...q,index:empty,parts:[]})).result.bodies,[]);assert.equal(calls,0);
});


test('offline lock recovery requires explicit stopped-client confirmation and returns no content',async()=>{
 const scope='pcs1_'+'A'.repeat(43);let calls=0,network=0;
 const store={recoverLock:async(s,k,o)=>{calls++;assert.equal(s,scope);assert.equal(k,'journal');assert.deepEqual(o,{all_clients_stopped:true});return {state:'LOCK_REMOVED',removed:true};}};
 const q={scope,kind:'journal',consent:'recover-abandoned-local-lock-v1',all_clients_stopped:true};
 const invoke=input=>executeCloud(['local.recover-lock','--input','-'],{env:{},fetchImpl:async()=>{network++;throw Error('offline');},input:JSON.stringify(input),journalStore:store});
 await assert.rejects(invoke({...q,all_clients_stopped:false}),{code:'SKILL_ASSET_INPUT_INVALID'});
 await assert.rejects(invoke({...q,kind:'../other'}),{code:'SKILL_ASSET_INPUT_INVALID'});
 assert.deepEqual((await invoke(q)).result,{state:'LOCK_REMOVED',removed:true,server_delete_performed:false});
 assert.equal(calls,1);assert.equal(network,0);
});

test('native recovery refuses fresh and nonempty lock, preserves journal and can reopen aged empty lock',async t=>{
 if(process.platform!=='linux'){t.skip('Linux only');return;}
 const root=await mkdtemp(join(tmpdir(),'plaza-recover-lock-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const {mkdir}=await import('node:fs/promises');
 const scope='pcs1_'+'A'.repeat(43),j=createRequestJournal(root);await j.stage(scope,save);
 const lock=join(root,'request-journal-v1',scope,'stage.lock');
 await mkdir(lock,{mode:0o700});
 await assert.rejects(j.recoverLock(scope,'journal',{all_clients_stopped:false}),{code:'JOURNAL_INVALID'});
 await assert.rejects(j.recoverLock(scope,'journal',{all_clients_stopped:true}),{code:'JOURNAL_LOCK_RECOVERY_TOO_RECENT'});
 await writeFile(join(lock,'unexpected'),'fixture',{mode:0o600});
 const future=Date.now()+2*86400000;t.mock.method(Date,'now',()=>future);
 try{
  await assert.rejects(j.recoverLock(scope,'journal',{all_clients_stopped:true}),{code:'JOURNAL_UNSAFE'});
  await unlink(join(lock,'unexpected'));
  assert.deepEqual(await j.recoverLock(scope,'journal',{all_clients_stopped:true}),{state:'LOCK_REMOVED',removed:true});
  assert.deepEqual(await j.recoverLock(scope,'journal',{all_clients_stopped:true}),{state:'LOCK_ABSENT',removed:false});
  assert.deepEqual(await j.read(scope,save.request_id),save);
  assert.deepEqual(await j.stage(scope,save),{created:false});
 }finally{t.mock.restoreAll();}
});

test('native Windows DPAPI record candidate round-trips or fails closed off Windows',async t=>{
 const {protectWindowsRecord}=await import('../scripts/session-store.mjs');
 const value={schema:'fixture',text:'private synthetic text',data:'x'.repeat(240*1024)};
 if(process.platform!=='win32'){await assert.rejects(protectWindowsRecord(value),{code:'JOURNAL_PLATFORM_UNSUPPORTED'});return;}
 const envelope=await protectWindowsRecord(value);
 assert.equal(envelope.schema,'promptplaza-windows-protected-record-v1');
 assert.ok(!JSON.stringify(envelope).includes(value.text));
 assert.deepEqual(await protectWindowsRecord(envelope,{decrypt:true}),value);
 await assert.rejects(protectWindowsRecord({...envelope,protected:'AAAA'},{decrypt:true}));
});


test('ledger export requires advertised capability, exact scope and consent, rejects overprojection',async()=>{
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43);let current=scope,enabled=false,reads=0,network=0,leak=false;
 const data={state:'LEDGER_METADATA_SNAPSHOT',schema:'promptplaza-skill-ledger-metadata-v1',usage:[{quota_day:'2026-11-26',bucket:'search',used:1,reserved:0}],requests:[],complete_personal_export:false};
 const fetchImpl=async(url,opts)=>{
  network++;if(url.endsWith('/capabilities'))return response({...cap,cloud_account_scope_supported:true,cloud_personal_ledger_export_supported:enabled});
  const q=JSON.parse(opts.body);let result;
  if(q.operation==='session.scope')result={scope:current};
  else{reads++;assert.equal(q.operation,'account.ledger-export');assert.equal(opts.headers['X-PromptPlaza-Account-Scope'],scope);assert.deepEqual(q.input,{consent:'export-skill-ledger-metadata-v1'});result=leak?{...data,token:'private'}:data;}
  return response({ok:true,schema,operation:q.operation,result,execution:'NOT_RUN'});
 };
 const q={scope,consent:'export-skill-ledger-metadata-v1'};
 const invoke=input=>executeCloud(['account.ledger-export','--input','-'],{env,fetchImpl,input:JSON.stringify(input)});
 await assert.rejects(invoke(q),{code:'SKILL_SERVICE_UNAVAILABLE'});assert.equal(network,1);enabled=true;
 await assert.rejects(invoke({...q,consent:'no'}),{code:'SKILL_ASSET_INPUT_INVALID'});
 current=other;await assert.rejects(invoke(q),{code:'SKILL_CLOUD_BINDING_MISMATCH'});assert.equal(reads,0);current=scope;
 assert.deepEqual((await invoke(q)).result,data);leak=true;await assert.rejects(invoke(q),{code:'API_SKILL_CONTRACT_INVALID'});assert.equal(reads,2);
});


test('native bound record codec rejects scope, kind and key substitution',async()=>{
 const {createBoundRecordCodec}=await import('../scripts/session-store.mjs');
 const scope='pcs1_'+'A'.repeat(43),other='pcs1_'+'B'.repeat(43),key='fixture-record-0001',value={prompt:'synthetic fixture'};
 const codec=createBoundRecordCodec(async v=>structuredClone(v));
 const envelope=await codec.encode(scope,'intent',key,value);
 assert.deepEqual(await codec.decode(scope,'intent',key,envelope),value);
 assert.notEqual(codec.identity(scope,'intent',key).name,codec.identity(scope,'dispatch',key).name);
 for(const [a,b,c] of [[other,'intent',key],[scope,'dispatch',key],[scope,'intent','fixture-record-0002']])
  await assert.rejects(codec.decode(a,b,c,envelope),{code:'JOURNAL_INVALID'});
 await assert.rejects(codec.decode(scope,'intent',key,{...envelope,extra:true}),{code:'JOURNAL_INVALID'});
 await assert.rejects(codec.encode(scope,'../bad',key,value),{code:'JOURNAL_INVALID'});
});

test('native Windows record backend refuses unsupported platforms or unsafe root',async()=>{
 const {createWindowsRecordStore}=await import('../scripts/session-store.mjs');
 if(process.platform!=='win32'){assert.throws(()=>createWindowsRecordStore('/tmp/fixture'),{code:'JOURNAL_PLATFORM_UNSUPPORTED'});return;}
 assert.throws(()=>createWindowsRecordStore('relative'),{code:'JOURNAL_UNSAFE'});
 // Full NTFS fixture provisioning/ACL and fault-injection acceptance requires
 // a dedicated native Windows runner; no automatic ACL modifications here.
});


test('native candidate versioned record adapter rejects stale updates and immutable replacement',async()=>{
 const {createBoundRecordCodec,createVersionedRecordStore}=await import('../scripts/session-store.mjs');
 const {createHash}=await import('node:crypto');
 const scope='pcs1_'+'A'.repeat(43),key='fixture-record-0001',other='pcs1_'+'B'.repeat(43);
 let nonce=0;const codec=createBoundRecordCodec(async(v,{decrypt=false}={})=>decrypt?structuredClone(v.body):{nonce:++nonce,body:structuredClone(v)});
 const records=new Map(),digest=b=>createHash('sha256').update(b).digest('hex');let mutations=0,compete=false;
 const io=async(name,op,data,expected)=>{
  const prior=records.get(name);
  if(op==='read')return prior??null;
  if(op==='publish'){if(prior)return false;records.set(name,data);mutations++;return true;}
  if(op==='cas'){
   if(compete){compete=false;return false;}
   if((prior?digest(prior):null)!==expected)return false;
   records.set(name,data);mutations++;return true;
  }
  throw Error('unexpected op');
 };
 const store=createVersionedRecordStore(codec,io);
 assert.equal(await store.readVersioned(scope,'cache',key),null);
 const first=await store.compareAndSwap(scope,'cache',key,null,{watermark:1});
 assert.equal(first.updated,true);
 assert.deepEqual(await store.readVersioned(scope,'cache',key),{revision:first.revision,value:{watermark:1}});
 const second=await store.compareAndSwap(scope,'cache',key,first.revision,{watermark:2});
 assert.equal(second.updated,true);assert.notEqual(first.revision,second.revision);
 assert.deepEqual(await store.compareAndSwap(scope,'cache',key,first.revision,{watermark:3}),{updated:false});
 compete=true;assert.deepEqual(await store.compareAndSwap(scope,'cache',key,second.revision,{watermark:4}),{updated:false});
 assert.deepEqual(await store.read(scope,'cache',key),{watermark:2});
 await assert.rejects(store.compareAndSwap(scope,'intent',key,null,{prompt:'fixture'}),{code:'JOURNAL_INVALID'});
 await assert.rejects(store.publish(scope,'cache',key,{watermark:3}),{code:'JOURNAL_INVALID'});
 assert.deepEqual(await store.publish(scope,'intent',key,{prompt:'fixture'}),{created:true});
 assert.deepEqual(await store.publish(scope,'intent',key,{prompt:'fixture'}),{created:false});
 await assert.rejects(store.publish(scope,'intent',key,{prompt:'different'}),{code:'JOURNAL_CONFLICT'});
 const foreign=codec.identity(other,'cache',key).name;
 records.set(foreign,records.get(codec.identity(scope,'cache',key).name));
 await assert.rejects(store.readVersioned(other,'cache',key),{code:'JOURNAL_INVALID'});
 await assert.rejects(store.compareAndSwap(other,'cache',key,second.revision,{watermark:5}),{code:'JOURNAL_INVALID'});
 assert.equal(mutations,3);
});
