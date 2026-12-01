import {execFile} from 'node:child_process';
import {extname} from 'node:path';
import {credentialFree} from '../domain/access.js';
import limits from '../contracts/knowledge-files.json' with {type:'json'};
import {renderOffice} from './office-preview.js';

const maxText=12000;
const textual=/\.(?:txt|log|csv|tsv|jsonl?|xml|ya?ml|md|markdown|rst|html?)$/i;
const secretSignal=/(?:^|[^\p{L}\p{N}_-])(?:password|passwd|token|api[_-]?key|secret|access[_-]?token|密码|密钥)["']?\s*[:=]\s*["']?[^\s"',}\]]{8,}/imu;
const entities={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};
const decodeEntities=value=>value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi,(match,key)=>{
  if(key[0]!=='#')return Object.hasOwn(entities,key.toLowerCase())?entities[key.toLowerCase()]:match;
  const hex=key[1].toLowerCase()==='x';
  const point=Number.parseInt(key.slice(hex?2:1),hex?16:10);
  return point>0&&point<=0x10ffff?String.fromCodePoint(point):match;
});

function markupText(html){
  return decodeEntities(html.replace(/<!--[\s\S]*?-->/g,'')
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'')
    .replace(/<\/t[dh]\s*>/gi,' | ').replace(/<\/(?:tr|table|p|div|li|h[1-6])\s*>|<br\s*\/?>/gi,'\n')
    .replace(/<[^>]*>/g,'')).replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n');
}

function asText(buffer,filename){
  let output;
  const bom=buffer.subarray(0,2).toString('hex');
  if(['fffe','feff'].includes(bom)){
    try{output=new TextDecoder(bom==='fffe'?'utf-16le':'utf-16be',{fatal:true}).decode(buffer);}
    catch{return null;}
  }else{
    try{output=new TextDecoder('utf-8',{fatal:true}).decode(buffer);}
    catch{
      if(!textual.test(filename))return null;
      try{output=new TextDecoder('gb18030',{fatal:true}).decode(buffer);}
      catch{return null;}
    }
  }
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(output)?null:output;
}

function pdfText(buffer) {
  return new Promise((resolve,reject)=>{
    const child=execFile(process.env.HUB_RESULTS_PDFTOTEXT||'pdftotext',['-layout','-f','1','-l','40','-','-'],
      {env:{PATH:process.env.PATH,LANG:'C.UTF-8'},timeout:12000,maxBuffer:512*1024,killSignal:'SIGKILL'},
      (error,output)=>error?reject(error):resolve(output));
    child.stdin.on('error',()=>{});
    child.stdin.end(buffer);
  });
}

export function prepareResultText(value,{partial=false,limit=maxText}={}){
  const clean=value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').trim();
  if(!clean)return {status:'empty'};
  if(secretSignal.test(clean))return {status:'sensitive'};
  if(clean.startsWith('version https://git-lfs.github.com/spec/v1\n'))return {status:'unsupported'};
  try{credentialFree(clean);}
  catch(error){if(error.code==='SUSPECTED_CREDENTIAL')return {status:'sensitive'};throw error;}
  return {status:partial||clean.length>limit?'partial':'extracted',text:clean.slice(0,limit)};
}

export async function extractResultFile(filename,buffer,{office=renderOffice,pdf=pdfText}={}){
  const extension=extname(filename).toLowerCase();
  const format=limits.formats[extension]??(['.xlsx','.xls'].includes(extension)?'excel':null);
  try {
    if(format==='excel')return prepareResultText(markupText((await office(buffer,filename)).toString('utf8')));
    if(format==='pdf'||format==='word'||format==='powerpoint'){
      const source=format==='pdf'?buffer:await office(buffer,filename);
      return prepareResultText(await pdf(source),{partial:true});
    }
    const decoded=asText(buffer,filename);
    if(decoded===null)return {status:'unsupported'};
    return prepareResultText(format==='html'||extension==='.htm'?markupText(decoded):decoded);
  }catch(error){
    return {status:error.code==='ENOENT'?'extractor_unavailable':'failed'};
  }
}
