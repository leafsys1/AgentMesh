import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const prefix='am1';
const key=()=>process.env.HUB_UPLOAD_SECRET;
function signature(secret,tokenId,payload) {
  return createHmac('sha256',secret).update('agentmesh-mcp-client\0'+tokenId+'\0'+payload).digest('base64url');
}

export function issueClientSession(activity) {
  const secret=key();
  const identity=(activity?.entries??[activity]).find(entry=>entry?.handshake&&entry.clientName);
  if(!secret||!identity?.tokenId) return null;
  const payload=Buffer.from(JSON.stringify([identity.clientName,identity.clientVersion,randomUUID()])).toString('base64url');
  return prefix+'.'+payload+'.'+signature(secret,identity.tokenId,payload);
}

export function readClientSession(tokenId,value) {
  const secret=key();
  if(!secret||!tokenId||typeof value!=='string'||value.length>1200) return null;
  const match=/^am1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(value);
  if(!match||!timingSafeEqual(Buffer.from(match[2]),Buffer.from(signature(secret,tokenId,match[1])))) return null;
  try {
    const [name,version]=JSON.parse(Buffer.from(match[1],'base64url').toString('utf8'));
    return {name,version};
  } catch {return null;}
}
