ALTER TABLE memory_activity ADD COLUMN org_action text;
ALTER TABLE memory_activity DROP CONSTRAINT memory_activity_operation_check;
ALTER TABLE memory_activity ADD CHECK (operation IN ('retain','recall','forget','reconcile','knowledge'));
ALTER TABLE memory_activity DROP CONSTRAINT memory_activity_result_check;
ALTER TABLE memory_activity ADD CHECK (result IN (
  'submitted','indexed','retry','failed','skipped','removed','hit','miss','unavailable','rejected','recovered',
  'success','published','queued','withdrawn'
));
CREATE INDEX memory_activity_org_feed ON memory_activity(created_at DESC,id DESC) WHERE org_action IS NOT NULL;
CREATE INDEX memory_activity_org_document ON memory_activity(knowledge_id,id DESC) WHERE org_action IS NOT NULL;

UPDATE memory_activity l SET org_action=j.kind
FROM jobs j WHERE l.channel='worker' AND l.request_id=j.id AND j.kind IN ('org_retain','org_forget');

UPDATE memory_activity l SET org_action='org_memory_recall'
FROM mcp_token_activity m WHERE l.channel='mcp' AND l.operation='recall'
  AND l.token_id=m.token_id AND l.request_id=m.request_id AND m.tool_name='org_memory_recall'
  AND (SELECT count(*) FROM mcp_token_activity x WHERE x.token_id=m.token_id AND x.request_id=m.request_id
       AND x.tool_name IN ('knowledge_search','org_memory_recall'))=1;

INSERT INTO memory_activity(member_id,token_id,request_id,operation,channel,result,result_code,client_name,client_version,created_at,org_action)
SELECT t.member_id,t.id,m.request_id,CASE WHEN m.tool_name='org_memory_recall' THEN 'recall' ELSE 'knowledge' END,'mcp',
  CASE WHEN m.http_status>=500 OR m.result_code IN ('INTERNAL_ERROR','DEPENDENCY_UNAVAILABLE','INVALID_RESPONSE')
    OR m.result_code LIKE 'HINDSIGHT_%' THEN 'failed' WHEN m.result_code<>'OK' THEN 'rejected' ELSE 'success' END,
  NULLIF(m.result_code,'OK'),m.client_name,m.client_version,m.created_at,m.tool_name
FROM mcp_token_activity m JOIN access_tokens t ON t.id=m.token_id
WHERE m.tool_name IN ('org_knowledge_search','knowledge_browse','org_knowledge_write','org_memory_retain','org_memory_recall')
  AND NOT EXISTS(SELECT 1 FROM memory_activity l WHERE l.request_id=m.request_id AND l.token_id=m.token_id AND l.org_action=m.tool_name);
