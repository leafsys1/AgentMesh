import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,readFile,rename,stat,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {db,many,one} from '../packages/database/index.js';
import {sourceCurrent} from '../packages/domain/memory-source.js';
import * as memory from '../packages/knowledge/gateway.js';

const execute=promisify(execFile);
const scopeScript=fileURLToPath(new URL('./scope-memory-archive.py',import.meta.url));
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hash=value=>createHash('sha256').update(value).digest('hex');
const limitBytes=8*1024*1024;
const operationPath=(base,id)=>base+'/operations/'+encodeURIComponent(id);
const documentPath=(base,id)=>base+'/documents/'+encodeURIComponent(id);
const jobInFlight=`SELECT 1 FROM jobs WHERE kind='retain' AND payload->>'knowledge_id'=$1
  AND state IN ('pending','retry','working')`;

function requireValue(condition,code){
  if(!condition)throw Object.assign(new Error(code),{code});
}

async function withSourceLock(pool,id,fn){
  const cx=await pool.connect();
  let acquired=false;
  const key='hindsight-source-move:'+id;
  try{
    acquired=(await one('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired',[key],cx)).acquired;
    requireValue(acquired,'SOURCE_MOVE_BUSY');
    return await fn(cx);
  }finally{
    let released=true;
    if(acquired){
      try{await cx.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[key]);}
      catch{released=false;}
    }
    cx.release(!released);
  }
}

async function shortTransaction(cx,fn){
  await cx.query('BEGIN');
  try{
    const result=await fn();
    await cx.query('COMMIT');
    return result;
  }catch(error){
    await cx.query('ROLLBACK');
    throw error;
  }
}

async function getMove(cx,id){
  return one('SELECT * FROM hindsight_source_moves WHERE knowledge_id=$1',[id],cx);
}

async function startMove(cx,id){
  return shortTransaction(cx,async()=>{
    const row=await one(`SELECT generation,task_id FROM knowledge
      WHERE id=$1 AND kind='memory' AND task_id IS NOT NULL AND state<>'withdrawn'
        AND index_state IN ('indexed','failed') AND hindsight_layout='source' FOR UPDATE`,[id],cx);
    requireValue(row&&await sourceCurrent(cx,id,row.generation),'SOURCE_ACCESS_CHANGED');
    requireValue(!await one(jobInFlight,[id],cx),'SOURCE_RETAIN_IN_FLIGHT');
    return one(`INSERT INTO hindsight_source_moves(knowledge_id,generation)
      VALUES($1,$2) RETURNING *`,[id,row.generation],cx);
  });
}

async function waitForOperation(request,base,id){
  requireValue(uuid.test(id),'INVALID_TRANSFER_OPERATION');
  const end=Date.now()+120000;
  do{
    const operation=await request(operationPath(base,id));
    const state=operation?.status??operation?.operation?.status;
    if(state==='completed')return operation.result_metadata??operation.operation?.result_metadata??{};
    requireValue(['pending','processing','queued','running'].includes(state),'TRANSFER_OPERATION_FAILED');
    await sleep(1500);
  }while(Date.now()<end);
  requireValue(false,'TRANSFER_STILL_RUNNING');
}

async function operationFinished(request,base,id){
  const result=await request(operationPath(base,id),{missing:true});
  return ['completed','failed','cancelled'].includes(result?.status??result?.operation?.status);
}

function archiveDownloadPath(key){
  const segments=typeof key==='string'?key.split('/'):[];
  requireValue(segments.length>0&&key.length<=512&&segments.every(segment=>
    segment&&segment!=='.'&&segment!=='..'&&/^[\w.-]+$/.test(segment)),'INVALID_TRANSFER_FILE');
  return '/v1/default/files/download/'+segments.map(encodeURIComponent).join('/');
}

async function secureArchiveDir(directory){
  await mkdir(directory,{recursive:true,mode:0o700});
  const info=await stat(directory);
  requireValue(info.isDirectory()&&(info.mode&0o077)===0,'ARCHIVE_DIR_MUST_BE_PRIVATE');
}

