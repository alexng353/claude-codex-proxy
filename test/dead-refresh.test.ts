import {afterEach,expect,setDefaultTimeout,test} from 'bun:test';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {accountStatus,listAccounts,resetAccountState,markAuthSucceeded} from '../src/accounts';
import {credentialStatus,flushAuthWarnings,validateSubscriptionAuth} from '../src/auth-health';
import {probeAccount,resetUsageProbe,startUsageProbe} from '../src/usage-probe';
import {spyOn} from 'bun:test';

// Every probe here runs the fake CLI as real child processes, within the code's own budgets
// (5 s for --version, PROBE_TIMEOUT_MS for /usage). Bun's 5 s default could end a slow but
// correct test mid-probe; the abandoned probe then finished inside the next test and reported
// that test's account state (handoff of 1b79f93 on Forge, Dec 8). This file only.
setDefaultTimeout(30_000);

const saved={...process.env};
const realNow=Date.now;
function state(account: {name:string;dir:string}) { return JSON.parse(readFileSync(join(process.env.PROXY_STATE_DIR!,'account-auth.json'),'utf8'))[JSON.stringify([account.name,account.dir])]; }
let root='';
const fixture=readFileSync(join(import.meta.dir,'fixtures/cli-2.1.312/meterless-success.jsonl'),'utf8');
function setup({age=3600000,refresh=true,rotate=false,token=false,code=0,stderr=''}={}) {
  root=mkdtempSync(join(tmpdir(),'dead-refresh-'));
  process.env.PROXY_STATE_DIR=join(root,'state'); process.env.CLAUDE_CONFIG_DIR=join(root,'base');
  mkdirSync(process.env.CLAUDE_CONFIG_DIR,{recursive:true});
  const file=join(process.env.CLAUDE_CONFIG_DIR,'.credentials.json');
  const expiresAt=Date.now()-age;
  writeFileSync(file,JSON.stringify({claudeAiOauth:{accessToken:'FAKE',...(refresh?{refreshToken:'FAKE-REFRESH'}:{}),expiresAt}}));
  if(token) writeFileSync(join(process.env.CLAUDE_CONFIG_DIR,'oauth-token'),'FAKE-SETUP-TOKEN',{mode:0o600});
  const cli=join(root,'cli');
  // A /bin/sh fake, not a bun script: a probe starts it twice (--version, then /usage), and a
  // fresh bun runtime per start was the slow, load-sensitive part of these tests.
  writeFileSync(join(root,'cli-stdout'),fixture);
  writeFileSync(join(root,'cli-stderr'),stderr);
  if(rotate) writeFileSync(join(root,'rotated.json'),JSON.stringify({claudeAiOauth:{accessToken:'NEW-FAKE',refreshToken:'FAKE-REFRESH',expiresAt:realNow()+3600000}}));
  writeFileSync(cli,`#!/bin/sh
for arg in "$@"; do [ "$arg" = --version ] && { echo '2.1.312 (Claude Code)'; exit 0; }; done
${rotate?`cp '${join(root,'rotated.json')}' '${file}'\n`:''}cat '${join(root,'cli-stdout')}'
cat '${join(root,'cli-stderr')}' >&2
exit ${code}
`);
  chmodSync(cli,0o755);process.env.CLAUDE_BIN=cli;
  resetAccountState();resetUsageProbe();
  return {account:listAccounts()[0],expiresAt};
}
afterEach(()=>{
  Date.now=realNow;
  for(const k of Object.keys(process.env)) if(!(k in saved)) delete process.env[k];
  Object.assign(process.env,saved);resetAccountState();resetUsageProbe();
  if(root) rmSync(root,{recursive:true,force:true});
});

test('refresh failure requires two persisted strikes at least ten minutes apart and warns once',async()=>{
  let now=realNow();Date.now=()=>now;
  const {account,expiresAt}=setup();
  const first=await probeAccount(account,async()=> 'unknown');
  expect(first.result).toBe('unavailable');
  expect(first.reason).toBe('refresh not renewing; confirming');
  expect(state(account).refreshSuspectSince).toBeString();
  expect(state(account).refreshSuspectVersion).toBe(credentialStatus(account).version);
  expect(accountStatus()[0].authFailedUntil).toBeNull();
  let sent=0;const send=async()=>{sent++;return true;};
  await flushAuthWarnings(send);expect(sent).toBe(0);
  resetAccountState();resetUsageProbe(); // State, rather than module memory, carries the first strike.
  now+=12*60000;
  const second=await probeAccount(account,async()=> 'unknown');
  expect(second.result).toStartWith('auth failed since ');
  expect(second.reason).toBe(`refresh not renewing; access expired ${new Date(expiresAt).toISOString()}`);
  await flushAuthWarnings(send);
  await probeAccount(account,async()=> 'unknown');await flushAuthWarnings(send);
  expect(sent).toBe(1);
});

test('second strike too soon does not fail login',async()=>{
  let now=realNow();Date.now=()=>now;
  const {account}=setup();await probeAccount(account,async()=> 'unknown');
  now+=599999;
  expect((await probeAccount(account,async()=> 'unknown')).result).toBe('unavailable');
  expect(accountStatus()[0].authFailedSince).toBeNull();
  expect(accountStatus()[0].authFailedUntil).toBeNull();
});

test('credential rotation clears a pending refresh suspicion',async()=>{
  let now=realNow();Date.now=()=>now;
  const {account}=setup();await probeAccount(account,async()=> 'unknown');
  expect(state(account).refreshSuspectSince).toBeString();
  now+=12*60000;
  writeFileSync(join(account.dir,'.credentials.json'),JSON.stringify({claudeAiOauth:{accessToken:'ROTATED',refreshToken:'R',expiresAt:now+3600000}}));
  await probeAccount(account,async()=> 'unknown');
  expect(accountStatus()[0].authFailedSince).toBeNull();
  expect(state(account).refreshSuspectSince).toBeUndefined();
});

