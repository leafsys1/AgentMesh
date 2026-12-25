import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db, many, one, transaction } from '../packages/database/index.js';
import {
  autoFailoverBranchOnUsageLimitTx,
  dispatchBranchFromMcp,
  ensureTuningSchema,
  executeControlAction,
  makeQuotaTargetKey,
  pickEligibleQuotaFallback,
  recordBranchUsageLimitTx,
  resolveWorkflowPermission,
} from '../packages/domain/tuning.js';
import {
  extractUsageLimitResetHint,
  inspectAgyViewForUsageLimit,
  inspectCodexHistoryForUsageLimit,
  isSessionUsageLimitError,
  parseAgySubscriptionQuota,
  parseCodexSubscriptionQuota,
} from '../packages/domain/tuning-worker.js';

test('Q07: usage-limit classification covers rate_limit_exceeded & reached/hit usage limit without false positives', () => {
  assert.equal(isSessionUsageLimitError('usage_limited', ''), true);
  assert.equal(isSessionUsageLimitError('rate_limit_exceeded', ''), true);
  assert.equal(isSessionUsageLimitError('failed', 'You have reached your usage limit.'), true);
  assert.equal(
    isSessionUsageLimitError('usage_limited', 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage or try again at Dec 28th, 2026 1:57 AM.'),
    true,
  );
  assert.equal(isSessionUsageLimitError('failed', 'RESOURCE_EXHAUSTED: exceeded your current quota'), true);
  assert.equal(
    extractUsageLimitResetHint('You’ve hit your usage limit. try again at Dec 28th, 2026 1:57 AM.'),
    'Dec 28th, 2026 1:57 AM',
  );

  // Must NOT trigger on transient short burst throttles, 503, or cybersecurity policy blocks
  assert.equal(isSessionUsageLimitError('failed', 'HTTP 429 Too Many Requests - rate limit exceeded, retry in 2s'), false);
  assert.equal(isSessionUsageLimitError('rate_limit_exceeded', 'Rate limit exceeded: 60 requests per minute, retry in 5s'), false);
  assert.equal(isSessionUsageLimitError('failed', 'HTTP 503 Service Unavailable'), false);
  assert.equal(isSessionUsageLimitError('failed', 'This content was flagged for possible cybersecurity risk'), false);

  const codexUl = inspectCodexHistoryForUsageLimit([
    { kind: 'userMessage', id: 10, data: { text: '[AM-DISPATCH:abc] 请主控裁决 BAAI-170 换机' } },
    { kind: 'turnEnd', id: 11, data: { status: 'usage_limited', error: 'You have reached your usage limit. try again at Dec 28th, 2026 1:57 AM.' } },
  ]);
  assert.equal(codexUl?.limited, true);
  assert.equal(codexUl?.lastFailedPrompt, '请主控裁决 BAAI-170 换机');

  const agyUl = inspectAgyViewForUsageLimit({
    busy: false,
    lastError: 'RESOURCE_EXHAUSTED: exceeded your current quota',
    messages: [{ role: 'user', text: '[AM-DISPATCH:xyz] 请继续执行 D-38 实测' }],
  });
  assert.equal(agyUl?.limited, true);
  assert.equal(agyUl?.lastFailedPrompt, '请继续执行 D-38 实测');
});

test('Quota parsing & pure fallback candidate selection (AGY groups, cooldown, revoked grants)', () => {
  assert.equal(makeQuotaTargetKey('a1', 'agy', 'gemini-4-neon'), 'a1:agy:gemini');
  assert.equal(makeQuotaTargetKey('a1', 'agy', 'claude-opus-5.5'), 'a1:agy:3p');
  assert.equal(makeQuotaTargetKey('a1', 'codex', 'gpt-6.3-astra'), 'a1:codex');

  const qCodex = parseCodexSubscriptionQuota({
    signedIn: true,
    rateLimits: { planType: 'pro', primary: { usedPercent: 66, windowDurationMins: 10080, resetsAt: 1798610968 } },
  }, { targetAgentId: 'nas' });
  assert.equal(qCodex?.remaining_percent, 34);
  assert.equal(qCodex?.severity, 'ok');

  const qAgy = parseAgySubscriptionQuota({
    usage: {
      groups: [
        { name: 'Gemini Models', buckets: [{ id: 'g5', window: '5h', remainingPercent: 8.2, usedPercent: 91.8 }] },
      ],
    },
  }, { targetAgentId: 'bus', llmModel: 'gemini-4-neon' });
  assert.equal(qAgy?.remaining_percent, 8);
  assert.equal(qAgy?.severity, 'danger');

  const now = Date.now();
  const picked = pickEligibleQuotaFallback({
    fallbacks: [
      { id: 'fb1', source: 'self', agent_id: 'nas', harness: 'codex', status: 'ready' },
      { id: 'fb2', source: 'self', agent_id: 'bus', harness: 'agy', llm_model: 'gemini-4-neon', status: 'ready' },
      { id: 'fb3', source: 'colleague', member_id: 'psc', agent_id: 'orange', harness: 'codex', status: 'ready', codexweb_grant_id: 'g-ok' },
    ],
    currentAgentId: 'nas',
    currentHarness: 'codex',
    exhaustedTargets: { 'bus:agy:gemini': { at: new Date(now - 5 * 60_000).toISOString() } },
    activeGrantIds: new Set(['g-ok']),
    nowMs: now,
  });
  assert.equal(picked?.id, 'fb3');

  const skippedRevoked = pickEligibleQuotaFallback({
    fallbacks: [{ id: 'fb3', source: 'colleague', member_id: 'psc', agent_id: 'orange', harness: 'codex', status: 'ready', codexweb_grant_id: 'g-revoked' }],
    currentAgentId: 'nas',
    currentHarness: 'codex',
    activeGrantIds: new Set([]),
    nowMs: now,
  });
  assert.equal(skippedRevoked, null);
});

test('Q01: resolveWorkflowPermission fails closed when grant is missing or revoked', () => {
  const wf = { id: 'wf-1', created_by: 'owner1', objective_json: {} };
  const leadBr = {
    branch_key: 'lead',
    role: 'master',
    codexweb_grant_id: 'g-1',
    target_agent_owner_id: 'colleague1',
    runtime_context_json: {
      quota_fallbacks: [{ id: 'fb1', source: 'colleague', member_id: 'colleague1', status: 'ready', codexweb_grant_id: 'g-1' }],
      active_quota_failover: { grant_id: 'g-1', member_id: 'colleague1' },
    },
  };
  const colleague = { id: 'colleague1', role: 'member' };

  // Without live activeGrants passed -> FAIL CLOSED!
  const pNoGrants = resolveWorkflowPermission(colleague, wf, [leadBr], []);
  assert.equal(pNoGrants.is_active_lead_quota_failover, false);
  assert.deepEqual(pNoGrants.owned_branch_keys, []);
  assert.equal(pNoGrants.can_view, false);

  // With revoked grant -> FAIL CLOSED!
  const pRevoked = resolveWorkflowPermission(colleague, wf, [leadBr], [], [
    { id: 'g-1', workflow_id: 'wf-1', scope_ref: 'qfb:lead:fb1', grantor_member_id: 'colleague1', status: 'revoked', revoked_at: '2026-12-25T00:00:00Z' },
  ]);
  assert.equal(pRevoked.is_active_lead_quota_failover, false);
  assert.deepEqual(pRevoked.owned_branch_keys, []);

  // With verified active grant -> ALLOWED for strict lead failover orchestration ONLY (still NOT in owned_branch_keys!)
  const pActive = resolveWorkflowPermission(colleague, wf, [leadBr], [], [
    { id: 'g-1', workflow_id: 'wf-1', scope_ref: 'qfb:lead:fb1', grantor_member_id: 'colleague1', status: 'active', revoked_at: null },
  ]);
  assert.equal(pActive.is_active_lead_quota_failover, true);
  assert.deepEqual(pActive.owned_branch_keys, []);
  assert.equal(pActive.can_view, true);
});

test('Full DB integration: lead/subtask failover, Q01 revoke teardown, Q02 runtime_context protection, Q08 stale-dispatch race guard', async (t) => {
  if (!process.env.DATABASE_URL) {
    t.skip('DATABASE_URL not configured');
    return;
  }
  await ensureTuningSchema();

  const members = await many(`SELECT * FROM members WHERE active=true ORDER BY id`);
  const owner = members.find(m => m.id === 'yexiangyang') || members.find(m => m.role === 'owner') || members[0];
  const colleague = members.find(m => m.id === 'pangshanchuan') || members.find(m => m.id !== owner?.id && m.role === 'member');
  const refTask = await one(`SELECT project_id, visibility, sharing_intent FROM tasks WHERE visibility <> 'private' LIMIT 1`);
  const proj = refTask ? { id: refTask.project_id } : await one(`SELECT id FROM projects LIMIT 1`);
  const ownerAgents = owner ? await many(`SELECT id, name, kind FROM agents WHERE owner_id=$1 ORDER BY name`, [owner.id]) : [];
  const colAgent = colleague ? await one(`SELECT id, name, kind FROM agents WHERE owner_id=$1 ORDER BY name LIMIT 1`, [colleague.id]) : null;
  if (!owner || !colleague || !proj || ownerAgents.length < 2 || !colAgent) {
    t.skip('Insufficient fixture members/agents in current DB');
    return;
  }
  const primaryAgent = ownerAgents[0];
  const backupSelfAgent = ownerAgents[1];

  const testTaskId = randomUUID();
  const testWfId = randomUUID();
  const testNum = 990000 + Math.floor(Math.random() * 9000);
  let leadBranchId;
  let fw1BranchId;

  try {
    await transaction(async cx => {
      await cx.query(
        `INSERT INTO tasks(id, project_id, number, title, goal, owner_id, acceptance, constraints, visibility, sharing_intent, status)
         OVERRIDING SYSTEM VALUE
         VALUES($1, $2, $3, '[TEST] Quota Failover Suite', 'verify failover', $4, '[]'::jsonb, '[]'::jsonb, $5, $6, 'in_progress')`,
        [testTaskId, proj.id, testNum, owner.id, refTask?.visibility || 'project', refTask?.sharing_intent || 'shared'],
      );
      await cx.query(
        `INSERT INTO tuning_workflows(id, task_id, project_id, title, model_name, framework_name, hardware_profile, status, stage, objective_version, objective_json, target_agent_id, target_agent_name, target_agent_kind, created_by)
         VALUES($1, $2, $3, '[TEST] Quota Failover Suite', 'DeepSeek', 'SGLang', '910C', 'running', 'single_boot_baseline', 1, $4, $5, $6, $7, $8)`,
        [
          testWfId, testTaskId, proj.id,
          JSON.stringify({ goal_prompt: '保障主控与子任务在额度耗尽时自动切流并完成未决裁决', remote_storage_root: '/data/test/qfo' }),
          primaryAgent.id, primaryAgent.name, primaryAgent.kind, owner.id,
        ],
      );
      const lb = await one(
        `INSERT INTO tuning_branches(id, workflow_id, branch_key, title, role, track, harness, llm_model, reasoning_effort, status, project_path, skill_ref, skills_json, session_id, last_summary)
         VALUES($1, $2, 'lead', '主控', 'master', 'lead', 'codex', 'gpt-6.3-astra', 'high', 'idle', 'projects/AM-推理框架调优', 'agent-led-inference-tuner', '["agent-led-inference-tuner"]', 'ses_lead_primary', '统筹中') RETURNING id`,
        [randomUUID(), testWfId],
        cx,
      );
      leadBranchId = lb.id;
      const f1 = await one(
        `INSERT INTO tuning_branches(id, workflow_id, branch_key, title, role, track, harness, llm_model, reasoning_effort, status, project_path, skill_ref, skills_json, session_id, target_agent_id, target_agent_name, target_agent_kind, target_agent_owner_id, last_summary)
         VALUES($1, $2, 'fw-1', '子任务1', 'framework', 'track_fast', 'codex', 'gpt-6.2-sol', 'high', 'running', 'projects/AM-推理框架调优', 'agent-led-inference-tuner', '["agent-led-inference-tuner"]', 'ses_fw1_primary', $3, $4, $5, $6, '跑测中') RETURNING id`,
        [randomUUID(), testWfId, primaryAgent.id, primaryAgent.name, primaryAgent.kind, owner.id],
        cx,
      );
      fw1BranchId = f1.id;
      await cx.query(
        `INSERT INTO tuning_waits(id, workflow_id, from_branch, to_branch, question, created_by, status)
         VALUES($1, $2, 'fw-1', 'lead', 'BAAI-170 锁冲突请主控裁决是否换机', $3, 'open')`,
        [randomUUID(), testWfId, owner.id],
      );
    });

    // 1. Configure self + colleague fallbacks on lead
    const cfg = await executeControlAction(owner, testWfId, {
      action: 'update_branch_config',
      branch_key: 'lead',
      quota_fallbacks: [
        { id: 'fb_self', source: 'self', agent_id: backupSelfAgent.id, harness: 'agy', llm_model: 'gemini-4-neon', reasoning_effort: 'xhigh' },
        { id: 'fb_col', source: 'colleague', member_id: colleague.id, harness: 'codex', llm_model: 'gpt-6.3-astra', reasoning_effort: 'high' },
      ],
    });
    assert.equal(cfg.branch.runtime_context_json.quota_fallbacks[0].status, 'ready');
    assert.equal(cfg.branch.runtime_context_json.quota_fallbacks[1].status, 'pending_acceptance');

    // Colleague accepts pre-authorization
    const acc = await executeControlAction(colleague, testWfId, {
      action: 'accept_quota_fallback',
      branch_key: 'lead',
      fallback_id: 'fb_col',
      agent_id: colAgent.id,
      harness: 'codex',
      llm_model: 'gpt-6.3-astra',
      reasoning_effort: 'high',
    });
    assert.equal(acc.branch.runtime_context_json.quota_fallbacks[1].status, 'ready');

    // 2. Q08: Concurrent race test — two dispatches from same epoch hit usage_limited; ONLY first switches!
    const leadBefore = await one(`SELECT epoch FROM tuning_branches WHERE id=$1`, [leadBranchId]);
    const fo1 = await transaction(cx => autoFailoverBranchOnUsageLimitTx(cx, testWfId, leadBranchId, {
      sessionId: 'ses_lead_primary',
      expectedEpoch: leadBefore.epoch,
      expectedHarness: 'codex',
      expectedTargetAgentId: primaryAgent.id,
      error: 'You have reached your usage limit.',
      interruptedPrompts: ['立即裁决 fw-1 换机申请'],
    }));
    assert.equal(fo1.switched, true);
    assert.equal(fo1.branch.harness, 'agy');
    assert.equal(fo1.branch.target_agent_id, backupSelfAgent.id);
    assert.ok(fo1.dispatch.payload_json.extra.handoff_prompt.includes('BAAI-170 锁冲突请主控裁决是否换机'));

    // Late/concurrent error from OLD epoch MUST be rejected as stale_dispatch and NEVER cause double failover!
    const foRace = await transaction(cx => autoFailoverBranchOnUsageLimitTx(cx, testWfId, leadBranchId, {
      sessionId: 'ses_lead_primary',
      expectedEpoch: leadBefore.epoch,
      expectedHarness: 'codex',
      expectedTargetAgentId: primaryAgent.id,
      error: 'rate_limit_exceeded',
    }));
    assert.equal(foRace.switched, false);
    assert.equal(foRace.stale, true);
    assert.equal(foRace.reason, 'stale_dispatch');
    const leadStillAgy = await one(`SELECT harness, target_agent_id, epoch FROM tuning_branches WHERE id=$1`, [leadBranchId]);
    assert.equal(leadStillAgy.harness, 'agy', 'Stale error must not alter current fallback');
    assert.equal(leadStillAgy.epoch, fo1.branch.epoch);

    // 3. Cascade to colleague backup #2 (with current epoch)
    const fo2 = await transaction(cx => autoFailoverBranchOnUsageLimitTx(cx, testWfId, leadBranchId, {
      expectedEpoch: leadStillAgy.epoch,
      expectedHarness: 'agy',
      expectedTargetAgentId: backupSelfAgent.id,
      error: 'RESOURCE_EXHAUSTED: exceeded your current quota',
    }));
    assert.equal(fo2.switched, true);
    assert.equal(fo2.branch.target_agent_id, colAgent.id);
    assert.ok(fo2.branch.codexweb_grant_id);

    // Colleague hosting active lead can dispatch & answer waits
    const mcpDisp = await dispatchBranchFromMcp(colleague, testWfId, { branch_key: 'fw-1', prompt: '批准换机继续跑' });
    assert.ok(mcpDisp?.dispatch?.id);
    const openW = await one(`SELECT id FROM tuning_waits WHERE workflow_id=$1 AND status='open' LIMIT 1`, [testWfId]);
    await executeControlAction(colleague, testWfId, { action: 'answer_branch', wait_id: openW.id, answer: '同意换机' });

    // Q02: Colleague hosting active lead is FORBIDDEN from raw update_runtime_context AND owner update_runtime_context strips protected keys!
    await assert.rejects(
      () => executeControlAction(colleague, testWfId, {
        action: 'update_runtime_context',
        branch_key: 'lead',
        runtime_context: { active_quota_failover: { grant_id: 'forged' } },
      }),
      err => err.code === 'FORBIDDEN' && err.status === 403,
    );
    const ownerRtRes = await executeControlAction(owner, testWfId, {
      action: 'update_runtime_context',
      branch_key: 'lead',
      runtime_context: {
        active_quota_failover: { grant_id: 'tampered' },
        quota_exhausted_targets: {},
        quota_failover_history: [],
        quota_fallbacks: [],
        remote_workdir: '/tmp/legit',
      },
    });
    assert.equal(ownerRtRes.branch.runtime_context_json.active_quota_failover.grant_id, fo2.branch.codexweb_grant_id, 'Protected active_quota_failover must not be overwritten');
    assert.equal(ownerRtRes.branch.runtime_context_json.quota_failover_history.length, 2, 'Protected quota_failover_history must not be cleared');
    assert.equal(ownerRtRes.branch.runtime_context_json.remote_workdir, '/tmp/legit');

    // 4. Q01: Colleague revokes active failover grant -> atomic teardown + immediate 403 on next MCP call!
    const revRes = await executeControlAction(colleague, testWfId, {
      action: 'revoke_quota_fallback',
      branch_key: 'lead',
      fallback_id: 'fb_col',
    });
    assert.equal(revRes.branch.codexweb_grant_id, null, 'Active grant must be cleared on revoke');
    assert.equal(revRes.branch.runtime_context_json.active_quota_failover, undefined, 'active_quota_failover must be cleared on revoke');
    assert.equal(revRes.branch.session_id, null);

    await assert.rejects(
      () => dispatchBranchFromMcp(colleague, testWfId, { branch_key: 'fw-1', prompt: 'should be blocked after revoke' }),
      err => err.code === 'FORBIDDEN' && err.status === 403,
    );

    // 5. All fallbacks exhausted + brand-new session (session_id=NULL) records red alert cleanly
    const leadFinal = await one(`SELECT epoch, harness, target_agent_id FROM tuning_branches WHERE id=$1`, [leadBranchId]);
    const foExhausted = await transaction(cx => autoFailoverBranchOnUsageLimitTx(cx, testWfId, leadBranchId, {
      expectedEpoch: leadFinal.epoch,
      error: 'You have reached your usage limit.',
    }));
    assert.equal(foExhausted.switched, false);
    const ulRec = await transaction(cx => recordBranchUsageLimitTx(cx, testWfId, leadBranchId, {
      sessionId: 'ses_brand_new_exhausted',
      turnEndId: 'te-null-sid',
      error: 'You have reached your usage limit.',
      resetHint: 'tomorrow',
    }));
    assert.equal(ulRec.recorded, true);

    // 6. Subtask fw-1 failover supersedes stale pending dispatch
    await executeControlAction(owner, testWfId, {
      action: 'update_branch_config',
      branch_key: 'fw-1',
      quota_fallbacks: [{ id: 'fb_f1', source: 'self', agent_id: backupSelfAgent.id, harness: 'agy', llm_model: 'gemini-4-neon', reasoning_effort: 'high' }],
    });
    const fw1Now = await one(`SELECT epoch FROM tuning_branches WHERE id=$1`, [fw1BranchId]);
    const staleId = randomUUID();
    await transaction(cx => cx.query(
      `INSERT INTO tuning_dispatches(id, workflow_id, branch_key, action, epoch, objective_version, harness, target_agent_id, dedupe_key, payload_json, status)
       VALUES($1, $2, 'fw-1', 'dsh_turn', $3, 1, 'codex', $4, $5, '{}', 'pending')`,
      [staleId, testWfId, fw1Now.epoch, primaryAgent.id, `stale-${staleId}`],
    ));
    const foSub = await transaction(cx => autoFailoverBranchOnUsageLimitTx(cx, testWfId, fw1BranchId, {
      sessionId: 'ses_fw1_primary',
      expectedEpoch: fw1Now.epoch,
      expectedHarness: 'codex',
      expectedTargetAgentId: primaryAgent.id,
      error: 'rate_limit_exceeded',
    }));
    assert.equal(foSub.switched, true);
    const staleAfter = await one(`SELECT status FROM tuning_dispatches WHERE id=$1`, [staleId]);
    assert.equal(staleAfter.status, 'superseded');
  } finally {
    await transaction(async cx => {
      await cx.query(`DELETE FROM notifications WHERE task_id=$1`, [testTaskId]);
      await cx.query(`DELETE FROM events WHERE task_id=$1`, [testTaskId]);
      await cx.query(`DELETE FROM tuning_workflows WHERE id=$1`, [testWfId]);
      await cx.query(`DELETE FROM tasks WHERE id=$1`, [testTaskId]);
    }).catch(() => {});
  }
});

test.after(async () => {
  if (typeof db?.end === 'function') {
    await db.end().catch(() => {});
  }
});