async function prepareArchive(cx,request,move,source,dir){
  const old=memory.sourcePath(source.id);
  const original=join(dir,source.id+'.origin.zip');
  const scoped=join(dir,source.id+'.scoped.zip');
  let bytes;
  if(move.archive_sha256){
    bytes=await readFile(original);
    requireValue(hash(bytes)===move.archive_sha256,'ARCHIVE_HASH_CHANGED');
  }else{
    let id=move.export_operation_id;
    if(!id){
      const result=await request(old+'/document-transfer/export?include_observations=true&include_knowledge_base=true',
        {method:'POST'});
      id=result.operation_id;
      requireValue(uuid.test(id),'INVALID_TRANSFER_OPERATION');
      await cx.query('UPDATE hindsight_source_moves SET export_operation_id=$2,updated_at=now() WHERE knowledge_id=$1',[source.id,id]);
    }
    const result=await waitForOperation(request,old,id);
    bytes=await request(archiveDownloadPath(result.storage_key),{maxBinaryBytes:limitBytes,timeout:20000});
    requireValue(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limitBytes,'INVALID_TRANSFER_FILE');
    const temp=original+'.part';
    await writeFile(temp,bytes,{mode:0o600});
    await rename(temp,original);
    await cx.query('UPDATE hindsight_source_moves SET archive_sha256=$2,updated_at=now() WHERE knowledge_id=$1',[source.id,hash(bytes)]);
  }
  const {stdout}=await execute('python3',[scopeScript,original,scoped,source.id],
    {timeout:12000,maxBuffer:32000,env:{PATH:process.env.PATH,LANG:'C.UTF-8'}});
  return {scoped,expected:JSON.parse(stdout)};
}

async function readFingerprint(request,source){
  const base=memory.memoryPath(source);
  const visibility=new URLSearchParams({state:'invalidated',limit:'1'});
  if(memory.isTaskBank(source)){
    visibility.set('tags',memory.sourceTag(source));
    visibility.set('tags_match','all_strict');
  }
  const invalidated=await request(base+'/memories/list?'+visibility,{missing:true});
  requireValue(!invalidated||Number(invalidated.total)===0,'SOURCE_HAS_INVALIDATED_HISTORY');
  const document=await request(documentPath(base,source.id),{missing:true});
  if(!document)return null;
  requireValue(document.id===source.id&&typeof document.original_text==='string'&&
    (!memory.isTaskBank(source)||document.tags?.includes(memory.sourceTag(source))),
    'DOCUMENT_SCOPE_MISMATCH');
  const digests=[];
  for(const type of ['world','experience','observation']){
    let total;
    const ids=new Set();
    for(let offset=0;total===undefined||offset<total;offset+=100){
      const result=await request(memory.listMemoryPath(source,{type,limit:100,offset}));
      const pageTotal=Number(result.total);
      requireValue(Number.isSafeInteger(pageTotal)&&pageTotal>=offset&&pageTotal<=10000&&
        (total===undefined||total===pageTotal)&&Array.isArray(result.items)&&
        result.items.length===Math.min(100,pageTotal-offset),'SOURCE_CHANGED_DURING_READ');
      total=pageTotal;
      for(const row of result.items){
        requireValue(typeof row.id==='string'&&!ids.has(row.id)&&row.fact_type===type&&row.state!=='invalidated'&&
          (row.document_id||type==='observation')&&memory.scopedMemoryUnit(source,row)&&typeof row.text==='string',
        'MEMORY_SCOPE_MISMATCH');
        ids.add(row.id);
        digests.push(hash(type+'\0'+row.text));
      }
    }
  }
  return {document:hash(document.original_text),units:hash(digests.sort().join('\n')),count:digests.length};
}

async function sameArchive(request,source,expected){
  const actual=await readFingerprint(request,source);
  if(!expected.document){
    requireValue(!actual,'SOURCE_EMPTY_ARCHIVE_CHANGED');
    const base=memory.memoryPath(source);
    const documents=await request(base+'/documents?limit=1&offset=0',{missing:true});
    const units=await request(base+'/memories/list?limit=1&offset=0',{missing:true});
    requireValue(documents&&Number(documents.total)===0&&units&&Number(units.total)===0,'SOURCE_NOT_EMPTY');
    return true;
  }
  if(!memory.isTaskBank(source)){
    const documents=await request(memory.memoryPath(source)+'/documents?limit=2&offset=0');
    requireValue(Number(documents.total)===1&&documents.items?.length===1&&documents.items[0].id===source.id,
      'SOURCE_BANK_HAS_OTHER_DOCUMENTS');
  }
  return actual?.document===expected.document&&actual.units===expected.units&&actual.count===expected.count;
}

