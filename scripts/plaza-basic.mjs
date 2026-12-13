#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { constants } from 'node:fs';
import { open, lstat, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSessionStore, createRequestJournal, GUEST_TOKEN, BOOTSTRAP_TOKEN, RECOVERY_TOKEN, ACCESS_TOKEN } from './session-store.mjs';
import {executeCloud} from './cloud-client.mjs';
export { createSessionStore };

const DEFAULT_API = 'https://www.promptplaza.cn';
const OFFICIAL_API_ORIGINS = new Set([DEFAULT_API,'https://promptplaza.cn']);
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const SEARCH_V2 = 'promptplaza-search-v2';
const BASIC_FILTERS = ['kind','category','model','style','aspect','author','duration'];
const V2_FILTERS = ['subject','look','environment','camera','movement','action','narrative','tone','purpose',
  'resolution','ratio','layout','use-case','theme','tag','content','subclass'];
const FILTERS = new Set([...BASIC_FILTERS,...V2_FILTERS,'sort','limit','offset','request-id','cursor']);
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_CREATIVE_BYTES = 256 * 1024;
const CREATIVE_OPERATIONS = Object.freeze([
  'compile','revise','remix','remix-revise','interview-new','interview-next','interview-answer',
  'case-ideas','recipe-catalog','recipe-compile'
]);
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/;
const SERVICE_ERRORS = new Set([
  'SKILL_AUTH_REQUIRED','SKILL_AUTH_UNAVAILABLE','SKILL_ADMISSION_UNAVAILABLE','SKILL_GUEST_BUSY','SKILL_GUEST_ISSUANCE_LIMIT','SKILL_GUEST_UNAVAILABLE','SKILL_GUEST_GENERATION_CONFLICT','SKILL_GUEST_TRANSFER_CONFLICT','SKILL_GUEST_TRANSFER_PENDING',
  'SKILL_QUOTA_EXCEEDED','SKILL_QUOTA_EXHAUSTED','SKILL_BUSY','SKILL_REQUEST_CONFLICT','SKILL_INVALID_INPUT',
  'SKILL_INPUT_INVALID','SKILL_INPUT_TOO_LARGE','SKILL_BODY_TOO_LARGE','SKILL_REQUEST_TOO_LARGE',
  'SKILL_UNSUPPORTED_OPERATION','SKILL_UNKNOWN_OPERATION','SKILL_INVALID_REQUEST_ID',
  'SKILL_WORKER_UNAVAILABLE','SKILL_WORKER_FAILED','SKILL_WORKER_TIMEOUT',
  'SKILL_SERVICE_UNAVAILABLE','SKILL_SERVICE_FAILED','SKILL_OUTPUT_TOO_LARGE',
  'SKILL_EXECUTION_UNAVAILABLE','SKILL_AUTH_TIMEOUT','SKILL_ADMISSION_TIMEOUT',
  'SKILL_READ_TIMEOUT','SKILL_REQUEST_ABORTED','SKILL_DEPENDENCY_UNAVAILABLE',
  'SKILL_RESULT_INVALID','SKILL_INTERNAL_ERROR','SKILL_ROUTE_NOT_FOUND',
  'SKILL_JSON_REQUIRED','SKILL_JSON_INVALID','SKILL_INPUT_REQUIRED',
  'SKILL_INPUT_FIELDS_INVALID','SKILL_INPUT_TOO_COMPLEX','SKILL_SCHEMA_INVALID',
  'SKILL_OPERATION_INVALID','SKILL_REQUEST_ID_INVALID','SKILL_METHOD_NOT_ALLOWED',
  'SKILL_SITE_ASSETS_UNAVAILABLE','SKILL_ASSET_INVALID','SKILL_ASSET_CHANGED','SKILL_ASSET_INTEGRITY',
  'SKILL_ASSET_INPUT_INVALID','SKILL_CASE_UNAVAILABLE','SKILL_RECIPE_NOT_FOUND','SKILL_RECIPE_INPUT_INVALID',
  'SOURCE_PROMPT_MISSING','SOURCE_PROMPT_TOO_LARGE','SPEC_TOO_LARGE',
  'SKILL_REQUEST_PENDING','SKILL_REQUEST_UNKNOWN','SKILL_REQUEST_NOT_FOUND','SKILL_RECEIPT_LIMIT','SKILL_ORIGIN_DENIED',
  'SKILL_SEARCH_UNAVAILABLE','SKILL_SEARCH_CURSOR_INVALID','SKILL_SEARCH_EXPIRED','SKILL_REQUEST_RECOVERED'
]);
const SKILL_ROOT = resolve(fileURLToPath(new URL('..',import.meta.url)));
function failure(code) { const e = new Error(code); e.code = code; return e; }
const object = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
const text = (x,n=300) => typeof x === 'string' ? x.slice(0,n) : null;
const filled = x => typeof x === 'string' && x.trim() ? x : null;
function safeSourceUrl(value) {
  if (!filled(value) || value.length > 1600) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}
function caseLinks(item, id) {
  const empty={canonical_path:null,case_url:null};
  if(typeof id!=='string'||!ID.test(id))return empty;
  const expected='/case/'+encodeURIComponent(id);
  if(item.canonical_path!=null&&item.canonical_path!==''){
    return item.canonical_path===expected?
      {canonical_path:item.canonical_path,case_url:DEFAULT_API+item.canonical_path}:empty;
  }
  for(const value of [item.case_url,item.detail_url]){
    if(typeof value!=='string'||value.length>1600)continue;
    try{
      const u=new URL(value);
      if(['https://www.promptplaza.cn','https://promptplaza.cn'].includes(u.origin)&&
          !u.username&&!u.password&&u.pathname===expected&&!u.search&&!u.hash)
        return {canonical_path:null,case_url:u.href};
    }catch{}
  }
  return empty;
}

