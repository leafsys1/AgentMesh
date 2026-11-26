ALTER TABLE tasks ADD COLUMN legacy_private_project_id uuid REFERENCES projects(id);

UPDATE tasks SET legacy_private_project_id=project_id WHERE visibility='private';

DO $$
DECLARE
  shared_project uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id WHERE p.personal) THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id
    WHERE p.personal AND (t.visibility<>'private' OR t.owner_id<>p.owner_id)
  ) THEN
    RAISE EXCEPTION 'Personal project contains tasks that cannot be moved with the original access rules';
  END IF;

  SELECT p.id INTO STRICT shared_project FROM projects p
  WHERE NOT p.personal AND p.name='部门共享项目' AND EXISTS (
    SELECT 1 FROM project_groups pg JOIN groups g ON g.id=pg.group_id
    WHERE pg.project_id=p.id AND g.all_members AND pg.role IN ('contributor','reviewer','maintainer')
  );

  UPDATE tasks t SET project_id=shared_project FROM projects p WHERE p.id=t.project_id AND p.personal;
END
$$;

ALTER TABLE tasks ADD CONSTRAINT tasks_private_legacy_only
  CHECK (visibility<>'private' OR legacy_private_project_id IS NOT NULL);
