import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import * as admin from '../packages/domain/admin.js';
import * as secrets from '../packages/domain/resource-passwords.js';
import {db} from '../packages/database/index.js';

// Tests only use scripted connections. DATABASE_URL is deliberately unreachable:
// they never connect to an existing deployment or database.
process.env.DATABASE_URL='postgres://unreachable.invalid/unused';
process.env.HUB_UPLOAD_SECRET='test-upload-secret-at-least-32-characters';
process.env.HUB_PROXY_SECRET='test-proxy-secret';
process.env.HUB_WEB_LAN_HTTP='1';
process.env.HUB_WEB_LAN_PREFIX='198.51.100.';
process.env.HUB_RESOURCE_CREDENTIAL_KEY='37'.repeat(32);
const {app,validResourcePrivateKey}=await import('../apps/api/index.js');
const resource='01234567-89ab-4cde-8fab-0123456789ab';
const group='12345678-89ab-4cde-8fab-0123456789ab';
const web={id:'alice',role:'member',source:'web'};
const adminActor={...web,role:'admin'};
function scripted(steps) {
  return {async query(sql,values=[]) {
    const step=steps.shift();
    assert.ok(step,'Unexpected query: '+sql);
    assert.match(sql,step.sql);
    step.inspect?.(values,sql);
    return {rows:step.rows||[]};
  },done(){assert.equal(steps.length,0,'Unconsumed queries');}};
}
const memberStep=role=>({sql:/FROM members WHERE id=\$1 AND active.*FOR SHARE/,rows:[{id:'alice',role}]});
const lockStep={sql:/FROM resource_credential_policy WHERE singleton FOR SHARE/,rows:[{version:1}]};
const resourceStep={sql:/FROM resources WHERE id=\$1 FOR SHARE/,rows:[{id:resource,label:'node',ip_address:'host',port:22,account_name:'root',jump_host:'jump',jump_port:2222,jump_account:'operator'}]};

test('private-key validation bounds length, enforces armor and parses unencrypted keys',()=>{
  const {privateKey}=generateKeyPairSync('ed25519');
  const pem=privateKey.export({format:'pem',type:'pkcs8'}).toString();
  const encrypted=privateKey.export({format:'pem',type:'pkcs8',cipher:'aes-256-cbc',passphrase:'secret'}).toString();
  assert.equal(validResourcePrivateKey(pem),true);
  assert.equal(validResourcePrivateKey(encrypted),true);
  assert.equal(validResourcePrivateKey(pem.replace('END PRIVATE KEY','END RSA PRIVATE KEY')),false);
  assert.equal(validResourcePrivateKey(pem+'x'.repeat(65536)),false);
  assert.equal(validResourcePrivateKey('-----BEGIN PRIVATE KEY-----\n'+Buffer.alloc(64).toString('base64')+'\n-----END PRIVATE KEY-----'),false);
  const bad=Buffer.concat([Buffer.from('openssh-key-v1\0'),Buffer.alloc(32)]).toString('base64');
  assert.equal(validResourcePrivateKey('-----BEGIN OPENSSH PRIVATE KEY-----\n'+bad+'\n-----END OPENSSH PRIVATE KEY-----'),false);
});

