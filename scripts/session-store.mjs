// SPDX-License-Identifier: Apache-2.0
// Local credential persistence only; no network or private service implementation.
import { constants } from 'node:fs';
import { open, lstat, unlink, mkdir, rename, link, opendir , rmdir} from 'node:fs/promises';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const DEFAULT_API = 'https://www.promptplaza.cn';
export const GUEST_TOKEN = /^ppg1_[A-Za-z0-9_-]{43}$/;
export const BOOTSTRAP_TOKEN = /^ppg1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const RECOVERY_TOKEN=/^ppr2_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const ACCESS_TOKEN=/^ppg2_([1-9][0-9]{0,5})_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const DAY=86400000, MAX_LOCAL_GENERATION=4096;
const epoch=n=>Number.isSafeInteger(n)&&n>=946684800000&&n<=4102444800000;
const digest=token=>createHash('sha256').update('promptplaza-local-bootstrap-v1\0'+token).digest('hex');
function failure(code) { const e = new Error(code); e.code = code; return e; }

async function windowsSessionData(bytes, decrypt=false,{purpose='session'}={}){
  if(!['session','journal-record'].includes(purpose))throw failure('SESSION_STORE_UNSAFE');
  const record=purpose==='journal-record',maxBytes=record?10*1024*1024:8192;
  if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>maxBytes)throw failure('SESSION_STORE_UNSAFE');
  const systemRoot=process.env.SystemRoot;
  if(!systemRoot||!isAbsolute(systemRoot))throw failure('SESSION_STORE_UNSAFE');
  const script=`$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;
    $v=[Console]::In.ReadToEnd() | ConvertFrom-Json;
    $b=[Convert]::FromBase64String($v.data);
    if($b.Length -gt ${maxBytes}){throw 'SIZE'};
    $scope=[Security.Cryptography.DataProtectionScope]::CurrentUser;
    $entropy=[Text.Encoding]::UTF8.GetBytes('${record?'PromptPlaza local journal record v1':'PromptPlaza local session v1'}');
    if($v.decrypt){$out=[Security.Cryptography.ProtectedData]::Unprotect($b,$entropy,$scope)}
    else{$out=[Security.Cryptography.ProtectedData]::Protect($b,$entropy,$scope)};
    [Console]::Out.Write([Convert]::ToBase64String($out));`;
  return new Promise((accept,reject)=>{
    const child=spawn(join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
      {cwd:systemRoot,env:{SystemRoot:systemRoot,WINDIR:systemRoot},windowsHide:true,stdio:['pipe','pipe','ignore']});
    let output='',settled=false;
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);if(error){child.kill();reject(error);}else accept(value);};
    const timer=setTimeout(()=>{child.kill();finish(failure('SESSION_STORE_UNSAFE'));},record?30000:5000);
    child.on('error',()=>finish(failure('SESSION_STORE_UNSAFE')));
    child.stdin.on('error',()=>finish(failure('SESSION_STORE_UNSAFE')));
    child.stdout.on('data',chunk=>{output+=chunk.toString('ascii');if(output.length>(record?14*1024*1024:16384)){child.kill();finish(failure('SESSION_STORE_UNSAFE'));}});
    child.on('close',code=>{
      if(code!==0||!output||! /^[A-Za-z0-9+/]+={0,2}$/.test(output)||output.length%4!==0)return finish(failure('SESSION_STORE_UNSAFE'));
      finish(null,Buffer.from(output,'base64'));
    });
    child.stdin.end(JSON.stringify({decrypt,data:bytes.toString('base64')}));
  });
}

// Native Windows candidate primitive, domain-separated from login tokens.
 // No plaintext fallback, no arbitrary paths, no implicit journal activation.
 // The current-user DPAPI envelope is not a substitute for NTFS ACLs or
 // crash-safe publication. Full Windows journal remains disabled.
export async function protectWindowsRecord(value,{decrypt=false}={}){
 if(process.platform!=='win32')throw failure('JOURNAL_PLATFORM_UNSUPPORTED');
 const max=9*1024*1024, cipherMax=10*1024*1024;
 if(decrypt){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2||
    value.schema!=='promptplaza-windows-protected-record-v1'||typeof value.protected!=='string'||
    value.protected.length>Math.ceil(cipherMax/3)*4||! /^[A-Za-z0-9+/]+={0,2}$/.test(value.protected)||value.protected.length%4!==0)throw failure('JOURNAL_INVALID');
  const cipher=Buffer.from(value.protected,'base64');
  if(cipher.length>cipherMax||cipher.toString('base64')!==value.protected)throw failure('JOURNAL_INVALID');
  const clear=await windowsSessionData(cipher,true,{purpose:'journal-record'});
  if(clear.length<1||clear.length>max)throw failure('JOURNAL_INVALID');
  let raw,v;try{raw=new TextDecoder('utf-8',{fatal:true}).decode(clear);v=JSON.parse(raw);}catch{throw failure('JOURNAL_INVALID');}
  if(!v||typeof v!=='object'||Array.isArray(v)||JSON.stringify(v)!==raw)throw failure('JOURNAL_INVALID');
  return v;
 }
 if(!value||typeof value!=='object'||Array.isArray(value))throw failure('JOURNAL_INVALID');
 const raw=Buffer.from(JSON.stringify(value),'utf8');
 if(raw.length>max)throw failure('JOURNAL_INVALID');
 const cipher=await windowsSessionData(raw,false,{purpose:'journal-record'});
 if(cipher.length<1||cipher.length>cipherMax)throw failure('JOURNAL_INVALID');
 return {schema:'promptplaza-windows-protected-record-v1',protected:cipher.toString('base64')};
}

