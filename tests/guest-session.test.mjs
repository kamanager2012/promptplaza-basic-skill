// SPDX-License-Identifier: Apache-2.0
// Offline guest session tests; no real service, account or model calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execute, prepareGuestSession } from '../scripts/plaza-basic.mjs';
import { createSessionStore } from '../scripts/session-store.mjs';
const usageBody = () => ({ok:true,schema:'promptplaza-skill-usage-v1',tier:'free',policy_version:'fixture-v1',
  quota_day:'2026-11-17',timezone:'Asia/Shanghai',resets_at:'2026-11-17T16:00:00.000Z',
  buckets:{search:{limit:2,used:1,reserved:0,remaining:1},creative:{limit:2,used:0,reserved:1,remaining:1}},execution:'NOT_RUN'});
const capabilityBody = (extra={}) => ({ok:true,schema:'promptplaza-skill-capabilities-v1',operations:['compile'],
  same_features_for_all_plans:true,execution:'NOT_RUN',requires_session_for_creative:true,
  admission_configured:false,packs:[{id:'product-series',title:'Product series',medium:'image'}],...extra});
function fake(body) {
  const requests=[];
  return {requests,call:async(url,options)=>{requests.push({url,auth:options.headers.Authorization});return new Response(JSON.stringify(body));}};
}