async function authorizeImport(cx,id,generation){
  await shortTransaction(cx,async()=>{
    const row=await one("SELECT id FROM knowledge WHERE id=$1 AND generation=$2 AND state<>'withdrawn' FOR UPDATE",[id,generation],cx);
    requireValue(row&&await sourceCurrent(cx,id,generation),'SOURCE_ACCESS_CHANGED');
    await cx.query('UPDATE hindsight_source_moves SET import_attempted=true,updated_at=now() WHERE knowledge_id=$1',[id]);
  });
}

async function cancelRevoked(cx,request,move,row){
  if(move.import_attempted){
    requireValue(move.import_operation_id,'IMPORT_ACK_UNKNOWN');
    const base=memory.memoryPath({...row,hindsight_layout:'task'});
    requireValue(await operationFinished(request,base,move.import_operation_id),'TRANSFER_STILL_RUNNING');
    await request(documentPath(base,row.id),{method:'DELETE',missing:true});
  }
  await cx.query("UPDATE hindsight_source_moves SET state='cancelled',updated_at=now() WHERE knowledge_id=$1",[row.id]);
  return 'cancelled';
}

export async function copyMemorySource(pool,id,dir,{request=memory.hindsight}={}){
  return withSourceLock(pool,id,async cx=>{
    const move=await getMove(cx,id)??await startMove(cx,id);
    if(move.state!=='copying')return move.state;
    const row=await one('SELECT id,task_id FROM knowledge WHERE id=$1',[id],cx);
    requireValue(row,'SOURCE_ACCESS_CHANGED');
    const source=await sourceCurrent(cx,id,move.generation);
    if(!source)return cancelRevoked(cx,request,move,row);
    requireValue(source.hindsight_layout==='source'&&!await one(jobInFlight,[id],cx),'SOURCE_RETAIN_IN_FLIGHT');
    const {scoped,expected}=await prepareArchive(cx,request,move,source,dir);
    requireValue(await sameArchive(request,source,expected),'SOURCE_ARCHIVE_MISMATCH');
    if(expected.document){
      const target={...source,hindsight_layout:'task'};
      const base=memory.memoryPath(target);
      let operationId=move.import_operation_id;
      if(move.import_attempted)requireValue(operationId,'IMPORT_ACK_UNKNOWN');
      else{
        requireValue(await sourceCurrent(cx,id,move.generation),'SOURCE_ACCESS_CHANGED');
        requireValue(!await request(documentPath(base,id),{missing:true}),'TARGET_ALREADY_EXISTS');
        const form=new FormData();
        form.set('file',new Blob([await readFile(scoped)],{type:'application/zip'}),'scoped.zip');
        await authorizeImport(cx,id,move.generation);
        const result=await request(base+'/document-transfer?on_conflict=skip',{method:'POST',body:form,timeout:15000});
        operationId=result.operation_id;
        requireValue(uuid.test(operationId),'INVALID_TRANSFER_OPERATION');
        await cx.query('UPDATE hindsight_source_moves SET import_operation_id=$2,updated_at=now() WHERE knowledge_id=$1',[id,operationId]);
      }
      await waitForOperation(request,base,operationId);
      requireValue(await sameArchive(request,target,expected),'TARGET_VERIFICATION_FAILED');
    }else requireValue(source.index_state==='failed','UNEXPECTED_EMPTY_INDEXED_SOURCE');
    const current=await sourceCurrent(cx,id,move.generation);
    if(!current)return cancelRevoked(cx,request,await getMove(cx,id),row);
    return shortTransaction(cx,async()=>{
      const updated=await one(`UPDATE knowledge SET hindsight_layout='task_with_legacy'
        WHERE id=$1 AND generation=$2 AND kind='memory' AND state<>'withdrawn' AND hindsight_layout='source'
        RETURNING id`,[id,move.generation],cx);
      requireValue(updated,'SOURCE_ACCESS_CHANGED');
      const state=expected.document?'verified':'verified_empty';
      await cx.query('UPDATE hindsight_source_moves SET state=$2,updated_at=now() WHERE knowledge_id=$1',[id,state]);
      return state;
    });
  });
}