// Windows immutable encrypted file backend candidate. It deliberately does
// not create/chmod directories, dispatch requests, or turn
// on the Windows journal. Provisioning and native durability acceptance are
// separate gates. The threat boundary excludes a hostile same-user/admin.
const WIN_RECORD_MAX=14*1024*1024;
const WIN_RECORD_SCRIPT=String.raw`
$ErrorActionPreference='Stop'
$v=[Console]::In.ReadToEnd() | ConvertFrom-Json
$root=[string]$v.root
if($root -notmatch '^[A-Za-z]:\\[^\\].*$' -or $root.Substring(2).Contains(':') -or $root.EndsWith('\') -or $root.Contains('/')){throw 'PATH'}
if([IO.Path]::GetFullPath($root) -cne $root){throw 'PATH'}
$drive=New-Object IO.DriveInfo($root.Substring(0,3))
if($drive.DriveType -ne [IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS'){throw 'VOLUME'}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$allowed=@($sid,'S-1-5-18','S-1-5-32-544')
function Guard($path,$directory,$private){
  $a=[IO.File]::GetAttributes($path)
  if(($a -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'REPARSE'}
  if((($a -band [IO.FileAttributes]::Directory) -ne 0) -ne $directory){throw 'TYPE'}
  if($private){
    $acl=Get-Acl -LiteralPath $path
    if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid){throw 'OWNER'}
    if($directory -and -not $acl.AreAccessRulesProtected){throw 'INHERITANCE'}
    $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    $full=$false
    foreach($r in $rules){
      if($r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $allowed -notcontains $r.IdentityReference.Value){throw 'ACL'}
      if($r.IdentityReference.Value -eq $sid -and ($r.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl -and ($r.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0){$full=$true}
    }
    if(-not $full){throw 'ACL'}
  }
}
$p=$root
while(-not [string]::IsNullOrEmpty($p)){Guard $p $true ($p -ceq $root);$p=[IO.Path]::GetDirectoryName($p)}
$name=[string]$v.name
if($name -cnotmatch '^[a-f0-9]{64}\.record$'){throw 'NAME'}
$target=[IO.Path]::Combine($root,$name)
function MissingFile($e){
  return ($e -is [IO.FileNotFoundException] -or $e.InnerException -is [IO.FileNotFoundException])
}
function ReadRecord($path){
  try{Guard $path $false $true}catch{if(MissingFile $_.Exception){return $null};throw}
  $f=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
  try{
    $n=$f.Length
    if($n -lt 1 -or $n -gt 14680064){throw 'SIZE'}
    $b=New-Object byte[] ([int]$n)
    $at=0
    while($at -lt $b.Length){$got=$f.Read($b,$at,$b.Length-$at);if($got -le 0){throw 'SHORT'};$at+=$got}
    if($f.ReadByte() -ne -1){throw 'SIZE'}
    return [Convert]::ToBase64String($b)
  }finally{$f.Dispose()}
}
# One persistent private lock file for this store. The kernel closes the
# exclusive handle on process death. Never unlink this file to break a lock.
$lockPath=[IO.Path]::Combine($root,'.record-store.lock')
$lock=$null
try{
  $exists=$true
  try{Guard $lockPath $false $true}catch{if(MissingFile $_.Exception){$exists=$false}else{throw}}
  try{
    if($exists){$lock=[IO.File]::Open($lockPath,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}
    else{$lock=[IO.File]::Open($lockPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}
  }catch{
    $e=$_.Exception
    if($null -ne $e.InnerException){$e=$e.InnerException}
    # Only sharing/lock violations and a concurrent create are retryable.
    if($e -is [IO.IOException] -and @(32,33,80,183) -contains ($e.HResult -band 65535)){[Console]::Out.Write('BUSY');exit 0}
    throw
  }
  Guard $lockPath $false $true
  if($lock.Length -ne 0){throw 'LOCK'}
  function Revision($encoded){
    if($null -eq $encoded){return 'ABSENT'}
    $sha=[Security.Cryptography.SHA256]::Create()
    try{return ([BitConverter]::ToString($sha.ComputeHash([Convert]::FromBase64String($encoded)))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
  }
  $prior=ReadRecord $target
  if($v.op -ceq 'read'){
    if($null -eq $prior){[Console]::Out.Write('ABSENT')}
    else{[Console]::Out.Write('DATA:'+$prior)}
  }elseif($v.op -ceq 'publish' -or $v.op -ceq 'cas'){
    $cas=$v.op -ceq 'cas'
    if($cas){
      if($name -cnotmatch '^[a-f0-9]{64}\.record$' -or ([string]$v.expected -cnotmatch '^(ABSENT|[a-f0-9]{64})$')){throw 'REVISION'}
      if((Revision $prior) -cne [string]$v.expected){[Console]::Out.Write('MISMATCH');exit 0}
    }elseif($null -ne $prior){[Console]::Out.Write('EXISTS');exit 0}
    $b=[Convert]::FromBase64String([string]$v.data)
    if($b.Length -lt 1 -or $b.Length -gt 14680064){throw 'SIZE'}
    $temp=[IO.Path]::Combine($root,[Guid]::NewGuid().ToString('N')+'.tmp')
    $owned=$false
    try{
      $f=[IO.FileStream]::new($temp,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough)
      $owned=$true
      try{$f.Write($b,0,$b.Length);$f.Flush($true)}finally{$f.Dispose()}
      Guard $temp $false $true
      if($cas -and $null -ne $prior){
        [IO.File]::Replace($temp,$target,[NullString]::Value,$false)
      }else{[IO.File]::Move($temp,$target)}
      $owned=$false
      $saved=ReadRecord $target
      if($saved -cne [string]$v.data){throw 'READBACK'}
      if($cas){[Console]::Out.Write('UPDATED')}
      else{[Console]::Out.Write('CREATED')}
    }finally{if($owned){[IO.File]::Delete($temp)}}
  }else{throw 'OP'}
}finally{if($null -ne $lock){$lock.Dispose()}}
`;
async function windowsRecordIO(root,name,op,data,expected){
 if(process.platform!=='win32')throw failure('JOURNAL_PLATFORM_UNSUPPORTED');
 const systemRoot=process.env.SystemRoot;
 if(!systemRoot||!isAbsolute(systemRoot))throw failure('JOURNAL_UNSAFE');
 return new Promise((accept,reject)=>{
  const child=spawn(join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
   ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(WIN_RECORD_SCRIPT,'utf16le').toString('base64')],
   {cwd:systemRoot,env:{SystemRoot:systemRoot,WINDIR:systemRoot},windowsHide:true,stdio:['pipe','pipe','ignore']});
  let out='',done=false;
  const finish=(e,v)=>{if(done)return;done=true;clearTimeout(timer);if(e){child.kill();reject(e);}else accept(v);};
  const timer=setTimeout(()=>finish(failure('JOURNAL_UNSAFE')),30000);
  child.on('error',()=>finish(failure('JOURNAL_UNSAFE')));
  child.stdin.on('error',()=>finish(failure('JOURNAL_UNSAFE')));
  child.stdout.on('data',b=>{out+=b.toString('ascii');if(out.length>Math.ceil(WIN_RECORD_MAX/3)*4+8)finish(failure('JOURNAL_UNSAFE'));});
  child.on('close',code=>{
   if(code!==0)return finish(failure('JOURNAL_UNSAFE'));
   if(out==='BUSY')return finish(failure('JOURNAL_BUSY'));
   if(op==='cas'&&['UPDATED','MISMATCH'].includes(out))return finish(null,out==='UPDATED');
   if(op==='publish'&&['CREATED','EXISTS'].includes(out))return finish(null,out==='CREATED');
   if(op==='read'&&out==='ABSENT')return finish(null,null);
   if(op==='read'&&out.startsWith('DATA:')){
    const raw=out.slice(5),b=Buffer.from(raw,'base64');
    if(b.length>=1&&b.length<=WIN_RECORD_MAX&&b.toString('base64')===raw)return finish(null,b);
   }
   finish(failure('JOURNAL_UNSAFE'));
  });
  child.stdin.end(JSON.stringify({root,name,op,...(data?{data:data.toString('base64')}:{}) ,...(op==='cas'?{expected:expected??'ABSENT'}:{})}));
 });
}
// Record identity is inside authenticated DPAPI plaintext, not merely a
// filename. A copied ciphertext from another scope/key/kind fails closed.
// The adapter form is used only for synthetic tests, never selected by CLI.
export function createBoundRecordCodec(protect){
 if(typeof protect!=='function')throw failure('JOURNAL_INVALID');
 function identity(scope,kind,id){
  if(!journalScope(scope)||!['intent','dispatch','cache'].includes(kind)||!journalId(id))throw failure('JOURNAL_INVALID');
  return {scope,kind,id,name:journalHash(JSON.stringify([scope,kind,id]))+'.record'};
 }
 return Object.freeze({identity,async encode(scope,kind,id,value){
  const k=identity(scope,kind,id);
  if(!value||typeof value!=='object'||Array.isArray(value))throw failure('JOURNAL_INVALID');
  const wrapped={schema:'promptplaza-bound-record-v1',scope:k.scope,kind:k.kind,id:k.id,value};
  return protect(wrapped);
 },async decode(scope,kind,id,envelope){
  const k=identity(scope,kind,id),v=await protect(envelope,{decrypt:true});
  if(!v||Object.keys(v).length!==5||v.schema!=='promptplaza-bound-record-v1'||v.scope!==k.scope||v.kind!==k.kind||v.id!==k.id||
     !v.value||typeof v.value!=='object'||Array.isArray(v.value))throw failure('JOURNAL_INVALID');
  return v.value;
 }});
}
// Candidate adapter contract. The compare token names the exact encrypted
// bytes observed by the reader. The native adapter MUST compare and publish
// under the same exclusive kernel handle. No fallback to a read-then-write.
export function createVersionedRecordStore(codec,io){
 if(!codec||typeof codec.identity!=='function'||typeof codec.encode!=='function'||typeof codec.decode!=='function'||typeof io!=='function')throw failure('JOURNAL_INVALID');
 const revision=raw=>createHash('sha256').update(raw).digest('hex');
 async function readVersioned(scope,kind,id){
  const k=codec.identity(scope,kind,id),raw=await io(k.name,'read');
  if(raw===null)return null;
  if(!Buffer.isBuffer(raw)||raw.length<1||raw.length>WIN_RECORD_MAX)throw failure('JOURNAL_INVALID');
  let text,v;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw);v=JSON.parse(text);}catch{throw failure('JOURNAL_INVALID');}
  if(JSON.stringify(v)!==text)throw failure('JOURNAL_INVALID');
  return {revision:revision(raw),value:await codec.decode(scope,kind,id,v)};
 }
 async function encode(scope,kind,id,value){
  const envelope=await codec.encode(scope,kind,id,value),raw=Buffer.from(JSON.stringify(envelope),'utf8');
  if(raw.length<1||raw.length>WIN_RECORD_MAX)throw failure('JOURNAL_INVALID');
  return raw;
 }
 async function read(scope,kind,id){const r=await readVersioned(scope,kind,id);return r===null?null:r.value;}
 return Object.freeze({read,readVersioned,async publish(scope,kind,id,value){
  const k=codec.identity(scope,kind,id);
  if(kind==='cache')throw failure('JOURNAL_INVALID'); // use CAS for mutable records
  const raw=await encode(scope,kind,id,value),created=await io(k.name,'publish',raw);
  if(typeof created!=='boolean')throw failure('JOURNAL_UNSAFE');
  const saved=await read(scope,kind,id);
  if(saved===null||JSON.stringify(saved)!==JSON.stringify(value))throw failure('JOURNAL_CONFLICT');
  return {created};
 },async compareAndSwap(scope,kind,id,expected,value){
  if(kind!=='cache'||(expected!==null&&(typeof expected!=='string'||! /^[a-f0-9]{64}$/.test(expected))))throw failure('JOURNAL_INVALID');
  const k=codec.identity(scope,kind,id);
  // Validate the existing ciphertext identity before authorizing replacement.
  // The native CAS rechecks the exact bytes under its own exclusive handle.
  const prior=await readVersioned(scope,kind,id);
  if((prior?.revision??null)!==expected)return {updated:false};
  const raw=await encode(scope,kind,id,value),next=revision(raw);
  if(next===expected)throw failure('JOURNAL_INVALID');
  const updated=await io(k.name,'cas',raw,expected);
  if(typeof updated!=='boolean')throw failure('JOURNAL_UNSAFE');
  return updated?{updated:true,revision:next}:{updated:false};
 }});
}
export function createWindowsRecordStore(directory){
 if(process.platform!=='win32')throw failure('JOURNAL_PLATFORM_UNSUPPORTED');
 if(typeof directory!=='string'||!isAbsolute(directory)||resolve(directory)!==directory||directory.length>180)throw failure('JOURNAL_UNSAFE');
 return createVersionedRecordStore(createBoundRecordCodec(protectWindowsRecord),
  (name,op,data,expected)=>windowsRecordIO(directory,name,op,data,expected));
}