test('bootstrap persists proof before dispatch and reuses active identity',async()=>{
  const env={},stamp=Date.now(),token='ppg1_'+'a'.repeat(42)+'A';let value=null,claimed=0;
  const proof={token,created_at:stamp};
  const store={read:async()=>value,claim:async()=>{claimed++;value=proof;return proof;},activate:async(p)=>{assert.deepEqual(p,proof);value=p.token;return value;}};
  const calls=[];const fetchImpl=async(url,options)=>{calls.push([url,options]);return new Response(JSON.stringify(url.endsWith('capabilities')?
    capabilityBody({admission_configured:true,guest_session_supported:true,guest_bootstrap_supported:true}):
    (assert.equal(value,proof),{ok:true,schema:'promptplaza-skill-guest-session-v1',operation:'bootstrap',expires_at:stamp+60000,execution:'NOT_RUN'})));};
  await prepareGuestSession({env,guestStore:store,fetchImpl,now:()=>stamp});
  assert.equal(env.PROMPTPLAZA_GUEST_TOKEN,token);assert.equal(claimed,1);
  assert.equal(calls[1][1].headers.Authorization,'PromptPlazaBootstrap '+token);assert.equal(calls[1][1].body,undefined);
  const second={};await prepareGuestSession({env:second,guestStore:store,fetchImpl});
  assert.equal(second.PROMPTPLAZA_GUEST_TOKEN,token);assert.equal(calls.length,2);
  const api=fake(usageBody());await execute(['usage'],{env:second,fetchImpl:api.call});
  assert.equal(api.requests[0].auth,'PromptPlazaGuest '+token);
});
test('account precedence; missing capability or receipt recovery cannot issue a guest',async()=>{
  const store={read:async()=>null,claim:async()=>{throw Error('unexpected issuance');}};
  await prepareGuestSession({env:{PROMPTPLAZA_TOKEN:'account-token'},guestStore:store,fetchImpl:async()=>{throw Error('unexpected network');}});
  await assert.rejects(prepareGuestSession({env:{},guestStore:store,allowIssue:false}),{code:'SESSION_REQUIRED'});
  await assert.rejects(prepareGuestSession({env:{},guestStore:store,fetchImpl:fake(capabilityBody({admission_configured:true,guest_session_supported:true})).call}),{code:'SESSION_REQUIRED'});
});
test('exclusive claim, lost response, process reopen and retirement preserve identity',async()=>{
  const root=await mkdtemp(join(tmpdir(),'plaza-guest-'));
  try{
    const account=createSessionStore(join(root,'private')),directory=join(root,'private','guest');
    const guest=createSessionStore(directory,{guest:true});
    await account.write({schema:'promptplaza-session-v1',origin:'https://www.promptplaza.cn',token:'synthetic-session',created_at:Date.now()});
    const results=await Promise.allSettled([guest.claim(),guest.claim()]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    const proof=results.find(r=>r.status==='fulfilled').value;
    await assert.rejects(guest.read(),{code:'GUEST_SESSION_PENDING'});
    assert.deepEqual(await guest.read({bootstrap:true}),proof);
    await assert.rejects(guest.claim(),{code:'GUEST_SESSION_PENDING'});
    assert.equal(await account.read(),'synthetic-session');
    const requests=[];let lost=true;const expires=Date.now()+60000;
    const fetchImpl=async(url,opt)=>{
      if(url.endsWith('capabilities'))return new Response(JSON.stringify(capabilityBody({admission_configured:true,guest_session_supported:true,guest_bootstrap_supported:true})));
      requests.push(opt.headers.Authorization);
      if(lost){lost=false;throw Error('lost response');}
      return new Response(JSON.stringify({ok:true,schema:'promptplaza-skill-guest-session-v1',operation:'bootstrap',expires_at:expires,execution:'NOT_RUN'}));
    };
    const env={};await assert.rejects(prepareGuestSession({env,guestStore:guest,fetchImpl}),{code:'API_REQUEST_FAILED'});
    assert.equal(env.PROMPTPLAZA_GUEST_TOKEN,undefined);
    const reopened=createSessionStore(directory,{guest:true});
    await prepareGuestSession({env,guestStore:reopened,fetchImpl});
    assert.deepEqual(requests,Array(2).fill('PromptPlazaBootstrap '+proof.token));
    assert.equal(env.PROMPTPLAZA_GUEST_TOKEN,proof.token);assert.equal(await reopened.read(),proof.token);
    await reopened.write({schema:'promptplaza-guest-retired-v1'});
    await assert.rejects(guest.activate(proof,expires),{code:'GUEST_SESSION_RETIRED'});
    await assert.rejects(reopened.read({bootstrap:true}),{code:'GUEST_SESSION_RETIRED'});
  }finally{await rm(root,{recursive:true,force:true});}
});
test('malformed bootstrap response does not activate or reissue',async()=>{
  const proof={token:'ppg1_'+'b'.repeat(42)+'A',created_at:Date.now()};
  let writes=0,claims=0;const store={read:async()=>proof,claim:async()=>{claims++;},activate:async()=>{writes++;}};
  const fetchImpl=async(url)=>new Response(JSON.stringify(url.endsWith('capabilities')?
    capabilityBody({admission_configured:true,guest_session_supported:true,guest_bootstrap_supported:true}):
    {ok:true,schema:'promptplaza-skill-guest-session-v1',operation:'bootstrap',expires_at:Date.now()+60000,execution:'NOT_RUN',token:proof.token}));
  await assert.rejects(prepareGuestSession({env:{},guestStore:store,fetchImpl}),{code:'API_SKILL_CONTRACT_INVALID'});
  assert.equal(writes,0);assert.equal(claims,0);
});

test('v2 migration and expired generation replay preserve proof and advance only once',async()=>{
  const root=await mkdtemp(join(tmpdir(),'plaza-v2-'));
  try{
    const directory=join(root,'guest'),store=createSessionStore(directory,{guest:true});
    const proof=await store.claim();const legacy=await store.activate(proof,Date.now()+60000);
    const enrollments=[],exchanges=[];let lost=true,expireFirst=true;const deadline=Date.now()+86400000;
    const fetchImpl=async(url,opt)=>{
      if(url.endsWith('capabilities'))return new Response(JSON.stringify(capabilityBody({admission_configured:true,guest_session_supported:true,guest_bootstrap_supported:true,guest_recovery_v2_supported:true})));
      const base={ok:true,schema:'promptplaza-skill-guest-session-v1',execution:'NOT_RUN'};
      if(url.endsWith('/enroll')){
        enrollments.push(opt.headers.Authorization);
        return new Response(JSON.stringify({...base,operation:'enroll',generation:0,recovery_expires_at:deadline}));
      }
      assert.ok(url.endsWith('/exchange'));exchanges.push(opt.headers.Authorization);
      if(lost){lost=false;throw Error('response lost');}
      const n=Number(/ppg2_(\d+)_/.exec(opt.headers.Authorization)[1]);
      return new Response(JSON.stringify({...base,operation:'exchange',generation:n,expires_at:n===1&&expireFirst?Date.now()-1:Date.now()+60000,active:n!==1||!expireFirst}));
    };
    await assert.rejects(prepareGuestSession({env:{},guestStore:store,fetchImpl}),{code:'API_REQUEST_FAILED'});
    const reopened=createSessionStore(directory,{guest:true}),env={};
    await prepareGuestSession({env,guestStore:reopened,fetchImpl,allowIssue:false});
    assert.equal(enrollments.length,1);assert.ok(enrollments[0].startsWith('PromptPlazaEnroll '+legacy+' ppr2_'));
    assert.equal(exchanges.length,3);assert.equal(exchanges[0],exchanges[1]);assert.match(exchanges[2],/ ppg2_2_/);
    assert.match(env.PROMPTPLAZA_GUEST_TOKEN,/^ppg2_2_/);
    const api=fake(usageBody());await execute(['usage'],{env,fetchImpl:api.call});
    assert.equal(api.requests[0].auth,'PromptPlazaGuestV2 '+env.PROMPTPLAZA_GUEST_TOKEN);
    const state=await reopened.readV2();await reopened.write({schema:'promptplaza-guest-retired-v1'});
    await assert.rejects(reopened.acceptV2Access(state,{generation:2,expires_at:Date.now()+60000,active:true}),{code:'GUEST_SESSION_RETIRED'});
  }finally{await rm(root,{recursive:true,force:true});}
});
test('concurrent v2 enrollment and generation proposals converge on one stored proof',async()=>{
  const root=await mkdtemp(join(tmpdir(),'plaza-v2-'));
  try{
    const store=createSessionStore(join(root,'guest'),{guest:true}),p=await store.claim();
    const legacy=await store.activate(p,Date.now()+60000);
    const [a,b]=await Promise.all([store.claimV2(legacy),store.claimV2(legacy)]);
    assert.equal(a.recoveryToken,b.recoveryToken);
    await store.acceptV2Enrollment(a,{generation:0,recovery_expires_at:Date.now()+86400000});
    const [x,y]=await Promise.all([store.claimV2Access(),store.claimV2Access()]);
    assert.equal(x.proposal.token,y.proposal.token);assert.equal(x.proposal.generation,1);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('explicit guest transfer requires terminal confirmation and valid receipt before local retirement',async()=>{
  const recoveryToken='ppr2_'+'a'.repeat(42)+'A',calls=[],accountToken='fixture-account';
  const guestStore={readV2:async()=>({enrollment:{expires_at:Date.now()+60000},recoveryToken}),write:async r=>calls.push(['retire',r])};
  const sessionStore={write:async r=>calls.push(['account',r.token])};
  const credentials={email:'fixture@example.invalid',password:'Synthetic123',transferConfirmed:true};
  const fetchImpl=async(url,opt)=>{
    if(url.endsWith('capabilities'))return new Response(JSON.stringify(capabilityBody({admission_configured:true,guest_transfer_supported:true})));
    if(url.endsWith('/verify'))return new Response(JSON.stringify({token:accountToken}));
    assert.ok(url.endsWith('/guest/transfer'));assert.equal(opt.headers.Authorization,'Bearer '+accountToken);
    assert.deepEqual(JSON.parse(opt.body),{consent:'transfer-settled-quota-v1',recovery_token:recoveryToken});calls.push(['transfer']);
    return new Response(JSON.stringify({ok:true,schema:'promptplaza-skill-guest-transfer-v1',quota_day:'2026-11-26',carried:{search:49,creative:9},execution:'NOT_RUN',private:recoveryToken}));
  };
  await assert.rejects(execute(['login','--transfer-guest','yes'],{env:{},sessionStore,guestStore,fetchImpl,credentials:{...credentials,transferConfirmed:false}}),{code:'HUMAN_TERMINAL_REQUIRED'});
  assert.deepEqual(calls,[]);
  const result=await execute(['login','--transfer-guest','yes'],{env:{},sessionStore,guestStore,fetchImpl,credentials});
  assert.deepEqual(result.guest_transfer,{quota_day:'2026-11-26',carried:{search:49,creative:9}});
  assert.deepEqual(calls,[['account',accountToken],['transfer'],['retire',{schema:'promptplaza-guest-retired-v1'}]]);
  assert.ok(!JSON.stringify(result).includes(recoveryToken));
});
test('uncertain transfer preserves guest recovery state and saved account for explicit retry',async()=>{
  let saved=0,retired=0;
  const guestStore={readV2:async()=>({enrollment:{},recoveryToken:'ppr2_'+'a'.repeat(42)+'A'}),write:async()=>retired++};
  const sessionStore={write:async()=>saved++};
  const fetchImpl=async url=>{
    if(url.endsWith('capabilities'))return new Response(JSON.stringify(capabilityBody({admission_configured:true,guest_transfer_supported:true})));
    if(url.endsWith('/verify'))return new Response(JSON.stringify({token:'fixture-account'}));
    throw Error('lost response');
  };
  await assert.rejects(execute(['login','--transfer-guest','yes'],{env:{},sessionStore,guestStore,fetchImpl,credentials:{email:'fixture@example.invalid',password:'Synthetic123',transferConfirmed:true}}),{code:'API_REQUEST_FAILED'});
  assert.equal(saved,1);assert.equal(retired,0);
});
