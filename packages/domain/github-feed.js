import { readFileSync } from 'node:fs';
import { json, many, one } from '../database/index.js';
import { projectRoles } from './access.js';
import { notify } from './journal.js';
import { repositoryWatchers } from './repositories.js';

const API = 'https://api.github.com';
const ITEMS_PER_REPO = 50;
const COMMENT_BUDGET = 8;

// 私有仓库必须带令牌；令牌可以放环境变量，也可以放在仅本用户可读的文件里。
let fileToken;
function token() {
  if (process.env.HUB_GITHUB_TOKEN) return process.env.HUB_GITHUB_TOKEN;
  if (fileToken === undefined) {
    fileToken = '';
    const file = process.env.HUB_GITHUB_TOKEN_FILE;
    if (file) { try { fileToken = readFileSync(file, 'utf8').trim(); } catch { fileToken = ''; } }
  }
  return fileToken;
}
const headers = extra => ({ accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
  'user-agent': 'team-agent-hub', ...(token() ? { authorization: 'Bearer ' + token() } : {}), ...extra });

// 仓库看板登记的仓库即总览里的信息源；项目仓库按当前成员的项目权限过滤。
export function visibleRepositories(cx, actor) {
  return many(`SELECT DISTINCT repository FROM organization_repositories
    UNION
    SELECT DISTINCT r.repository FROM project_repositories r JOIN (${projectRoles}) a ON a.project_id=r.project_id
    ORDER BY repository`, [actor.id], cx);
}

export async function scheduleGitHubFeed(cx) {
  return cx.query(`WITH registered AS (
      SELECT repository FROM organization_repositories UNION SELECT repository FROM project_repositories)
    INSERT INTO jobs(kind,dedupe,payload)
    SELECT 'github_feed','github_feed:'||r.repository,jsonb_build_object('repository',r.repository)
    FROM (SELECT DISTINCT repository FROM registered) r LEFT JOIN github_feed_state s USING(repository)
    WHERE s.checked_at IS NULL OR s.checked_at<=now()-interval '5 minutes'
    ON CONFLICT(dedupe) DO UPDATE SET state='pending',attempts=0,run_after=now(),locked_until=NULL,error=NULL,finished_at=NULL
      WHERE jobs.state IN ('done','failed','skipped')`);
}

async function call(url, extraHeaders = {}) {
  const response = await fetch(url, { headers: headers(extraHeaders), signal: AbortSignal.timeout(15000) });
  return { status: response.status, etag: response.headers.get('etag'), remaining: Number(response.headers.get('x-ratelimit-remaining') ?? 60),
    body: response.status === 304 ? null : await response.json().catch(() => null) };
}

const age = value => (value ? new Date(value).getTime() : 0);

// 一条记录 = 一个 open 的 PR 或 Issue；评论只按需补取，且次数随评论数变化才重取。
async function latestComment(repository, item, cached, budget) {
  const count = Number(item.comments || 0);
  if (!count) return { comment: null, budget };
  if (cached?.latest_comment && cached.comments === count) return { comment: cached.latest_comment, budget };
  if (budget <= 0) return { comment: cached?.latest_comment ?? null, budget };
  const url = API + '/repos/' + repository + '/issues/' + item.number + '/comments?per_page=1&page=' + count;
  const response = await call(url);
  budget -= 1;
  const comment = Array.isArray(response.body) ? response.body[0] : null;
  return {
    comment: comment ? { author: comment.user?.login ?? null, body: String(comment.body || '').slice(0, 600),
      created_at: comment.created_at, url: comment.html_url } : null,
    budget,
  };
}