// Session storage is separate from the open Skill and every project checkout.
export function createSessionStore(directory,{guest=false}={}){
  const dir=resolve(directory),file=resolve(dir,'session.json'),grantFile=resolve(dir,'grant.json');
  const windows=process.platform==='win32';
  async function guard(create=false){
    if(create)await mkdir(dir,{recursive:true,mode:0o700});
    let path=dir;
    while(true){
      const st=await lstat(path);
      if(st.isSymbolicLink()||!st.isDirectory())throw failure('SESSION_STORE_UNSAFE');
      if(!windows&&path===dir&&((st.mode&0o077)!==0||typeof process.getuid==='function'&&st.uid!==process.getuid()))throw failure('SESSION_STORE_UNSAFE');
      const next=dirname(path);if(next===path)break;path=next;
    }
  }
  async function readRecord(target){
      let handle;
      try{
        await guard();
        const entry=await lstat(target);
        if(entry.isSymbolicLink()||!entry.isFile())throw failure('SESSION_STORE_UNSAFE');
        handle=await open(target,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
        const st=await handle.stat();
        if(!st.isFile()||(!windows&&(st.mode&0o077)!==0)||st.size>(windows?16384:4096)||typeof process.getuid==='function'&&st.uid!==process.getuid())throw failure('SESSION_STORE_UNSAFE');
        let value=JSON.parse(await handle.readFile('utf8'));
        if(guest&&target===file&&value.schema==='promptplaza-guest-pending-v1')throw failure('GUEST_SESSION_PENDING');
        if(windows){
          if(value.schema!=='promptplaza-session-dpapi-v1'||typeof value.protected!=='string'||
            value.protected.length>12000||! /^[A-Za-z0-9+/]+={0,2}$/.test(value.protected)||value.protected.length%4!==0)throw failure('INVALID_SESSION');
          const clear=await windowsSessionData(Buffer.from(value.protected,'base64'),true);
          if(clear.length>4096)throw failure('INVALID_SESSION');
          value=JSON.parse(clear.toString('utf8'));
        }
        return value;
      }catch(error){if(error.code==='ENOENT')return null;if(['SESSION_STORE_UNSAFE','GUEST_SESSION_PENDING'].includes(error.code))throw error;throw failure('INVALID_SESSION');}
      finally{await handle?.close();}
  }
  async function saveRecord(target,value,exclusive=false){
    await guard(true);
    let encoded=JSON.stringify(value);
    if(Buffer.byteLength(encoded)>4096)throw failure('INVALID_SESSION');
    if(windows)encoded=JSON.stringify({schema:'promptplaza-session-dpapi-v1',
      protected:(await windowsSessionData(Buffer.from(encoded,'utf8'))).toString('base64')});
    const temporary=resolve(dir,'session-'+randomUUID()+'.tmp');let handle;
    try{
      handle=await open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|(constants.O_NOFOLLOW||0),0o600);
      await handle.writeFile(encoded);await handle.sync();await handle.close();handle=null;
      if(exclusive)await link(temporary,target);else await rename(temporary,target);
      // POSIX directory sync makes the published credential durable before network dispatch.
      if(!windows){const parent=await open(dir,constants.O_RDONLY|(constants.O_DIRECTORY||0));try{await parent.sync();}finally{await parent.close();}}
    }catch(error){if(error.code==='EEXIST'&&exclusive)throw failure('GUEST_SESSION_PENDING');throw failure('SESSION_STORE_UNSAFE');}
    finally{await handle?.close();await unlink(temporary).catch(()=>{});}
  }
  async function read({strict=false,bootstrap=false}={}){
    const value=await readRecord(file);
    if(value===null)return null;
    const stamp=Date.now();
    if(guest){
      if(value.schema==='promptplaza-guest-retired-v1')throw failure('GUEST_SESSION_RETIRED');
      if(value.origin!==DEFAULT_API||typeof value.token!=='string'||!GUEST_TOKEN.test(value.token)||
         !Number.isSafeInteger(value.created_at)||value.created_at>stamp)throw failure('INVALID_SESSION');
      if(value.schema==='promptplaza-guest-bootstrap-v1'){
        if(!BOOTSTRAP_TOKEN.test(value.token))throw failure('INVALID_SESSION');
        const receipt=await readRecord(grantFile);
        if(receipt===null){
          if(stamp-value.created_at>=DAY)throw failure('GUEST_SESSION_EXPIRED');
          if(!bootstrap)throw failure('GUEST_SESSION_PENDING');
          return Object.freeze({token:value.token,created_at:value.created_at});
        }
        if(receipt.schema!=='promptplaza-guest-grant-v1'||receipt.digest!==digest(value.token)||
           !Number.isSafeInteger(receipt.accepted_at)||receipt.accepted_at<value.created_at||receipt.accepted_at>stamp||
           receipt.accepted_at-value.created_at>=DAY||!Number.isSafeInteger(receipt.expires_at)||
           receipt.expires_at>receipt.accepted_at+DAY||receipt.expires_at<=receipt.accepted_at)
          throw failure('INVALID_SESSION');
        if(receipt.expires_at<=stamp)throw failure('GUEST_SESSION_EXPIRED');
        return value.token;
      }
      if(value.schema!=='promptplaza-guest-session-v1'||!Number.isSafeInteger(value.expires_at)||
         value.expires_at>value.created_at+DAY)throw failure('INVALID_SESSION');
      if(value.expires_at<=stamp)throw failure('GUEST_SESSION_EXPIRED');
      return value.token;
    }
    if(value.schema!=='promptplaza-session-v1'||value.origin!==DEFAULT_API||
      !/^[A-Za-z0-9_-]{8,256}$/.test(value.token||'')||!Number.isSafeInteger(value.created_at)||
      value.created_at>stamp||stamp-value.created_at>8*3600000){if(strict)throw failure('INVALID_SESSION');return null;}
    return value.token;
  }
  const enrollFile=resolve(dir,'v2-enrollment.json'),enrollGrantFile=resolve(dir,'v2-enrollment-grant.json');
  const accessFile=n=>resolve(dir,'v2-access-'+n+'.json'),accessGrantFile=n=>resolve(dir,'v2-grant-'+n+'.json');
  async function readV2(){
    if(!guest)throw failure('INVALID_SESSION');
    const proof=await readRecord(enrollFile);
    if(proof===null)return null;
    const base=await readRecord(file),stamp=Date.now();
    if(base?.schema==='promptplaza-guest-retired-v1')throw failure('GUEST_SESSION_RETIRED');
    if(!['promptplaza-guest-bootstrap-v1','promptplaza-guest-session-v1'].includes(base?.schema)||
       base.origin!==DEFAULT_API||!GUEST_TOKEN.test(base.token||'')||
       proof.schema!=='promptplaza-guest-enrollment-v2'||proof.legacy_digest!==digest(base.token)||
       !RECOVERY_TOKEN.test(proof.recovery_token||'')||!epoch(proof.created_at)||proof.created_at>stamp)
      throw failure('INVALID_SESSION');
    const state={legacyToken:base.token,recoveryToken:proof.recovery_token,enrollment:null,proposal:null,grant:null};
    const receipt=await readRecord(enrollGrantFile);
    if(receipt!==null){
      if(receipt.schema!=='promptplaza-guest-enrollment-grant-v2'||receipt.digest!==digest(state.recoveryToken)||
         !epoch(receipt.expires_at)||receipt.expires_at<=proof.created_at||receipt.expires_at>stamp+365*DAY)
        throw failure('INVALID_SESSION');
      state.enrollment=receipt;
    }
    // Immutable per-generation files avoid last-writer-wins races. Bounded enumeration;
    // compaction is a separate release gate. A missing intermediate receipt is corruption.
    let max=0,count=0;const proposals=new Set(),grants=new Set();
    for await(const entry of await opendir(dir)){
      if(++count>2*MAX_LOCAL_GENERATION+32)throw failure('GUEST_STATE_LIMIT');
      const m=/^v2-(access|grant)-([1-9][0-9]{0,5})\.json$/.exec(entry.name);
      if(!m)continue;
      const n=Number(m[2]);if(!entry.isFile()||n>MAX_LOCAL_GENERATION)throw failure('INVALID_SESSION');
      (m[1]==='access'?proposals:grants).add(n);max=Math.max(max,n);
    }
    if(max&&!state.enrollment)throw failure('INVALID_SESSION');
    for(let n=1;n<=max;n++)if(!proposals.has(n)||(n<max&&!grants.has(n)))throw failure('INVALID_SESSION');
    if(max){
      const p=await readRecord(accessFile(max));
      if(p?.schema!=='promptplaza-guest-access-v2'||p.generation!==max||Number(ACCESS_TOKEN.exec(p.token||'')?.[1])!==max||
         p.recovery_digest!==digest(state.recoveryToken))throw failure('INVALID_SESSION');
      state.proposal=p;
      const g=await readRecord(accessGrantFile(max));
      if(g!==null){
        if(g.schema!=='promptplaza-guest-access-grant-v2'||g.generation!==max||g.digest!==digest(p.token)||
           !epoch(g.expires_at)||g.expires_at>state.enrollment.expires_at||g.expires_at>stamp+DAY||typeof g.active!=='boolean')
          throw failure('INVALID_SESSION');
        state.grant=g;
      }
    }
    // Recheck retirement after reading the independent records.
    if((await readRecord(file))?.schema==='promptplaza-guest-retired-v1')throw failure('GUEST_SESSION_RETIRED');
    return state;
  }
  async function publish(target,value){
    try{await saveRecord(target,value,true);}catch(error){if(error.code!=='GUEST_SESSION_PENDING')throw error;}
  }
  async function claimV2(legacyToken){
    const old=await readV2();if(old)return old;
    if(await read()!==legacyToken||!GUEST_TOKEN.test(legacyToken||''))throw failure('INVALID_SESSION');
    await publish(enrollFile,{schema:'promptplaza-guest-enrollment-v2',legacy_digest:digest(legacyToken),
      recovery_token:'ppr2_'+randomBytes(32).toString('base64url'),created_at:Date.now()});
    return readV2();
  }
  async function acceptV2Enrollment(state,grant){
    const current=await readV2();
    if(!current||current.recoveryToken!==state.recoveryToken)throw failure('INVALID_SESSION');
    if(!current.enrollment){
      if(grant.generation!==0||!epoch(grant.recovery_expires_at)||grant.recovery_expires_at<=Date.now()||
         grant.recovery_expires_at>Date.now()+365*DAY)throw failure('INVALID_SESSION');
      await publish(enrollGrantFile,{schema:'promptplaza-guest-enrollment-grant-v2',digest:digest(state.recoveryToken),expires_at:grant.recovery_expires_at});
    }
    const saved=await readV2();
    if(saved.enrollment?.expires_at!==grant.recovery_expires_at)throw failure('INVALID_SESSION');
    return saved;
  }
  async function claimV2Access(){
    const current=await readV2();
    if(!current?.enrollment||current.enrollment.expires_at<=Date.now())throw failure('GUEST_SESSION_EXPIRED');
    if(current.proposal&&(!current.grant||(current.grant.active&&current.grant.expires_at>Date.now())))return current;
    const n=(current.proposal?.generation||0)+1;
    if(n>MAX_LOCAL_GENERATION)throw failure('GUEST_STATE_LIMIT');
    await publish(accessFile(n),{schema:'promptplaza-guest-access-v2',generation:n,recovery_digest:digest(current.recoveryToken),
      token:'ppg2_'+n+'_'+randomBytes(32).toString('base64url')});
    return readV2();
  }
  async function acceptV2Access(state,grant){
    const current=await readV2(),p=state.proposal;
    if(!current?.proposal||current.recoveryToken!==state.recoveryToken||current.proposal.token!==p?.token)
      throw failure('SKILL_GUEST_GENERATION_CONFLICT');
    if(grant.generation!==p.generation||!epoch(grant.expires_at)||grant.expires_at>current.enrollment.expires_at||
       grant.expires_at>Date.now()+DAY||typeof grant.active!=='boolean')throw failure('INVALID_SESSION');
    await publish(accessGrantFile(p.generation),{schema:'promptplaza-guest-access-grant-v2',generation:p.generation,
      digest:digest(p.token),expires_at:grant.expires_at,active:grant.active});
    const saved=await readV2();
    if(saved.proposal?.token!==p.token||saved.grant?.expires_at!==grant.expires_at)throw failure('SKILL_GUEST_GENERATION_CONFLICT');
    return saved;
  }
  return {
    read,readV2,claimV2,acceptV2Enrollment,claimV2Access,acceptV2Access,
    async claim(){
      if(!guest)throw failure('INVALID_SESSION');
      const value={schema:'promptplaza-guest-bootstrap-v1',origin:DEFAULT_API,token:'ppg1_'+randomBytes(32).toString('base64url'),created_at:Date.now()};
      await saveRecord(file,value,true);
      return Object.freeze({token:value.token,created_at:value.created_at});
    },
    async activate(proof,expiresAt){
      if(!guest||typeof proof?.token!=='string'||!BOOTSTRAP_TOKEN.test(proof.token))throw failure('INVALID_SESSION');
      const current=await read({bootstrap:true});
      if(typeof current==='string'){
        if(current!==proof.token)throw failure('INVALID_SESSION');
        return current;
      }
      const stamp=Date.now();
      if(current?.token!==proof.token||current.created_at!==proof.created_at||stamp-current.created_at>=DAY||
         !Number.isSafeInteger(expiresAt)||expiresAt<=stamp||expiresAt>stamp+DAY)throw failure('INVALID_SESSION');
      // An in-flight activation never replaces session.json; retirement stays authoritative.
      const receipt={schema:'promptplaza-guest-grant-v1',digest:digest(proof.token),accepted_at:stamp,expires_at:expiresAt};
      try{await saveRecord(grantFile,receipt,true);}catch(error){if(error.code!=='GUEST_SESSION_PENDING')throw error;}
      const active=await read();
      if(active!==proof.token)throw failure('INVALID_SESSION');
      return active;
    },
    async write(value){
      if(guest&&value?.schema!=='promptplaza-guest-retired-v1')throw failure('INVALID_SESSION');
      await saveRecord(file,value);
    },
    async clear(){if(guest)throw failure('INVALID_SESSION');try{await guard();await unlink(file);}catch(error){if(error.code!=='ENOENT')throw error;}},
  };
}

