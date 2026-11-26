import {createCipheriv,createDecipheriv,createHmac,randomBytes} from 'node:crypto';
import {one} from '../database/index.js';
import {ensure,HubError} from './errors.js';

function credentialKey() {
  const value=process.env.HUB_RESOURCE_CREDENTIAL_KEY||'';
  ensure(/^[a-f0-9]{64}$/i.test(value),'RESOURCE_CREDENTIALS_UNAVAILABLE','计算资源密码加密尚未配置',503);
  return Buffer.from(value,'hex');
}

export function resourceRequestFingerprint(input) {
  if(typeof input.password!=='string')return input;
  return {...input,password:createHmac('sha256',credentialKey()).update('resource-password-request\0').update(input.password).digest('hex')};
}

export async function saveResourcePassword(cx,id,password) {
  if(password===undefined)return;
  if(password===null) {
    await cx.query('DELETE FROM resource_passwords WHERE resource_id=$1',[id]);
    return;
  }
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',credentialKey(),nonce);
  cipher.setAAD(Buffer.from(id));
  const sealed=Buffer.concat([cipher.update(password,'utf8'),cipher.final()]);
  const payload=['v1',...[nonce,cipher.getAuthTag(),sealed].map(value=>value.toString('base64'))].join(':');
  await cx.query(`INSERT INTO resource_passwords(resource_id,sealed_password) VALUES($1,$2)
    ON CONFLICT(resource_id) DO UPDATE SET sealed_password=EXCLUDED.sealed_password`,[id,payload]);
}

export async function readResourcePassword(cx,id) {
  const row=await one('SELECT sealed_password FROM resource_passwords WHERE resource_id=$1',[id],cx);
  if(!row)return null;
  const key=credentialKey();
  try {
    const [version,nonce,tag,sealed]=row.sealed_password.split(':');
    if(version!=='v1')throw new Error('Unknown credential version');
    const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(nonce,'base64'));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(Buffer.from(tag,'base64'));
    return Buffer.concat([decipher.update(Buffer.from(sealed,'base64')),decipher.final()]).toString('utf8');
  } catch {
    throw new HubError('RESOURCE_CREDENTIALS_UNAVAILABLE','计算资源密码暂时无法解密',503);
  }
}