export function explainFailure(error) {
  const code=typeof error?.code==='string'&&/^[A-Z0-9_]{3,64}$/.test(error.code)?error.code:'FAILED';
  let message='The request could not be completed.',next='Check the command and try again, or continue with your own prompt text.',retryable=false;
  if(['GUEST_SESSION_PENDING','GUEST_SESSION_EXPIRED','GUEST_SESSION_RETIRED'].includes(code)){
    message='Guest recovery needed.';next='Preserve local state and request IDs; sign in if needed.';
  }else if(['SESSION_REQUIRED','SKILL_AUTH_REQUIRED'].includes(code)){
    message='An authorized Plaza session is required for private account operations.';
    next='Run node /absolute/skill/scripts/plaza-basic.mjs login in your own terminal. Do not paste credentials into chat.';
  }else if(['HUMAN_TERMINAL_REQUIRED','LOGIN_CANCELLED','SESSION_STORE_UNSAFE','INVALID_SESSION'].includes(code)){
    message='Login needs a human terminal and private local session storage.';
    next='Run login yourself in a terminal; do not send credentials to the Agent. Preserve existing files if the session directory is unsafe.';
  }else if(code==='SEARCH_RELEVANCE_UNAVAILABLE'){
    message='This host has not enabled relevance search. No search was submitted.';
    next='Keep the original query and request ID. Do not retry as a different search automatically.';
  }else if(['SEARCH_CURSOR_REQUIRED','SKILL_SEARCH_CURSOR_INVALID','SKILL_SEARCH_EXPIRED'].includes(code)){
    message='This search continuation is invalid or expired.';
    next='Use only the returned next_cursor within one hour, without changing filters. Start a new search if it expired; a new search uses one search allowance.';
  }else if(['SKILL_SERVICE_UNAVAILABLE','SKILL_AUTH_UNAVAILABLE','SKILL_ADMISSION_UNAVAILABLE',
      'SKILL_WORKER_UNAVAILABLE','SKILL_WORKER_FAILED','SKILL_WORKER_TIMEOUT','SKILL_SERVICE_FAILED',
      'SKILL_EXECUTION_UNAVAILABLE','SKILL_DEPENDENCY_UNAVAILABLE','SKILL_RESULT_INVALID',
      'SKILL_INTERNAL_ERROR','SKILL_ROUTE_NOT_FOUND','SKILL_SITE_ASSETS_UNAVAILABLE',
      'SKILL_ASSET_INVALID','SKILL_ASSET_CHANGED','SKILL_ASSET_INTEGRITY'].includes(code)){
    message='The private creative service is unavailable or not configured.';
    next='Keep your input and request ID. Retry manually only after the service is ready; this failure is not a completed draft.';
    retryable=true;
  }else if(['SKILL_AUTH_TIMEOUT','SKILL_ADMISSION_TIMEOUT','SKILL_READ_TIMEOUT','SKILL_REQUEST_ABORTED'].includes(code)){
    message='The private creative request timed out or was interrupted; completion is unconfirmed.';
    next='Keep the same input and request ID. Check the service or account state before a manual retry; do not submit a replacement task automatically.';
    retryable=true;
  }else if(['SKILL_QUOTA_EXCEEDED','SKILL_QUOTA_EXHAUSTED'].includes(code)){
    message='The account allowance for this operation has been reached.';
    next='Run usage to check the separate account allowances and reset time; do not loop requests or change accounts to bypass it.';
  }else if(['SKILL_REQUEST_PENDING','SKILL_REQUEST_UNKNOWN'].includes(code)){
    message='The original request is pending or its outcome is unconfirmed.';
    next='Keep the original input and request ID. Run status REQUEST_ID; do not create a replacement task or release its reservation locally.';
  }else if(code==='SKILL_REQUEST_NOT_FOUND'){
    message='No request receipt was found for this signed-in account.';
    next='Check the original request ID and account. Do not infer another account has no task.';
  }else if(code==='SKILL_REQUEST_RECOVERED'){
    message='The interrupted request was closed by an operator and its reservation was released.';
    next='Run usage and status with the original request ID. That ID remains failed; start a new task only when you explicitly choose to do so.';
  }else if(code==='SKILL_RECEIPT_LIMIT'){
    message='The service request safety limit has been reached.';
    next='Keep existing request IDs for status or replay. This safety limit does not unlock different features for another plan.';
  }else if(code==='SKILL_ORIGIN_DENIED'){
    message='The account request source was not accepted.';
    next='Use the official site or authorized client session; do not bypass its source checks.';
  }else if(code==='SKILL_BUSY'){
    message='The creative service is busy.';
    next='Retry manually later with the same request ID and unchanged input.';retryable=true;
  }else if(code==='SKILL_REQUEST_CONFLICT'){
    message='This request ID is already associated with different input.';
    next='Restore the original input for that ID. Use a new ID only when you intentionally start a different task.';
  }else if(code==='CACHE_BUSY'){
    message='Another local cache operation holds the short filesystem lock.';
    next='Retry manually after it finishes. If a process crashed, stop all clients and inspect local storage before manual recovery; never break a possibly active lock.';
  }else if(code.startsWith('JOURNAL_')||code==='SKILL_CLOUD_BINDING_MISMATCH'){
    message='The retained request or verified account could not be used.';
    next='Preserve the original request ID and journal files. Verify the original account and use cloud journal.receipt; do not automatically resubmit or switch accounts. Linux/WSL private storage is required for journal commands.';
  }else if(['SKILL_CASE_UNAVAILABLE','SKILL_RECIPE_NOT_FOUND'].includes(code)){
    message='This case or recipe is currently unavailable.';
    next='Choose a currently available source or use text you have permission to adapt. Do not restore a delisted source.';
  }else if(['SKILL_ASSET_INPUT_INVALID','SKILL_RECIPE_INPUT_INVALID'].includes(code)){
    message='The case selection or recipe inputs are invalid.';
    next='Use an actual returned case/recipe ID, a route from that recipe and its declared slot names.';
  }else if(code==='SOURCE_PROMPT_MISSING'){
    message='The selected source text is missing or empty.';
    next='Read the authorized complete source or provide your own text; do not reconstruct a missing original.';
  }else if(code==='SOURCE_PROMPT_TOO_LARGE'){
    message='The source text exceeds the 64 KiB UTF-8 limit.';
    next='Keep the complete original. Ask the user to select a shorter authorized input; do not silently truncate it.';
  }else if(code.startsWith('REVIEW_')){
    message='This local review could not verify its input. Nothing was submitted.';
    next=code==='REVIEW_SOURCE_INVALID'?'Use complete authorized get results with their original hashes. Never reconstruct missing text.':
      code==='REVIEW_AUTHOR_MISMATCH'?'Check the selected source links against the requested author. Do not silently mix creators.':
      'Check the review mode, required conditions and JSON on stdin. Reuse the retained page or get results without repeating a search.';
  }else if(code==='REQUEST_ID_REQUIRED'){
    message='A stable request ID is required before a metered search or creative task can be submitted.';
    next='Choose and retain --request-id (16–128 safe characters) before dispatch. Reuse that ID with identical input on recovery and with search cursors; never silently replace it.';
  }else if(code.startsWith('CREATIVE_')||code.startsWith('SKILL_INPUT_')||
      ['SKILL_BODY_TOO_LARGE','SKILL_REQUEST_TOO_LARGE','SKILL_INVALID_INPUT','SKILL_INVALID_REQUEST_ID',
       'SKILL_UNSUPPORTED_OPERATION','SKILL_UNKNOWN_OPERATION','SKILL_OUTPUT_TOO_LARGE',
       'SKILL_JSON_REQUIRED','SKILL_JSON_INVALID','SKILL_SCHEMA_INVALID','SKILL_OPERATION_INVALID',
       'SKILL_REQUEST_ID_INVALID','SKILL_METHOD_NOT_ALLOWED','SPEC_TOO_LARGE'].includes(code)){
    message='The creative request is invalid or exceeds a supported boundary.';
    next='Use one documented operation, bounded JSON on stdin and a stable 16–128 character request ID. Keep account IDs and secrets out of the payload.';
  }else if(['API_HTTP_401','API_HTTP_403'].includes(code)){
    message='The current session cannot access this case.';
    next='Open the official case page or supply text you have permission to use. Do not paste session tokens into chat.';
  }else if(code==='API_HTTP_404'){
    message='This case is unavailable or was not found.';next='Search for another case or use your own prompt text.';
  }else if(code==='API_HTTP_429'){
    message='The service request limit has been reached.';next='Wait and retry manually; do not keep sending requests.';retryable=true;
  }else if(/^API_HTTP_5\d\d$/.test(code)){
    message='The service is temporarily unavailable.';next='Retry manually later, or continue with your own prompt text.';retryable=true;
  }else if(['API_TIMEOUT','API_REQUEST_FAILED','API_READ_FAILED'].includes(code)){
    message=code==='API_TIMEOUT'?'The request timed out.':'The service could not be reached or read.';
    next='For metered tasks retain the original ID and input, check status REQUEST_ID, and recover with the same key. Do not automatically retry or create a new key.';retryable=true;
  }else if(['API_SKILL_CONTRACT_INVALID','API_SEARCH_CONTRACT_INVALID'].includes(code)){
    message='The service returned an incomplete or inconsistent result; success is not confirmed.';
    next=(code==='API_SEARCH_CONTRACT_INVALID'?'Keep your search terms, the original request ID and input.':'Keep the original request ID and input.')+
      ' Check status REQUEST_ID; do not create a new charged task to hide a protocol failure.';
  }else if(code==='FULL_ORIGINAL_PROMPT_UNAVAILABLE'){
    message='No authorized complete original prompt was returned.';
    next='Open the official case page or supply your own text. Do not export an excerpt as an original.';
  }else if(code==='OUTPUT_EXISTS'){
    message='The output file already exists; it was not overwritten.';next='Choose a new absolute file path.';
  }else if(code.startsWith('OUTPUT_')||['ABSOLUTE_OUTPUT_REQUIRED','PROTECTED_OUTPUT'].includes(code)){
    message='The output path cannot be used.';next='Choose an existing private directory and a new absolute file path outside both the current working directory (including its descendants) and the installed Skill directory.';
  }else if(['UNTRUSTED_SESSION_ORIGIN','UNTRUSTED_API_ORIGIN','HTTPS_REQUIRED','INVALID_API_ORIGIN','INVALID_SESSION'].includes(code)){
    message='The API or session configuration was rejected.';next='Use the official HTTPS API and an existing supported authorized session. Keep credentials out of chat.';
  }else if(code==='CASE_ID_RESPONSE_MISMATCH'||code.startsWith('API_')){
    message='The service returned an unusable response.';next='Open the official site or try another case; do not invent missing source text or links.';
  }
  return {ok:false,error:code,message,next_step:next,retryable};
}
function integer(x, fallback, min, max) {
  if (x === undefined) return fallback;
  if (!/^\d+$/.test(String(x)) || +x < min || +x > max || !Number.isSafeInteger(+x)) throw failure('INVALID_INTEGER');
  return +x;
}
export function originOf(value) {
  let u; try { u = new URL(value); } catch { throw failure('INVALID_API_ORIGIN'); }
  if (!['http:','https:'].includes(u.protocol) || u.username || u.password ||
      u.pathname !== '/' || u.search || u.hash) throw failure('INVALID_API_ORIGIN');
  const host = u.hostname.toLowerCase();
  const local = ['localhost','127.0.0.1','[::1]','::1'].includes(host);
  if (u.protocol !== 'https:' && !local) throw failure('HTTPS_REQUIRED');
  return { url:u.origin, host, local };
}
function options(args) {
  const [action,...rest]=args;
  if (!action || action==='help' || action==='--help') return {action:'help',pos:[],opt:{}};
  if (!['search','review','get','download','capabilities','creative','usage','status','login','logout'].includes(action)) throw failure('UNKNOWN_COMMAND');
  const pos=[],opt={};
  const allowed=action==='review'?REVIEW_OPTIONS:action==='search'?FILTERS:action==='download'?new Set(['output']):action==='creative'?new Set(['input','request-id']):action==='login'?new Set(['transfer-guest']):new Set();
  for(let i=0;i<rest.length;i++) {
    if(!rest[i].startsWith('--')) {pos.push(rest[i]);continue;}
    const key=rest[i].slice(2);
    if(!allowed.has(key)||Object.hasOwn(opt,key)) throw failure('INVALID_OPTION');
    const value=rest[++i];if(!value||value.startsWith('--'))throw failure('OPTION_VALUE_REQUIRED');
    opt[key]=value;
  }
  return {action,pos,opt};
}
function apiContext(env, requireSession = false) {
  const origin=originOf(env.PROMPTPLAZA_API_BASE||DEFAULT_API);
  const token=env.PROMPTPLAZA_TOKEN||'',guest=env.PROMPTPLAZA_GUEST_TOKEN||'';
  if(guest&&(typeof guest!=='string'||!(GUEST_TOKEN.test(guest)||ACCESS_TOKEN.test(guest))||token||origin.url!==DEFAULT_API))throw failure('INVALID_SESSION');
  if(typeof token!=='string'||token.length>4096||/\s/.test(token)) throw failure('INVALID_SESSION');
  if(token&&!origin.local&&!OFFICIAL_API_ORIGINS.has(origin.url))throw failure('UNTRUSTED_SESSION_ORIGIN');
  if(!origin.local&&!OFFICIAL_API_ORIGINS.has(origin.url))throw failure('UNTRUSTED_API_ORIGIN');
  if(requireSession&&!token&&!guest)throw failure('SESSION_REQUIRED');
  const headers={Accept:'application/json'};
  if(token)headers.Authorization='Bearer '+token;
  if(guest)headers.Authorization=(ACCESS_TOKEN.test(guest)?'PromptPlazaGuestV2 ':'PromptPlazaGuest ')+guest;
  return {origin,headers};
}
async function readChunk(reader,signal) {
  if(signal.aborted)throw failure('API_TIMEOUT');
  let listener;
  const aborted=new Promise((_,reject)=>{
    listener=()=>reject(failure('API_TIMEOUT'));
    signal.addEventListener('abort',listener,{once:true});
  });
  try{return await Promise.race([reader.read(),aborted]);}
  finally{signal.removeEventListener('abort',listener);}
}
async function requestJson(path, fetchImpl, env, {method='GET',body,requestId,service=false,unauthenticated=false,bootstrapToken,v2Proof}={}) {
  const {origin,headers}=apiContext(env,method==='POST'&&!unauthenticated);
  if(bootstrapToken!==undefined){
    if(path!=='/v1/skill/guest/session/bootstrap'||method!=='POST'||!unauthenticated||origin.url!==DEFAULT_API||headers.Authorization||
       typeof bootstrapToken!=='string'||!BOOTSTRAP_TOKEN.test(bootstrapToken)||body!==undefined||requestId!==undefined)throw failure('INVALID_SESSION');
    headers.Authorization='PromptPlazaBootstrap '+bootstrapToken;
  }
  if(v2Proof!==undefined){
    const routes={'/v1/skill/guest/session/v2/enroll':'PromptPlazaEnroll','/v1/skill/guest/session/v2/exchange':'PromptPlazaRecover','/v1/skill/guest/session/v2/revoke':'PromptPlazaRecovery'};
    const scheme=routes[path],r=v2Proof.recoveryToken;
    if(!scheme||method!=='POST'||!unauthenticated||origin.url!==DEFAULT_API||headers.Authorization||body!==undefined||requestId!==undefined||!RECOVERY_TOKEN.test(r||''))throw failure('INVALID_SESSION');
    let auth;
    if(scheme==='PromptPlazaEnroll'&&GUEST_TOKEN.test(v2Proof.legacyToken||''))auth=scheme+' '+v2Proof.legacyToken+' '+r;
    else if(scheme==='PromptPlazaRecover'&&ACCESS_TOKEN.test(v2Proof.accessToken||''))auth=scheme+' '+r+' '+v2Proof.accessToken;
    else if(scheme==='PromptPlazaRecovery')auth=scheme+' '+r;
    if(!auth)throw failure('INVALID_SESSION');headers.Authorization=auth;
  }
  if(env.PROMPTPLAZA_GUEST_TOKEN&&!path.startsWith('/v1/skill/'))delete headers.Authorization;
  if(method==='POST'){
    headers['Content-Type']='application/json';
    if(requestId)headers['Idempotency-Key']=requestId;
  }
  let response;
  const signal=AbortSignal.timeout(15000);
  try {
    response=await fetchImpl(origin.url+path,{
      method,headers,redirect:'error',signal,...(body===undefined?{}:{body})
    });
  } catch(e) { throw failure(signal.aborted||['AbortError','TimeoutError'].includes(e?.name)?'API_TIMEOUT':'API_REQUEST_FAILED'); }
  if(!response||!Number.isInteger(response.status))throw failure('API_RESPONSE_INVALID');
  if(!response.ok&&!service)throw failure('API_HTTP_'+response.status);
  if(typeof response.body?.getReader!=='function')throw failure('API_RESPONSE_INVALID');
  const reader=response.body.getReader(),chunks=[];
  let bytes=0;
  try{
    while(true){
      const {done,value}=await readChunk(reader,signal);if(done)break;
      bytes+=value.byteLength;
      if(bytes>MAX_JSON_BYTES)throw failure('API_RESPONSE_TOO_LARGE');
      chunks.push(Buffer.from(value));
    }
  }catch(e){
    reader.cancel().catch(()=>{});
    if(['API_RESPONSE_TOO_LARGE','API_TIMEOUT'].includes(e?.code))throw e;
    throw failure(signal.aborted||['AbortError','TimeoutError'].includes(e?.name)?'API_TIMEOUT':'API_READ_FAILED');
  }finally{reader.releaseLock();}
  let parsed;
  try{parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
  catch{
    if(!response.ok)throw failure(service&&response.status===404?'SKILL_SERVICE_UNAVAILABLE':'API_HTTP_'+response.status);
    throw failure('API_JSON_INVALID');
  }
  if(!response.ok){
    const code=parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed.error:null;
    if(service&&SERVICE_ERRORS.has(code))throw failure(code);
    throw failure(service&&response.status===404?'SKILL_SERVICE_UNAVAILABLE':'API_HTTP_'+response.status);
  }
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw failure('API_RESPONSE_INVALID');
  if(parsed.ok===false)throw failure(service&&SERVICE_ERRORS.has(parsed.error)?parsed.error:'API_REPORTED_FAILURE');
  return parsed;
}
const getJson=(path,fetchImpl,env)=>requestJson(path,fetchImpl,env);
async function stdinJson(maxBytes=MAX_CREATIVE_BYTES) {
  const chunks=[];let bytes=0;
  const signal=AbortSignal.timeout(15000);
  const input=process.stdin;
  const reader=input[Symbol.asyncIterator]();
  let listener;
  const aborted=new Promise((_,reject)=>{
    listener=()=>{input.pause();reject(failure('CREATIVE_INPUT_TIMEOUT'));};
    signal.addEventListener('abort',listener,{once:true});
  });
  try{
    while(true){
      const {done,value}=await Promise.race([reader.next(),aborted]);
      if(done)break;
      bytes+=Buffer.byteLength(value);
      if(bytes>maxBytes){input.pause();throw failure('CREATIVE_INPUT_TOO_LARGE');}
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }finally{
    signal.removeEventListener('abort',listener);
    input.destroy();
  }
}
async function creativeInput(input) {
  const raw=input===undefined?await stdinJson():input;
  if(typeof raw!=='string'&&!Buffer.isBuffer(raw)&&!(raw instanceof Uint8Array))throw failure('CREATIVE_INPUT_INVALID');
  if(Buffer.byteLength(raw)>MAX_CREATIVE_BYTES)throw failure('CREATIVE_INPUT_TOO_LARGE');
  let value;
  try{value=JSON.parse(typeof raw==='string'?raw:new TextDecoder('utf-8',{fatal:true}).decode(raw));}
  catch{throw failure('CREATIVE_INPUT_INVALID');}
  if(!value||typeof value!=='object'||Array.isArray(value))throw failure('CREATIVE_INPUT_INVALID');
  return value;
}
function projectCapabilities(body) {
  if(body.ok!==true||body.schema!=='promptplaza-skill-capabilities-v1'||
      !Array.isArray(body.operations)||body.operations.length>64||
      new Set(body.operations).size!==body.operations.length||
      body.operations.some(x=>typeof x!=='string'||!/^[a-z][a-z0-9-]{0,63}$/.test(x))||
      body.same_features_for_all_plans!==true||body.execution!=='NOT_RUN'||
      body.requires_session_for_creative!==true||typeof body.admission_configured!=='boolean'||
      (body.guest_session_supported!==undefined&&typeof body.guest_session_supported!=='boolean')||
      (body.guest_bootstrap_supported!==undefined&&typeof body.guest_bootstrap_supported!=='boolean')||
      (body.guest_recovery_v2_supported!==undefined&&typeof body.guest_recovery_v2_supported!=='boolean')||
      (body.guest_transfer_supported!==undefined&&typeof body.guest_transfer_supported!=='boolean')||
      !Array.isArray(body.packs)||body.packs.length<1||body.packs.length>32||
      new Set(body.packs.map(x=>x?.id)).size!==body.packs.length||
      body.packs.some(x=>!x||typeof x!=='object'||Array.isArray(x)||
        typeof x.id!=='string'||!/^[-a-z0-9]{1,64}$/.test(x.id)||
        typeof x.title!=='string'||!x.title.trim()||x.title.length>160||!['image','video'].includes(x.medium)))
    throw failure('API_SKILL_CONTRACT_INVALID');
  return {ok:true,schema:body.schema,operations:body.operations.filter(x=>CREATIVE_OPERATIONS.includes(x)),
    unavailable_operations:CREATIVE_OPERATIONS.filter(x=>!body.operations.includes(x)),same_features_for_all_plans:true,
    packs:body.packs.map(({id,title,medium})=>({id,title,medium})),requires_session_for_creative:true,
    ...(body.search_contract===SEARCH_V2?{search_contract:SEARCH_V2}:{}),
    admission_configured:body.admission_configured,guest_session_supported:body.guest_session_supported===true,guest_bootstrap_supported:body.guest_bootstrap_supported===true,guest_recovery_v2_supported:body.guest_recovery_v2_supported===true,guest_transfer_supported:body.guest_transfer_supported===true,cloud_assets_supported:body.cloud_assets_supported===true&&body.cloud_schema==='promptplaza-cloud-v1',
    site_assets_configured:body.site_assets_configured===true,execution:'NOT_RUN',generation_calls:0};
}
function projectUsage(body) {
  const validCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 100000;
  if(body.ok!==true||body.schema!=='promptplaza-skill-usage-v1'||body.execution!=='NOT_RUN'||
      !['free','member'].includes(body.tier)||body.timezone!=='Asia/Shanghai'||
      typeof body.policy_version!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(body.policy_version)||
      typeof body.quota_day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(body.quota_day)||
      typeof body.resets_at!=='string'||body.resets_at.length>40||!Number.isFinite(Date.parse(body.resets_at))||
      !['search','creative'].every(key=>{
        const v=body.buckets?.[key];return v&&['limit','used','reserved','remaining'].every(k=>validCount(v[k]))&&
          v.remaining===Math.max(0,v.limit-v.used-v.reserved);
      }))throw failure('API_SKILL_CONTRACT_INVALID');
  return {ok:true,schema:body.schema,tier:body.tier,policy_version:body.policy_version,quota_day:body.quota_day,
    timezone:body.timezone,resets_at:body.resets_at,buckets:Object.fromEntries(['search','creative'].map(key=>{
      const {limit,used,reserved,remaining}=body.buckets[key];return [key,{limit,used,reserved,remaining}];
    })),execution:'NOT_RUN',generation_calls:0};
}
function projectRequestStatus(body, requestId) {
  if(body.ok!==true||body.schema!=='promptplaza-skill-request-status-v1'||body.execution!=='NOT_RUN'||
      body.request_id!==requestId||!['PENDING','COMPLETED','FAILED','UNKNOWN'].includes(body.state)||
      typeof body.operation!=='string'||!/^[a-z][a-z0-9-]{0,63}$/.test(body.operation)||
      !(body.bucket===null||['search','creative'].includes(body.bucket))||
      typeof body.quota_day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(body.quota_day)||
      typeof body.policy_version!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(body.policy_version)||
      !['created_at','updated_at'].every(key=>typeof body[key]==='string'&&body[key].length<=40&&Number.isFinite(Date.parse(body[key]))))
    throw failure('API_SKILL_CONTRACT_INVALID');
  if((body.resolution!==undefined||body.failure_code!==undefined)&&
      !(body.state==='FAILED'&&body.resolution==='RESERVATION_RELEASED'&&body.failure_code==='SKILL_REQUEST_RECOVERED'))
    throw failure('API_SKILL_CONTRACT_INVALID');
  const {schema,request_id,operation,state,bucket,quota_day,policy_version,created_at,updated_at}=body;
  return {ok:true,schema,request_id,operation,state,bucket,quota_day,policy_version,created_at,updated_at,
    ...(body.resolution ? {resolution:body.resolution,failure_code:body.failure_code} : {}),execution:'NOT_RUN',generation_calls:0};
}
const plainRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const completeText=(value,max=262144)=>typeof value==='string'&&!!value.trim()&&Buffer.byteLength(value,'utf8')<=max;
const boundedText=(value,max)=>typeof value==='string'&&!!value.trim()&&Array.from(value).length<=max;
// Creative Pack spec fields use the existing compiler's UTF-16 code-unit cap.
// Source spans, identifiers and unrelated output limits retain their own units.
const boundedSpecText=value=>typeof value==='string'&&!!value.trim()&&value.length<=8000;
const uniqueIds=(rows,max=64)=>Array.isArray(rows)&&rows.length<=max&&
  rows.every(row=>plainRecord(row)&&ID.test(row.id||''))&&new Set(rows.map(row=>row.id)).size===rows.length;
const textHash=value=>createHash('sha256').update(value,'utf8').digest('hex');
function protocolDigest(value,pythonNumbers=false){
  let nodes=0;
  const compare=(a,b)=>{
    const x=Array.from(a,c=>c.codePointAt(0)),y=Array.from(b,c=>c.codePointAt(0));
    for(let i=0;i<Math.min(x.length,y.length);i++)if(x[i]!==y[i])return x[i]-y[i];return x.length-y.length;
  };
  const encode=(item,depth=0)=>{
    if(depth>64||++nodes>20000)throw failure('API_SKILL_CONTRACT_INVALID');
    if(Array.isArray(item))return '['+item.map(x=>encode(x,depth+1)).join(',')+']';
    if(plainRecord(item))return '{'+Object.keys(item).sort(compare).map(k=>JSON.stringify(k)+':'+encode(item[k],depth+1)).join(',')+'}';
    if(typeof item==='number'&&Number.isFinite(item)){
      // Spec numbers arrive from JSON.stringify(input). For tiny fractional
      // timestamps Python uses scientific notation with a two-digit exponent.
      if(pythonNumbers&&!Number.isInteger(item)&&Math.abs(item)<0.0001)
        return item.toExponential().replace(/e([+-])(\d+)$/,(_,sign,digits)=>'e'+sign+digits.padStart(2,'0'));
      return JSON.stringify(item);
    }
    if(item===null||['string','boolean'].includes(typeof item))return JSON.stringify(item);
    throw failure('API_SKILL_CONTRACT_INVALID');
  };
  return textHash(encode(value));
}
function validPackage(value,spec){
  const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
  const shape=(x,keys)=>obj(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
  const same=(a,b)=>protocolDigest(a)===protocolDigest(b);
  const text=x=>typeof x==='string'&&!!x.trim()&&Buffer.byteLength(x,'utf8')<=262144;
  const digest=x=>createHash('sha256').update(x,'utf8').digest('hex');
  const ids=(x,max)=>Array.isArray(x)&&x.length<=max&&x.every(r=>obj(r)&&typeof r.id==='string'&&!!r.id)&&new Set(x.map(r=>r.id)).size===x.length;
  const aspect=x=>{
    if(typeof x!=='string'||!/^\d{1,4}:\d{1,4}$/.test(x))return null;
    const [w,h]=x.split(':').map(Number);if(!w||!h)return null;
    let a=w,b=h;while(b)[a,b]=[b,a%b];return w/a+':'+h/a;
  };
  if(!obj(spec)||spec.schema!=='plaza-creative-pack-1'||!['free','faithful','selective'].includes(spec.mode)||
    !ids(spec.deliverables,12)||!spec.deliverables.length||!ids(spec.references,8)||
    !shape(value,['schema','state','mode','pack','source','sharing','references','artifacts','checks','handoff'])||
    value.schema!=='plaza-prompt-package-1'||value.state!=='COMPILED_NOT_RUN'||value.pack!==spec.pack||value.mode!==spec.mode||
    !same(value.checks,{structure:'PASS',semantics:'UNREVIEWED',visual:'NOT_RUN',model_capabilities:'NOT_CHECKED'})||
    !same(value.handoff,[
      'Attach the declared references through a verified host/provider schema; this compiler never uploads them.',
      'Review natural-language conflicts and exact text before any authorized run.',
      'Do not treat structural checks, source labels or hashes as proof of rights, visual quality or model execution.'
    ]))return false;
  const source=spec.source;
  if(source!==undefined){
    if(!shape(source,['id','origin','access','prompt'])||!['user','internal','public'].includes(source.origin)||
      source.access!=='authorized'||!text(source.prompt)||!same(value.source,{id:source.id,origin:source.origin,prompt_sha256:digest(source.prompt),evidence:'CALLER_SUPPLIED_NOT_AUTHENTICATED'}))return false;
  }else if(value.source!==null||spec.mode==='faithful')return false;
  if(value.sharing!==(source?.origin==='internal'?'PRIVATE_SOURCE_DERIVED':'NOT_LICENSE_VERIFIED'))return false;
  if(!spec.references.every(r=>shape(r,['id','role','locator','use','avoid'])&&text(r.role)&&text(r.locator)&&text(r.use)&&Array.isArray(r.avoid)&&r.avoid.every(text)))return false;
  const refs=spec.references.map((r,i)=>({...r,slot:i+1,inspection:'NOT_INSPECTED',transport:'NOT_UPLOADED'}));
  if(!same(value.references,refs)||!ids(value.artifacts,12)||value.artifacts.length!==spec.deliverables.length)return false;
  const video=['reference-video','short-film'].includes(spec.pack),image=['photo-reimagine','product-series','poster-infographic','character-series'].includes(spec.pack);
  if(!video&&!image)return false;
  const shots=video?spec.shots:[];
  if(video){
    if(!ids(shots,24)||!shots.length||!Number.isFinite(spec.duration_seconds)||spec.duration_seconds<=0||spec.duration_seconds>300)return false;
    let end=0;
    for(const shot of shots){
      if(!Number.isFinite(shot.start)||!Number.isFinite(shot.end)||shot.start<0||shot.end<=shot.start||
        Math.abs(shot.start-end)>1e-6||!Array.isArray(shot.references)||shot.references.length>8||
        !shot.references.every(id=>refs.some(r=>r.id===id)))return false;
      end=shot.end;
    }
    if(Math.abs(end-spec.duration_seconds)>1e-6)return false;
  }else if(Object.hasOwn(spec,'shots')||Object.hasOwn(spec,'duration_seconds'))return false;
  const bound=p=>text(p.prompt)&&text(p.model_prompt)&&p.prompt_sha256===digest(p.prompt)&&p.model_prompt_sha256===digest(p.model_prompt);
  for(const [i,d] of spec.deliverables.entries()){
    const a=value.artifacts[i],ratio=aspect(d.aspect);
    if(!ratio||!shape(a,['id','aspect','prompt','prompt_sha256','model_prompt','model_prompt_sha256','model_prompt_status',...(video?['shots']:[])])||
      a.id!==d.id||a.aspect!==ratio||a.model_prompt_status!=='DRAFT_REQUIRES_REAL_MEDIA_REVIEW'||!bound(a))return false;
    if(video){
      if(!ids(a.shots,24)||a.shots.length!==shots.length)return false;
      for(const [j,b] of shots.entries()){
        const c=a.shots[j],referenceIds=refs.filter(r=>b.references.includes(r.id)).map(r=>r.id);
        if(!shape(c,['id','planned_start','planned_end','reference_ids','prompt','prompt_sha256','model_prompt','model_prompt_sha256'])||
          c.id!==b.id||c.planned_start!==b.start||c.planned_end!==b.end||!same(c.reference_ids,referenceIds)||!bound(c))return false;
      }
    }
  }
  return true;
}

function validInterviewTransition(operation,value,input){
  const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
  const shape=(x,keys,required=keys)=>obj(x)&&Object.keys(x).every(k=>keys.includes(k))&&required.every(k=>Object.hasOwn(x,k));
  const clone=x=>JSON.parse(JSON.stringify(x));
  const trim=x=>x.replace(/^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu,'');
  const text=(x,n=2000)=>typeof x==='string'&&Array.from(trim(x)).length>0&&Array.from(trim(x)).length<=n;
  const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(x);
  const evidence='CALLER_REPORTED_NOT_AUDITED';
  const recommendations={goal:'先完成一个可直接使用的作品方案',subject:'以你已提供的商品或主题为主体',
    source_case:'从刚才的检索结果中选一个 Case ID',keep:'先保留你明确点名的核心构图或主体特征',
    change:'先改背景，必要时联动光线与接触阴影',motion:'一个清晰的动作：起点 → 变化 → 终点',
    camera:'先用稳定机位，让主体动作清楚可读'};
  const taskText=['goal','subject','keep','change','motion','camera','style','aspect','duration'];
  const taskFlags=['reference_available','camera_critical','faithful_source_required','direct_output','case_required'];
  const taskKeys=['operation',...taskText,...taskFlags];
  const kinds={image:['t2i','edit','multi-ref','text-heavy'],video:['t2v','i2v','reference-video','extend','v2v']};
  const blankCase=(caseId=null)=>({id:caseId,status:'unread',declared_original_available:false,media_observed:false,evidence});
  const same=(a,b)=>protocolDigest(a)===protocolDigest(b);
  const ids=x=>Array.isArray(x)&&x.length<=8&&x.every(id)&&new Set(x).size===x.length;
  function briefOK(b){
    if(!shape(b,['schema','track','mode','task','search','case','history','revision'])||b.schema!=='plaza-creative-brief-v1'||
      !Object.hasOwn(kinds,b.track)||!['direct-search','guided-create','deep-remix'].includes(b.mode)||
      !shape(b.task,taskKeys,['operation'])||!kinds[b.track].includes(b.task.operation)||
      !Object.entries(b.task).every(([k,x])=>k==='operation'||(taskText.includes(k)?text(x):typeof x==='boolean'))||
      (Object.hasOwn(b.task,'aspect')&&!/^\d{1,4}:\d{1,4}$/.test(b.task.aspect))||
      (Object.hasOwn(b.task,'duration')&&(!/^[1-9]\d{0,2}$/.test(b.task.duration)||Number(b.task.duration)>300))||
      (b.track==='image'&&b.task.camera_critical)||
      !shape(b.search,['status','case_ids','evidence'])||!['not-run','retrieved','unavailable','skipped'].includes(b.search.status)||
      !ids(b.search.case_ids)||(b.search.status!=='retrieved'&&b.search.case_ids.length)||b.search.evidence!==evidence||
      !shape(b.case,['id','status','declared_original_available','media_observed','evidence'])||
      !(b.case.id===null||id(b.case.id))||!['unread','read','restricted'].includes(b.case.status)||
      typeof b.case.declared_original_available!=='boolean'||typeof b.case.media_observed!=='boolean'||
      (b.case.status!=='read'&&b.case.declared_original_available)||(b.case.id===null&&b.case.status!=='unread')||b.case.evidence!==evidence||
      !Array.isArray(b.history)||b.history.length>3||!Number.isInteger(b.revision)||b.revision<b.history.length||b.revision>100)return false;
    let prev=0;const seen=new Set();
    for(const r of b.history){
      if(!shape(r,['question_id','answer','revision'])||!Object.hasOwn(recommendations,r.question_id)||seen.has(r.question_id)||
        !text(r.answer)||!Number.isInteger(r.revision)||r.revision<=prev||r.revision>b.revision)return false;
      seen.add(r.question_id);prev=r.revision;
    }
    return Buffer.byteLength(JSON.stringify(b))<=16384;
  }
  function expectedAction(b){
    const {task:t,search:s,case:c,mode,track}=b,seen=new Set(b.history.map(x=>x.question_id));
    const ask=q=>seen.has(q)?{state:'BLOCKED_INCONSISTENT_BRIEF',missing:q}:
      seen.size>=3?{state:'BLOCKED_QUESTION_BUDGET',missing:q}:{state:'ASK_ONE',question_id:q,
        recommended_answer:q==='source_case'&&s.case_ids.length?s.case_ids[0]:recommendations[q]};
    const query=Array.from([t.goal||'',t.subject||''].filter(x=>trim(x)).map(trim).join(' ')).slice(0,200).join('');
    const search=()=>query?{state:'SEARCH',query,kind:track,limit:8,text_only:true,source:'existing-authorized-plaza-reader'}:{state:'BLOCKED_SEARCH_QUERY_MISSING'};
    const read=()=>({state:'READ_CASE',case_id:c.id,text_only:true,source:'existing-authorized-plaza-reader'});
    const blocked=()=>({state:'BLOCKED_ORIGINAL_REQUIRED',case_id:c.id});
    const ready=(state,extra={})=>({state,...extra,case_candidates:s.case_ids,source_prompt_authenticated:false,
      source_rights_authenticated:false,requires_actual_media_review:true});
    const missing=c.status==='restricted'||!c.declared_original_available;
    if(mode==='direct-search')return s.status==='not-run'?search():{state:'RETURN_SEARCH_RESULTS',case_ids:s.case_ids,
      source_evidence:evidence,prompt_authenticity_verified:false};
    if(mode==='deep-remix'){
      if(c.id===null)return s.status==='not-run'&&(t.goal||t.subject)?search():ask('source_case');
      if(c.status==='unread')return read();
      if(t.faithful_source_required&&!c.declared_original_available)return blocked();
    }else{
      if(s.status==='not-run'&&(t.goal||t.subject))return search();
      if(t.case_required){
        if(c.id===null&&s.status==='retrieved'&&s.case_ids.length)return {state:'SELECT_CASE',case_ids:s.case_ids,
          recommended_case_id:s.case_ids[0],source_evidence:evidence};
        if(c.id!==null&&c.status==='unread')return read();
        if(t.faithful_source_required&&(c.id===null||!c.declared_original_available))return blocked();
      }
    }
    if(t.direct_output){
      if(mode==='deep-remix')return ready(missing?'READY_ORIGINAL_DRAFT_ONLY':'READY_WITH_ASSUMPTIONS',
        {source_case_id:c.id,original_prompt_available:!missing});
      if(!(t.goal||t.subject))return {state:'BLOCKED_ESSENTIAL_INPUT'};
      if(t.case_required&&(c.id===null||missing))return ready('READY_ORIGINAL_DRAFT_ONLY',{source_case_id:c.id,original_prompt_available:false});
      return ready('READY_WITH_ASSUMPTIONS',{source_case_id:c.id});
    }
    if(mode!=='deep-remix'){for(const q of ['goal','subject'])if(!t[q])return ask(q);}
    if(mode==='deep-remix'){
      if(!(t.goal||t.subject))return ask('goal');
      for(const q of ['keep','change'])if(!t[q])return ask(q);
      return ready(missing?'READY_ORIGINAL_DRAFT_ONLY':'READY_TO_AUTHOR',{source_case_id:c.id,original_prompt_available:!missing});
    }
    if(track==='image'&&['edit','multi-ref'].includes(t.operation)){for(const q of ['keep','change'])if(!t[q])return ask(q);}
    if(track==='video'){
      if(!t.motion)return ask('motion');
      if(t.camera_critical&&!t.camera)return ask('camera');
      if(['i2v','reference-video','extend','v2v'].includes(t.operation)&&!t.reference_available)return ready('READY_WITH_MISSING_MEDIA');
    }
    if(t.case_required&&(c.id===null||missing))return ready('READY_ORIGINAL_DRAFT_ONLY',{source_case_id:c.id,original_prompt_available:false});
    return ready('READY_TO_AUTHOR',{source_case_id:t.case_required?c.id:null});
  }
  function nextOK(n,b){
    if(!obj(n)||typeof n.state!=='string')return false;
    const decision=expectedAction(b),expected={schema:'plaza-interview-next-v1',revision:b.revision,expected_digest:protocolDigest(b),
      questions_asked:b.history.length,question_budget:3,track:b.track,mode:b.mode,generation_calls:0,media_fetches:0,...decision};
    const extras=n.state==='ASK_ONE'?['question']:n.state.startsWith('READY_')?['note']:[];
    return shape(n,[...Object.keys(expected),...extras],Object.keys(expected))&&
      Object.entries(expected).every(([k,x])=>same(n[k],x))&&
      (n.state!=='ASK_ONE'||text(n.question))&&(!Object.hasOwn(n,'note')||text(n.note));
  }
  if(operation==='interview-next')return shape(input,['brief'])&&briefOK(input.brief)&&nextOK(value,input.brief);
  if(!shape(value,['brief','next']))return false;
  let expected;
  if(operation==='interview-new'){
    if(!shape(input,['track','mode','task','case_id','search_skipped'],['track','mode'])||!Object.hasOwn(kinds,input.track)||
      (Object.hasOwn(input,'task')&&!obj(input.task))||
      (Object.hasOwn(input,'search_skipped')&&typeof input.search_skipped!=='boolean'))return false;
    const task=clone(input.task||{});if(!Object.hasOwn(task,'operation'))task.operation=input.track==='image'?'t2i':'t2v';
    expected={schema:'plaza-creative-brief-v1',track:input.track,mode:input.mode,task,
      search:{status:input.search_skipped?'skipped':'not-run',case_ids:[],evidence},
      case:blankCase(input.case_id??null),history:[],revision:0};
  }else if(operation==='interview-answer'){
    if(!shape(input,['brief','event'])||!briefOK(input.brief))return false;
    const b=input.brief,e=input.event,prior=expectedAction(b);
    if(!shape(e,['schema','type','expected_digest','question_id','answer','status','items','case_id','prompt_status',
      'copyable','original_present','media_observed','updates'],['schema','type','expected_digest'])||
      e.schema!=='plaza-creative-interview-event-v1'||e.expected_digest!==protocolDigest(b))return false;
    expected=clone(b);expected.revision++;
    switch(e.type){
      case 'answer':{
        if(prior.state!=='ASK_ONE'||e.question_id!==prior.question_id||!text(e.answer))return false;
        let answer=e.answer;const q=prior.question_id;
        if(['按推荐','use recommended'].includes(trim(answer))){
          if(q==='source_case'&&!b.search.case_ids.length)return false;
          answer=prior.recommended_answer;
        }
        if(q==='source_case'){
          answer=trim(answer);if(!id(answer)||(b.search.case_ids.length&&!b.search.case_ids.includes(answer)))return false;
          expected.case=blankCase(answer);
        }else expected.task[q]=trim(answer);
        expected.history.push({question_id:q,answer,revision:expected.revision});break;
      }
      case 'search-result':{
        const rows=Object.hasOwn(e,'items')?e.items:[];
        if(prior.state!=='SEARCH'||!['retrieved','unavailable','skipped'].includes(e.status)||!Array.isArray(rows)||rows.length>8||
          (e.status!=='retrieved'&&rows.length))return false;
        const found=rows.map(r=>obj(r)?r.case_id||r.id:null);if(!ids(found))return false;
        expected.search.status=e.status;expected.search.case_ids=found;break;
      }
      case 'select-case':
        if(prior.state!=='SELECT_CASE'||!prior.case_ids.includes(e.case_id))return false;
        expected.case=blankCase(e.case_id);break;
      case 'case-result':{
        const media=Object.hasOwn(e,'media_observed')?e.media_observed:false;
        if(prior.state!=='READ_CASE'||e.case_id!==b.case.id||!['read','restricted'].includes(e.status)||
          !['full','excerpt','missing','paywalled','unknown'].includes(e.prompt_status)||
          ![e.copyable,e.original_present,media].every(x=>typeof x==='boolean')||
          (e.original_present&&!(e.status==='read'&&e.prompt_status==='full'&&e.copyable)))return false;
        expected.case.status=e.status;expected.case.declared_original_available=e.status==='read'&&e.prompt_status==='full'&&e.copyable&&e.original_present;
        expected.case.media_observed=media;break;
      }
      case 'user-update':
        if(!obj(e.updates)||Object.keys(e.updates).length<1||Object.keys(e.updates).length>6||
          Object.keys(e.updates).some(k=>k==='operation'||!taskKeys.includes(k)))return false;
        for(const [k,x] of Object.entries(e.updates))expected.task[k]=x;break;
      default:return false;
    }
  }else return false;
  return briefOK(expected)&&briefOK(value.brief)&&same(expected,value.brief)&&nextOK(value.next,expected);
}

function validRevision(operation,result,input){
  const only=(value,keys)=>plainRecord(value)&&Object.keys(value).every(k=>keys.includes(k));
  const same=(a,b)=>protocolDigest(a)===protocolDigest(b);
  const copy=value=>JSON.parse(JSON.stringify(value));
  const overlap=(a,b)=>a===b||a.startsWith(b+'.')||b.startsWith(a+'.');
  if(operation==='revise'){
    if(!only(input,['spec','change'])||!only(input.change,['shot_id','changes'])||
      !only(input.change.changes,['action','camera','audio'])||!Object.keys(input.change.changes).length||
      !Object.values(input.change.changes).every(v=>boundedSpecText(v))||!plainRecord(input.spec)||
      !uniqueIds(input.spec.shots,24))return false;
    const expected=copy(input.spec),shot=expected.shots.find(s=>s.id===input.change.shot_id);
    if(!shot)return false;
    Object.assign(shot,input.change.changes);
    return same(result.spec,expected)&&same(result.changed_shots,[shot.id]);
  }
  const base=input.plan,patch=input.change;
  if(!only(input,['plan','change'])||!plainRecord(base)||base.schema!=='plaza-remix-plan-1'||
    !['DRAFT_NOT_RUN','REVISED_NOT_RUN'].includes(base.state)||!plainRecord(base.spec)||
    !only(patch,['expected_spec_sha256','replace','adapt','deliverables','shots'])||
    patch.expected_spec_sha256!==base.spec_sha256||base.spec_sha256!==protocolDigest(base.spec,true)||
    !Array.isArray(base.revisions)||!Array.isArray(base.source_trace)||!plainRecord(base.checks))return false;
  const expected=copy(base),changed=[],touched=[];
  for(const group of ['replace','adapt']){
    const updates=Object.hasOwn(patch,group)?patch[group]:{};
    if(!plainRecord(updates)||!plainRecord(expected.spec[group]))return false;
    for(const [key,value] of Object.entries(updates)){
      if(!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(key)||
        key.split('.').some(k=>['__proto__','prototype','constructor'].includes(k))||
        !Object.hasOwn(expected.spec[group],key)||!boundedSpecText(value)||
        !plainRecord(expected.spec.preserve)||Object.keys(expected.spec.preserve).some(k=>overlap(k,key)))return false;
      touched.push(key);
      if(expected.spec[group][key]!==value)changed.push(group+'.'+key);
      expected.spec[group][key]=value;
    }
  }
  if(!Array.isArray(expected.spec.dependencies)||expected.spec.dependencies.some(d=>
    !plainRecord(d)||typeof d.when!=='string'||!Array.isArray(d.requires)||
    d.requires.some(k=>typeof k!=='string')||
    touched.some(k=>overlap(d.when,k))&&d.requires.some(k=>!touched.some(x=>overlap(k,x)))))return false;
  for(const [group,keys] of [['deliverables',['direction','text']],['shots',['action','camera','audio']]]){
    const updates=Object.hasOwn(patch,group)?patch[group]:[];
    if(!Array.isArray(updates)||updates.length>24||new Set(updates.map(x=>x?.id)).size!==updates.length)return false;
    if(updates.length&&!uniqueIds(expected.spec[group],24))return false;
    for(const update of updates){
      if(!only(update,['id',...keys])||Object.keys(update).length<2)return false;
      const target=expected.spec[group].find(x=>x.id===update.id);
      if(!target)return false;
      for(const [key,value] of Object.entries(update)){
        if(key==='id')continue;
        if(key!=='text'&&!boundedSpecText(value))return false;
        if(key==='text'&&(!only(value,['mode','value'])||!['none','preserve','exact'].includes(value.mode)||
          (value.mode==='exact'?!boundedSpecText(value.value):Object.hasOwn(value,'value'))))return false;
        if(!same(target[key],value))changed.push(group+'.'+update.id+'.'+key);
        target[key]=copy(value);
      }
    }
  }
  if(!changed.length)return false;
  expected.spec_sha256=protocolDigest(expected.spec,true);
  for(const row of expected.source_trace){
    if(!plainRecord(row)||typeof row.field!=='string')return false;
    if(touched.some(k=>overlap(row.field,k)))row.revision_status='USER_EDITED_AFTER_SOURCE_SELECTION';
  }
  expected.revisions.push({before:base.spec_sha256,after:expected.spec_sha256,changed});
  expected.state='REVISED_NOT_RUN';
  expected.checks.original_compiler='NOT_RUN';expected.checks.generation='NOT_RUN';
  return same(result.plan,expected);
}
// Public protocol verification only; does not author a prompt or include the private compiler.
function validInitialRemix(value,input) {
  const ok=condition=>{if(!condition)throw failure('API_SKILL_CONTRACT_INVALID');};
  const shape=(v,allowed,required=allowed)=>ok(plainRecord(v)&&Object.keys(v).every(k=>allowed.includes(k))&&required.every(k=>Object.hasOwn(v,k)));
  const same = (a,b) => protocolDigest(a,true)===protocolDigest(b,true);
  const overlap = (a,b) => a === b || a.startsWith(b+'.') || b.startsWith(a+'.');
  const field = k => typeof k==='string' && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(k) &&
    !k.split('.').some(x=>['__proto__','prototype','constructor'].includes(x));
  const text = (x,n) => typeof x==='string' && !!x.trim() && Array.from(x).length<=n;
  const rawHash=textHash;
  shape(input,['schema','spec','sources','selections','resolutions']);
  ok(input.schema==='plaza-remix-input-1' && plainRecord(input.spec) &&
    ['preserve','replace','adapt'].every(k=>plainRecord(input.spec[k])) &&
    Array.isArray(input.sources)&&input.sources.length<=5 &&
    Array.isArray(input.selections)&&input.selections.length<=24 && plainRecord(input.resolutions));
  const expected=JSON.parse(JSON.stringify(input.spec)),sources=new Map(),groups=new Map(),trace=[],seen=new Set();
  for(const source of input.sources){
    shape(source,['id','origin','access','prompt','url','parent_id','version'],['id','origin','access']);
    ok(text(source.id,128)&&!sources.has(source.id)&&['public','internal','user','synthetic'].includes(source.origin)&&source.access==='authorized');
    if(source.prompt!=null)ok(typeof source.prompt==='string'&&!!source.prompt.trim()&&Buffer.byteLength(source.prompt)<=65536);
    if(source.url!=null)ok(typeof source.url==='string'&&source.url.startsWith('https://'));
    // A parent identity is a declared string, not a verified relationship.
    if(source.parent_id!=null)ok(typeof source.parent_id==='string'&&Array.from(source.parent_id).length<=128);
    sources.set(source.id,source);
  }
  for(const sel of input.selections){
    shape(sel,['id','source_id','field','target','value','basis']);
    ok(text(sel.id,64)&&!seen.has(sel.id)&&sources.has(sel.source_id)&&field(sel.field)&&text(sel.value,8000)&&['replace','adapt'].includes(sel.target));
    seen.add(sel.id);
    shape(sel.basis,['kind','text','observation'],['kind']);
    const source=sources.get(sel.source_id),raw=source.prompt;
    let evidence;
    if(sel.basis.kind==='prompt-span'){
      ok(typeof raw==='string'&&text(sel.basis.text,1000));
      const offset=raw.indexOf(sel.basis.text);
      ok(offset>=0);
      const start=Array.from(raw.slice(0,offset)).length;
      evidence={kind:'EXACT_SPAN_FOUND',start,end:start+Array.from(sel.basis.text).length};
    }else{
      ok(sel.basis.kind==='media-observation'&&text(sel.basis.observation,2000));
      evidence={kind:'CALLER_MEDIA_OBSERVATION_NOT_AUDITED',observation_sha256:protocolDigest(sel.basis.observation)};
    }
    const row={selection_id:sel.id,source_id:source.id,origin:source.origin,parent_id:source.parent_id||source.id,
      version:source.version??null,source_prompt_sha256:raw?rawHash(raw):null,field:sel.field,evidence,selected:false};
    trace.push(row);
    if(!groups.has(sel.field))groups.set(sel.field,[]);
    groups.get(sel.field).push({sel,row});
  }
  const keys=[...groups.keys()];
  ok(Object.keys(input.resolutions).every(k=>groups.has(k)));
  for(const k of keys)ok(!keys.some(other=>other!==k&&overlap(other,k)));
  const used=new Set();
  for(const [k,choices] of groups){
    let chosen=choices[0];
    if(choices.length>1){
      const resolution=input.resolutions[k];
      shape(resolution,['winner','reason']);
      ok(text(resolution.reason,2000));
      chosen=choices.find(x=>x.sel.id===resolution.winner);
      ok(!!chosen);
    }else if(Object.hasOwn(input.resolutions,k)){
      ok(plainRecord(input.resolutions[k])&&input.resolutions[k].winner===chosen.sel.id);
    }
    const {sel,row}=chosen,other=sel.target==='replace'?'adapt':'replace';
    ok(boundedSpecText(sel.value));
    ok(!Object.keys(expected.preserve).some(lock=>overlap(k,lock)));
    ok(!Object.keys(expected[other]).some(existing=>overlap(k,existing)));
    for(const [existing,v] of Object.entries(expected[sel.target]))
      if(overlap(k,existing))ok(existing===k&&v===sel.value);
    expected[sel.target][k]=sel.value;row.selected=true;used.add(row.source_id);
  }
  if(expected.mode==='faithful'){
    ok(sources.size===1);
    const source=sources.values().next().value;
    ok(typeof source.prompt==='string'&&!!source.prompt.trim());
    expected.source={id:source.id,origin:source.origin==='synthetic'?'user':source.origin,access:'authorized',prompt:source.prompt};
    used.add(source.id);
  }
  ok(expected.schema==='plaza-creative-pack-1'&&['faithful','selective','free'].includes(expected.mode));
  const changed=[...Object.keys(expected.replace),...Object.keys(expected.adapt)];
  ok(Object.keys(expected.preserve).every(k=>field(k)&&!changed.some(c=>overlap(k,c)))&&Object.keys(expected.replace).every(k=>!Object.keys(expected.adapt).some(c=>overlap(k,c))));
  ok(expected.mode!=='selective'||Object.keys(expected.preserve).length>0);
  ok(expected.mode!=='faithful'||!changed.some(k=>['style','mechanism','composition'].some(c=>overlap(k,c))));
  ok(Array.isArray(expected.dependencies)&&expected.dependencies.every(d=>plainRecord(d)&&field(d.when)&&Array.isArray(d.requires)&&d.requires.every(field)&&(!changed.some(k=>overlap(k,d.when))||d.requires.every(k=>changed.some(c=>overlap(k,c))))));
  const privateSource=[...sources.values()].some(x=>x.origin==='internal')||expected.source?.origin==='internal';
  const expectedPlan={schema:'plaza-remix-plan-1',state:'DRAFT_NOT_RUN',spec:expected,spec_sha256:protocolDigest(expected,true),
    source_trace:trace,source_count:sources.size,contributing_source_count:used.size,
    declared_parent_count:new Set([...used].map(id=>sources.get(id).parent_id||id)).size,
    parent_identity_authenticity:'READER_METADATA_NOT_AUDITED',sharing:privateSource?'PRIVATE_SOURCE_DERIVED':'RIGHTS_NOT_VERIFIED',
    checks:{source_span:'CHECKED_WHERE_PRESENT',rights:'NOT_AUTHENTICATED',visual_source:'NOT_INSPECTED_BY_PROGRAM',
      semantic_coherence:'AGENT_REVIEW_REQUIRED',original_compiler:'NOT_RUN',generation:'NOT_RUN'},
    resolutions:input.resolutions,revisions:[]};
  return same(value.plan,expectedPlan);
  // Do not compare a recompiled prompt's byte ordering on replay: JSON object
  // order is not part of the canonical request identity. Check plan binding
  // here; public package validation and semantic review remain separate.
}

function validCreativeResult(operation,result,input){
  if(!plainRecord(result))return false;
  if(operation==='compile')return validPackage(result,input);
  if(operation==='revise')return validRevision(operation,result,input)&&validPackage(result.package,result.spec);
  if(operation==='remix'||operation==='remix-revise')return result.plan?.schema==='plaza-remix-plan-1'&&
    result.plan.state===(operation==='remix-revise'?'REVISED_NOT_RUN':'DRAFT_NOT_RUN')&&plainRecord(result.plan.spec)&&
    result.plan.spec_sha256===protocolDigest(result.plan.spec,true)&&validPackage(result.package,result.plan.spec)&&
    (operation==='remix'?validInitialRemix(result,input):validRevision(operation,result,input));
  if(operation.startsWith('interview-'))return validInterviewTransition(operation,result,input);
  if(operation==='case-ideas'){
    if(result.schema!=='plaza-authored-ideas-v1'||result.case_id!==input.case_id||
      result.execution!=='NOT_RUN'||result.original_prompt!==false||result.authorship!=='PLAZA_AUTHORED_DERIVATIVE'||
      !uniqueIds(result.ideas,16)||result.available!==(result.ideas.length>0)||
      !result.ideas.every(x=>boundedText(x.axis,80)&&boundedText(x.direction,2000)&&completeText(x.prompt,65536)&&x.prompt_sha256===textHash(x.prompt)))return false;
    const ideas=result.ideas.map(({id,axis,direction,prompt})=>({id,axis,direction,prompt}));
    return result.revision===null?ideas.length===0:result.revision===protocolDigest(ideas);
  }
  if(operation==='recipe-catalog')return result.schema==='plaza-recipe-catalog-v1'&&result.execution==='NOT_RUN'&&
    uniqueIds(result.recipes,32)&&result.recipes.every(r=>r.kind==='image'&&boundedText(r.title,300)&&plainRecord(r.slots)&&
      Object.keys(r.slots).length<=16&&Object.entries(r.slots).every(([key,s])=>/^[a-z][a-z0-9_]{0,63}$/.test(key)&&
        !['constructor','prototype','__proto__'].includes(key)&&s?.type==='string'&&boundedText(s.label,300)&&
        boundedText(s.example,2048)&&typeof s.required==='boolean')&&uniqueIds(r.routes,16)&&
      r.routes.every(x=>boundedText(x.distance,80)&&boundedText(x.direction,2000)));
  if(operation==='recipe-compile')return result.schema==='plaza-recipe-draft-v1'&&result.state==='COMPILED_NOT_RUN'&&
    result.execution==='NOT_RUN'&&result.recipe_id===input.recipe_id&&result.route_id===(input.route_id??null)&&
    completeText(result.prompt)&&result.prompt_sha256===textHash(result.prompt);
  return false;
}
function projectCreative(body,operation,input) {
  let valid=false;
  try{valid=validCreativeResult(operation,body.result,input);}catch{ /* malformed nested protocol data */ }
  if(body.ok!==true||body.schema!=='promptplaza-skill-result-v1'||body.operation!==operation||
      !valid||body.execution!=='NOT_RUN')
    throw failure('API_SKILL_CONTRACT_INVALID');
  return {ok:true,schema:body.schema,operation,result:body.result,execution:'NOT_RUN',
    ...(['case-ideas','recipe-catalog'].includes(operation)||operation.startsWith('interview-')?{}:
      {draft_status:'DRAFT_NOT_RUN'}),generation_calls:0};
}

export function projectCase(body) {
  const root=object(body);
  const nestedCase=root.case&&typeof root.case==='object'&&!Array.isArray(root.case);
  const nestedItem=root.item&&typeof root.item==='object'&&!Array.isArray(root.item);
  const cardOnly=!nestedCase&&!nestedItem&&root.card&&typeof root.card==='object';
  const item=nestedCase?object(root.case):nestedItem?object(root.item):cardOnly?object(root.card):root;
  const status=filled(item.prompt_status);
  const blocked=root.prompt_blocked||item.prompt_blocked||object(root.card).prompt_blocked;
  const a=object(root.actions),b=object(item.actions);
  const permitted=root.copyable===true||item.copyable===true||a.copy===true||b.copy===true;
  const denied=root.copyable===false||item.copyable===false||a.copy===false||b.copy===false;
  const candidate=filled(item.prompt);
  const original=!cardOnly&&root.ok!==false&&item.ok!==false&&status==='full'&&
    !blocked&&permitted&&!denied&&candidate&&
    Buffer.byteLength(candidate,'utf8')<=32000?candidate:null;
  const license=text(object(root.rights).license||object(item.rights).license,120)||'UNSPECIFIED';
  const id=item.id||root.id;
  const access=original?'full':blocked||denied?'restricted':
    ['excerpt','missing','translation_only'].includes(status)?status:'unavailable';
  return {schema:'promptplaza-basic-case-v1',case_id:text(id,128),
    title:text(item.title||item.title_zh||root.title),kind:text(item.kind||item.type||root.kind,24),
    ...caseLinks(item,id),
    source_url:safeSourceUrl(item.source_url||root.source_url),
    prompt_status:text(status,40),prompt_access:access,prompt_available:Boolean(original),prompt:original||null,
    prompt_notice:original?null:'No authorized complete original was returned. Open the official case page or supply your own text.',
    rights_license:license,republication_authorized_by_skill:false,
    source_authenticity_certified_by_skill:false};
}
async function readCase(id,fetchImpl,env) {
  let body;
  try {
    body=await getJson('/v1/cases/'+encodeURIComponent(id)+'/prompt',fetchImpl,env);
  } catch(error) {
    // An older server can still provide public metadata. Never recover source
    // bytes from this fallback, or retry access/session/rate/service failures.
    if(error?.code!=='API_HTTP_404')throw error;
    const detail=projectCase(await getJson('/v1/cases/'+encodeURIComponent(id),fetchImpl,env));
    if(detail.case_id!==id)throw failure('CASE_ID_RESPONSE_MISMATCH');
    return {...detail,prompt:null,prompt_available:false,prompt_access:'unavailable',
      prompt_notice:'The original-text endpoint is unavailable. Open the official case page or supply your own text.',
      source_endpoint_available:false,source_prompt_sha256:null};
  }
  return projectOriginalResponse(body,id);
}
export function projectOriginalResponse(body,id){
  if(typeof id!=='string'||!ID.test(id)||!plainRecord(body)||
      body.ok!==true||body.schema!=='promptplaza-public-source-v1'||body.source!=='authorized-public-copy-v1'||
      !body.case||typeof body.case!=='object'||Array.isArray(body.case)||
      !['image','video'].includes(body.case.kind))throw failure('API_SOURCE_CONTRACT_INVALID');
  const detail=projectCase(body);
  if(detail.case_id!==id)throw failure('CASE_ID_RESPONSE_MISMATCH');
  let sourceHash=null;
  if(detail.prompt_available){
    const expected=body.case.prompt_sha256;
    const bytes=Buffer.byteLength(detail.prompt,'utf8');
    sourceHash=createHash('sha256').update(detail.prompt,'utf8').digest('hex');
    if(typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected)||
        expected!==sourceHash||body.case.prompt_bytes!==bytes)throw failure('API_SOURCE_INTEGRITY_INVALID');
  }
  return {...detail,source_endpoint_available:true,source_prompt_sha256:sourceHash};
}
function postIdentity(item) {
  const post=/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/(\w{1,15}|i\/web)\/status\/(\d{1,20})(?:[/?#]|$)/i.exec(item.source_url||'');
  return post && item.case_id==='x-'+post[2] ? post[1].toLowerCase() : null;
}

function sourceDay(item,value) {
  return postIdentity(item)?reviewDate(value):null;
}

// Page-local pointers only. Do not rerank, fetch originals, or infer a style from metadata.
function pageGuide(items) {
  const groups=new Map(),seen=new Set(),different=[],unknown=[];
  for(const [index,item] of items.entries()){
    if(!item.case_id||!ID.test(item.case_id)||seen.has(item.case_id))continue;
    seen.add(item.case_id);
    const handle=verifiedHandle(item);
    if(!handle){
      unknown.push(index+1);
      continue;
    }
    if(!groups.has(handle)){
      groups.set(handle,[]);
      if(different.length<3)different.push(index+1);
    }
    groups.get(handle).push(index+1);
  }
  const same=[];
  for(const ranks of groups.values()){
    if(ranks.length<2)continue;
    const rows=ranks.map(rank=>items[rank-1]);
    const fields=['kind','model','aspect','source_post_date'];
    if(rows.every(row=>row.kind==='video'))fields.push('duration_s');
    const group={ranks,shared:[],different:[],incomplete:[]};
    for(const key of fields){
      const values=rows.map(row=>row[key]);
      if(values.some(value=>value==null||(typeof value==='string'&&!value.trim())))group.incomplete.push(key);
      else if(new Set(values).size===1)group.shared.push(key);
      else group.different.push(key);
    }
    same.push(group);
  }
  return {scope:'page_metadata_only',distinct_creator_ranks:different,same_creator:same,unconfirmed_creator_ranks:unknown};
}

export function projectSearch(body,limit) {
  if(!Array.isArray(body.items))throw failure('API_SEARCH_CONTRACT_INVALID');
  const metadata=(value,max)=>typeof value==='string'&&value.trim()?value.trim().slice(0,max):null;
  const durationTags=value=>Array.isArray(value)?[...new Set(value
    .filter(x=>typeof x==='string'&&x.trim()&&x.length<=80).map(x=>x.trim()))].slice(0,8):[];
  const rows=body.items.slice(0,limit);
  const page={schema:'promptplaza-basic-search-v1',
    total:Number.isInteger(body.total)?body.total:null,
    next_offset:Number.isInteger(body.next_offset)?body.next_offset:null,
    items:rows.map(raw=>{const x=object(raw);return {
      case_id:text(x.id,128),title:text(x.title||x.title_zh),kind:text(x.kind||x.type,24),
      ...caseLinks(x,x.id),
      model:text(x.model,80),aspect:text(x.aspect||x.ratio,20),
      author:metadata(x.author,120),author_handle:metadata(x.author_handle,80),
      duration_s:typeof x.duration_s==='number'&&Number.isFinite(x.duration_s)&&x.duration_s>0?x.duration_s:null,
      search_tags:{duration:durationTags(object(x.search_tags).duration)},
      model_evidence_scope:metadata(x.model_evidence_scope,120),model_execution_verified_by_skill:false,
      source_url:safeSourceUrl(x.source_url),
      rights_license:text(object(x.rights).license,120)||'UNSPECIFIED',
      prompt_available_in_listing:false};})};
  page.items.forEach((item,i)=>{item.source_post_date=sourceDay(item,rows[i]?.source_post_date);});
  return {...page,page_guide:pageGuide(page.items)};
}
// Local review is a second pass over an existing result, never a new service request.
// Rebuild every pointer from the supplied items. Do not trust a cached page_guide.
const REVIEW_OPTIONS=new Set(['input','kind','model','author','aspect','orientation',
  'min-seconds','max-seconds','posted-from','posted-to']);
const reviewError=(code='REVIEW_INPUT_INVALID')=>{throw failure(code);};
function ratioParts(value){
  if(typeof value!=='string')return null;
  const pair=/^([1-9]\d{0,6}):([1-9]\d{0,6})$/.exec(value);
  return pair?[Number(pair[1]),Number(pair[2])]:null;
}
const orientationOf=([w,h])=>w===h?'square':w>h?'landscape':'portrait';
function reviewDate(value){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value))return null;
  const ms=Date.parse(value+'T00:00:00Z');
  return Number.isFinite(ms)&&new Date(ms).toISOString().slice(0,10)===value?value:null;
}
function sourceHandle(row){
  const handle=typeof row.source_url==='string'?postIdentity(row):null;
  return handle&&handle!=='i'&&/^[a-z0-9_]{1,15}$/.test(handle)?handle:null;
}
function verifiedHandle(row){
  if(typeof row.author_handle!=='string'||typeof row.source_url!=='string')return null;
  const handle=row.author_handle.replace(/^@/,'').toLowerCase();
  return sourceHandle(row)===handle?handle:null;
}
function matchCriteria(opt){
  const {input,...criteria}=opt;
  const invalid=()=>reviewError('REVIEW_CRITERIA_INVALID');
  if(!Object.keys(criteria).length)invalid();
  if(criteria.kind&&!['image','video'].includes(criteria.kind))invalid();
  if(criteria.model){
    criteria.model=criteria.model.trim().toLowerCase();
    if(!criteria.model||criteria.model.length>80||/[\u0000-\u001f\u007f]/u.test(criteria.model))invalid();
  }
  if(criteria.author){
    criteria.author=criteria.author.replace(/^@/,'').toLowerCase();
    if(!/^[a-z0-9_]{1,15}$/.test(criteria.author))invalid();
  }
  const ratio=ratioParts(criteria.aspect);
  if(criteria.aspect&&!ratio)invalid();
  if(criteria.orientation&&(!['portrait','landscape','square'].includes(criteria.orientation)||
    (ratio&&orientationOf(ratio)!==criteria.orientation)))invalid();
  for(const key of ['min-seconds','max-seconds'])if(Object.hasOwn(criteria,key)){
    const value=criteria[key];
    if(!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,9})?$/.test(value)||
      (key==='max-seconds'&&Number(value)===0)||criteria.kind==='image')invalid();
    criteria[key]=Number(value);
    criteria.kind='video';
  }
  if(criteria['min-seconds']>criteria['max-seconds'])invalid();
  for(const key of ['posted-from','posted-to'])if(criteria[key]&&!reviewDate(criteria[key]))invalid();
  if(criteria['posted-from']>criteria['posted-to'])invalid();
  return criteria;
}
function reviewMatches(page,criteria){
  if(!['promptplaza-basic-search-v1','promptplaza-basic-search-v2'].includes(page.schema)||
    !Array.isArray(page.items)||page.items.length>20||
    (page.total!=null&&(!Number.isSafeInteger(page.total)||page.total<page.items.length)))reviewError();
  const seen=new Set(),matched=[],conflicts=[],unknown=[],authors=new Set(),diverse=[];
  const rows=page.items.map((item,index)=>{
    if(!plainRecord(item)||typeof item.case_id!=='string'||!ID.test(item.case_id)||seen.has(item.case_id))reviewError();
    seen.add(item.case_id);
    const rank=index+1,handle=verifiedHandle(item),aspect=ratioParts(item.aspect);
    const seconds=item.kind==='video'&&Number.isFinite(item.duration_s)&&item.duration_s>0?item.duration_s:null;
    const date=typeof item.source_url==='string'?sourceDay(item,item.source_post_date):null;
    const observed={},satisfied=[],unmet=[],missing=[];
    const check=(name,value,accept)=>{
      if(!Object.hasOwn(criteria,name))return;
      const expected=criteria[name];
      observed[name]=value;
      if(value===null)missing.push(name);
      else if(accept?accept(value,expected):value===expected)satisfied.push(name);
      else unmet.push(name);
    };
    check('kind',['video','image'].includes(item.kind)?item.kind:null);
    check('author',handle);
    check('model',typeof item.model==='string'&&item.model.trim()&&item.model.length<=80?item.model.trim().toLowerCase():null);
    check('orientation',aspect?orientationOf(aspect):null);
    check('aspect',aspect?item.aspect:null,(_,v)=>{
      const [w,h]=ratioParts(v);
      return aspect[0]*h===aspect[1]*w;
    });
    check('min-seconds',seconds,(v,min)=>v>=min);
    check('max-seconds',seconds,(v,max)=>v<=max);
    check('posted-from',date,(v,start)=>v>=start);
    check('posted-to',date,(v,end)=>v<=end);
    if(unmet.length)conflicts.push(rank);
    else if(missing.length)unknown.push(rank);
    else{
      matched.push(rank);
      if(handle&&!authors.has(handle)&&diverse.length<3){authors.add(handle);diverse.push(rank);}
    }
    return {rank,case_id:item.case_id,observed,satisfied,unmet,missing};
  });
  return {schema:'promptplaza-page-review-v1',scope:'supplied_page_only',criteria,
    page_size:rows.length,reported_total:page.total??null,matched_ranks:matched,conflict_ranks:conflicts,
    unknown_ranks:unknown,distinct_matched_creator_ranks:diverse,rows};
}
// Verify the text bytes again, without claiming current access, ownership or visual facts.
// Each distinct byte sequence contributes at most once, even across multiple posts.
function reviewSources(data,author){
  const {sources,terms=[]}=data;
  if(Object.keys(data).some(k=>!['sources','terms'].includes(k))||
     !Array.isArray(sources)||sources.length<2||sources.length>5||
     !Array.isArray(terms)||terms.length>24||new Set(terms).size!==terms.length||
     terms.some(t=>!boundedText(t,120)||!t.isWellFormed()||/[\u0000-\u001f\u007f]/u.test(t)))reviewError();
  const handles=new Set(),ids=new Set(),texts=new Map();
  for(const s of sources){
    if(!plainRecord(s)||s.schema!=='promptplaza-basic-case-v1'||typeof s.case_id!=='string'||
       !ID.test(s.case_id)||ids.has(s.case_id)||!['image','video'].includes(s.kind))reviewError();
    ids.add(s.case_id);
    if(s.ok===false||s.prompt_blocked||s.copyable===false||s.actions?.copy===false||
       s.source_endpoint_available!==true||s.prompt_status!=='full'||s.prompt_access!=='full'||
       s.prompt_available!==true||!completeText(s.prompt,32000)||!s.prompt.isWellFormed()||
       textHash(s.prompt)!==s.source_prompt_sha256)reviewError('REVIEW_SOURCE_INVALID');
    const handle=sourceHandle(s);
    if(author&&handle!==author)reviewError('REVIEW_AUTHOR_MISMATCH');
    handles.add(handle);
    const hash=s.source_prompt_sha256;
    if(!texts.has(hash))texts.set(hash,{text:s.prompt,source_prompt_sha256:hash,cases:[]});
    texts.get(hash).cases.push({case_id:s.case_id,kind:s.kind,source_handle:handle});
  }
  const groups=[...texts.values()];
  const evidence=terms.map((term,index)=>{
    const hits=[];
    for(const [i,{text}] of groups.entries()){
      const start=text.indexOf(term);
      if(start<0)continue;
      // Same first occurrence and Unicode code-point offsets as the private span checker.
      const begin=Array.from(text.slice(0,start)).length;
      hits.push({text_group:i+1,start:begin,end:begin+Array.from(term).length});
    }
    return {term_index:index+1,distinct_text_count:hits.length,
      shared_across_distinct_texts:hits.length>=2,hits};
  });
  return {schema:'promptplaza-source-review-v1',scope:'supplied_original_text_only',
    same_source_handle:handles.has(null)?null:handles.size===1,
    source_count:sources.length,distinct_text_count:groups.length,
    text_groups:groups.map(({source_prompt_sha256,cases},index)=>({text_group:index+1,source_prompt_sha256,cases})),
    evidence,match_type:'literal_case_sensitive_substring',positions:'unicode_code_points_half_open',
    current_access_verified:false,rights_verified:false,media_observed:false};
}
async function review(pos,opt,input){
  if(pos.length!==1||!['matches','sources'].includes(pos[0])||opt.input!=='-')reviewError();
  const matches=pos[0]==='matches';
  if(!matches&&Object.keys(opt).some(k=>!['input','author'].includes(k)))reviewError('REVIEW_CRITERIA_INVALID');
  const criteria=matches||opt.author?matchCriteria(opt):{};
  let data;
  try{data=await creativeInput(input);}
  catch{reviewError();}
  const result=matches?reviewMatches(data,criteria):reviewSources(data,criteria.author);
  return {...result,local_only:true,network_requests:0,generation_calls:0,execution:'NOT_RUN'};
}

