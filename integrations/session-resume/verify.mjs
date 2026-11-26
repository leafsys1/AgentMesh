import { readFile } from 'node:fs/promises';
import { createResume } from './resume.mjs';

try {
  const [client,configPath,nativeId]=process.argv.slice(2);
  if(!configPath) throw Object.assign(new Error(),{code:'CONFIG_PATH_REQUIRED'});
  const config=JSON.parse(await readFile(configPath,'utf8'));
  const details=await createResume(config,client).verify(nativeId);
  const memory=details.memory??{state:'not_configured'};
  const ok=memory.state!=='unavailable';
  console.log(JSON.stringify({ok,...details,memory}));
  if(!ok) process.exitCode=1;
} catch(error) {
  const code=typeof error.code==='string'&&/^[A-Z_0-9]+$/.test(error.code)?error.code:'CHECK_FAILED';
  console.log(JSON.stringify({ok:false,code}));
  process.exitCode=1;
}
