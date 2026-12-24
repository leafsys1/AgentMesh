import { useState, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { bytes, chineseDate, Empty, ErrorMessage, Link, Loading, go, useData, type Identity, type Row } from './core';
import './overview.css';

const cardStateText: Record<string, string> = {
  idle: '空闲', allocated: '占用未计算', computing: '计算中', unhealthy: '健康异常', unknown: '采集异常', unreachable: '采集异常',
};

function relative(value?: string) {
  if (!value) return '—';
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + ' 分钟前';
  if (minutes < 1440) return Math.round(minutes / 60) + ' 小时前';
  return chineseDate(value, true);
}

type Tip = { x: number; y: number; title: string; lines: string[] };

// 悬停详情：跟着鼠标浮在页面上，不撑开条目不挤动别的内容。
function useHoverTip() {
  const [tip, setTip] = useState<Tip | null>(null);
  function place(event: ReactMouseEvent) {
    const margin = 12, width = 350, height = 250;
    return {
      x: Math.max(margin, Math.min(event.clientX + 18, window.innerWidth - width - margin)),
      y: Math.max(margin, Math.min(event.clientY + 18, window.innerHeight - height - margin)),
    };
  }
  function bind(title: string, lines: (string | undefined | null)[]) {
    const content = { title, lines: lines.filter((line): line is string => Boolean(line)) };
    return {
      onMouseEnter: (event: ReactMouseEvent) => setTip({ ...content, ...place(event) }),
      onMouseMove: (event: ReactMouseEvent) => setTip(current => { const at = place(event); return { ...(current || content), ...at }; }),
      onMouseLeave: () => setTip(null),
    };
  }
  return { tip, bind };
}

function HoverTip({ tip }: { tip: Tip }) {
  return createPortal(<div className="hover-tip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
    <strong className="hover-tip-title">{tip.title}</strong>
    {tip.lines.map((line, index) => <p key={index}>{line}</p>)}
  </div>, document.body);
}

// 总览里一行要塞 8 个卡，只留卡号和状态色（颜色对应上面固定的图例），完整状态放进 title。
function CardPill({ card, compact = false }: { card: Row; compact?: boolean }) {
  const label = cardStateText[card.state] || card.state;
  const detail = [label, card.aicore != null ? 'AICore ' + card.aicore + '%' : '',
    card.hbm_total_mb ? 'HBM ' + Math.round(card.hbm_used_mb / 1024) + '/' + Math.round(card.hbm_total_mb / 1024) + 'G' : '',
    card.processes?.length ? card.processes.map((process: Row) => process.name).join('、') : '', card.message || '']
    .filter(Boolean).join(' · ');
  const title = (compact ? card.card + ' 号 · ' : '') + detail;
  return <span className={'card-pill ' + card.state} title={title} aria-label={card.card + ' 号 · ' + label}><i className="dot" />
    <span className="card-pill-text">{compact ? card.card : card.card + ' 号 · ' + label}</span></span>;
}

function FeedZone({ feed }: { feed: Row }) {
  const items: Row[] = feed?.items || [];
  const repositories: Row[] = feed?.repositories || [];
  const broken = repositories.filter(repository => repository.state === 'error');
  if (!items.length) {
    return <Empty title="暂无仓库动态" description={repositories.length ? '已登记仓库还没有开放的 PR 或 Issue。' : '先在仓库看板登记仓库。'} />;
  }
  return <>
    {broken.length > 0 && <p className="muted overview-note">读取异常：{broken.map(repository => repository.repository + '（' + (repository.error || '未知错误') + '）').join('；')}</p>}
    <ul className="feed-list">
      {items.map(item => <li key={item.repository + item.kind + item.number} className="feed-item">
        <div className="feed-head">
          <span className={'feed-kind ' + item.kind}>{item.kind === 'pull' ? 'PR' : 'Issue'}</span>
          <a href={item.url} target="_blank" rel="noreferrer" className="feed-title one-line">{item.title}</a>
          <span className="muted feed-repo">{item.repository.split('/')[1] || item.repository}#{item.number}</span>
        </div>
        {item.latest_comment
          ? <p className="feed-comment"><strong>{item.latest_comment.author || '匿名'}</strong>
              <span className="one-line">{String(item.latest_comment.body || '').slice(0, 200)}</span>
              <time>{relative(item.latest_comment.created_at)}</time></p>
          : <p className="feed-comment muted">暂无评论 · 更新于 {relative(item.activity_at)}</p>}
      </li>)}
    </ul>
  </>;
}

function ResourceZone({ resources }: { resources: Row[] }) {
  if (!resources.length) return <Empty title="暂无登记的计算资源" />;
  const counts: Record<string, number> = {};
  for (const resource of resources) for (const card of resource.cards || []) counts[card.state] = (counts[card.state] || 0) + 1;
  return <>
    <p className="overview-counts">{[['computing', '计算中'], ['allocated', '占用未计算'], ['idle', '空闲'], ['unhealthy', '健康异常'], ['unknown', '采集异常']]
      .map(([state, label]) => <span key={state} className={'card-pill ' + state}><i className="dot" />{label} {counts[state] || 0}</span>)}</p>
    <ul className="resource-list">
      {resources.map(resource => <li key={resource.id} className="resource-line">
        <div className="resource-line-head">
          <Link to="/resources">{resource.label}</Link>
          <small className="sub">{resource.cards?.length ? resource.cards.length + ' 个逻辑卡' : '未采集'}
            {resource.health_checked_at ? ' · ' + relative(resource.health_checked_at) : ''}</small>
        </div>
        <div className="resource-cards">
          {(resource.cards || []).slice().sort((a: Row, b: Row) => Number(a.card) - Number(b.card)).map((card: Row) => <CardPill key={card.card} card={card} compact />)}
        </div>
        {!(resource.cards || []).length && <p className="resource-empty">还没有采集到卡状态，下一轮采集后自动更新</p>}
      </li>)}
    </ul>
  </>;
}

// 每条固定两行：标题行（员工、任务号、任务标题、时间、条数）+ 摘要行；更多内容悬停时浮层显示。
function CheckpointZone({ checkpoints }: { checkpoints: Row }) {
  const rows: Row[] = checkpoints?.rows || [];
  const { tip, bind } = useHoverTip();
  if (!rows.length) return <Empty title="今日还没有提交检查点" description="员工提交任务检查点后，这里按人按任务汇总。" />;
  return <>
    <ul className="mini-list">
      {rows.map(row => <li key={row.member_id + '-' + row.task_id} className="mini-card"
        onClick={() => go('/tasks/' + row.task_id)}
        {...bind(String(row.member_name) + ' · TASK-' + row.task_number, [
          row.task_title, row.summary || row.stage,
          '今日 ' + row.checkpoints + ' 条检查点 · 最近一条 ' + relative(row.last_at),
        ])}>
        <div className="mini-line">
          <span className="mini-name">{row.member_name}</span>
          <span className="mini-task">TASK-{row.task_number}</span>
          <span className="mini-title one-line">{row.task_title || '—'}</span>
          <span className="mini-time">{relative(row.last_at)}</span>
          <span className="mini-count">{row.checkpoints}</span>
        </div>
        <p className="mini-summary">{row.summary || row.stage || '这条检查点没有写摘要'}</p>
      </li>)}
    </ul>
    {tip && <HoverTip tip={tip} />}
  </>;
}

function DockerHubZone({ dockerhub }: { dockerhub?: Row }) {
  const items: Row[] = dockerhub?.items || [];
  const { tip, bind } = useHoverTip();
  return <>
    <ul className="mini-list">
      {items.length ? items.map(img => {
        const refShort = `${img.repository}:${img.tag}`;
        const isPending = img.status === 'pending';
        const timeVal = img.registry_created_at || img.created_at || img.updated_at;
        const summaryParts = [
          img.hardware_target,
          img.topology,
          img.model_target,
          img.framework_stack,
          img.updated_by_name || img.created_by_name,
        ].filter(Boolean);
        const summaryLine = summaryParts.length
          ? summaryParts.join(' · ')
          : (img.description_preview || (isPending ? '待终端或 Agent 执行推送命令' : '私有仓库推理镜像'));
        const hoverLines = [
          img.image_ref ? `地址：${img.image_ref}` : '',
          img.model_target ? `模型：${img.model_target}` : '',
          img.framework_stack ? `环境：${img.framework_stack}` : '',
          [img.architecture, img.hardware_target, img.topology, img.task_ref].filter(Boolean).join(' · '),
          img.description_preview ? img.description_preview : '',
          [
            isPending ? '待提交' : '已入库',
            img.auto_inherited ? `自动继承自 ${String(img.inherited_from_tag || '上一版本')}` : '',
            Number(img.history_count || 0) > 0 ? `最新版（共 ${img.version_count} 个版本）` : '',
            img.size_bytes != null ? bytes(Number(img.size_bytes)) : '',
            img.updated_by_name || img.created_by_name ? `维护 ${img.updated_by_name || img.created_by_name}` : '',
            `更新于 ${relative(timeVal)}`,
          ].filter(Boolean).join(' · '),
        ];
        return <li key={refShort} className="mini-card"
          data-testid={`overview-docker-item-${img.repository}-${img.tag}`}
          onClick={() => go('/repositories?hub=dockerhub&open=' + encodeURIComponent(refShort))}
          {...bind(refShort, hoverLines)}>
          <div className="mini-line docker">
            <span className="mini-title one-line">{refShort}</span>
            <span className="mini-docker-meta">
              <span className={'badge b-' + (isPending ? 'pending' : 'done')}>{isPending ? '待提交' : '已入库'}</span>
              {img.auto_inherited && (
                <span
                  className="dh-chip is-inherited mini-inherited-chip"
                  title={`自动继承自 ${String(img.inherited_from_tag || '上一版本')}，编辑保存后消失`}
                >
                  自动继承
                </span>
              )}
              <span className="mini-time">{relative(timeVal)}</span>
            </span>
          </div>
          <p className="mini-summary">{summaryLine}</p>
        </li>;
      }) : <li className="mini-empty"><Empty title="暂无推理镜像" description="前往仓库看板的 DockerHub 页签提交或同步镜像。" /></li>}
    </ul>
    {tip && <HoverTip tip={tip} />}
  </>;
}

export function OverviewPage({ me: _me }: { me: Identity }) {
  const data = useData<Row>('/overview', true, 20000);
  const feed = data.data?.feed, resources = data.data?.resources || [], checkpoints = data.data?.checkpoints, dockerhub = data.data?.dockerhub;
  return <section className="overview">
    <ErrorMessage error={data.error} />
    {data.isPending ? <Loading /> : <div className="overview-grid">
      <section className="overview-panel area-feed" aria-label="仓库 PR 与 Issue 动态">
        <h3>仓库 PR / Issue <small className="sub">按最新评论排序</small></h3>
        <div className="overview-scroll"><FeedZone feed={feed} /></div>
      </section>
      <section className="overview-panel area-resources panel-resources" aria-label="计算资源卡占用">
        <h3>计算资源占用 <small className="sub">每 5 分钟采集</small></h3>
        <div className="overview-scroll"><ResourceZone resources={resources} /></div>
      </section>
      <div className="overview-side">
        <section className="overview-panel" aria-label="Docker仓库" data-testid="overview-dockerhub-panel">
          <h3>Docker仓库 <small className="sub">{dockerhub?.total_versions ? `${dockerhub.total_repos} 组 · ${dockerhub.total_versions} 版本` : '暂无镜像'}</small>
            <span className="overview-head-actions">
              <Link className="button small" to="/repositories?hub=dockerhub" data-testid="overview-dockerhub-all-link">全部镜像</Link>
            </span>
          </h3>
          <div className="overview-scroll"><DockerHubZone dockerhub={dockerhub} /></div>
        </section>
        <section className="overview-panel" aria-label="今日任务检查点" data-testid="overview-checkpoints-panel">
          <h3>今日检查点 <small className="sub">{checkpoints?.total ?? 0} 次</small></h3>
          <div className="overview-scroll"><CheckpointZone checkpoints={checkpoints} /></div>
        </section>
      </div>
    </div>}
  </section>;
}
