// SPDX-License-Identifier: Apache-2.0
// Registered-only remote cloud client; no local scanning, auto-upload or private engine.
const ORIGIN='https://www.promptplaza.cn', SCHEMA='promptplaza-cloud-v1', MAX_INPUT=229376, MAX_OUTPUT=1048576;
const kinds=['projects','assets','versions','collections','project_refs','version_refs'];
const eventKinds=new Set(['project.created','project.deleted','asset.saved','asset.deleted','collection.changed','collection.deleted','project.references.changed','version.references.bound']);
const errors=new Set(['SKILL_AUTH_REQUIRED','SKILL_ORIGIN_DENIED','SKILL_BUSY','SKILL_ASSET_LIMIT','SKILL_ASSET_CONFLICT','SKILL_CLOUD_BINDING_MISMATCH','SKILL_ASSET_NOT_FOUND','SKILL_CASE_UNAVAILABLE','SKILL_REQUEST_ABORTED','SKILL_ASSET_UNAVAILABLE','SKILL_ASSET_INPUT_INVALID','SKILL_INPUT_TOO_LARGE']);
const fail=code=>Object.assign(Error(code),{code});
const need=(ok,code='API_SKILL_CONTRACT_INVALID')=>{if(!ok)throw fail(code);};
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>obj(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const num=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const version=v=>num(v,1,1000000), seq=v=>num(v,0,1000000000000);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const cases=(v,max)=>Array.isArray(v)&&v.length<=max&&new Set(v).size===v.length&&v.every(x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(x));
const title=v=>typeof v==='string'&&v.trim()===v&&v.length>0&&Buffer.byteLength(v)<=512&&!v.includes('\0');
const prompt=v=>typeof v==='string'&&v.trim().length>0&&Buffer.byteLength(v)<=32768&&!v.includes('\0');
const fields=Object.freeze({
 'asset.save':['consent','request_id','project_id','project_title','asset_id','expected_version','prompt'],
 'account.ledger-export':['consent'],'asset.receipt':['request_id','asset_id','version'],'asset.read':['asset_id','version'],'asset.export':['asset_id','through_version','after_version','limit'],
 'asset.delete':['consent','asset_id','expected_version'],'collections.list':['after','limit'],
 'sync.pull':['after','through','limit'],'refresh.page':['kind','watermark','after','limit'],'refresh.finish':['watermark'],
 'container.delete':['consent','kind','entity_id','expected_revision']
});
export const CLOUD_OPERATIONS=Object.freeze([...Object.keys(fields),'catalog.list','references.write','references.read']);
function inputOk(op,q){
 if(!obj(q)||!CLOUD_OPERATIONS.includes(op))return false;
 if(op==='catalog.list')return ['projects','assets','versions'].includes(q.kind)&&Object.keys(q).every(k=>['kind','limit','after',...(q.kind==='assets'?['project_id']:q.kind==='versions'?['asset_id']:[])].includes(k));
 if(op.startsWith('references.')){
  if(!['collection','project','version'].includes(q.kind))return false;
  const k=q.kind==='collection'?'collection_id':q.kind==='project'?'project_id':'asset_id';
  const writing=op==='references.write';
  return exact(q,['kind',k,...(q.kind==='version'?['version']:[]),...(writing?['consent','expected_revision','case_ids',...(q.kind==='collection'?['title']:[])]:[])])&&uuid(q[k])&&(!writing||q.consent==='save-case-references-v1'&&cases(q.case_ids,q.kind==='version'?5:50));
 }
 if(!exact(q,fields[op]))return false;
 if(op==='asset.save')return q.consent==='save-prompt-to-cloud-v1'&&uuid(q.project_id)&&uuid(q.asset_id)&&title(q.project_title)&&prompt(q.prompt)&&typeof q.request_id==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/.test(q.request_id)&&num(q.expected_version,0,999999);
 if(op==='sync.pull')return seq(q.after)&&(q.through===null||num(q.through,q.after,1000000000000))&&num(q.limit,1,50);
 if(op==='asset.export')return uuid(q.asset_id)&&version(q.through_version)&&num(q.after_version,0,q.through_version-1)&&num(q.limit,1,4);
 if(op==='account.ledger-export')return q.consent==='export-skill-ledger-metadata-v1';
 if(op==='asset.receipt')return typeof q.request_id==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/.test(q.request_id)&&uuid(q.asset_id)&&version(q.version);
 if(op==='asset.delete')return q.consent==='delete-all-prompt-versions-v1'&&uuid(q.asset_id)&&version(q.expected_version);
 if(op==='container.delete')return uuid(q.entity_id)&&['project','collection'].includes(q.kind)&&q.consent===(q.kind==='project'?'delete-empty-project-v1':'delete-collection-v1')&&num(q.expected_revision,q.kind==='collection'?1:0,1000000);
 return true;
}
function wait(p,signal){if(signal.aborted)return Promise.reject(fail('API_TIMEOUT'));let stop;const cancelled=new Promise((_,reject)=>{stop=()=>reject(fail('API_TIMEOUT'));signal.addEventListener('abort',stop,{once:true});});return Promise.race([p,cancelled]).finally(()=>signal.removeEventListener('abort',stop));}
export function createCloudClient({env={},fetchImpl=fetch}={}){
 need(!env.PROMPTPLAZA_API_BASE||env.PROMPTPLAZA_API_BASE===ORIGIN,'UNTRUSTED_SESSION_ORIGIN');
 const token=env.PROMPTPLAZA_TOKEN;
 need(!env.PROMPTPLAZA_GUEST_TOKEN&&typeof token==='string'&&/^[A-Za-z0-9._~-]{8,4096}$/.test(token)&&! /^(?:ppg1_|ppg2_|ppr2_)/i.test(token),'SESSION_REQUIRED');
 let supported=false,receipts=false,scopes=false,ledger=false;
 const scopeOk=v=>typeof v==='string'&&/^pcs1_[A-Za-z0-9_-]{43}$/.test(v);
 async function json(path,payload,scope){
  const signal=AbortSignal.timeout(15000);let response;
  const headers={Accept:'application/json'};let body;
  if(payload!==undefined){body=JSON.stringify(payload);need(Buffer.byteLength(body)<=MAX_INPUT,'SKILL_INPUT_TOO_LARGE');headers.Authorization='Bearer '+token;headers['Content-Type']='application/json';}
  if(scope!==undefined){need(scopeOk(scope),'SKILL_ASSET_INPUT_INVALID');headers['X-PromptPlaza-Account-Scope']=scope;}
  try{response=await wait(Promise.resolve().then(()=>fetchImpl(ORIGIN+path,{method:body===undefined?'GET':'POST',headers,redirect:'error',credentials:'omit',signal,...(body===undefined?{}:{body})})),signal);}catch(e){throw fail(signal.aborted||e?.code==='API_TIMEOUT'?'API_TIMEOUT':'API_REQUEST_FAILED');}
  need(typeof response?.body?.getReader==='function');const reader=response.body.getReader(),chunks=[];let n=0;
  try{for(;;){const {done,value}=await wait(reader.read(),signal);if(done)break;n+=value.byteLength;need(n<=MAX_OUTPUT,'API_RESPONSE_TOO_LARGE');chunks.push(Buffer.from(value));}}
  catch(e){reader.cancel().catch(()=>{});throw fail(['API_TIMEOUT','API_RESPONSE_TOO_LARGE'].includes(e?.code)?e.code:'API_READ_FAILED');}finally{reader.releaseLock();}
  let r;try{r=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{throw fail('API_JSON_INVALID');}
  if(!response.ok){throw fail(obj(r)&&r.ok===false&&errors.has(r.error)?r.error:'SKILL_ASSET_UNAVAILABLE');}
  need(obj(r));return r;
 }
 async function capabilities(){const c=await json('/v1/skill/capabilities');need(c.ok===true&&c.schema==='promptplaza-skill-capabilities-v1'&&c.execution==='NOT_RUN'&&c.cloud_assets_supported===true&&c.cloud_schema===SCHEMA,'SKILL_SERVICE_UNAVAILABLE');supported=true;receipts=c.cloud_receipt_supported===true;scopes=c.cloud_account_scope_supported===true;ledger=c.cloud_personal_ledger_export_supported===true;return {cloud_assets_supported:true,cloud_schema:SCHEMA,cloud_receipt_supported:receipts,cloud_account_scope_supported:scopes,...(ledger?{cloud_personal_ledger_export_supported:true}:{})};}
 async function accountScope(){
  if(!supported)await capabilities();need(scopes,'SKILL_SERVICE_UNAVAILABLE');
  const r=await json('/v1/skill/cloud',{operation:'session.scope',input:{}});
  need(exact(r,['ok','schema','operation','result','execution'])&&r.ok===true&&r.schema===SCHEMA&&r.operation==='session.scope'&&r.execution==='NOT_RUN'&&exact(r.result,['scope'])&&scopeOk(r.result.scope));
  return r.result.scope;
 }
 async function call(operation,input,{scope}={}){
  need(inputOk(operation,input),'SKILL_ASSET_INPUT_INVALID');if(!supported)await capabilities();if(operation==='asset.receipt')need(receipts,'SKILL_SERVICE_UNAVAILABLE');if(operation==='account.ledger-export'){need(ledger&&scopes,'SKILL_SERVICE_UNAVAILABLE');need(scopeOk(scope),'SKILL_CLOUD_BINDING_MISMATCH');}
  if(scope!==undefined){need(scopeOk(scope),'SKILL_ASSET_INPUT_INVALID');need(scopes,'SKILL_SERVICE_UNAVAILABLE');}
  const r=await json('/v1/skill/cloud',{operation,input},scope);need(exact(r,['ok','schema','operation','result','execution'])&&r.ok===true&&r.schema===SCHEMA&&r.operation===operation&&r.execution==='NOT_RUN'&&obj(r.result));
  const v=r.result;
  if(operation==='asset.receipt')need(v.request_id===input.request_id&&(['RETIRED','NOT_OBSERVED'].includes(v.state)?exact(v,['state','request_id']):v.state==='COMMITTED'&&exact(v,['state','request_id','asset_id','version'])&&v.asset_id===input.asset_id&&v.version===input.version));
  if(operation==='asset.save')need(exact(v,['asset_id','version'])&&v.asset_id===input.asset_id&&v.version===input.expected_version+1);
  if(operation==='asset.read')need(exact(v,['asset_id','version','prompt'])&&v.asset_id===input.asset_id&&v.version===input.version&&prompt(v.prompt));
  if(operation==='asset.delete')need(exact(v,['asset_id','deleted','deleted_through_version'])&&v.asset_id===input.asset_id&&v.deleted===true&&v.deleted_through_version===input.expected_version);
  if(operation==='container.delete')need(exact(v,['kind','entity_id','deleted','deleted_revision'])&&v.kind===input.kind&&v.entity_id===input.entity_id&&v.deleted===true&&v.deleted_revision===input.expected_revision);
  if(operation==='references.write')need(v.kind===input.kind&&v.revision===input.expected_revision+1&&same(v.case_ids,input.case_ids)&&v[input.kind==='collection'?'collection_id':input.kind==='project'?'project_id':'asset_id']===input[input.kind==='collection'?'collection_id':input.kind==='project'?'project_id':'asset_id']&&(input.kind!=='version'||v.version===input.version)&&(input.kind!=='collection'||v.title===input.title));
  if(operation==='sync.pull')validatePull(input,v);
  if(operation==='account.ledger-export')validateLedger(v);
  if(operation==='asset.export')validateExportPage(input,v);
  return v;
 }
 // A journal or cache must supply the previously verified scope on reopen.
 // Every subsequent operation carries the exact same scope; never rebind on mismatch.
 async function bindAccount(expectedScope){
  if(expectedScope!==undefined)need(scopeOk(expectedScope),'SKILL_ASSET_INPUT_INVALID');
  const scope=await accountScope();
  need(expectedScope===undefined||scope===expectedScope,'SKILL_CLOUD_BINDING_MISMATCH');
  return Object.freeze({scope,call:(operation,input)=>call(operation,input,{scope})});
 }
 return Object.freeze({capabilities,accountScope,bindAccount,call});
}
function validateLedger(r){
 const day=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;
 const time=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
 const label=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(v);
 need(exact(r,['state','schema','usage','requests','complete_personal_export'])&&r.state==='LEDGER_METADATA_SNAPSHOT'&&r.schema==='promptplaza-skill-ledger-metadata-v1'&&r.complete_personal_export===false&&Array.isArray(r.usage)&&r.usage.length<=4096&&Array.isArray(r.requests)&&r.requests.length<=4096&&Buffer.byteLength(JSON.stringify(r))<=900000);
 let last=null;for(const x of r.usage){need(exact(x,['quota_day','bucket','used','reserved'])&&day(x.quota_day)&&['search','creative'].includes(x.bucket)&&num(x.used,0,2147483647)&&num(x.reserved,0,2147483647));const k=x.quota_day+':'+x.bucket;need(last===null||k>last);last=k;}
 last=null;for(const x of r.requests){need(exact(x,['request_id','operation','quota_day','policy_version','bucket','state','created_at','updated_at'])&&journalKey(x.request_id)&&label(x.operation)&&day(x.quota_day)&&label(x.policy_version)&&(x.bucket===null||['search','creative'].includes(x.bucket))&&['PENDING','COMPLETED','FAILED','UNKNOWN'].includes(x.state)&&time(x.created_at)&&time(x.updated_at)&&x.updated_at>=x.created_at);need(last===null||x.request_id>last);last=x.request_id;}
}
function validatePull(q,r){
 if(r.state==='RESET_REQUIRED'){need(exact(r,['state','head','minimum_after'])&&seq(r.head)&&seq(r.minimum_after)&&q.after<r.minimum_after&&r.minimum_after<=r.head);return;}
 need(exact(r,['state','head','through','events','next_after','has_more'])&&r.state==='PAGE'&&seq(r.head)&&seq(r.through)&&r.through<=r.head&&r.through===(q.through??r.head)&&seq(q.after)&&r.through>=q.after&&num(q.limit,1,50)&&Array.isArray(r.events)&&r.events.length===Math.min(q.limit,r.through-q.after));
 r.events.forEach((e,i)=>need(exact(e,['seq','kind','entity_id','revision'])&&e.seq===q.after+i+1&&eventKinds.has(e.kind)&&uuid(e.entity_id)&&version(e.revision)&&(!['project.created','project.deleted'].includes(e.kind)||e.revision===1)));
 need(r.next_after===q.after+r.events.length&&r.has_more===(r.next_after<r.through));
}
function validateExportPage(q,r){
 need(exact(r,['asset_id','through_version','items','next_after'])&&r.asset_id===q.asset_id&&r.through_version===q.through_version&&Array.isArray(r.items)&&r.items.length===Math.min(q.limit,q.through_version-q.after_version));
 r.items.forEach((x,i)=>need(exact(x,['version','prompt'])&&x.version===q.after_version+i+1&&prompt(x.prompt)));
 const last=q.after_version+r.items.length;
 need(r.next_after===(last<q.through_version?last:null));
}
const composite=k=>k==='versions'||k==='version_refs';
function itemKey(k,x){
 if(k==='projects'){need(exact(x,['project_id','title'])&&uuid(x.project_id)&&title(x.title));return x.project_id;}
 if(k==='assets'){need(exact(x,['asset_id','project_id','version'])&&uuid(x.asset_id)&&uuid(x.project_id)&&version(x.version));return x.asset_id;}
 if(k==='versions'){need(exact(x,['asset_id','version','prompt_bytes'])&&uuid(x.asset_id)&&version(x.version)&&num(x.prompt_bytes,1,32768));return {id:x.asset_id,version:x.version};}
 if(k==='collections'){need(exact(x,['collection_id','title','revision','case_ids'])&&uuid(x.collection_id)&&title(x.title)&&version(x.revision)&&cases(x.case_ids,50));return x.collection_id;}
 if(k==='project_refs'){need(exact(x,['project_id','revision','case_ids'])&&uuid(x.project_id)&&version(x.revision)&&cases(x.case_ids,50));return x.project_id;}
 need(k==='version_refs'&&exact(x,['asset_id','version','case_ids'])&&uuid(x.asset_id)&&version(x.version)&&cases(x.case_ids,5));return {id:x.asset_id,version:x.version};
}
const greater=(k,a,b)=>b===null||(!composite(k)?a>b:a.id>b.id||a.id===b.id&&a.version>b.version);
// Validate persisted and remote inventory with the same exact shapes and references.
function validateInventory(inventory){
 need(exact(inventory,kinds));let rows=0,bytes=0;
 for(const k of kinds){
  need(Array.isArray(inventory[k]));let last=null;
  for(const x of inventory[k]){
   const key=itemKey(k,x);need(greater(k,key,last));last=key;
   need(++rows<=20000&&(bytes+=Buffer.byteLength(JSON.stringify(x)))<=8388608,'CLOUD_REFRESH_LIMIT');
  }
 }
 const projects=new Set(inventory.projects.map(x=>x.project_id)),assets=new Map(inventory.assets.map(x=>[x.asset_id,x.version])),seen=new Map();
 for(const x of inventory.assets)need(projects.has(x.project_id));
 for(const x of inventory.versions){need(assets.has(x.asset_id)&&x.version===(seen.get(x.asset_id)||0)+1&&x.version<=assets.get(x.asset_id));seen.set(x.asset_id,x.version);}
 for(const [id,v] of assets)need(seen.get(id)===v);
 for(const x of inventory.project_refs)need(projects.has(x.project_id));
 for(const x of inventory.version_refs)need(assets.has(x.asset_id)&&x.version<=assets.get(x.asset_id));
}
// No cache publication, disk writes or prompt download: produce a validated metadata inventory.
export async function refreshCloudInventory(client,{limit=50,maxRows=20000,maxBytes=8388608,maxPages=1000}={}){
 need(typeof client?.call==='function'&&num(limit,1,50)&&num(maxRows,1,20000)&&num(maxBytes,1,8388608)&&num(maxPages,6,1000),'SKILL_ASSET_INPUT_INVALID');
 const inventory=Object.fromEntries(kinds.map(k=>[k,[]]));let watermark=null,kind=kinds[0],after=null,rows=0,bytes=0,pages=0;
 while(kind!==null){need(++pages<=maxPages,'CLOUD_REFRESH_LIMIT');const r=await client.call('refresh.page',{kind,watermark,after,limit});
  if(r.state==='RESTART_REQUIRED'){need(seq(r.head));return {state:'RESTART_REQUIRED',head:r.head};}
  need(exact(r,['state','watermark','kind','items','next'])&&r.state==='PAGE'&&r.kind===kind&&seq(r.watermark)&&(watermark===null||r.watermark===watermark)&&Array.isArray(r.items)&&r.items.length<=limit);
  watermark=r.watermark;let last=after;for(const x of r.items){const key=itemKey(kind,x);need(greater(kind,key,last));last=key;need(++rows<=maxRows&&(bytes+=Buffer.byteLength(JSON.stringify(x)))<=maxBytes,'CLOUD_REFRESH_LIMIT');inventory[kind].push(x);}
  const following=kinds[kinds.indexOf(kind)+1]??null;
  if(r.next?.kind===kind){need(exact(r.next,['kind','after'])&&r.items.length===limit&&same(r.next.after,last));after=last;}
  else{need(following===null?r.next===null:exact(r.next,['kind','after'])&&r.next.kind===following&&r.next.after===null);kind=following;after=null;}
 }
 validateInventory(inventory);
 const fence=await client.call('refresh.finish',{watermark});
 if(fence.state==='RESTART_REQUIRED'){need(seq(fence.head));return {state:'RESTART_REQUIRED',head:fence.head};}
 need(exact(fence,['state','watermark'])&&fence.state==='CURRENT'&&fence.watermark===watermark);
 return {state:'CURRENT',watermark,inventory};
}
const cacheOps=new Set(['cache.refresh','cache.read','cache.clear','cache.cleanup','cache.sync']);
async function executeCache(operation,q,client,store){
 if(operation==='cache.cleanup')return cleanupLocal(q,client,store,'cacheCleanup');
 const refreshing=['cache.refresh','cache.sync'].includes(operation);
 const consent=refreshing?'retain-cloud-inventory-v1':operation==='cache.read'?'read-local-inventory-v1':'clear-local-inventory-v1';
 need(exact(q,refreshing?['scope','consent','limit']:['scope','consent'])&&
  journalScope(q.scope)&&q.consent===consent&&(!refreshing||num(q.limit,1,50)),'SKILL_ASSET_INPUT_INVALID');
 const bound=await client.bindAccount(q.scope);
 if(operation==='cache.clear')return {state:'CLEARED',removed:await store.cacheClear(bound.scope),server_delete_performed:false};
 if(refreshing){
  const ticket=await store.cacheTicket(bound.scope);
  need(uuid(ticket),'JOURNAL_INVALID');
  if(operation==='cache.sync'){
   const previous=await store.cacheRead(bound.scope);
   if(previous!==null){
    need(exact(previous,['state','watermark','inventory'])&&previous.state==='CURRENT'&&seq(previous.watermark),'JOURNAL_INVALID');
    validateInventory(previous.inventory);
    const change=await bound.call('sync.pull',{after:previous.watermark,through:null,limit:1});
    if(change.state==='PAGE'&&change.through===previous.watermark){
     const latest=await store.cacheRead(bound.scope);
     return latest!==null&&same(latest,previous)?{state:'CURRENT',watermark:previous.watermark,cache_saved:false,sync_mode:'UNCHANGED'}:{state:'CACHE_SUPERSEDED',cache_saved:false};
    }
    // Events carry no complete new entity payload. Never apply a guessed patch.
    // A reset or any changed event (including delete) requires a new snapshot.
   }
  }
  const snapshot=await refreshCloudInventory(bound,{limit:q.limit});
  if(snapshot.state!=='CURRENT')return snapshot;
  const saved=await store.cacheWrite(bound.scope,snapshot,ticket);
  need(typeof saved==='boolean','JOURNAL_INVALID');
  return saved?{state:'CURRENT',watermark:snapshot.watermark,cache_saved:true,...(operation==='cache.sync'?{sync_mode:'FULL_REFRESH'}:{})}:{state:'CACHE_SUPERSEDED',cache_saved:false};
 }
 const snapshot=await store.cacheRead(bound.scope);
 if(snapshot===null)return {state:'CACHE_MISSING'};
 need(exact(snapshot,['state','watermark','inventory'])&&snapshot.state==='CURRENT'&&seq(snapshot.watermark),'JOURNAL_INVALID');
 validateInventory(snapshot.inventory);
 // Never serve a stored inventory without a fresh authenticated watermark check.
 const fence=await bound.call('refresh.finish',{watermark:snapshot.watermark});
 if(fence.state==='RESTART_REQUIRED'){
  need(exact(fence,['state','head'])&&seq(fence.head));
  return {state:'REFRESH_REQUIRED',head:fence.head};
 }
 need(exact(fence,['state','watermark'])&&fence.state==='CURRENT'&&fence.watermark===snapshot.watermark);
 // A concurrent local clear or replacement during the remote fence must not
 // release the previous contents. Re-read at the local linearization point.
 const latest=await store.cacheRead(bound.scope);
 if(latest===null||!same(latest,snapshot))return {state:'CACHE_SUPERSEDED'};
 return snapshot;
}
const journalOps=new Set(['journal.stage','journal.send','journal.receipt','journal.read','journal.status','journal.forget','journal.list','journal.usage','journal.cleanup']);
const journalScope=v=>typeof v==='string'&&/^pcs1_[A-Za-z0-9_-]{43}$/.test(v);
const journalKey=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/.test(v);
async function cleanupLocal(q,client,store,method){
 need(exact(q,['scope','consent','older_clients_stopped'])&&journalScope(q.scope)&&q.consent==='remove-aged-local-temporary-files-v1'&&q.older_clients_stopped===true,'SKILL_ASSET_INPUT_INVALID');
 need(typeof store[method]==='function','JOURNAL_UNSAFE');
 const bound=await client.bindAccount(q.scope),r=await store[method](bound.scope);
 need(exact(r,['removed','removed_temp_bytes','skipped'])&&num(r.removed,0,4096)&&num(r.skipped,0,4096)&&num(r.removed_temp_bytes,0,4096*9*1024*1024),'JOURNAL_INVALID');
 return {...r,server_delete_performed:false};
}
async function executeJournal(operation,q,client,store){
 if(operation==='journal.cleanup')return cleanupLocal(q,client,store,'journalCleanup');
 if(operation==='journal.usage'){
  need(exact(q,['scope'])&&journalScope(q.scope),'SKILL_ASSET_INPUT_INVALID');
  need(typeof store.usage==='function','JOURNAL_UNSAFE');
  const bound=await client.bindAccount(q.scope),u=await store.usage(bound.scope);
  const keys=['records','intent_bytes','temporary_bytes','entries','max_records','max_intent_bytes'];
  need(exact(u,keys)&&keys.every(k=>num(u[k],0,Number.MAX_SAFE_INTEGER))&&u.max_records===512&&u.max_intent_bytes===16777216,'JOURNAL_INVALID');
  return u;
 }
 if(operation==='journal.list'){
  const cursor=v=>v===null||typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
  need(exact(q,['scope','after','limit'])&&journalScope(q.scope)&&cursor(q.after)&&num(q.limit,1,100),'SKILL_ASSET_INPUT_INVALID');
  need(typeof store.list==='function','JOURNAL_UNSAFE');
  const bound=await client.bindAccount(q.scope),page=await store.list(bound.scope,{after:q.after,limit:q.limit});
  need(exact(page,['items','next_after'])&&Array.isArray(page.items)&&page.items.length<=q.limit&&cursor(page.next_after)&&
   (page.next_after===null||page.items.length===q.limit&&(q.after===null||page.next_after>q.after)),'JOURNAL_INVALID');
  const seen=new Set(),items=page.items.map(v=>{
   need(['STAGED','CANCELLED','DISPATCH_UNCONFIRMED','RETIRED_LOCAL'].includes(v?.state)&&journalKey(v.request_id)&&uuid(v.asset_id)&&version(v.version)&&!seen.has(v.request_id),'JOURNAL_INVALID');
   need(v.state!=='RETIRED_LOCAL'||typeof v.dispatch_possible==='boolean','JOURNAL_INVALID');seen.add(v.request_id);
   return {state:v.state,request_id:v.request_id,asset_id:v.asset_id,version:v.version,...(v.state==='RETIRED_LOCAL'?{dispatch_possible:v.dispatch_possible}:{})};
  });
  return {items,next_after:page.next_after};
 }
 if(operation==='journal.stage'){
  need(exact(q,['consent','input'])&&q.consent==='retain-save-request-locally-v1'&&inputOk('asset.save',q.input),'SKILL_ASSET_INPUT_INVALID');
  const bound=await client.bindAccount();
  const input=Object.fromEntries(fields['asset.save'].map(k=>[k,q.input[k]]));
  const result=await store.stage(bound.scope,input);
  need(typeof result?.created==='boolean','JOURNAL_INVALID');
  return {state:'RETAINED',created:result.created,scope:bound.scope,request_id:input.request_id};
 }
 const consent=operation==='journal.send'?'submit-retained-save-v1':operation==='journal.read'?'read-retained-save-v1':operation==='journal.forget'?'forget-local-save-v1':null;
 need(exact(q,consent?['scope','request_id','consent']:['scope','request_id'])&&journalScope(q.scope)&&journalKey(q.request_id)&&(!consent||q.consent===consent),'SKILL_ASSET_INPUT_INVALID');
 const bound=await client.bindAccount(q.scope);
 if(operation==='journal.status'||operation==='journal.forget'||operation==='journal.receipt'){
  const state=await (operation==='journal.forget'?store.forget(bound.scope,q.request_id):store.status(bound.scope,q.request_id));
  need(state!==null,'JOURNAL_NOT_FOUND');
  need(['STAGED','CANCELLED','DISPATCH_UNCONFIRMED','RETIRED_LOCAL'].includes(state?.state)&&state.request_id===q.request_id&&uuid(state.asset_id)&&version(state.version),'JOURNAL_INVALID');
  if(operation==='journal.receipt')return bound.call('asset.receipt',{request_id:state.request_id,asset_id:state.asset_id,version:state.version});
  return {state:state.state,request_id:state.request_id,asset_id:state.asset_id,version:state.version,...(state.state==='RETIRED_LOCAL'?{dispatch_possible:state.dispatch_possible,local_body_removed:true,server_delete_performed:false}:{})};
 }
 const input=await store.read(bound.scope,q.request_id);
 need(input!==null,'JOURNAL_NOT_FOUND');
 need(inputOk('asset.save',input)&&input.request_id===q.request_id,'JOURNAL_INVALID');
 if(operation==='journal.read')return {state:'RETAINED',input};
 // Claim an immutable first-dispatch marker before any mutation. A crash before
 // dispatch can leave a claim; an unobserved receipt never permits automatic replay.
 const claimed=await store.claim(bound.scope,q.request_id,input);
 need(claimed===true,'JOURNAL_DISPATCH_UNCONFIRMED');
 try{return await bound.call('asset.save',input);}catch(e){e.request_id=q.request_id;throw e;}
}
// Explicit read-only export, using the same authenticated scope and final
// owner watermark as the inventory. No partial result, auto-write or quota debit.
async function exportCloudAssets(bound,{limit}){
 const snapshot=await refreshCloudInventory(bound,{limit});
 if(snapshot.state!=='CURRENT')return snapshot;
 const MAX_BYTES=8*1024*1024,MAX_VERSIONS=2048,MAX_PAGES=1024;
 const inventory=snapshot.inventory;
 need(inventory.versions.length<=MAX_VERSIONS,'CLOUD_EXPORT_LIMIT');
 let bytes=Buffer.byteLength(JSON.stringify(snapshot)),pages=0;
 const expected=new Map(inventory.versions.map(x=>[x.asset_id+':'+x.version,x.prompt_bytes]));
 const bodies=[];
 for(const a of inventory.assets){
  let after=0;
  while(after<a.version){
   need(++pages<=MAX_PAGES,'CLOUD_EXPORT_LIMIT');
   const q={asset_id:a.asset_id,through_version:a.version,after_version:after,limit:4};
   const r=await bound.call('asset.export',q);
   need(exact(r,['asset_id','through_version','items','next_after'])&&r.asset_id===a.asset_id&&r.through_version===a.version&&Array.isArray(r.items)&&r.items.length===Math.min(4,a.version-after));
   for(const x of r.items){
    need(exact(x,['version','prompt'])&&x.version===after+1&&prompt(x.prompt)&&Buffer.byteLength(x.prompt)===expected.get(a.asset_id+':'+x.version));
    const item={asset_id:a.asset_id,version:x.version,prompt:x.prompt};
    need((bytes+=Buffer.byteLength(JSON.stringify(item))+1)<=MAX_BYTES,'CLOUD_EXPORT_LIMIT');bodies.push(item);after++;
   }
   need(r.next_after===(after<a.version?after:null));
  }
 }
 need(bodies.length===inventory.versions.length);
 const fence=await bound.call('refresh.finish',{watermark:snapshot.watermark});
 if(fence.state==='RESTART_REQUIRED'){need(exact(fence,['state','head'])&&seq(fence.head));return {state:'RESTART_REQUIRED',head:fence.head};}
 need(exact(fence,['state','watermark'])&&fence.state==='CURRENT'&&fence.watermark===snapshot.watermark);
 const result={state:'CURRENT',schema:'promptplaza-cloud-assets-export-v1',watermark:snapshot.watermark,inventory,bodies};
 need(Buffer.byteLength(JSON.stringify(result))<=MAX_BYTES,'CLOUD_EXPORT_LIMIT');
 return result;
}
// Explicit offline structural assembly. No credentials, remote requests or
// file access; user supplies index and previously retained part results.
const ASSEMBLY_INPUT=32*1024*1024,ASSEMBLY_OUTPUT=24*1024*1024;
function assembleExport(q){
 const valid=ok=>need(ok,'CLOUD_EXPORT_ASSEMBLY_INVALID');
 valid(exact(q,['consent','index','parts'])&&q.consent==='assemble-retained-cloud-export-v1'&&Array.isArray(q.parts));
 const i=q.index;
 valid(exact(i,['state','schema','scope','watermark','inventory'])&&i.state==='INDEX'&&i.schema==='promptplaza-cloud-assets-index-v1'&&journalScope(i.scope)&&seq(i.watermark));
 validateInventory(i.inventory);
 const versions=i.inventory.versions;
 need(q.parts.length<=20000,'CLOUD_EXPORT_LIMIT');
 const assets=new Map(i.inventory.assets.map(a=>[a.asset_id,a.version]));
 const expected=new Map(versions.map(v=>[v.asset_id+':'+v.version,v.prompt_bytes]));
 const found=new Map();let bytes=Buffer.byteLength(JSON.stringify(i.inventory));
 for(const p of q.parts){
  valid(exact(p,['state','schema','scope','watermark','after_version','asset_id','through_version','items','next_after'])&&p.state==='PART'&&p.schema==='promptplaza-cloud-assets-part-v1'&&p.scope===i.scope&&p.watermark===i.watermark&&assets.has(p.asset_id)&&p.through_version===assets.get(p.asset_id)&&num(p.after_version,0,p.through_version-1)&&Array.isArray(p.items)&&num(p.items.length,1,4)&&p.after_version+p.items.length<=p.through_version);
  const last=p.after_version+p.items.length;
  valid(p.next_after===(last<p.through_version?last:null));
  for(let j=0;j<p.items.length;j++){
   const v=p.items[j],key=p.asset_id+':'+(p.after_version+j+1);
   valid(exact(v,['version','prompt'])&&v.version===p.after_version+j+1&&prompt(v.prompt)&&expected.has(key)&&!found.has(key)&&Buffer.byteLength(v.prompt)===expected.get(key));
   const body={asset_id:p.asset_id,version:v.version,prompt:v.prompt};
   need((bytes+=Buffer.byteLength(JSON.stringify(body))+1)<=ASSEMBLY_OUTPUT,'CLOUD_EXPORT_LIMIT');found.set(key,body);
  }
 }
 valid(found.size===expected.size);
 const bodies=versions.map(v=>{const b=found.get(v.asset_id+':'+v.version);valid(b!==undefined);return b;});
 const result={state:'ASSEMBLED_LOCAL',schema:'promptplaza-cloud-assets-assembled-v1',scope:i.scope,watermark:i.watermark,inventory:i.inventory,bodies,structural_coverage_verified:true,authenticity_verified:false,current_watermark_verified:false};
 need(Buffer.byteLength(JSON.stringify(result))<=ASSEMBLY_OUTPUT,'CLOUD_EXPORT_LIMIT');
 return result;
}
const accountOps=new Set(['account.scope','account.export-assets','account.changes','account.export-index','account.export-part','account.ledger-export']);
async function checkExportFence(bound,watermark){
 const r=await bound.call('refresh.finish',{watermark});
 if(r.state==='RESTART_REQUIRED'){need(exact(r,['state','head'])&&seq(r.head));return r;}
 need(exact(r,['state','watermark'])&&r.state==='CURRENT'&&r.watermark===watermark);
 return r;
}
async function executeAccount(operation,q,client){
 if(operation==='account.scope'){need(exact(q,[]),'SKILL_ASSET_INPUT_INVALID');return {scope:await client.accountScope()};}
 if(operation==='account.ledger-export'){
  need(exact(q,['scope','consent'])&&journalScope(q.scope)&&q.consent==='export-skill-ledger-metadata-v1','SKILL_ASSET_INPUT_INVALID');
  const bound=await client.bindAccount(q.scope);return bound.call('account.ledger-export',{consent:q.consent});
 }
 if(operation==='account.changes'){
  need(exact(q,['scope','after','through','limit'])&&journalScope(q.scope),'SKILL_ASSET_INPUT_INVALID');
  const input={after:q.after,through:q.through,limit:q.limit};
  need(inputOk('sync.pull',input),'SKILL_ASSET_INPUT_INVALID');
  const bound=await client.bindAccount(q.scope),r=await bound.call('sync.pull',input);
  return {...r,scope:bound.scope};
 }
 if(operation==='account.export-part'){
  need(exact(q,['scope','consent','watermark','asset_id','through_version','after_version','limit'])&&journalScope(q.scope)&&q.consent==='export-cloud-assets-v1'&&seq(q.watermark),'SKILL_ASSET_INPUT_INVALID');
  const input={asset_id:q.asset_id,through_version:q.through_version,after_version:q.after_version,limit:q.limit};
  need(inputOk('asset.export',input),'SKILL_ASSET_INPUT_INVALID');
  const bound=await client.bindAccount(q.scope),before=await checkExportFence(bound,q.watermark);
  if(before.state!=='CURRENT')return before;
  const part=await bound.call('asset.export',input);
  const after=await checkExportFence(bound,q.watermark);
  if(after.state!=='CURRENT')return after;
  // A part is deliberately not a complete export. The caller must assemble
  // the index's exact coverage at one scope/watermark and verify all versions.
  return {state:'PART',schema:'promptplaza-cloud-assets-part-v1',scope:bound.scope,watermark:q.watermark,after_version:q.after_version,...part};
 }
 need(['account.export-index','account.export-assets'].includes(operation)&&exact(q,['scope','consent','limit'])&&journalScope(q.scope)&&q.consent==='export-cloud-assets-v1'&&num(q.limit,1,50),'SKILL_ASSET_INPUT_INVALID');
 const bound=await client.bindAccount(q.scope);
 if(operation==='account.export-assets')return exportCloudAssets(bound,{limit:q.limit});
 const snapshot=await refreshCloudInventory(bound,{limit:q.limit});
 if(snapshot.state!=='CURRENT')return snapshot;
 return {state:'INDEX',schema:'promptplaza-cloud-assets-index-v1',scope:bound.scope,watermark:snapshot.watermark,inventory:snapshot.inventory};
}
export async function executeCloud(args,{env,fetchImpl,input,readInput,journalStore}={}){
 const [operation,...rest]=args;
 need((CLOUD_OPERATIONS.includes(operation)||operation==='inventory'||operation==='recovery-card'||journalOps.has(operation)||cacheOps.has(operation)||accountOps.has(operation)||operation==='account.assemble-export'||operation==='local.recover-lock')&&same(rest,['--input','-']),'INVALID_OPTION');
 const offline=['recovery-card','account.assemble-export','local.recover-lock'].includes(operation);
 const client=offline?null:createCloudClient({env,fetchImpl});const cap=client?await client.capabilities():null;
 if(journalOps.has(operation)){need(journalStore&&['stage','read','claim','status','forget'].every(k=>typeof journalStore[k]==='function'),'JOURNAL_UNSAFE');need(cap.cloud_account_scope_supported&&cap.cloud_receipt_supported,'SKILL_SERVICE_UNAVAILABLE');}
 if(cacheOps.has(operation)){need(journalStore&&['cacheTicket','cacheRead','cacheWrite','cacheClear'].every(k=>typeof journalStore[k]==='function'),'JOURNAL_UNSAFE');need(cap.cloud_account_scope_supported,'SKILL_SERVICE_UNAVAILABLE');}
 if(accountOps.has(operation))need(cap.cloud_account_scope_supported,'SKILL_SERVICE_UNAVAILABLE');
 if(operation==='account.ledger-export')need(cap.cloud_personal_ledger_export_supported===true,'SKILL_SERVICE_UNAVAILABLE');
 const inputLimit=operation==='account.assemble-export'?ASSEMBLY_INPUT:MAX_INPUT;
 const raw=input===undefined?await (operation==='account.assemble-export'?readInput?.(inputLimit):readInput?.()):input;need(typeof raw==='string'||raw instanceof Uint8Array,'SKILL_ASSET_INPUT_INVALID');
 need(Buffer.byteLength(raw)<=inputLimit,'SKILL_INPUT_TOO_LARGE');let q;
 try{const text=typeof raw==='string'?raw:new TextDecoder('utf-8',{fatal:true}).decode(raw);q=JSON.parse(text);need(JSON.stringify(q)===text.trim(),'SKILL_ASSET_INPUT_INVALID');}catch{throw fail('SKILL_ASSET_INPUT_INVALID');}
 if(operation==='local.recover-lock'){
  need(exact(q,['scope','kind','consent','all_clients_stopped'])&&journalScope(q.scope)&&['journal','cache'].includes(q.kind)&&q.consent==='recover-abandoned-local-lock-v1'&&q.all_clients_stopped===true,'SKILL_ASSET_INPUT_INVALID');
  need(typeof journalStore?.recoverLock==='function','JOURNAL_UNSAFE');
  const r=await journalStore.recoverLock(q.scope,q.kind,{all_clients_stopped:true});
  need(exact(r,['state','removed'])&&((r.state==='LOCK_REMOVED'&&r.removed===true)||(r.state==='LOCK_ABSENT'&&r.removed===false)),'JOURNAL_INVALID');
  return {ok:true,schema:SCHEMA,operation,result:{...r,server_delete_performed:false},execution:'NOT_RUN',generation_calls:0};
 }
 if(operation==='account.assemble-export')return {ok:true,schema:SCHEMA,operation,result:assembleExport(q),execution:'NOT_RUN',generation_calls:0};
 if(operation==='recovery-card'){need(inputOk('asset.save',q),'SKILL_ASSET_INPUT_INVALID');return {ok:true,schema:SCHEMA,operation,result:{card:JSON.stringify({schema:'promptplaza-save-recovery-v1',request_id:q.request_id,asset_id:q.asset_id,version:q.expected_version+1})},execution:'NOT_RUN',generation_calls:0};}
 if(operation==='asset.receipt'&&exact(q,['schema','request_id','asset_id','version'])&&q.schema==='promptplaza-save-recovery-v1'){const {schema,...rest}=q;q=rest;}
 if(accountOps.has(operation))return {ok:true,schema:SCHEMA,operation,result:await executeAccount(operation,q,client),execution:'NOT_RUN',generation_calls:0};
 if(cacheOps.has(operation))return {ok:true,schema:SCHEMA,operation,result:await executeCache(operation,q,client,journalStore),execution:'NOT_RUN',generation_calls:0};
 if(journalOps.has(operation))return {ok:true,schema:SCHEMA,operation,result:await executeJournal(operation,q,client,journalStore),execution:'NOT_RUN',generation_calls:0};
 if(operation==='inventory'){need(exact(q,['limit'])&&num(q.limit,1,50),'SKILL_ASSET_INPUT_INVALID');return {ok:true,schema:SCHEMA,operation,result:await refreshCloudInventory(client,q),execution:'NOT_RUN',generation_calls:0};}
 return {ok:true,schema:SCHEMA,operation,result:await client.call(operation,q),execution:'NOT_RUN',generation_calls:0};
}
