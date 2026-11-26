import {many,one} from '../database/index.js';
import {credentialFree} from './access.js';
import {ensure,forbid,hidden} from './errors.js';
import {event} from './journal.js';

const emptyFolder=`NOT EXISTS (SELECT 1 FROM knowledge_folders child WHERE child.parent_id=f.id)
  AND NOT EXISTS (SELECT 1 FROM knowledge k WHERE k.folder_id=f.id AND k.state<>'withdrawn')`;

export function knowledgeFolders(cx,actor) {
  return many(`SELECT f.id,f.parent_id,f.name,f.member_id IS NULL AS system,
    f.member_id IS NOT NULL AND $2 AS can_manage,
    f.member_id IS NOT NULL AND $2 AND ${emptyFolder} AS can_delete
    FROM knowledge_folders f WHERE f.member_id=$1 OR f.member_id IS NULL
    ORDER BY (f.member_id IS NOT NULL),f.sort_order NULLS LAST,f.name,f.id`,
    [actor.id,actor.role!=='viewer'],cx);
}

export async function assertFolder(cx,actor,id,{lock=false}={}) {
  if(!id) return null;
  const folder=await one(`SELECT id FROM knowledge_folders WHERE id=$2 AND (member_id=$1 OR member_id IS NULL)
    ${lock?'FOR KEY SHARE':''}`,[actor.id,id],cx);
  if(!folder) throw hidden();
  return folder.id;
}

async function lockFolderTree(cx,actor) {
  if(actor.role==='viewer') throw forbid();
  await cx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['knowledge-folders:'+actor.id]);
}

function folderName(value,parent) {
  const name=credentialFree(value);
  ensure(!/[/\\\x00-\x1f\x7f]/u.test(name),'INVALID_INPUT','目录名称不能包含斜杠或控制字符',400);
  ensure(parent||name!=='团队任务','FOLDER_EXISTS','根目录下已有「团队任务」',409);
  return name;
}

export async function createFolder(cx,actor,input) {
  await lockFolderTree(cx,actor);
  const parent=await assertFolder(cx,actor,input.parent_id,{lock:true});
  const name=folderName(input.name,parent);
  const folder=await one(`INSERT INTO knowledge_folders(member_id,parent_id,name) VALUES($1,$2,$3)
    ON CONFLICT DO NOTHING RETURNING id,parent_id,name`,[actor.id,parent,name],cx);
  ensure(folder,'FOLDER_EXISTS','当前目录已有同名子目录',409);
  return {data:{folder}};
}

export async function updateFolder(cx,actor,input) {
  await lockFolderTree(cx,actor);
  const folder=await one('SELECT id,parent_id,name FROM knowledge_folders WHERE id=$1 AND member_id=$2',
    [input.folder_id,actor.id],cx);
  if(!folder) throw hidden();
  const target=input.destination;
  const parent=target?await assertFolder(cx,actor,target.parent_id,{lock:true}):folder.parent_id;
  const name=folderName(input.name??folder.name,parent);
  let ordered;
  if(target){
    const cycle=await one(`WITH RECURSIVE ancestors AS (
      SELECT id,parent_id FROM knowledge_folders WHERE id=$1
      UNION SELECT f.id,f.parent_id FROM knowledge_folders f JOIN ancestors a ON f.id=a.parent_id
      ) SELECT id FROM ancestors WHERE id=$2`,[parent,folder.id],cx);
    ensure(!cycle,'FOLDER_CYCLE','不能把目录移到自身或其子目录中',409);
    const siblings=await many(`SELECT id FROM knowledge_folders
      WHERE member_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid AND id<>$3
      ORDER BY sort_order NULLS LAST,name,id`,[actor.id,parent,folder.id],cx);
    ordered=siblings.map(row=>row.id);
    const position=target.before_id?ordered.indexOf(target.before_id):ordered.length;
    ensure(position>=0,'FOLDER_POSITION_CHANGED','目标位置已变更，请刷新目录后重试',409);
    ordered.splice(position,0,folder.id);
  }
  const duplicate=await one(`SELECT 1 FROM knowledge_folders WHERE member_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid
    AND name=$3 AND id<>$4`,[actor.id,parent,name,folder.id],cx);
  ensure(!duplicate,'FOLDER_EXISTS','目标目录已有同名子目录',409);
  const updated=await one(`UPDATE knowledge_folders SET name=$2,parent_id=$3 WHERE id=$1
    RETURNING id,parent_id,name`,[folder.id,name,parent],cx);
  if(ordered) await cx.query(`UPDATE knowledge_folders f SET sort_order=ordering.position::integer
    FROM unnest($1::uuid[]) WITH ORDINALITY AS ordering(id,position)
    WHERE f.id=ordering.id AND f.sort_order IS DISTINCT FROM ordering.position::integer`,[ordered]);
  await event(cx,actor,'knowledge_folder_updated',null,{folder_id:folder.id,parent_id:parent});
  return {data:{folder:updated}};
}

export async function deleteFolder(cx,actor,input) {
  await lockFolderTree(cx,actor);
  // Wait for folder writes, then use a fresh statement snapshot to check its contents.
  const owned=await one('SELECT id FROM knowledge_folders WHERE id=$1 AND member_id=$2 FOR UPDATE',
    [input.folder_id,actor.id],cx);
  if(!owned) throw hidden();
  const folder=await one(`DELETE FROM knowledge_folders f WHERE f.id=$1 AND ${emptyFolder}
    RETURNING f.id,f.parent_id`,[owned.id],cx);
  ensure(folder,'FOLDER_NOT_EMPTY','目录里还有知识或子目录，请先移走知识或删除空子目录',409);
  await event(cx,actor,'knowledge_folder_deleted',null,{folder_id:folder.id,parent_id:folder.parent_id});
  return {data:{folder}};
}

export async function moveKnowledge(cx,actor,input) {
  await lockFolderTree(cx,actor);
  const folder=await assertFolder(cx,actor,input.folder_id,{lock:true});
  const row=await one(`UPDATE knowledge SET folder_id=$3,
    folder_order=CASE WHEN folder_id IS DISTINCT FROM $3 THEN NULL ELSE folder_order END
    WHERE id=$1 AND member_id=$2 AND state<>'withdrawn'
    RETURNING id,folder_id`,[input.knowledge_id,actor.id,folder],cx);
  if(!row) throw hidden();
  if(input.position){
    const siblings=await many(`SELECT id FROM knowledge WHERE member_id=$1
      AND folder_id IS NOT DISTINCT FROM $2::uuid AND id<>$3 AND state<>'withdrawn'
      ORDER BY folder_order NULLS LAST,created_at DESC,id DESC`,[actor.id,folder,row.id],cx);
    const ordered=siblings.map(item=>item.id);
    let index=ordered.length;
    if(input.position.anchor_id){
      index=ordered.indexOf(input.position.anchor_id);
      ensure(index>=0,'FOLDER_POSITION_CHANGED','目标位置已变更，请刷新目录后重试',409);
      if(input.position.side==='after')index++;
    }
    ordered.splice(index,0,row.id);
    await cx.query(`UPDATE knowledge k SET folder_order=ordering.position::integer
      FROM unnest($1::uuid[]) WITH ORDINALITY AS ordering(id,position)
      WHERE k.id=ordering.id AND k.folder_order IS DISTINCT FROM ordering.position::integer`,[ordered]);
  }
  await event(cx,actor,'knowledge_moved',null,{knowledge_id:row.id,folder_id:folder});
  return {data:{knowledge:row}};
}