async function outputPath(path,cwd) {
  if(typeof path!=='string'||!isAbsolute(path))throw failure('ABSOLUTE_OUTPUT_REQUIRED');
  const target=resolve(path),work=resolve(cwd);
  if([work,SKILL_ROOT].some(base=>target===base||target.startsWith(base+sep)))
    throw failure('OUTPUT_INSIDE_REPOSITORY');
  if(['.env','.env.local','.npmrc'].includes(target.split(sep).at(-1)))throw failure('PROTECTED_OUTPUT');
  let p=dirname(target);
  while(true){
    let st;try{st=await lstat(p);}catch{throw failure('OUTPUT_PARENT_INVALID');}
    if(st.isSymbolicLink()||!st.isDirectory())throw failure('OUTPUT_PARENT_INVALID');
    const next=dirname(p);if(next===p)break;p=next;
  }
  try{await lstat(target);}
  catch(error){
    if(error?.code==='ENOENT')return target;
    throw failure('OUTPUT_CREATE_FAILED');
  }
  throw failure('OUTPUT_EXISTS');
}
async function writeNew(path,prompt){
  let handle;
  try {
    handle=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|
      (constants.O_NOFOLLOW||0),0o600);
  }catch(e){throw failure(e?.code==='EEXIST'?'OUTPUT_EXISTS':'OUTPUT_CREATE_FAILED');}
  try{await handle.writeFile(prompt,{encoding:'utf8'});}
  catch{try{await handle.close();}finally{await unlink(path).catch(()=>{});}throw failure('OUTPUT_WRITE_FAILED');}
  await handle.close();
}
async function v2Call(operation,state,fetchImpl,env){
  const result=await requestJson('/v1/skill/guest/session/v2/'+operation,fetchImpl,env,{method:'POST',service:true,unauthenticated:true,
    v2Proof:{legacyToken:state.legacyToken,recoveryToken:state.recoveryToken,accessToken:state.proposal?.token}});
  if(result.ok!==true||result.schema!=='promptplaza-skill-guest-session-v1'||result.operation!==(operation==='revoke'?'revoke-v2':operation)||
     result.execution!=='NOT_RUN'||Object.hasOwn(result,'token'))throw failure('API_SKILL_CONTRACT_INVALID');
  return result;
}
export async function prepareGuestV2({state,guestStore,fetchImpl,env,now=Date.now}){
  if(!state.enrollment){
    const receipt=await v2Call('enroll',state,fetchImpl,env);
    state=await guestStore.acceptV2Enrollment(state,receipt);
  }
  // A lost exchange may replay an expired receipt. Advance only after durable acceptance.
  for(let i=0;i<2;i++){
    state=await guestStore.claimV2Access();
    if(!state.grant){
      const receipt=await v2Call('exchange',state,fetchImpl,env);
      state=await guestStore.acceptV2Access(state,receipt);
    }
    if(state.grant?.active&&state.grant.expires_at>now()&&ACCESS_TOKEN.test(state.proposal?.token||'')){
      env.PROMPTPLAZA_GUEST_TOKEN=state.proposal.token;apiContext(env,true);return;
    }
  }
  throw failure('GUEST_SESSION_EXPIRED');
}
export async function prepareGuestSession({env,guestStore,fetchImpl=fetch,allowIssue=true,now=Date.now}){
  const {origin}=apiContext(env);
  if(env.PROMPTPLAZA_TOKEN||env.PROMPTPLAZA_GUEST_TOKEN)return;
  if(origin.url!==DEFAULT_API)throw failure('SESSION_REQUIRED');
  const v2=await guestStore.readV2?.();
  if(v2)return prepareGuestV2({state:v2,guestStore,fetchImpl,env,now});
  let proof=await guestStore.read({bootstrap:true});
  if(typeof proof==='string'){
    if(allowIssue&&guestStore.claimV2){
      const caps=projectCapabilities(await requestJson('/v1/skill/capabilities',fetchImpl,env,{service:true}));
      if(caps.admission_configured&&caps.guest_recovery_v2_supported)return prepareGuestV2({state:await guestStore.claimV2(proof),guestStore,fetchImpl,env,now});
    }
    env.PROMPTPLAZA_GUEST_TOKEN=proof;apiContext(env,true);return;
  }
  if(!allowIssue)throw failure('SESSION_REQUIRED');
  const caps=projectCapabilities(await requestJson('/v1/skill/capabilities',fetchImpl,env,{service:true}));
  if(!caps.admission_configured||!caps.guest_session_supported||!caps.guest_bootstrap_supported)throw failure('SESSION_REQUIRED');
  if(proof===null){
    try{proof=await guestStore.claim();}
    catch(error){if(error.code!=='GUEST_SESSION_PENDING')throw error;proof=await guestStore.read({bootstrap:true});}
  }
  if(typeof proof==='string'){env.PROMPTPLAZA_GUEST_TOKEN=proof;apiContext(env,true);return;}
  if(typeof proof?.token!=='string'||!BOOTSTRAP_TOKEN.test(proof.token)||!Number.isSafeInteger(proof.created_at))throw failure('INVALID_SESSION');
  const grant=await requestJson('/v1/skill/guest/session/bootstrap',fetchImpl,env,{method:'POST',service:true,unauthenticated:true,bootstrapToken:proof.token});
  const stamp=now();
  if(grant.ok!==true||grant.schema!=='promptplaza-skill-guest-session-v1'||grant.operation!=='bootstrap'||
     grant.execution!=='NOT_RUN'||Object.hasOwn(grant,'token')||
     !Number.isSafeInteger(grant.expires_at)||grant.expires_at<=stamp||grant.expires_at>stamp+86400000)
    throw failure('API_SKILL_CONTRACT_INVALID');
  const active=await guestStore.activate(proof,grant.expires_at);
  if(active!==proof.token)throw failure('INVALID_SESSION');
  if(caps.guest_recovery_v2_supported&&guestStore.claimV2)return prepareGuestV2({state:await guestStore.claimV2(active),guestStore,fetchImpl,env,now});
  env.PROMPTPLAZA_GUEST_TOKEN=active;
}
export async function execute(argv,{env=process.env,fetchImpl=fetch,cwd=process.cwd(),input,credentials,sessionStore,guestStore,guestV2,ensureSession,journalStore}={}){
  if(argv[0]==='cloud')return executeCloud(argv.slice(1),{env,fetchImpl,input,readInput:stdinJson,journalStore});
  const {action,pos,opt}=options(argv);
  if(action==='help')return {commands:['search [TOPIC] [filters] --request-id STABLE_ID; search --cursor RETURNED_CURSOR --request-id ORIGINAL_SEARCH_ID',
    'search [TOPIC] --sort relevance [filters] --request-id STABLE_ID (only if advertised)',
    'review matches --input - [--kind KIND] [--aspect W:H] [--orientation portrait|landscape|square] [--min-seconds S] [--max-seconds S] [--posted-from DAY] [--posted-to DAY] [--model MODEL] [--author HANDLE]',
    'review sources --input - [--author HANDLE] (2..5 get results, optional literal terms)',
    'get CASE_ID','download CASE_ID --output /absolute/new/file.txt','capabilities','usage','status REQUEST_ID',
    'creative OPERATION --input - --request-id 16..128-safe-characters','login [--transfer-guest yes]','logout','cloud OPERATION --input -'],
    creative_operations:[...CREATIVE_OPERATIONS],source:'authorized Plaza API; private creative service required',
    creative_service_status:'FREE_ACCOUNT_SERVICE',free_daily:{creative:10,search:50},
    pagination:'search --cursor TOKEN (up to 5 pages; no extra search debit)',generation_calls:0};
  if(action==='review')return review(pos,opt,input);
  if(action==='login'){
    if(pos.length||!sessionStore||typeof credentials?.email!=='string'||typeof credentials?.password!=='string'||
       credentials.email.length>254||credentials.password.length<8||credentials.password.length>72)throw failure('HUMAN_TERMINAL_REQUIRED');
    const migrate=opt['transfer-guest']==='yes';
    if(opt['transfer-guest']!==undefined&&(!migrate||credentials.transferConfirmed!==true))throw failure('HUMAN_TERMINAL_REQUIRED');
    const origin=apiContext(env).origin;
    if(origin.url!==DEFAULT_API)throw failure('UNTRUSTED_SESSION_ORIGIN');
    const state=migrate?await guestStore?.readV2():null;
    if(migrate&&(!state?.enrollment||!RECOVERY_TOKEN.test(state.recoveryToken||'')))throw failure('INVALID_SESSION');
    if(migrate&&!projectCapabilities(await requestJson('/v1/skill/capabilities',fetchImpl,{}, {service:true})).guest_transfer_supported)throw failure('SKILL_SERVICE_UNAVAILABLE');
    const result=await requestJson('/v1/verify',fetchImpl,{}, {method:'POST',unauthenticated:true,
      body:JSON.stringify({email:credentials.email,password:credentials.password})});
    if(typeof result.token!=='string'||! /^[A-Za-z0-9_-]{8,256}$/.test(result.token))throw failure('INVALID_SESSION');
    await sessionStore.write({schema:'promptplaza-session-v1',origin:origin.url,token:result.token,created_at:Date.now()});
    let transfer;
    if(migrate){
      const r=await requestJson('/v1/skill/guest/transfer',fetchImpl,{PROMPTPLAZA_TOKEN:result.token},{method:'POST',service:true,
        body:JSON.stringify({consent:'transfer-settled-quota-v1',recovery_token:state.recoveryToken})});
      const valid=n=>Number.isSafeInteger(n)&&n>=0&&n<=2147483647;
      if(r.ok!==true||r.schema!=='promptplaza-skill-guest-transfer-v1'||r.execution!=='NOT_RUN'||
         typeof r.quota_day!=='string'||! /^\d{4}-\d{2}-\d{2}$/.test(r.quota_day)||!valid(r.carried?.search)||!valid(r.carried?.creative))throw failure('API_SKILL_CONTRACT_INVALID');
      transfer={quota_day:r.quota_day,carried:{search:r.carried.search,creative:r.carried.creative}};
      await guestStore.write({schema:'promptplaza-guest-retired-v1'});
    }
    return {ok:true,authenticated:true,session_saved:true,password_saved:false,token_displayed:false,...(transfer?{guest_transfer:transfer}:{}),generation_calls:0};
  }
  if(action==='logout'){
    if(pos.length||!sessionStore)throw failure('INVALID_OPTION');
    let revoked=false;
    if(guestV2){
      if(!guestStore||env.PROMPTPLAZA_TOKEN)throw failure('INVALID_SESSION');
      await guestStore.write({schema:'promptplaza-guest-retired-v1'});
      try{const r=await v2Call('revoke',guestV2,fetchImpl,env);revoked=r.revoked===true;}catch{}
      return {ok:true,local_session_removed:true,server_session_revoked:revoked,generation_calls:0};
    }
    if(env.PROMPTPLAZA_GUEST_TOKEN){
      if(!guestStore)throw failure('INVALID_SESSION');
      try{const r=await requestJson('/v1/skill/guest/session/revoke',fetchImpl,env,{method:'POST',service:true});revoked=r.ok===true&&r.operation==='revoke'&&r.revoked===true;}catch{}
      await guestStore.write({schema:'promptplaza-guest-retired-v1'});
      return {ok:true,local_session_removed:true,server_session_revoked:revoked,generation_calls:0};
    }
    try{apiContext(env,true);await requestJson('/v1/logout',fetchImpl,env,{method:'POST',body:'{}'});revoked=true;}
    catch{ /* Local logout must still remove a stale session if the network is unavailable. */ }
    await sessionStore.clear();
    return {ok:true,local_session_removed:true,server_session_revoked:revoked,generation_calls:0};
  }
  if(action==='capabilities'){
    if(pos.length)throw failure('INVALID_OPTION');
    return projectCapabilities(await requestJson('/v1/skill/capabilities',fetchImpl,env,{service:true}));
  }
  if(action==='usage'||action==='status'){
    if(action==='usage'&&pos.length||action==='status'&&(pos.length!==1||!REQUEST_ID.test(pos[0])))throw failure('INVALID_OPTION');
    await ensureSession?.(action==='usage');apiContext(env,true);
    const body=await requestJson(action==='usage'?'/v1/skill/usage':'/v1/skill/requests/'+encodeURIComponent(pos[0]),fetchImpl,env,{service:true});
    return action==='usage'?projectUsage(body):projectRequestStatus(body,pos[0]);
  }
  if(action==='creative'){
    if(pos.length!==1||!CREATIVE_OPERATIONS.includes(pos[0]))throw failure('CREATIVE_OPERATION_INVALID');
    if(opt.input!=='-')throw failure('CREATIVE_STDIN_REQUIRED');
    if(typeof opt['request-id']!=='string'||!REQUEST_ID.test(opt['request-id']))throw failure('REQUEST_ID_REQUIRED');
    await ensureSession?.(true);apiContext(env,true);
    const operation=pos[0],payload=await creativeInput(input);
    const body=JSON.stringify({schema:'promptplaza-skill-request-v1',operation,input:payload});
    if(Buffer.byteLength(body)>MAX_CREATIVE_BYTES)throw failure('CREATIVE_INPUT_TOO_LARGE');
    try{return projectCreative(await requestJson('/v1/skill/creative',fetchImpl,env,
      {method:'POST',body,requestId:opt['request-id'],service:true}),operation,payload);}
    catch(error){error.request_id=opt['request-id'];throw error;}
  }
  if(action==='search'){
    if(opt.sort!==undefined&&opt.sort!=='relevance')throw failure('SEARCH_FILTER_INVALID');
    const v2=opt.sort==='relevance';
    if(!v2&&V2_FILTERS.some(k=>Object.hasOwn(opt,k)))throw failure('SEARCH_FILTER_INVALID');
    if(!ensureSession)apiContext(env,true);
    if(opt.cursor!==undefined){
      if(pos.length||Object.keys(opt).some(key=>!['cursor','request-id','sort'].includes(key))||!opt.cursor||opt.cursor.length>4096)throw failure('SEARCH_FILTER_INVALID');
      if(!REQUEST_ID.test(opt['request-id']||''))throw failure('REQUEST_ID_REQUIRED');
      if(v2)return relevanceSearch({cursor:opt.cursor},opt['request-id'],env,fetchImpl,ensureSession);
      await ensureSession?.(false);apiContext(env,true);
      const result=await requestJson('/v1/skill/search',fetchImpl,env,{method:'POST',body:JSON.stringify({cursor:opt.cursor}),service:true});
      return projectMeteredSearch(result,20,opt['request-id']);
    }
    const query=pos.join(' ').trim();
    const author=opt.author===undefined?undefined:opt.author.trim().replace(/^@/,'').trim();
    if((!v2&&!query&&author===undefined)||query.length>200)throw failure('SEARCH_QUERY_INVALID');
    if(v2&&((!query&&![...BASIC_FILTERS,...V2_FILTERS].some(k=>k!=='kind'&&opt[k]!==undefined))||
        /[\u0000-\u001f\u007f]/u.test(query)||query.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase().length>160||
        author?.startsWith('@')))throw failure('SEARCH_QUERY_INVALID');
    if(v2&&opt.duration&&(opt.kind==='image'||!['0-6','7-15','16-30','30-60','60+'].includes(opt.duration.trim())))
      throw failure('SEARCH_FILTER_INVALID');
    if(opt.kind&&!['image','video'].includes(opt.kind))throw failure('SEARCH_KIND_INVALID');
    const limit=integer(opt.limit,8,1,20),offset=integer(opt.offset,0,0,10000);
    if(offset!==0)throw failure('SEARCH_CURSOR_REQUIRED');
    const q=new URLSearchParams({q:query,limit:String(limit),offset:String(offset)});
    for(const key of v2?[...BASIC_FILTERS,...V2_FILTERS]:BASIC_FILTERS){
      if(opt[key]===undefined)continue;
      const value=key==='author'?author:opt[key];
      if(!value.trim()||value.length>80||/[\u0000-\u001f\u007f]/.test(value))throw failure('SEARCH_FILTER_INVALID');
      q.set(key==='use-case'?'use_case':key,v2?value.trim():value);
    }
    const requestId=opt['request-id'];
    if(!REQUEST_ID.test(requestId||''))throw failure('REQUEST_ID_REQUIRED');
    const body=Object.fromEntries(q);delete body.offset;body.limit=limit;
    if(v2){
      if(!body.q)delete body.q;
      return relevanceSearch({...body,search_contract:SEARCH_V2,sort:'relevance'},requestId,env,fetchImpl,ensureSession);
    }
    await ensureSession?.(true);apiContext(env,true);
    try{return projectMeteredSearch(await requestJson('/v1/skill/search',fetchImpl,env,
      {method:'POST',body:JSON.stringify(body),requestId,service:true}),limit,requestId);}
    catch(error){error.request_id=requestId;throw error;}
  }
  if(pos.length!==1||!ID.test(pos[0]))throw failure('CASE_ID_INVALID');
  const id=pos[0];
  const target=action==='download'?await outputPath(opt.output,cwd):null;
  const detail=await readCase(id,fetchImpl,env);
  if(action==='get')return detail;
  if(!detail.prompt_available)throw failure('FULL_ORIGINAL_PROMPT_UNAVAILABLE');
  await writeNew(target,detail.prompt);
  return {schema:'promptplaza-basic-download-v1',case_id:id,output:target,
    bytes:Buffer.byteLength(detail.prompt,'utf8'),
    prompt_sha256:createHash('sha256').update(detail.prompt,'utf8').digest('hex'),
    rights_license:detail.rights_license,republication_authorized_by_skill:false,generation_calls:0};
}
async function relevanceSearch(input,requestId,env,fetchImpl,ensureSession){
  const continuation=Object.hasOwn(input,'cursor');
  const body=JSON.stringify(input);
  if(!continuation&&Buffer.byteLength(body)>2000)throw failure('SEARCH_FILTER_INVALID');
  // No session issuance or search POST until the configured origin positively opts in.
  const publicEnv={PROMPTPLAZA_API_BASE:env.PROMPTPLAZA_API_BASE};
  const caps=projectCapabilities(await requestJson('/v1/skill/capabilities',fetchImpl,publicEnv,{service:true}));
  if(caps.search_contract!==SEARCH_V2||!caps.admission_configured)throw failure('SEARCH_RELEVANCE_UNAVAILABLE');
  await ensureSession?.(!continuation);
  apiContext(env,true);
  try{
    const result=await requestJson('/v1/skill/search',fetchImpl,env,
      {method:'POST',body,...(continuation?{}:{requestId}),service:true});
    return projectRelevance(result,requestId,input,continuation);
  }catch(error){error.request_id=requestId;throw error;}
}

