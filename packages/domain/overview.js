import { many } from '../database/index.js';
import { projectRoles } from './access.js';
import { overviewFeed } from './github-feed.js';
import { resultCards } from './results.js';
import { resourceHealthRows } from './resource-probe.js';
import { overviewDockerHubSummary } from './dockerhub.js';

// 总览只读：仓库动态、按卡占用、Docker仓库、今日检查点四块一次取回，页面一屏渲染。
export async function overview(cx, actor, { feedLimit = 24 } = {}) {
  const shanghaiDay = `(date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')`;
  const [feed, checkpoints, checkpointTotal, results, resources, dockerhub] = await Promise.all([
    overviewFeed(cx, actor, feedLimit),
    // 今日检查点按人按任务汇总成一条：最新一条的摘要直接显示，完整内容放进悬停浮层。
    many(`SELECT g.member_id,g.member_name,g.task_id,g.task_number,g.task_title,g.checkpoints,g.last_at,
        left(NULLIF(g.body->>'summary',''),600) AS summary,
        left(NULLIF(g.body->>'stage',''),120) AS stage
      FROM (SELECT c.member_id,c.task_id,c.body,c.created_at,
          m.name AS member_name,t.number AS task_number,t.title AS task_title,
          (count(*) OVER w)::int AS checkpoints,
          max(c.created_at) OVER w AS last_at,
          row_number() OVER (PARTITION BY c.member_id,c.task_id ORDER BY c.created_at DESC) AS rn
        FROM checkpoints c JOIN tasks t ON t.id=c.task_id JOIN members m ON m.id=c.member_id
        JOIN (${projectRoles}) a ON a.project_id=t.project_id
        WHERE c.created_at>=${shanghaiDay}
        WINDOW w AS (PARTITION BY c.member_id,c.task_id)) g
      WHERE g.rn=1
      ORDER BY g.last_at DESC LIMIT 40`, [actor.id], cx),
    many(`SELECT count(*)::int AS total
      FROM checkpoints c JOIN tasks t ON t.id=c.task_id
      JOIN (${projectRoles}) a ON a.project_id=t.project_id
      WHERE c.created_at>=${shanghaiDay}`, [actor.id], cx),
    resultCards(cx, actor, { limit: 8 }),
    many(`SELECT r.id,r.label,r.node,r.port,r.health_state,r.health_message,r.health_checked_at,r.lease_expires_at,
        CASE WHEN r.lease_expires_at<=now() THEN 'reclaimed' ELSE 'available' END AS lease_status
      FROM resources r ORDER BY r.label`, [], cx),
    overviewDockerHubSummary(cx, { limit: 16 }).catch(() => ({
      registry_host: '',
      total_repos: 0,
      total_versions: 0,
      other_count: 0,
      items: [],
    })),
  ]);
  const cards = await resourceHealthRows(cx, resources);
  return {
    feed: { items: feed.items.slice(0, feedLimit), repositories: feed.repositories },
    resources: resources.map(resource => ({ ...resource,
      cards: cards.filter(card => card.resource_id === resource.id).map(({ resource_id, ...card }) => card) })),
    checkpoints: { total: checkpointTotal[0]?.total ?? 0, rows: checkpoints,
      day: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) },
    results,
    dockerhub,
  };
}
