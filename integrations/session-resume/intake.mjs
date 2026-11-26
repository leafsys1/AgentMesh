import { access, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';

const privateRequest = /(?:私聊|私人(?:会话|话题|任务)|个人(?:会话|话题|任务)|(?:不用|不需要|不要|别)(?:接入|关联|上报|同步|上传)|\b(?:private chat|personal task|do not (?:upload|report|share|link))\b)/iu;
const informational = /^(?:请)?(?:帮我)?(?:解释|介绍|翻译|科普|怎么|如何|什么是|举个例子)|^(?:请)?(?:帮我)?(?:写|生成).{0,80}(?:教程|教学示例)|^(?:what is|explain|translate|how (?:can|do|would) I)\b/iu;
const continuation = /继续|接着|接续|接手|恢复|接棒|\b(?:resume|continue|pick up|take over)\b/iu;
const assignment = /领取|认领|关联|推进|处理|执行|\b(?:claim|link|work on)\b/iu;
const teamRequest = /(?:新建|创建|接入|加入|匹配|查找|领取|认领|接续).{0,10}(?:团队任务|工作台任务)|\b(?:create|claim|link|resume)\b.{0,16}\bteam task\b/iu;
const infraTarget = /(?:\b(?:npu|gpu|ascend|910[bc]|k8s|kubernetes|vllm|kubectl|ssh)\b|服务器|算力|测试机|容器|集群|算子|压测|性能基线|模型部署)/iu;
const infraAction = /部署|压测|调优|回归|复现|排查|挂载|重启|启动|核验|(?:登录|登入).{0,120}(?:执行|运行|检查|测试)|\b(?:deploy|benchmark|troubleshoot|restart|profile|reproduce)\b/iu;
const workRequest = /^(?:\/goal\s+|请|帮我|麻烦|需要你|接着|继续|接手|执行|运行|登录|连接|在|对|用|(?:please|deploy|benchmark|restart|reproduce|ssh)\b)/iu;

export const isPrivateRequest=text=>typeof text==='string'&&privateRequest.test(text.normalize('NFKC'));

export function intakeIntent(value, mode) {
  if (!['focused', 'team'].includes(mode) || typeof value !== 'string') return null;
  const text = value.slice(0, 8192).normalize('NFKC').trim();
  if (!text || isPrivateRequest(text) || informational.test(text)) return null;
  const reference = /\bTASK-(\d{1,15})\b/iu.exec(text);
  const resume = continuation.test(text);
  if (reference && (resume || assignment.test(text) || /^TASK-\d+$/iu.test(text))) {
    return { resume: true, number: Number(reference[1]) };
  }
  if (teamRequest.test(text) || (workRequest.test(text) && infraTarget.test(text) && (infraAction.test(text) || resume)) ||
      (mode === 'team' && /^\/goal\s+\S/iu.test(text))) return { resume, number: null };
  return null;
}

const active = new Set(['ready', 'in_progress', 'blocked']);

export function intakeCandidates(tasks, memberId, requestedNumber) {
  return tasks.filter(task => task.visibility !== 'private' && active.has(task.status) &&
    (requestedNumber == null || String(task.number) === String(requestedNumber)) &&
    (task.assignee_id === memberId || (task.status === 'ready' && task.assignee_id == null && task.owner_id === memberId)))
    .slice(0, 3).map(task => ({
      number: task.number,
      title: String(task.title).replace(/[\r\n\t]/g, ' ').slice(0, 100),
      project: String(task.project_name).replace(/[\r\n\t]/g, ' ').slice(0, 80),
      status: task.status,
    }));
}

export async function offered(path) {
  try { await access(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function markOffered(folder, path) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    const marker = await open(path, 'wx', 0o600);
    await marker.close();
    return true;
  } catch (error) { if (error.code === 'EEXIST') return false; throw error; }
}