function matchesVideoDuration(row,requested){
  if(!requested)return true;
  const seconds=row.duration_s,tags=row.search_tags?.duration;
  if(row.kind!=='video'||!Number.isFinite(seconds)||seconds<=0||!Array.isArray(tags)||tags.length!==1)return false;
  const observed=seconds<=6?'0-6':seconds<=15?'7-15':seconds<=30?'16-30':seconds<=60?'30-60':'60+';
  return observed===requested&&tags[0]===requested;
}

function projectRelevance(body,requestId,input,continuation){
  const {limit,offset,total,page,items,next_cursor:next,ranking}=body;
  const more=offset+limit<total&&page<4;
  if(body.ok!==true||body.schema!=='promptplaza-skill-search-v2'||body.search_contract!==SEARCH_V2||
     body.execution!=='NOT_RUN'||body.match_evidence!=='catalog_text_and_classification'||
     body.request_id!==requestId||body.page_limit!==5||!Number.isInteger(page)||page<0||page>=5||
     continuation!==(page>0)||body.search_charge!==(continuation?'NONE':'ONE_PER_NEW_REQUEST_ID')||
     !Number.isInteger(limit)||limit<1||limit>20||offset!==limit*page||
     !['quality-without-text','relevance'].includes(ranking)||
     (!continuation&&(limit!==input.limit||ranking!==(input.q?'relevance':'quality-without-text')))||
     !Number.isSafeInteger(total)||total<0||!Array.isArray(items)||items.length!==Math.min(limit,Math.max(0,total-offset))||
     new Set(items.map(row=>row?.id)).size!==items.length||
     items.some(row=>typeof row?.id!=='string'||!ID.test(row.id)||row.canonical_path!=='/case/'+encodeURIComponent(row.id)||
       !['image','video'].includes(row.kind)||(input.kind&&row.kind!==input.kind)||
       !matchesVideoDuration(row,input.duration))||
     (more?typeof next!=='string'||next.length>4096||!/^[\w-]+\.[\w-]+$/.test(next):next!==null)||
     typeof body.cursor_expires_at!=='string'||!Number.isFinite(Date.parse(body.cursor_expires_at)))
    throw failure('API_SEARCH_CONTRACT_INVALID');
  const result=projectSearch(body,limit);
  result.items.forEach((item,i)=>{
    for(const key of ['category','style','subject','environment','look','camera','use_case','theme','content','subclass','layout','ratio']){
      const value=items[i][key];
      if(typeof value==='string'&&value.trim())item[key]=value.trim().slice(0,80);
    }
  });
  return {...result,schema:'promptplaza-basic-search-v2',search_contract:SEARCH_V2,ranking,
    match_evidence:body.match_evidence,execution:'NOT_RUN',request_id:requestId,limit,offset,page,
    next_offset:null,next_cursor:next,cursor_expires_at:body.cursor_expires_at,page_limit:5,search_charge:body.search_charge};
}

