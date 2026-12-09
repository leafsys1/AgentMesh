import {createCipheriv,createDecipheriv,createHmac,randomBytes} from 'node:crypto';
import {one} from '../database/index.js';
import {ensure,HubError} from './errors.js';

function credentialKey() {
  const value=process.env.HUB_RESOURCE_CREDENTIAL_KEY||'';
  ensure(/^[a-f0-9]{64}$/i.test(value),'RESOURCE_CREDENTIALS_UNAVAILABLE','计算资源密码加密尚未配置',503);
  return Buffer.from(value,'hex');
}

// 幂等指纹只保留密码的 HMAC，避免明文密码进入 operations 表。
export function resourceRequestFingerprint(input) {
  const digest=value=>createHmac('sha256',credentialKey()).update('resource-password-request\0').update(value).digest('hex');
  const next={...input};
  for(const field of ['password','jump_password','private_key','jump_private_key',
    'private_key_passphrase','jump_private_key_passphrase']) {
    if(typeof next[field]==='string')next[field]=digest(next[field]);
  }
  return next;
}

function seal(id,password,scope) {
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',credentialKey(),nonce);
  cipher.setAAD(Buffer.from(scope+id));
  const sealed=Buffer.concat([cipher.update(password,'utf8'),cipher.final()]);
  return ['v1',...[nonce,cipher.getAuthTag(),sealed].map(value=>value.toString('base64'))].join(':');
}

function open(id,payload,scope) {
  try {
    const [version,nonce,tag,sealed]=payload.split(':');
    if(version!=='v1')throw new Error('Unknown credential version');
    const decipher=createDecipheriv('aes-256-gcm',credentialKey(),Buffer.from(nonce,'base64'));
    decipher.setAAD(Buffer.from(scope+id));
    decipher.setAuthTag(Buffer.from(tag,'base64'));
    return Buffer.concat([decipher.update(Buffer.from(sealed,'base64')),decipher.final()]).toString('utf8');
  } catch {
    throw new HubError('RESOURCE_CREDENTIALS_UNAVAILABLE','计算资源密码暂时无法解密',503);
  }
}

async function writePassword(cx,table,id,password) {
  if(password===null) {
    await cx.query(`DELETE FROM ${table} WHERE resource_id=$1`,[id]);
    return;
  }
  await cx.query(`INSERT INTO ${table}(resource_id,sealed_password) VALUES($1,$2)
    ON CONFLICT(resource_id) DO UPDATE SET sealed_password=EXCLUDED.sealed_password`,[id,password]);
}

async function readPassword(cx,table,id,scope) {
  const row=await one(`SELECT sealed_password FROM ${table} WHERE resource_id=$1`,[id],cx);
  return row?open(id,row.sealed_password,scope):null;
}

export async function saveResourcePassword(cx,id,password) {
  if(password===undefined)return;
  await writePassword(cx,'resource_passwords',id,password===null?null:seal(id,password,''));
}

export async function readResourcePassword(cx,id) {
  return readPassword(cx,'resource_passwords',id,'');
}

// 跳板机密码单独封存：作用域前缀不同，即使同一把密钥也不能与目标机密码互换解读。
export async function saveJumpPassword(cx,id,password) {
  if(password===undefined)return;
  await writePassword(cx,'resource_jump_passwords',id,password===null?null:seal(id,password,'jump:'));
}

export async function readJumpPassword(cx,id) {
  return readPassword(cx,'resource_jump_passwords',id,'jump:');
}

// Each secret has a distinct AAD domain, so ciphertext cannot be moved between
// credential types, hops, or resource IDs. Undefined preserves; null deletes.
export async function saveResourcePrivateKey(cx,id,value) {
  if(value===undefined)return;
  await writePassword(cx,'resource_private_keys',id,value===null?null:seal(id,value,'private-key:'));
}
export async function readResourcePrivateKey(cx,id) {
  return readPassword(cx,'resource_private_keys',id,'private-key:');
}
export async function saveJumpPrivateKey(cx,id,value) {
  if(value===undefined)return;
  await writePassword(cx,'resource_jump_private_keys',id,value===null?null:seal(id,value,'jump-private-key:'));
}
export async function readJumpPrivateKey(cx,id) {
  return readPassword(cx,'resource_jump_private_keys',id,'jump-private-key:');
}
export async function saveResourceKeyPassphrase(cx,id,value) {
  if(value===undefined)return;
  await writePassword(cx,'resource_private_key_passphrases',id,value===null?null:seal(id,value,'private-key-passphrase:'));
}
export async function readResourceKeyPassphrase(cx,id) {
  return readPassword(cx,'resource_private_key_passphrases',id,'private-key-passphrase:');
}
export async function saveJumpKeyPassphrase(cx,id,value) {
  if(value===undefined)return;
  await writePassword(cx,'resource_jump_private_key_passphrases',id,value===null?null:seal(id,value,'jump-private-key-passphrase:'));
}
export async function readJumpKeyPassphrase(cx,id) {
  return readPassword(cx,'resource_jump_private_key_passphrases',id,'jump-private-key-passphrase:');
}