export async function syncGitHubFeed(cx, repository) {
  const state = await one('SELECT * FROM github_feed_state WHERE repository=$1', [repository], cx);
  const previous = state?.etag ? JSON.parse(state.etag) : {};
  const url = API + '/repos/' + repository + '/issues?state=open&per_page=' + ITEMS_PER_REPO +
    '&sort=updated&direction=desc';
  let response;
  try {
    response = await call(url, previous.etag ? { 'if-none-match': previous.etag } : {});
  } catch (error) {
    await cx.query(`INSERT INTO github_feed_state(repository,state,error,checked_at) VALUES($1,'error',$2,now())
      ON CONFLICT(repository) DO UPDATE SET state='error',error=EXCLUDED.error,checked_at=now()`,
    [repository, String(error.code || error.name).slice(0, 80)]);
    return { state: 'retry', delay: 120, error: 'GITHUB_FEED_UNAVAILABLE' };
  }
  if (response.status === 304 || response.status === 200) {
    if (response.status === 200 && Array.isArray(response.body)) {
      const cached = await many('SELECT * FROM github_feed_items WHERE repository=$1', [repository], cx);
      const byKey = new Map(cached.map(row => [row.kind + ':' + row.number, row]));
      const fresh = [];
      // 未认证调用每小时只有 60 次，余量不足时本轮不再补取评论，只更新列表。
      let budget = response.remaining < 10 ? 0 : COMMENT_BUDGET;
      const seen = [];
      for (const item of response.body) {
        const kind = item.pull_request ? 'pull' : 'issue';
        const existing = byKey.get(kind + ':' + item.number);
        const result = await latestComment(repository, item, existing, budget);
        budget = result.budget;
        const activity = age(result.comment?.created_at) > age(item.updated_at) ? result.comment.created_at : item.updated_at;
        seen.push([repository, kind, item.number, String(item.title || '').slice(0, 400), item.html_url,
          item.user?.login ?? null, item.state ?? 'open', Boolean(item.draft), Number(item.comments || 0),
          activity, item.created_at, result.comment ? json(result.comment) : null]);
        // 有新评论（或评论从无到有）时通知订阅者；同一条评论只提醒一次。
        if (result.comment && result.comment.url && result.comment.url !== existing?.latest_comment?.url) {
          fresh.push({ repository, kind, number: item.number, title: String(item.title || '').slice(0, 200),
            url: item.html_url, comment: result.comment });
        }
      }
      // 只保留本次仍然 open 的条目，关闭的 PR/Issue 立刻从总览消失。
      await cx.query(`DELETE FROM github_feed_items WHERE repository=$1 AND NOT ((kind||':'||number)=ANY($2::text[]))`,
        [repository, seen.map(row => row[1] + ':' + row[2])]);
      if (fresh.length) {
        for (const watcher of await repositoryWatchers(cx, repository)) {
          for (const item of fresh) {
            await notify(cx, null, watcher.member_id, 'repo_comment',
              'repo_comment:' + repository + ':' + item.kind + ':' + item.number + ':' + item.comment.url,
              { repository, kind: item.kind, number: item.number, title: item.title, url: item.url,
                author: item.comment.author, excerpt: item.comment.body, comment_url: item.comment.url });
          }
        }
      }
      for (const row of seen) {
        await cx.query(`INSERT INTO github_feed_items(repository,kind,number,title,url,author,state,draft,comments,activity_at,opened_at,latest_comment,fetched_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now())
          ON CONFLICT(repository,kind,number) DO UPDATE SET title=EXCLUDED.title,url=EXCLUDED.url,author=EXCLUDED.author,
            state=EXCLUDED.state,draft=EXCLUDED.draft,comments=EXCLUDED.comments,activity_at=EXCLUDED.activity_at,
            latest_comment=EXCLUDED.latest_comment,fetched_at=now()`, row);
      }
    }
    await cx.query(`INSERT INTO github_feed_state(repository,etag,state,error,checked_at,fetched_at)
      VALUES($1,$2,'ready',NULL,now(),now()) ON CONFLICT(repository) DO UPDATE SET
      etag=COALESCE(EXCLUDED.etag,github_feed_state.etag),state='ready',error=NULL,checked_at=now(),fetched_at=now()`,
    [repository, response.status === 200 ? json({ // 只缓存已消费的 ETag，304 时保留原值
      etag: response.etag }) : state.etag]);
    return { state: 'done' };
  }
  const message = response.status === 403 ? 'RATE_LIMITED' : response.status === 404 ? 'REPOSITORY_NOT_FOUND'
    : 'GITHUB_FEED_' + response.status;
  await cx.query(`INSERT INTO github_feed_state(repository,state,error,checked_at) VALUES($1,'error',$2,now())
    ON CONFLICT(repository) DO UPDATE SET state='error',error=EXCLUDED.error,checked_at=now()`, [repository, message]);
  return { state: response.status === 403 || response.status === 404 ? 'done' : 'retry', delay: 300, error: message };
}

export async function overviewFeed(cx, actor, limit = 12) {
  const rows = await many(`SELECT DISTINCT ON (f.repository,f.kind,f.number) f.repository,f.kind,f.number,f.title,f.url,
      f.author,f.state,f.draft,f.comments,f.activity_at,f.opened_at,f.latest_comment,f.fetched_at
    FROM github_feed_items f JOIN (${visibleRepositoriesQuery()}) v ON v.repository=f.repository
    ORDER BY f.repository,f.kind,f.number`, [actor.id], cx);
  const items = rows.sort((left, right) => age(right.activity_at) - age(left.activity_at));
  const repositories = await many(`SELECT repository,state,error,checked_at FROM github_feed_state
    WHERE repository IN (${visibleRepositoriesQuery()})`, [actor.id], cx);
  return { items: items.slice(0, limit * 4), repositories };
}

// 复用同一段可见性 SQL，避免这里和接口层各写一份。
export function visibleRepositoriesQuery() {
  return `SELECT DISTINCT repository FROM organization_repositories
    UNION
    SELECT DISTINCT r.repository FROM project_repositories r JOIN (${projectRoles}) a ON a.project_id=r.project_id`;
}