for(const age of [599999,600000,600001]) test(`exact expiry boundary: ${age} ms`,async()=>{
  Date.now=()=>1800000000000;
  const {account}=setup({age});
  await probeAccount(account,async()=> 'unknown');
  expect(state(account).refreshSuspectSince !== undefined).toBe(age===600001);
  expect(accountStatus()[0].authFailedSince).toBeNull();
});

for(const [name,options] of [
  ['refreshed',{rotate:true}],['unexpired',{age:-3600000}],['recently expired',{age:60000}],
  ['no refresh token',{refresh:false}],['token mode',{token:true}],
  ['nonzero exit',{code:1}],['rate limited',{stderr:'HTTP 429'}],
] as const) test(`meter-less success does not invent refresh failure: ${name}`,async()=>{
  const {account}=setup(options);
  await probeAccount(account,async()=> 'unknown');
  expect(accountStatus()[0].authFailedSince).toBeNull();
  if(name==='token mode') {
    expect(JSON.parse(readFileSync(join(account.dir,'.credentials.json'),'utf8')).claudeAiOauth.refreshToken).toBeString();
    expect(credentialStatus(account).authMode).toBe('token');
    expect(credentialStatus(account).hasRefreshToken).toBe(false);
    expect(state(account).refreshSuspectSince).toBeUndefined();
  }
});

test('fresh meter-less report explains unavailable without weakening endpoint 401 rule',async()=>{
  const {account}=setup({age:-3600000});
  const outcome=await probeAccount(account,async()=> 'unknown');
  expect(outcome.result).toBe('unavailable');
  expect(outcome.reason).toBe('no meters in /usage report');
});

test('long-expired bearer 401 alone remains unknown',async()=>{
  const {account}=setup();
  expect(await validateSubscriptionAuth(account,async()=>new Response('',{status:401}))).toBe('unknown');
  expect(accountStatus()[0].authFailedSince).toBeNull();
});

test('scheduled probe logs why renewal failed',async()=>{
  setup();
  const output=spyOn(console,'log');
  const stop=startUsageProbe({USAGE_PROBE_INITIAL_DELAY_MS:'0'});
  try {
    for(let i=0;i<100&&!output.mock.calls.some(c=>String(c[0]).startsWith('Usage probe:'));i++) await Bun.sleep(20);
    expect(output.mock.calls.some(c=>String(c[0]).includes('(refresh not renewing; confirming)'))).toBe(true);
  } finally {await stop();output.mockRestore();}
});

test('healthy structured meters still apply with old login metadata',async()=>{
  const {account}=setup();
  meters();
  expect((await probeAccount(account,async()=> 'unknown')).result).toBe('applied');
  expect(accountStatus()[0].authFailedSince).toBeNull();
});

function meters() {
  const text=readFileSync(join(import.meta.dir,'fixtures/cli-2.1.302/m-fresh200b.jsonl'),'utf8').trim().split('\n').map(line=>{
    const event=JSON.parse(line);
    for(const row of event.usage_report?.rate_limits?.limits??[]) row.resets_at=new Date(Date.now()+3600000).toISOString();
    return JSON.stringify(event);
  }).join('\n');
  writeFileSync(join(root,'cli-stdout'),text);
}

for(const validation of ['healthy','unknown'] as const) test(`rotated credentials plus meters clear incident with ${validation} validator`,async()=>{
  let now=realNow();Date.now=()=>now;
  const {account}=setup();await probeAccount(account,async()=> 'unknown');
  now+=12*60000;await probeAccount(account,async()=> 'unknown');
  expect(accountStatus()[0].authFailedSince).toBeString();
  writeFileSync(join(account.dir,'.credentials.json'),JSON.stringify({claudeAiOauth:{accessToken:'ROTATED',refreshToken:'R',expiresAt:now+3600000}}));
  meters();
  expect((await probeAccount(account,async()=>validation)).result).toBe('applied');
  expect(accountStatus()[0].authFailedSince).toBeNull();
  expect(accountStatus()[0].authFailedUntil).toBeNull();
  expect(state(account).refreshSuspectSince).toBeUndefined();
});

for(const recovery of ['meters','turn','token'] as const) test(`refresh suspicion clears on ${recovery}`,async()=>{
  const {account}=setup();await probeAccount(account,async()=> 'unknown');
  expect(state(account).refreshSuspectSince).toBeString();
  if(recovery==='meters') {meters();await probeAccount(account,async()=> 'unknown');}
  if(recovery==='turn') markAuthSucceeded(account,undefined);
  if(recovery==='token') {
    writeFileSync(join(account.dir,'oauth-token'),'FAKE-SETUP-TOKEN',{mode:0o600});
    await probeAccount(account,async()=> 'unknown');
  }
  expect(state(account).refreshSuspectSince).toBeUndefined();
});

test('meters clear suspicion even while an unchanged incident awaits validation',async()=>{
  let now=realNow();Date.now=()=>now;
  const {account}=setup();await probeAccount(account,async()=> 'unknown');
  now+=12*60000;await probeAccount(account,async()=> 'unknown');
  expect(accountStatus()[0].authFailedSince).toBeString();
  meters();await probeAccount(account,async()=> 'unknown');
  expect(accountStatus()[0].authFailedSince).toBeString();
  expect(state(account).refreshSuspectSince).toBeUndefined();
});