function projectMeteredSearch(body,limit,requestId){
  if(body.schema!=='promptplaza-skill-search-v1'||!REQUEST_ID.test(body.request_id||'')||
    !(body.next_cursor===null||typeof body.next_cursor==='string'&&body.next_cursor.length<=4096)||
    body.request_id!==requestId||!Number.isInteger(body.page)||body.page<0||body.page>=5)throw failure('API_SEARCH_CONTRACT_INVALID');
  return {...projectSearch(body,limit),request_id:body.request_id,page:body.page,next_cursor:body.next_cursor,
    cursor_expires_at:text(body.cursor_expires_at,40),page_limit:5};
}

// Windows chmod does not implement owner/group privacy. Protect the complete
// session with DPAPI CurrentUser before any bytes reach disk; never fall back
// to plaintext if the native protection service cannot be used.
async function terminalCredentials(transfer=false){
  if(!process.stdin.isTTY||!process.stderr.isTTY)throw failure('HUMAN_TERMINAL_REQUIRED');
  const line=createInterface({input:process.stdin,output:process.stderr});
  const email=(await line.question('PromptPlaza email: ')).trim();
  const confirmed=!transfer||(await line.question('Carry guest quota to this account and retire guest? Type TRANSFER: '))==='TRANSFER';line.close();
  if(!confirmed)throw failure('LOGIN_CANCELLED');
  process.stderr.write('Password (hidden): ');
  const password=await new Promise((accept,reject)=>{
    let value='';process.stdin.setRawMode(true);process.stdin.setEncoding('utf8');process.stdin.resume();
    const finish=(error)=>{process.stdin.off('data',read);process.stdin.setRawMode(false);process.stdin.pause();process.stderr.write('\n');error?reject(error):accept(value);};
    const read=chunk=>{for(const ch of chunk){if(ch==='\u0003'){finish(failure('LOGIN_CANCELLED'));return;}
      if(ch==='\r'||ch==='\n'){finish();return;}if(ch==='\u007f'||ch==='\b'){value=value.slice(0,-1);continue;}
      if(ch>=' '&&ch!=='\u007f')value+=ch;if(value.length>72){finish(failure('INVALID_SESSION'));return;}}};
    process.stdin.on('data',read);
  });
  return {email,password,transferConfirmed:transfer};
}
async function main(){
  const args=process.argv.slice(2);
  if(args[0]==='review')return execute(args,{env:{}});
  const env={...process.env};
  const stateDirectory=env.PROMPTPLAZA_STATE_DIR||resolve(homedir(),'.local/state/promptplaza');
  const blockedRoots=[SKILL_ROOT,...(env.PROMPTPLAZA_STATE_DIR?[resolve(process.cwd())]:[])];
  if(!isAbsolute(stateDirectory)||blockedRoots.some(root=>resolve(stateDirectory)===root||resolve(stateDirectory).startsWith(root+sep)))throw failure('SESSION_STORE_UNSAFE');
  const sessionStore=createSessionStore(stateDirectory);
  const metered=['search','creative','usage','status'].includes(args[0]);
  const guestStore=createSessionStore(resolve(stateDirectory,'guest'),{guest:true});
  delete env.PROMPTPLAZA_GUEST_TOKEN;
  if(args[0]&&!(args[0]==='cloud'&&['recovery-card','account.assemble-export','local.recover-lock'].includes(args[1]))&&!['login','help','--help','capabilities'].includes(args[0])&&!env.PROMPTPLAZA_TOKEN)
    env.PROMPTPLAZA_TOKEN=await sessionStore.read({strict:metered||args[0]==='logout'||args[0]==='cloud'})||'';
  let guestV2;
  if(args[0]==='logout'&&!env.PROMPTPLAZA_TOKEN){guestV2=await guestStore.readV2();if(!guestV2)env.PROMPTPLAZA_GUEST_TOKEN=await guestStore.read()||'';}
  return execute(args,{env,sessionStore,guestStore,guestV2,
    ...(args[0]==='cloud'&&(args[1]?.startsWith('journal.')||args[1]?.startsWith('cache.')||args[1]==='local.recover-lock')?{journalStore:createRequestJournal(stateDirectory)}:{}),
    ...(metered?{ensureSession:allowIssue=>prepareGuestSession({env,guestStore,allowIssue})}:{}),
    ...(args[0]==='login'?{credentials:await terminalCredentials(options(args).opt['transfer-guest']==='yes')}:{} )});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  main()
    .then(value=>process.stdout.write(JSON.stringify(value,null,2)+'\n'))
    .catch(error=>{
      process.stderr.write(JSON.stringify({...explainFailure(error),...(REQUEST_ID.test(error.request_id||'')?{request_id:error.request_id}:{})})+'\n');
      process.exitCode=2;
    });
}
