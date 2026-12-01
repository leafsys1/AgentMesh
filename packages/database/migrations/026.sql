-- Keep folder IDs and parent/document links. A formerly private sibling with
-- the same name receives a deterministic suffix when entering the shared tree.
DO $$
DECLARE
  collided record;
  suffix text;
  proposed text;
  sequence integer;
BEGIN
  FOR collided IN
    SELECT id,parent_id,name FROM (
      SELECT f.*,row_number() OVER (
        PARTITION BY parent_id,name
        ORDER BY (member_id IS NOT NULL),sort_order NULLS LAST,created_at,id
      ) AS position
      FROM knowledge_folders f
    ) ranked
    WHERE position>1
    ORDER BY parent_id NULLS FIRST,name,position,id
  LOOP
    sequence := 2;
    LOOP
      suffix := '（'||sequence||'）';
      proposed := left(collided.name,80-char_length(suffix))||suffix;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM knowledge_folders
        WHERE parent_id IS NOT DISTINCT FROM collided.parent_id AND name=proposed
      );
      sequence := sequence+1;
    END LOOP;
    UPDATE knowledge_folders SET name=proposed WHERE id=collided.id;
  END LOOP;
END $$;

CREATE UNIQUE INDEX knowledge_folders_shared_name
  ON knowledge_folders(parent_id,name) NULLS NOT DISTINCT;
