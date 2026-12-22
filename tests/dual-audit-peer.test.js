import test from 'node:test';
import assert from 'node:assert/strict';
import { tools } from '../packages/contracts/index.js';
import {
  dualAuditConfigSchema,
  isDualPeerMode,
  buildDualDevGoalObjective,
  buildDualDevKickoffPrompt,
  buildDualAuditPeerMessage,
  buildDualDevPeerFeedbackMessage,
} from '../packages/domain/tuning.js';

test('dualAuditConfigSchema defaults to peer_goal_steer + dev_goal_mode=true', () => {
  const parsed = dualAuditConfigSchema.parse({});
  assert.equal(parsed.mode, 'peer_goal_steer');
  assert.equal(parsed.dev_goal_mode, true);
  assert.equal(parsed.dev_harness, 'agy');
  assert.equal(parsed.audit_harness, 'codex');
  assert.equal(isDualPeerMode(parsed), true);
  assert.equal(isDualPeerMode({ mode: 'legacy_loop' }), false);
});

test('tuning_dual_send MCP contract validates dev->audit and audit->dev payloads', () => {
  assert.ok(tools.tuning_dual_send, 'tuning_dual_send MCP tool must be registered');
  const devSubmit = tools.tuning_dual_send.schema.parse({
    client_request_id: '33333333-3333-4333-8333-333333333331',
    workflow_id: '11111111-1111-4111-8111-111111111111',
    to: 'audit',
    steer: true,
    message: 'Milestone 1 ready for audit',
  });
  assert.equal(devSubmit.to, 'audit');
  assert.equal(devSubmit.steer, true);

  const auditFix = tools.tuning_dual_send.schema.parse({
    client_request_id: '33333333-3333-4333-8333-333333333332',
    workflow_id: '11111111-1111-4111-8111-111111111111',
    to: 'dev',
    verdict: 'pass',
    steer: true,
    message: 'All checks verified and passed',
  });
  assert.equal(auditFix.verdict, 'pass');
});

test('peer prompt builders enforce AGY 10k objective limit and include tuning_dual_send protocol', () => {
  const wf = {
    id: '22222222-2222-4222-8222-222222222222',
    task_number: 42,
    title: 'Dual Peer Goal Test',
    created_by: 'alice',
    objective_json: { goal_prompt: 'X'.repeat(12000) },
    candidate_resources_json: [{ label: '910C-172', node: '172' }],
  };
  const loop = {
    mode: 'peer_goal_steer',
    dev_goal_mode: true,
    audit_mode: 'colleague',
    audit_member_id: 'bob',
  };
  const obj = buildDualDevGoalObjective(wf, loop);
  assert.ok(obj.length <= 9600, `AGY objective must stay <= 9600 chars, got ${obj.length}`);
  assert.match(obj, /tuning_dual_send/);
  assert.match(obj, /22222222-2222-4222-8222-222222222222/);
  assert.match(obj, /送审后不要停机空等/);

  const kickoff = buildDualDevKickoffPrompt(wf, loop);
  assert.equal(kickoff, obj);

  const auditMsg = buildDualAuditPeerMessage(wf, loop, { harness: 'agy', llm_model: 'gemini' }, 'Changed kernel.py', 2);
  assert.match(auditMsg, /里程碑 #2/);
  assert.match(auditMsg, /tuning_dual_send.*to="dev"/);
  assert.match(auditMsg, /Changed kernel\.py/);

  const fixMsg = buildDualDevPeerFeedbackMessage(wf, loop, { harness: 'codex', assignee_member_id: 'bob' }, 'Fix edge case', 'fix');
  assert.match(fixMsg, /实时插话反馈/);
  assert.match(fixMsg, /Fix edge case/);

  const passMsg = buildDualDevPeerFeedbackMessage(wf, loop, { harness: 'codex', assignee_member_id: 'bob' }, 'LGTM', 'pass');
  assert.match(passMsg, /审计已通过/);
  assert.match(passMsg, /收敛收尾/);

  const blkMsg = buildDualDevPeerFeedbackMessage(wf, loop, { harness: 'codex', assignee_member_id: 'bob' }, 'Need quota approval', 'blocked');
  assert.match(blkMsg, /硬阻塞/);
});