test('accepts real encrypted and unencrypted OpenSSH private keys',t=>{
  if(spawnSync('ssh-keygen',['-?'],{stdio:'ignore'}).error?.code==='ENOENT') return t.skip('ssh-keygen unavailable');
  const dir=mkdtempSync(path.join(tmpdir(),'hub-policy-keys-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const [name,phrase] of [['plain',''],['encrypted','a passphrase']]) {
    const keyPath=path.join(dir,name);
    execFileSync('ssh-keygen',['-q','-t','ed25519','-N',phrase,'-f',keyPath],{stdio:'ignore'});
    assert.equal(validResourcePrivateKey(readFileSync(keyPath,'utf8')),true,name);
  }
});

test('default policy denies non-admin before reading any secrets',async()=>{
  const cx=scripted([memberStep('member'),lockStep,{sql:/FROM resource_credential_policy_groups/,rows:[]}]);
  await assert.rejects(admin.resourceCredentials(cx,web,resource),error=>error.code==='FORBIDDEN');
  cx.done();
});

test('revoked, demoted, and non-web users cannot use stale authorization',async()=>{
  const inactive=scripted([{sql:/FROM members WHERE id=\$1/,rows:[]}]);
  await assert.rejects(admin.resourceCredentials(inactive,adminActor,resource),error=>error.code==='UNAUTHENTICATED');
  inactive.done();
  const demoted=scripted([memberStep('member'),lockStep,{sql:/FROM resource_credential_policy_groups/,rows:[]}]);
  await assert.rejects(admin.resourceCredentials(demoted,adminActor,resource),error=>error.code==='FORBIDDEN');
  demoted.done();
  const token=scripted([]);
  await assert.rejects(admin.resourceCredentials(token,{...adminActor,source:'mcp'},resource),error=>error.code==='FORBIDDEN');
  token.done();
});

test('authorized reveal decrypts both hops and audits without recording credentials',async()=>{
  const secretValues=['target-pass','jump-pass','target-private','jump-private','target-phrase','jump-phrase'];
  const saved=new Map();
  const writer={async query(sql,values){saved.set(/INSERT INTO (\w+)/.exec(sql)[1],values[1]);return {rows:[]};}};
  const saves=['saveResourcePassword','saveJumpPassword','saveResourcePrivateKey','saveJumpPrivateKey','saveResourceKeyPassphrase','saveJumpKeyPassphrase'];
  for(let i=0;i<saves.length;i++) await secrets[saves[i]](writer,resource,secretValues[i]);
  const tables=['resource_passwords','resource_jump_passwords','resource_private_keys','resource_jump_private_keys','resource_private_key_passphrases','resource_jump_private_key_passphrases'];
  const cx=scripted([memberStep('viewer'),lockStep,{sql:/FROM resource_credential_policy_groups/,rows:[{'?column?':1}]},resourceStep,
    ...tables.map(table=>({sql:new RegExp('SELECT sealed_password FROM '+table+' '),rows:[{sealed_password:saved.get(table)}]})),
    {sql:/INSERT INTO audit/,inspect:values=>{assert.deepEqual(values,['alice',resource]);assert.ok(!JSON.stringify(values).includes('pass'));}}]);
  const result=await admin.resourceCredentials(cx,web,resource);
  assert.deepEqual([result.password,result.jump_password,result.private_key,result.jump_private_key,result.private_key_passphrase,result.jump_private_key_passphrase],secretValues);
  assert.equal(result.jump_host,'jump');cx.done();
});

test('admin bypass works but still checks current active membership and audits',async()=>{
  const cx=scripted([memberStep('owner'),lockStep,resourceStep,
    ...['resource_passwords','resource_jump_passwords','resource_private_keys','resource_jump_private_keys','resource_private_key_passphrases','resource_jump_private_key_passphrases'].map(table=>({sql:new RegExp('FROM '+table+' ')})),
    {sql:/INSERT INTO audit/}]);
  const result=await admin.resourceCredentials(cx,web,resource);
  assert.equal(result.password,null);assert.equal(result.jump_private_key,null);cx.done();
});

test('policy updates lock and reject stale or invalid groups before mutation',async()=>{
  const stale=scripted([{sql:/FOR UPDATE/,rows:[{version:4}]}]);
  await assert.rejects(admin.setCredentialPolicy(stale,adminActor,{expected_version:3,group_ids:[]}),error=>error.code==='VERSION_CONFLICT');
  stale.done();
  const invalid=scripted([{sql:/FOR UPDATE/,rows:[{version:4}]},{sql:/SELECT id FROM groups/,rows:[]}]);
  await assert.rejects(admin.setCredentialPolicy(invalid,adminActor,{expected_version:4,group_ids:[group]}),error=>error.code==='INVALID_GROUP');
  invalid.done();
  const update=scripted([{sql:/FOR UPDATE/,rows:[{version:4}]},{sql:/SELECT id FROM groups/,rows:[{id:group}]},
    {sql:/DELETE FROM resource_credential_policy_groups/},{sql:/INSERT INTO resource_credential_policy_groups/,inspect:v=>assert.deepEqual(v,[group])},
    {sql:/UPDATE resource_credential_policy SET version/,rows:[{version:5}]}]);
  assert.deepEqual((await admin.setCredentialPolicy(update,adminActor,{expected_version:4,group_ids:[group]})).data,{group_ids:[group],version:5});
  update.done();
});

test('authorized web resource lists expose a hint but no connection data to non-admins',async()=>{
  const cx=scripted([{sql:/FROM members m WHERE m.id=\$1.*FOR SHARE OF m/,rows:[{role:'viewer',can_copy:true}],
      inspect:(_v,sql)=>assert.match(sql,/g\.all_members/)},
    {sql:/FROM resources r ORDER BY label/,inspect:(_v,sql)=>assert.doesNotMatch(sql,/ip_address|jump_host|private_key|sealed_password/),rows:[{id:resource,label:'node'}]},
    {sql:/FROM resource_cards/},{sql:/FROM reservations r/},{sql:/SELECT \* FROM \(/}]);
  const result=await admin.reservations(cx,adminActor);
  assert.equal(result.resources[0].can_copy_credentials,true);
  assert.equal(result.resources[0].ip_address,undefined);assert.equal(result.resources[0].private_key,undefined);cx.done();
});

test('API rejects insecure LAN credential reveal and marks responses no-store',async()=>{
  const response=await app.inject({method:'POST',url:`/api/v1/resources/${resource}/credentials`,remoteAddress:'198.51.100.42',headers:{host:'localhost:18888','x-workspace-request':'1'}});
  assert.equal(response.statusCode,426);assert.equal(response.json().error.code,'HTTPS_REQUIRED');
  assert.match(response.headers['cache-control'],/no-store/);
  const proxy=await app.inject({method:'POST',url:`/api/v1/resources/${resource}/credentials`,headers:{
    host:'localhost:18888','x-workspace-request':'1','x-forwarded-proto':'http'}});
  assert.equal(proxy.statusCode,426);assert.equal(proxy.json().error.code,'HTTPS_REQUIRED');
});

test('API policy rejects unauthenticated request and never opens database',async()=>{
  const old=db.query;
  db.query=()=>{throw new Error('unexpected database call');};
  try {
    const response=await app.inject({method:'GET',url:'/api/v1/resources/credential-policy',headers:{host:'localhost:18888'}});
    assert.equal(response.statusCode,401);assert.equal(response.json().error.code,'UNAUTHENTICATED');
  } finally {db.query=old;}
});

test('API credential reveal rechecks actor and returns complete secrets only after audit and commit',async()=>{
  const originalQuery=db.query, originalConnect=db.connect;
  const cx=scripted([
    {sql:/^BEGIN$/},memberStep('viewer'),lockStep,{sql:/FROM resource_credential_policy_groups/,rows:[{ok:1}]},resourceStep,
    ...['resource_passwords','resource_jump_passwords','resource_private_keys','resource_jump_private_keys','resource_private_key_passphrases','resource_jump_private_key_passphrases'].map(table=>({sql:new RegExp('FROM '+table+' ')})),
    {sql:/INSERT INTO audit/,inspect:v=>assert.deepEqual(v,['alice',resource])},{sql:/^COMMIT$/},
  ]);
  cx.release=()=>{};
  db.query=async(sql)=>{assert.match(sql,/FROM web_sessions/);return {rows:[{id:'alice',name:'Alice',role:'viewer'}]};};
  db.connect=async()=>cx;
  try {
    const response=await app.inject({method:'POST',url:`/api/v1/resources/${resource}/credentials`,remoteAddress:'198.51.100.42',headers:{
      host:'localhost:18888',cookie:'team_hub_session=hubs_'+('a'.repeat(43)),'x-workspace-request':'1',
      'x-hub-proxy-key':'test-proxy-secret','x-forwarded-proto':'https'}});
    assert.equal(response.statusCode,200,response.body);assert.match(response.headers['cache-control'],/no-store/);
    assert.equal(response.json().jump_host,'jump');assert.equal(response.json().private_key,null);cx.done();
  } finally {db.query=originalQuery;db.connect=originalConnect;}
});

test('failed credential decryption rolls back without disclosing or auditing success',async()=>{
  const originalQuery=db.query,originalConnect=db.connect;
  const cx=scripted([{sql:/^BEGIN$/},memberStep('admin'),lockStep,resourceStep,
    {sql:/FROM resource_passwords/,rows:[{sealed_password:'v1:invalid:invalid:invalid'}]},{sql:/^ROLLBACK$/}]);
  cx.release=()=>{};
  db.query=async(sql)=>{assert.match(sql,/FROM web_sessions/);return {rows:[{id:'alice',name:'Alice',role:'admin'}]};};
  db.connect=async()=>cx;
  try {
    const response=await app.inject({method:'POST',url:`/api/v1/resources/${resource}/credentials`,headers:{host:'localhost:18888',
      cookie:'team_hub_session=hubs_'+('a'.repeat(43)),'x-workspace-request':'1'}});
    assert.equal(response.statusCode,503);assert.equal(response.json().error.code,'RESOURCE_CREDENTIALS_UNAVAILABLE');
    assert.ok(!response.body.includes('invalid'));cx.done();
  } finally {db.query=originalQuery;db.connect=originalConnect;}
});

test('API policy change is versioned and audited in its write transaction',async()=>{
  const originalQuery=db.query,originalConnect=db.connect;
  const cx=scripted([{sql:/^BEGIN$/},memberStep('admin'),{sql:/pg_advisory_xact_lock/},
    {sql:/SELECT \* FROM operations/,rows:[]},{sql:/FROM resource_credential_policy WHERE singleton FOR UPDATE/,rows:[{version:1}]},
    {sql:/SELECT id FROM groups/,rows:[{id:group}]},{sql:/DELETE FROM resource_credential_policy_groups/},
    {sql:/INSERT INTO resource_credential_policy_groups/},{sql:/UPDATE resource_credential_policy SET version/,rows:[{version:2}]},
    {sql:/INSERT INTO operations/,inspect:v=>assert.deepEqual(JSON.parse(v[6]),{group_ids:[group],version:2}),
      rows:[{id:resource,result:{group_ids:[group],version:2},created_at:'2026-01-01T00:00:00Z'}]},
    {sql:/INSERT INTO audit/,inspect:v=>assert.equal(v[1],'resource_credential_policy_update')},{sql:/^COMMIT$/}]);
  cx.release=()=>{};
  db.query=async(sql)=>{assert.match(sql,/FROM web_sessions/);return {rows:[{id:'alice',name:'Alice',role:'admin'}]};};
  db.connect=async()=>cx;
  try {
    const response=await app.inject({method:'PUT',url:'/api/v1/resources/credential-policy',headers:{host:'localhost:18888',
      cookie:'team_hub_session=hubs_'+('a'.repeat(43)),'x-workspace-request':'1'},payload:{client_request_id:resource,expected_version:1,group_ids:[group]}});
    assert.equal(response.statusCode,200,response.body);assert.deepEqual(response.json().group_ids,[group]);assert.equal(response.json().version,2);cx.done();
  } finally {db.query=originalQuery;db.connect=originalConnect;}
});

test('API resource writes encrypt secrets and store no secret in journal or audit',async()=>{
  const originalQuery=db.query, originalConnect=db.connect;
  const {privateKey}=generateKeyPairSync('ed25519');
  const pem=privateKey.export({format:'pem',type:'pkcs8'}).toString();
  const password='supersecret-password';
  const resultRow={id:resource,label:'node',node:'n1',cards:['0'],tags:[],version:1};
  const cx=scripted([{sql:/^BEGIN$/},memberStep('admin'),{sql:/pg_advisory_xact_lock/},
    {sql:/SELECT \* FROM operations/,rows:[]},{sql:/INSERT INTO resources/,rows:[resultRow]},
    {sql:/INSERT INTO resource_passwords/,inspect:v=>{assert.match(v[1],/^v1:/);assert.ok(!v[1].includes(password));}},
    {sql:/INSERT INTO resource_private_keys/,inspect:v=>{assert.match(v[1],/^v1:/);assert.ok(!v[1].includes(pem));}},
    {sql:/INSERT INTO operations/,inspect:v=>{assert.ok(!JSON.stringify(v).includes(password));assert.ok(!JSON.stringify(v).includes(pem));assert.deepEqual(JSON.parse(v[6]),{resource:resultRow});},
      rows:[{id:group,result:{resource:resultRow},created_at:'2026-01-01T00:00:00Z'}]},
    {sql:/INSERT INTO audit/,inspect:v=>assert.ok(!JSON.stringify(v).includes(password))},{sql:/^COMMIT$/}]);
  cx.release=()=>{};
  db.query=async(sql)=>{assert.match(sql,/FROM web_sessions/);return {rows:[{id:'alice',name:'Alice',role:'admin'}]};};
  db.connect=async()=>cx;
  try {
    const response=await app.inject({method:'POST',url:'/api/v1/resources',headers:{host:'localhost:18888',
      cookie:'team_hub_session=hubs_'+('a'.repeat(43)),'x-workspace-request':'1'},payload:{client_request_id:group,
      label:'node',node:'n1',cards:['0'],password,private_key:pem}});
    assert.equal(response.statusCode,200,response.body);assert.ok(!response.body.includes(password));assert.ok(!response.body.includes(pem));cx.done();
  } finally {db.query=originalQuery;db.connect=originalConnect;}
});

test.after(async()=>{await app.close();await db.end();});
