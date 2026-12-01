import { readFile } from 'node:fs/promises';
import { createResume } from './resume.mjs';

try {
  const chunks=[];
  for await(const chunk of process.stdin) chunks.push(chunk);
  const event=JSON.parse(Buffer.concat(chunks));
  if(typeof event.conversationId==='string'&&event.conversationId) {
    const settings=JSON.parse(await readFile(new URL('./resume.json',import.meta.url),'utf8'));
    const resume=createResume(settings,'agy');
    const state=await resume.restore(event.conversationId);
    console.log(JSON.stringify({injectSteps:[{systemMessage:{systemMessage:resume.context(state)}}]}));
  }
} catch {
  // A disconnected team service should never stop a personal model session.
  console.log('{}');
}