export async function retireMemorySource(pool,id,dir,{request=memory.hindsight}={}){
  return withSourceLock(pool,id,async cx=>{
    const move=await getMove(cx,id);
    requireValue(move,'SOURCE_NOT_VERIFIED');
    if(move.state==='retired')return 'retired';
    requireValue(['verified','verified_empty'].includes(move.state),'SOURCE_NOT_VERIFIED');
    const current=await sourceCurrent(cx,id,move.generation);
    requireValue(current?.hindsight_layout==='task_with_legacy'&&!await one(jobInFlight,[id],cx),'SOURCE_ACCESS_CHANGED');
    const source={...current,hindsight_layout:'source'};
    const {expected}=await prepareArchive(cx,request,move,source,dir);
    requireValue(Boolean(expected.document)===(move.state==='verified'),'SOURCE_ARCHIVE_MISMATCH');
    if(expected.document)requireValue(await sameArchive(request,current,expected),'TARGET_VERIFICATION_FAILED');
    else requireValue(current.index_state==='failed','SOURCE_EMPTY_ARCHIVE_CHANGED');
    const old=memory.sourcePath(id);
    const bank=await request(old,{missing:true});
    if(bank){
      requireValue(await sameArchive(request,source,expected),'SOURCE_ARCHIVE_MISMATCH');
      requireValue(await sourceCurrent(cx,id,move.generation),'SOURCE_ACCESS_CHANGED');
      await request(old,{method:'DELETE',missing:true});
    }
    requireValue(!await request(old,{missing:true}),'LEGACY_BANK_STILL_PRESENT');
    return shortTransaction(cx,async()=>{
      await cx.query("UPDATE knowledge SET hindsight_layout='task' WHERE id=$1 AND hindsight_layout='task_with_legacy'",[id]);
      await cx.query("UPDATE hindsight_source_moves SET state='retired',updated_at=now() WHERE knowledge_id=$1",[id]);
      return 'retired';
    });
  });
}

async function main(){
  const {positionals,values}=parseArgs({allowPositionals:true,options:{
    'archive-dir':{type:'string'},task:{type:'string'},source:{type:'string'},limit:{type:'string',default:'25'},
  }});
  const [mode]=positionals;
  requireValue(positionals.length===1&&['plan','copy','retire'].includes(mode),'INVALID_MODE');
  requireValue((!values.task||uuid.test(values.task))&&(!values.source||uuid.test(values.source)),'INVALID_ID');
  const filter=`k.kind='memory' AND k.task_id IS NOT NULL AND ($1::uuid IS NULL OR k.task_id=$1)
    AND ($2::uuid IS NULL OR k.id=$2)`;
  const params=[values.task??null,values.source??null];
  if(mode==='plan'){
    const rows=await many(`SELECT k.hindsight_layout,k.state,k.index_state,
      coalesce(m.state,'not_started') AS migration_state,count(*)::int AS sources,count(DISTINCT k.task_id)::int AS tasks
      FROM knowledge k LEFT JOIN hindsight_source_moves m ON m.knowledge_id=k.id
      WHERE ${filter} GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`,params);
    console.log(JSON.stringify(rows,null,2));
    return;
  }
  requireValue(memory.configured,'HINDSIGHT_NOT_CONFIGURED');
  requireValue(values['archive-dir'],'ARCHIVE_DIR_REQUIRED');
  const dir=resolve(values['archive-dir']),limit=Number(values.limit);
  requireValue(Number.isInteger(limit)&&limit>=1&&limit<=100,'INVALID_LIMIT');
  await secureArchiveDir(dir);
  const condition=mode==='copy'?`k.hindsight_layout='source' AND
    ((m.knowledge_id IS NULL AND k.state<>'withdrawn' AND k.index_state IN ('indexed','failed'))
      OR m.state='copying')`:"k.hindsight_layout='task_with_legacy' AND m.state IN ('verified','verified_empty')";
  const rows=await many(`SELECT k.id FROM knowledge k LEFT JOIN hindsight_source_moves m ON m.knowledge_id=k.id
    WHERE ${filter} AND ${condition} ORDER BY m.updated_at NULLS FIRST,k.id LIMIT $3`,[...params,limit]);
  const action=mode==='copy'?copyMemorySource:retireMemorySource;
  for(const {id} of rows){
    try{console.log(JSON.stringify({id,status:await action(db,id,dir)}));}
    catch(error){console.error(JSON.stringify({id,error:error.code??error.name}));process.exitCode=1;}
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{await main();}
  catch(error){console.error(error.code??error.name);process.exitCode=1;}
  finally{await db.end();}
}
