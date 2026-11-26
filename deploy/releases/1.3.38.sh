#!/usr/bin/env bash
set -euo pipefail
umask 077
cd /home/hzzg/tiankuan/yxy/team-agent-hub
base=$PWD
exec 9>deploy/deployment.lock
flock -n 9

previous=releases/1.3.37
next=releases/1.3.38
stage=state/agentmesh-review-reopen-1.3.38
test "$(readlink current)" = "$previous"
test ! -e "$next"
printf '%s  %s\n' "$1" "$stage/release.tar.gz" | sha256sum -c -
build=$(mktemp -d releases/.1.3.38.XXXXXX)
switched=0

switch_release(){
  local temporary
  temporary=$(mktemp -d "$stage/switch.XXXXXX")
  ln -s "$1" "$temporary/current"
  mv -Tf "$temporary/current" current
  rmdir "$temporary"
}
healthy(){
  local version=$1
  for attempt in {1..18}; do
    if systemctl --user is-active --quiet team-agent-hub-api team-agent-hub-worker &&
       curl --noproxy '*' -fsS --max-time 3 http://127.0.0.1:18888/healthz 2>/dev/null | rg -Fq "\"version\":\"$version\""; then
      return 0
    fi
    sleep 1
  done
  return 1
}
rollback(){
  local result=$?
  trap - EXIT
  if [[ "$switched" == 1 && "$(readlink current)" == "$next" ]]; then
    switch_release "$previous"
    systemctl --user restart team-agent-hub-api team-agent-hub-worker
    healthy 1.3.37 && echo 'Rolled back to 1.3.37' || echo 'Rollback health requires review' >&2
  fi
  exit "$result"
}
trap rollback EXIT

tar -xzf "$stage/release.tar.gz" -C "$build"
diff -qr "$previous/packages/database" "$build/packages/database"
diff -qr "$previous/packages/knowledge" "$build/packages/knowledge"
diff -qr "$previous/apps/worker" "$build/apps/worker"
diff -qr "$previous/deploy" "$build/deploy"
diff -qr "$previous/integrations" "$build/integrations"
expected=$(printf '%s\n' apps/api/index.js apps/web/src/core.tsx apps/web/src/style.css apps/web/src/tasks.tsx   packages/domain/admin.js packages/domain/artifacts.js packages/domain/tasks.js | sort)
observed=$(for directory in apps packages; do
  diff -qr "$previous/$directory" "$build/$directory" || test "$?" -eq 1
done | awk -v prefix="$previous/" '$1=="Files" && index($2,prefix)==1 {print substr($2,length(prefix)+1); next} {print $0}' | sort)
test "$observed" = "$expected"
test -s "$build/dist/web/index.html"
for filename in apps/api/index.js packages/domain/admin.js packages/domain/tasks.js packages/domain/artifacts.js; do
  "$base/deploy/node" --check "$build/$filename"
done
cp -al "$previous/node_modules" "$build/node_modules"
echo 'Release scope and dependency baseline verified'

(
  cd "$previous"
  "$base/deploy/node" --env-file="$base/state/prod/runtime.env" --input-type=module <<'JS'
import {setTimeout as wait} from 'node:timers/promises';
import {db,one} from './packages/database/index.js';
try {
  for(let i=0;i<45;i++){
    const {count}=await one("SELECT count(*)::int AS count FROM jobs WHERE state='working' AND locked_until>now()");
    if(!count){ console.log('Job queue has no active work'); break; }
    if(i===0) console.log('Waiting for active background work');
    if(i===44) throw new Error('Background work remained active');
    await wait(2000);
  }
} finally { await db.end(); }
JS
)

mv -T "$build" "$next"
switched=1
switch_release "$next"
systemctl --user restart team-agent-hub-api team-agent-hub-worker
healthy 1.3.38
curl --noproxy '*' -fsS --max-time 3 http://127.0.0.1:18888/healthz
printf '\n'
status(){
  curl --noproxy '*' -sS --max-time 4 -o /dev/null -w '%{http_code}' \
    -H 'Host: mcp.leafs.dpdns.org:8899' "http://127.0.0.1:18888$1"
}
for page in /tasks /knowledge /reports; do
  result=$(status "$page")
  test "$result" = 200
  printf '%s %s\n' "$page" "$result"
done
test "$(status /api/v1/tasks)" = 401
for bundle in "$next"/dist/web/assets/index-*; do
  test "$(status "/assets/${bundle##*/}")" = 200
done
(
  cd "$next"
  "$base/deploy/node" --env-file="$base/state/prod/runtime.env" --input-type=module <<'JS'
import {db,one} from './packages/database/index.js';
import {taskGet,taskSearch} from './packages/domain/tasks.js';
const cx=await db.connect();
try {
  await cx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const target=await one('SELECT id,number,status,version,epoch,assignee_id FROM tasks WHERE number=6',[],cx);
  if(!target) throw new Error('TASK-6 was not found');
  const actor=await one('SELECT id,role,name FROM members WHERE id=$1 AND active',[target.assignee_id],cx);
  if(actor) {
    const detail=await taskGet(cx,{...actor,source:'web'},{task_id:target.id,sections:['overview','runs','submissions']});
    const board=await taskSearch(cx,actor,{query:'TASK-6',limit:20});
    const card=board.items.find(item=>item.id===target.id);
    if(!card||card.can_reopen_review!==detail.permissions.reopen_review) throw new Error('Board and detail flags differ');
    console.log(JSON.stringify({number:target.number,status:target.status,version:target.version,epoch:target.epoch,
      can_reopen_review:card.can_reopen_review,submission_count:detail.submissions.length,task_id:target.id}));
  } else {
    console.log(JSON.stringify({number:target.number,status:target.status,version:target.version,epoch:target.epoch}));
  }
  await cx.query('ROLLBACK');
} finally { cx.release(); await db.end(); }
JS
)
systemctl --user show team-agent-hub-api.service team-agent-hub-worker.service -p Id -p ActiveState -p MainPID
switched=0
echo '1.3.38 live on local service'