// Opt-in Linux/WSL local intent journal. Private OS permissions, not encrypted at rest.
// No automatic dispatch, replacement, enumeration of other accounts or plaintext fallback on Windows.
const JOURNAL_LIMIT=240*1024, CACHE_LIMIT=9*1024*1024;
const JOURNAL_MAX_RECORDS=512,JOURNAL_MAX_INTENT_BYTES=16*1024*1024;
const journalScope=v=>typeof v==='string'&&/^pcs1_[A-Za-z0-9_-]{43}$/.test(v);
const journalId=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/.test(v);
const journalHash=v=>createHash('sha256').update(v,'utf8').digest('hex');
export function createRequestJournal(directory){
 const root=resolve(directory),base=join(root,'request-journal-v1');
 function check(scope,id){
  if(process.platform!=='linux'||typeof process.getuid!=='function'||!constants.O_NOFOLLOW)throw failure('JOURNAL_PLATFORM_UNSUPPORTED');
  if(!isAbsolute(directory)||!journalScope(scope)||!journalId(id))throw failure('JOURNAL_INVALID');
 }
 async function syncDir(path){const h=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await h.sync();}finally{await h.close();}}
 async function ensureDir(path,create,privateDir=false){
  const parent=dirname(path);
  if(parent!==path)await ensureDir(parent,create,false);
  let st;try{st=await lstat(path);}catch(e){
   if(e.code!=='ENOENT'||!create)throw e;
   try{await mkdir(path,{mode:0o700});await syncDir(parent);}catch(x){if(x.code!=='EEXIST')throw x;}
   st=await lstat(path);
  }
  if(!st.isDirectory()||st.isSymbolicLink()||(privateDir&&((st.mode&0o077)!==0||st.uid!==process.getuid())))throw failure('JOURNAL_UNSAFE');
 }
 async function location(scope,id,create){
  check(scope,id);await ensureDir(root,create,true);await ensureDir(base,create,true);
  const dir=join(base,scope);await ensureDir(dir,create,true);
  // Also sync ancestors on concurrent mkdir winners and on reopening a claim.
  if(create){await syncDir(dirname(root));await syncDir(root);await syncDir(base);}
  const name=journalHash(id);
  return {dir,intent:join(dir,name+'.intent'),dispatch:join(dir,name+'.dispatch')};
 }
 async function readFile(path,maxBytes=JOURNAL_LIMIT){
  let h;try{
   h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   const st=await h.stat();
   if(!st.isFile()||(st.mode&0o077)!==0||st.uid!==process.getuid()||st.size<1||st.size>maxBytes)throw failure('JOURNAL_UNSAFE');
   // Bound the actual read, even if an external writer grows the inode after stat.
   const buffer=Buffer.allocUnsafe(st.size+1);let offset=0;
   while(offset<buffer.length){const {bytesRead}=await h.read(buffer,offset,buffer.length-offset,offset);if(bytesRead===0)break;offset+=bytesRead;}
   if(offset!==st.size)throw failure('JOURNAL_UNSAFE');
   let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buffer.subarray(0,offset));}catch{throw failure('JOURNAL_INVALID');}
   let v;try{v=JSON.parse(raw);}catch{throw failure('JOURNAL_INVALID');}
   if(JSON.stringify(v)!==raw)throw failure('JOURNAL_INVALID');
   return v;
  }catch(e){if(e.code==='ENOENT')return null;throw failure(e.code==='JOURNAL_INVALID'?'JOURNAL_INVALID':'JOURNAL_UNSAFE');}
  finally{await h?.close();}
 }
 async function publish(dir,target,value,{replace=false,maxBytes=JOURNAL_LIMIT}={}){
  const raw=JSON.stringify(value);if(Buffer.byteLength(raw)>maxBytes)throw failure('JOURNAL_INVALID');
  const temporary=join(dir,randomUUID()+'.tmp');let h,owned=false;
  try{
   h=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);owned=true;
   await h.writeFile(raw);await h.sync();await h.close();h=null;
   if(replace){await rename(temporary,target);owned=false;await syncDir(dir);return true;}
   let created=true;
   try{await link(temporary,target);}catch(e){if(e.code!=='EEXIST')throw e;created=false;}
   // Make the canonical name durable before removing the temporary alias.
   await syncDir(dir);await unlink(temporary);owned=false;
   // A successful publication must also make alias removal durable.
   await syncDir(dir);return created;
  }catch{throw failure('JOURNAL_UNSAFE');}
  finally{try{await h?.close();}finally{if(owned)await unlink(temporary).catch(()=>{});}}
 }
 const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
 const validAsset=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
 const validVersion=v=>Number.isSafeInteger(v)&&v>=1&&v<=1000000;
 function retired(record,scope,id){
  if(record?.schema!=='promptplaza-local-retired-v1')return false;
  if(!exact(record,['schema','scope','request_id','asset_id','version','dispatch_possible'])||record.scope!==scope||record.request_id!==id||
    !validAsset(record.asset_id)||!validVersion(record.version)||typeof record.dispatch_possible!=='boolean')throw failure('JOURNAL_INVALID');
  return true;
 }
 function validate(record,scope,id){
  if(retired(record,scope,id))throw failure('JOURNAL_RETIRED');
  if(!exact(record,['schema','scope','request_id','input','digest'])||record.schema!=='promptplaza-local-intent-v1'||record.scope!==scope||record.request_id!==id||
    !record.input||record.input.request_id!==id||record.digest!==journalHash(JSON.stringify([scope,id,record.input])))throw failure('JOURNAL_INVALID');
  return record.input;
 }
 async function locateExisting(scope,id){
  let p;try{p=await location(scope,id,false);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  const record=await readFile(p.intent);return record===null?null:{p,record};
 }
 async function read(scope,id){
  const found=await locateExisting(scope,id);return found===null?null:validate(found.record,scope,id);
 }
 function marker(scope,id,digest){return {schema:'promptplaza-local-dispatch-v1',scope,request_id:id,digest};}
 // A cancellation marker competes on the very same no-replace dispatch path.
 // It prevents any later claim; an earlier claim may already be in flight.
 function cancelled(scope,id){return {schema:'promptplaza-local-cancel-v1',scope,request_id:id};}
 async function dispatchState(p,scope,id,record){
  const d=await readFile(p.dispatch);
  if(d===null)return 'STAGED';
  if(exact(d,['schema','scope','request_id'])&&d.schema==='promptplaza-local-cancel-v1'&&d.scope===scope&&d.request_id===id)return 'CANCELLED';
  if(!exact(d,['schema','scope','request_id','digest'])||d.schema!=='promptplaza-local-dispatch-v1'||d.scope!==scope||d.request_id!==id||d.digest!==record.digest)throw failure('JOURNAL_INVALID');
  return 'DISPATCH_UNCONFIRMED';
 }
 async function status(scope,id){
  const found=await locateExisting(scope,id);if(found===null)return null;
  const {p,record}=found;
  if(retired(record,scope,id))return {state:'RETIRED_LOCAL',request_id:id,asset_id:record.asset_id,version:record.version,dispatch_possible:record.dispatch_possible};
  const q=validate(record,scope,id);
  return {state:await dispatchState(p,scope,id,record),request_id:id,asset_id:q.asset_id,version:q.expected_version+1};
 }
 // Cursor is an opaque hashed filename, not a prompt, request body or OS path.
 // Serialize all journal publication and maintenance within one scope.
 // Never hold this lock across a remote request.
 async function stageLocked(p,fn){
  const lock=join(p.dir,'stage.lock');let acquired=false;
  for(let attempt=0;attempt<80;attempt++){
   try{await mkdir(lock,{mode:0o700});acquired=true;break;}
   catch(e){if(e.code!=='EEXIST')throw failure('JOURNAL_UNSAFE');}
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  if(!acquired)throw failure('JOURNAL_BUSY');
  try{return await fn();}finally{try{await rmdir(lock);await syncDir(p.dir);}catch{throw failure('JOURNAL_UNSAFE');}}
 }
 // Only our exact UUIDv4 temporary filenames are candidates. Aged files
 // alone are not proof of inactivity: callers hold the writer lock, and
 // must explicitly confirm older clients (which did not share it) are stopped.
 async function sweep(dir,maxBytes){
  const cutoff=Date.now()-DAY, candidates=[];let scanned=0,skipped=0;
  for await(const e of await opendir(dir)){
   if(++scanned>4096)throw failure('JOURNAL_LIST_LIMIT');
   if(!e.name.endsWith('.tmp')||!validAsset(e.name.slice(0,-4)))continue;
   const path=join(dir,e.name);let st;
   try{st=await lstat(path);}catch(x){if(x.code==='ENOENT')continue;throw x;}
   if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)!==0||st.uid!==process.getuid()||
      st.size>maxBytes||st.mtimeMs>cutoff||st.ctimeMs>cutoff){skipped++;continue;}
   candidates.push({path,st});
  }
  let removed=0,removed_temp_bytes=0;
  try{
   for(const {path,st} of candidates){
    let now;try{now=await lstat(path);}catch(e){if(e.code==='ENOENT')continue;throw e;}
    if(!now.isFile()||now.dev!==st.dev||now.ino!==st.ino||now.uid!==st.uid||now.mode!==st.mode||
       now.size!==st.size||now.mtimeMs!==st.mtimeMs||now.ctimeMs!==st.ctimeMs){skipped++;continue;}
    await unlink(path);removed++;removed_temp_bytes+=st.size;
   }
  }finally{if(removed)await syncDir(dir);}
  return {removed,removed_temp_bytes,skipped};
 }
 async function journalCleanup(scope){
  let p;try{p=await location(scope,'journal-cleanup-v1-0000',false);}catch(e){if(e.code==='ENOENT')return {removed:0,removed_temp_bytes:0,skipped:0};throw e;}
  return stageLocked(p,()=>sweep(p.dir,JOURNAL_LIMIT));
 }
 async function measure(dir){
  let records=0,intent_bytes=0,entries=0,temporary_bytes=0;
  for await(const e of await opendir(dir)){
   if(++entries>4096)throw failure('JOURNAL_LIST_LIMIT');
   const intent=/^[a-f0-9]{64}\.intent$/.test(e.name),temp=/^[a-f0-9-]{36}\.tmp$/.test(e.name);
   if(!intent&&!temp)continue;
   let st;try{st=await lstat(join(dir,e.name));}catch(x){if(x.code==='ENOENT'&&temp)continue;throw x;}
   if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)!==0||st.uid!==process.getuid()||st.size>JOURNAL_LIMIT)throw failure('JOURNAL_UNSAFE');
   if(intent){records++;intent_bytes+=st.size;}else temporary_bytes+=st.size;
  }
  return {records,intent_bytes,temporary_bytes,entries,max_records:JOURNAL_MAX_RECORDS,max_intent_bytes:JOURNAL_MAX_INTENT_BYTES};
 }
 async function usage(scope){
  let p;try{p=await location(scope,'journal-usage-v1-0000',false);}catch(e){if(e.code==='ENOENT')return {records:0,intent_bytes:0,temporary_bytes:0,entries:0,max_records:JOURNAL_MAX_RECORDS,max_intent_bytes:JOURNAL_MAX_INTENT_BYTES};throw e;}
  return stageLocked(p,()=>measure(p.dir));
 }
 async function list(scope,{after=null,limit=50}={}){
  if(!(after===null||typeof after==='string'&&/^[a-f0-9]{64}$/.test(after))||!Number.isSafeInteger(limit)||limit<1||limit>100)throw failure('JOURNAL_INVALID');
  let p;try{p=await location(scope,'journal-list-v1-0000',false);}catch(e){if(e.code==='ENOENT')return {items:[],next_after:null};throw e;}
  const names=[];let count=0;
  for await(const e of await opendir(p.dir)){
   if(++count>4096)throw failure('JOURNAL_LIST_LIMIT');
   if(!/^[a-f0-9]{64}\.intent$/.test(e.name))continue;
   if(!e.isFile())throw failure('JOURNAL_UNSAFE');
   const key=e.name.slice(0,64);if(after===null||key>after)names.push(key);
  }
  names.sort();const items=[];
  for(const key of names.slice(0,limit)){
   const record=await readFile(join(p.dir,key+'.intent'));
   if(!record||!journalId(record.request_id)||journalHash(record.request_id)!==key)throw failure('JOURNAL_INVALID');
   const value=await status(scope,record.request_id);
   if(value===null||!validAsset(value.asset_id)||!validVersion(value.version))throw failure('JOURNAL_INVALID');
   items.push(value);
  }
  return {items,next_after:names.length>limit?names[limit-1]:null};
 }
 const cacheBase=join(root,'metadata-cache-v1');
 async function cacheLocation(scope,create){
  check(scope,'inventory-cache-v1');
  await ensureDir(root,create,true);await ensureDir(cacheBase,create,true);
  const dir=join(cacheBase,scope);await ensureDir(dir,create,true);
  if(create){await syncDir(dirname(root));await syncDir(root);await syncDir(cacheBase);}
  return {dir,file:join(dir,'inventory.json'),epoch:join(dir,'epoch.json'),lock:join(dir,'cache.lock')};
 }
 // Hold only across local filesystem operations, never network calls.
 // A crash can leave a lock; do not guess whether another process is alive.
 async function cacheLocked(p,fn){
  try{await mkdir(p.lock,{mode:0o700});}catch(e){throw failure(e.code==='EEXIST'?'CACHE_BUSY':'JOURNAL_UNSAFE');}
  try{return await fn();}finally{try{await rmdir(p.lock);await syncDir(p.dir);}catch{throw failure('JOURNAL_UNSAFE');}}
 }
 async function readEpoch(p,scope){
  const e=await readFile(p.epoch);
  if(e===null)return null;
  if(!exact(e,['schema','scope','epoch'])||e.schema!=='promptplaza-local-cache-epoch-v1'||e.scope!==scope||!validAsset(e.epoch))throw failure('JOURNAL_INVALID');
  return e.epoch;
 }
 async function rotateEpoch(p,scope){
  const epoch=randomUUID();
  await publish(p.dir,p.epoch,{schema:'promptplaza-local-cache-epoch-v1',scope,epoch},{replace:true});
  return epoch;
 }
 async function readSnapshot(p,scope,epoch){
  if(epoch===null)return null;
  const record=await readFile(p.file,CACHE_LIMIT);if(record===null)return null;
  // Beta.16 unversioned snapshots are never exposed by this version.
  if(record.schema==='promptplaza-local-inventory-v1')return null;
  if(!exact(record,['schema','scope','epoch','snapshot','digest'])||record.schema!=='promptplaza-local-inventory-v2'||record.scope!==scope||
   !validAsset(record.epoch)||record.digest!==journalHash(JSON.stringify([scope,record.epoch,record.snapshot])))throw failure('JOURNAL_INVALID');
  if(record.epoch!==epoch)return null;
  if(!record.snapshot||record.snapshot.state!=='CURRENT'||!Number.isSafeInteger(record.snapshot.watermark)||record.snapshot.watermark<0)throw failure('JOURNAL_INVALID');
  return record.snapshot;
 }
 async function cacheTicket(scope){
  const p=await cacheLocation(scope,true);
  return cacheLocked(p,async()=>await readEpoch(p,scope)??await rotateEpoch(p,scope));
 }
 async function cacheRead(scope){
  let p;try{p=await cacheLocation(scope,false);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  return cacheLocked(p,async()=>readSnapshot(p,scope,await readEpoch(p,scope)));
 }
 async function cacheWrite(scope,snapshot,ticket){
  if(!validAsset(ticket)||!snapshot||snapshot.state!=='CURRENT'||!Number.isSafeInteger(snapshot.watermark)||snapshot.watermark<0)throw failure('JOURNAL_INVALID');
  const p=await cacheLocation(scope,true);
  return cacheLocked(p,async()=>{
   const epoch=await readEpoch(p,scope);if(epoch!==ticket)return false;
   const prior=await readSnapshot(p,scope,epoch);
   if(prior&&prior.watermark>snapshot.watermark)return false;
   const record={schema:'promptplaza-local-inventory-v2',scope,epoch,snapshot,digest:journalHash(JSON.stringify([scope,epoch,snapshot]))};
   await publish(p.dir,p.file,record,{replace:true,maxBytes:CACHE_LIMIT});
   return true;
  });
 }
 async function cacheClear(scope){
  const p=await cacheLocation(scope,true);
  return cacheLocked(p,async()=>{
   // Invalidate all tickets before deletion; a crash between these steps
   // leaves any old snapshot unreadable, not current.
   await rotateEpoch(p,scope);
   try{await unlink(p.file);await syncDir(p.dir);return true;}catch(e){if(e.code==='ENOENT')return false;throw failure('JOURNAL_UNSAFE');}
  });
 }
 async function cacheCleanup(scope){
  let p;try{p=await cacheLocation(scope,false);}catch(e){if(e.code==='ENOENT')return {removed:0,removed_temp_bytes:0,skipped:0};throw e;}
  return cacheLocked(p,()=>sweep(p.dir,CACHE_LIMIT));
 }
 async function recoverLock(scope,kind,{all_clients_stopped=false}={}){
  if(all_clients_stopped!==true||!['journal','cache'].includes(kind))throw failure('JOURNAL_INVALID');
  let p;try{p=kind==='journal'?await location(scope,'journal-recovery-v1-0000',false):await cacheLocation(scope,false);}
  catch(e){if(e.code==='ENOENT')return {state:'LOCK_ABSENT',removed:false};throw e;}
  const path=kind==='journal'?join(p.dir,'stage.lock'):p.lock;
  let st;try{st=await lstat(path);}catch(e){if(e.code==='ENOENT')return {state:'LOCK_ABSENT',removed:false};throw e;}
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077)!==0)throw failure('JOURNAL_UNSAFE');
  // No automatic stale detection. Age is only an additional conservative
  // guard, never evidence the owner process is gone.
  if(Date.now()-Math.max(st.ctimeMs,st.mtimeMs)<DAY)throw failure('JOURNAL_LOCK_RECOVERY_TOO_RECENT');
  const d=await opendir(path);try{if(await d.read()!==null)throw failure('JOURNAL_UNSAFE');}finally{await d.close();}
  const now=await lstat(path);
  if(now.dev!==st.dev||now.ino!==st.ino||now.mode!==st.mode||now.uid!==st.uid||now.mtimeMs!==st.mtimeMs||now.ctimeMs!==st.ctimeMs)throw failure('JOURNAL_UNSAFE');
  await rmdir(path);await syncDir(p.dir);
  return {state:'LOCK_REMOVED',removed:true};
 }
 return Object.freeze({
  read,status,list,usage,recoverLock,journalCleanup,cacheCleanup,cacheTicket,cacheRead,cacheWrite,cacheClear,
  async stage(scope,input){
   const id=input?.request_id;
   if(!validAsset(input?.asset_id)||!Number.isSafeInteger(input?.expected_version)||input.expected_version<0||input.expected_version>=1000000)throw failure('JOURNAL_INVALID');
   const p=await location(scope,id,true);
   const digest=journalHash(JSON.stringify([scope,id,input]));
   const v={schema:'promptplaza-local-intent-v1',scope,request_id:id,input,digest};
   return stageLocked(p,async()=>{
    const existing=await readFile(p.intent);
    if(existing!==null){validate(existing,scope,id);if(existing.digest!==digest)throw failure('JOURNAL_CONFLICT');return {created:false};}
    const budget=await measure(p.dir),size=Buffer.byteLength(JSON.stringify(v));
    if(budget.records>=JOURNAL_MAX_RECORDS||budget.intent_bytes+size>JOURNAL_MAX_INTENT_BYTES)throw failure('JOURNAL_BUDGET_EXCEEDED');
    const created=await publish(p.dir,p.intent,v);
    const saved=await readFile(p.intent);
    validate(saved,scope,id);if(saved.digest!==digest)throw failure('JOURNAL_CONFLICT');
    return {created};
   });
  },
  async claim(scope,id,input){
   const p=await location(scope,id,false);
   return stageLocked(p,async()=>{
    const saved=await read(scope,id);
    if(saved===null||JSON.stringify(saved)!==JSON.stringify(input))throw failure('JOURNAL_CONFLICT');
    return publish(p.dir,p.dispatch,marker(scope,id,journalHash(JSON.stringify([scope,id,input]))));
   });
  },
  async forget(scope,id){
   const initial=await locateExisting(scope,id);if(initial===null)return null;
   return stageLocked(initial.p,async()=>{
   const found=await locateExisting(scope,id);if(found===null)return null;
   const {p,record}=found;if(retired(record,scope,id))return status(scope,id);
   const q=validate(record,scope,id);
   if(!validAsset(q.asset_id)||!validVersion(q.expected_version+1))throw failure('JOURNAL_INVALID');
   // Never remove the intent pathname: atomic replacement with a redacted record
   // permanently blocks concurrent or later stage attempts for this key.
   await publish(p.dir,p.dispatch,cancelled(scope,id));
   const state=await dispatchState(p,scope,id,record);
   if(state==='STAGED')throw failure('JOURNAL_UNSAFE');
   const redacted={schema:'promptplaza-local-retired-v1',scope,request_id:id,asset_id:q.asset_id,version:q.expected_version+1,dispatch_possible:state==='DISPATCH_UNCONFIRMED'};
   await publish(p.dir,p.intent,redacted,{replace:true});
   // Preserve the immutable dispatch marker for concurrent forget calls.
   // It may retain the original input digest, never the original text.
   return status(scope,id);
   });
  }
 });
}
