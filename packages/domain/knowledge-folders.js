import {many,one} from '../database/index.js';
import {credentialFree,organizationKnowledge} from './access.js';
import {ensure,forbid,hidden} from './errors.js';
import {event} from './journal.js';

const emptyFolder=`NOT EXISTS (SELECT 1 FROM knowledge_folders child WHERE child.parent_id=f.id)
  AND NOT EXISTS (SELECT 1 FROM knowledge k WHERE k.folder_id=f.id AND k.state<>'withdrawn')`;
const manageAll=actor=>['admin','owner'].includes(actor.role);
const manageableFolder=`f.member_id IS NOT NULL AND (f.member_id=$1 OR $3)`;

export function knowledgeFolders(cx,actor) {
  return many(`SELECT f.id,f.parent_id,f.name,f.member_id IS NULL AS system,
    ${manageableFolder} AND $2 AS can_manage,
    ${manageableFolder} AND $2 AND ${emptyFolder} AS can_delete
    FROM knowledge_folders f
    ORDER BY (f.member_id IS NOT NULL),f.sort_order NULLS LAST,f.name,f.id`,
    [actor.id,actor.role!=='viewer',manageAll(actor)],cx);
}

export async function assertFolder(cx,actor,id,{lock=false}={}) {
  if(!id) return null;
  const folder=await one(`SELECT id FROM knowledge_folders WHERE id=$1
    ${lock?'FOR KEY SHARE':''}`,[id],cx);
  if(!folder) throw hidden();
  return folder.id;
}

async function lockFolderTree(cx,actor) {
  if(actor.role==='viewer') throw forbid();
  await cx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['knowledge-folders:organization']);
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
  await event(cx,actor,'knowledge_folder_created',null,{folder_id:folder.id,parent_id:parent});
  return {data:{folder}};
}

export async function updateFolder(cx,actor,input) {
  await lockFolderTree(cx,actor);
  const folder=await one(`SELECT f.id,f.parent_id,f.name FROM knowledge_folders f WHERE f.id=$2 AND ${manageableFolder}`,
    [actor.id,input.folder_id,manageAll(actor)],cx);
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
      WHERE member_id IS NOT NULL AND parent_id IS NOT DISTINCT FROM $1::uuid AND id<>$2
      ORDER BY sort_order NULLS LAST,name,id`,[parent,folder.id],cx);
    ordered=siblings.map(row=>row.id);
    const position=target.before_id?ordered.indexOf(target.before_id):ordered.length;
    ensure(position>=0,'FOLDER_POSITION_CHANGED','目标位置已变更，请刷新目录后重试',409);
    ordered.splice(position,0,folder.id);
  }
  const duplicate=await one(`SELECT 1 FROM knowledge_folders WHERE parent_id IS NOT DISTINCT FROM $1::uuid
    AND name=$2 AND id<>$3`,[parent,name,folder.id],cx);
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
  const owned=await one(`SELECT f.id FROM knowledge_folders f WHERE f.id=$2 AND ${manageableFolder} FOR UPDATE`,
    [actor.id,input.folder_id,manageAll(actor)],cx);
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
  const row=await one(`UPDATE knowledge k SET folder_id=$3,
    folder_order=CASE WHEN folder_id IS DISTINCT FROM $3 THEN NULL ELSE folder_order END
    WHERE id=$1 AND (member_id=$2 OR ($4 AND ${organizationKnowledge})) AND state<>'withdrawn'
    RETURNING id,folder_id,${organizationKnowledge} AS shared`,[input.knowledge_id,actor.id,folder,manageAll(actor)],cx);
  if(!row) throw hidden();
  if(input.position){
    const siblings=await many(`SELECT k.id FROM knowledge k WHERE
      (($4 AND ${organizationKnowledge}) OR (NOT $4 AND k.member_id=$1 AND NOT ${organizationKnowledge}))
      AND k.folder_id IS NOT DISTINCT FROM $2::uuid AND k.id<>$3 AND k.state<>'withdrawn'
      ORDER BY folder_order NULLS LAST,created_at DESC,id DESC`,[actor.id,folder,row.id,row.shared],cx);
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
