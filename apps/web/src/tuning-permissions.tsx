import { useMemo, useState, type FormEvent } from 'react';
import type { Row } from './core';

export interface MemberPermissionDraft {
  read: boolean;
  side_chat: boolean;
}

interface MemberPermissionRow {
  id: string;
  name: string;
  orgRole: string;
  kind: 'lead' | 'subtask' | 'admin' | 'overseer' | 'member';
  locked: boolean;
  badgeText: string;
  badgeCls: string;
  order: number;
}

export function WorkflowMemberPermissionsForm({
  wf,
  branches,
  overseers,
  members,
  busy,
  onSave,
  onCancel,
}: {
  wf: Row;
  branches: Row[];
  overseers: Row[];
  members: Row[];
  busy: boolean;
  onSave: (permissions: Array<{ member_id: string; read: boolean; side_chat: boolean }>) => Promise<void>;
  onCancel: () => void;
}) {
  const [search, setSearch] = useState('');

  const rows = useMemo<MemberPermissionRow[]>(() => {
    const creatorId = String(wf.created_by || '');
    const subtaskBranchesByMember = new Map<string, string[]>();
    const addSubtaskMember = (mid: string, bk: string) => {
      const id = String(mid || '').trim();
      if (!id) return;
      const arr = subtaskBranchesByMember.get(id) || [];
      if (!arr.includes(bk)) arr.push(bk);
      subtaskBranchesByMember.set(id, arr);
    };
    for (const b of branches || []) {
      const bk = String(b?.branch_key || '');
      if (!bk || b.role === 'master' || bk === 'lead') continue;
      if (b.delegation_status === 'pending_acceptance' && b.delegation_json?.to_member_id) {
        addSubtaskMember(String(b.delegation_json.to_member_id), bk);
      } else if (b.assignee_member_id && b.delegation_status !== 'pending_acceptance') {
        addSubtaskMember(String(b.assignee_member_id), bk);
      }
      const backups = Array.isArray(b.backup_delegates_json) ? b.backup_delegates_json : [];
      for (const bkItem of backups) {
        if (bkItem?.member_id && ['pending_acceptance', 'accepted'].includes(String(bkItem.status || ''))) {
          addSubtaskMember(String(bkItem.member_id), bk);
        }
      }
    }
    const overseerSet = new Set<string>(
      (overseers || [])
        .filter(o => o && ['active', 'pending_acceptance'].includes(String(o.status || '')))
        .map(o => String(o.overseer_member_id || '')),
    );

    const list: MemberPermissionRow[] = (members || []).map(m => {
      const id = String(m.id || '');
      const name = String(m.name || id);
      const orgRole = String(m.role || 'member');
      const isLead = id === creatorId;
      const ownBranches = subtaskBranchesByMember.get(id) || [];
      const isSubtaskMember = !isLead && ownBranches.length > 0;
      const isAdmin = !isLead && !isSubtaskMember && (orgRole === 'admin' || orgRole === 'owner');
      const isOverseer = !isLead && !isSubtaskMember && !isAdmin && overseerSet.has(id);

      if (isLead) {
        return {
          id,
          name,
          orgRole,
          kind: 'lead',
          locked: true,
          badgeText: '👑 任务 Lead（完全权限）',
          badgeCls: 'formal',
          order: 0,
        };
      }
      if (isSubtaskMember) {
        return {
          id,
          name,
          orgRole,
          kind: 'subtask',
          locked: true,
          badgeText: `👤 子任务成员 (${ownBranches.join('、')})`,
          badgeCls: 'overlay',
          order: 1,
        };
      }
      if (isAdmin) {
        return {
          id,
          name,
          orgRole,
          kind: 'admin',
          locked: true,
          badgeText: '🛡️ 管理员（系统默认可见）',
          badgeCls: '',
          order: 2,
        };
      }
      if (isOverseer) {
        return {
          id,
          name,
          orgRole,
          kind: 'overseer',
          locked: false,
          badgeText: '🔎 独立监管成员',
          badgeCls: '',
          order: 3,
        };
      }
      return {
        id,
        name,
        orgRole,
        kind: 'member',
        locked: false,
        badgeText: '群组成员',
        badgeCls: '',
        order: 4,
      };
    });

    list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh-CN'));
    return list;
  }, [wf.created_by, branches, overseers, members]);

  const [draft, setDraft] = useState<Record<string, MemberPermissionDraft>>(() => {
    const map: Record<string, MemberPermissionDraft> = {};
    const existing = Array.isArray(wf.member_permissions)
      ? wf.member_permissions
      : (Array.isArray(wf.objective_json?.member_permissions) ? wf.objective_json.member_permissions : []);
    for (const item of existing) {
      const mid = String(item?.member_id || '').trim();
      if (!mid) continue;
      const sc = item?.side_chat === true;
      const rd = sc || item?.read === true;
      if (rd) map[mid] = { read: true, side_chat: sc };
    }
    return map;
  });

  const editableRows = useMemo(() => rows.filter(r => !r.locked), [rows]);
  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(r => r.name.toLowerCase().includes(q) || r.id.toLowerCase().includes(q) || r.badgeText.toLowerCase().includes(q));
  }, [rows, search]);

  function toggleRead(memberId: string, checked: boolean) {
    setDraft(prev => {
      const next = { ...prev };
      if (!checked) {
        delete next[memberId];
      } else {
        next[memberId] = { read: true, side_chat: Boolean(prev[memberId]?.side_chat) };
      }
      return next;
    });
  }

  function toggleSideChat(memberId: string, checked: boolean) {
    setDraft(prev => {
      const next = { ...prev };
      if (checked) {
        next[memberId] = { read: true, side_chat: true };
      } else if (prev[memberId]?.read) {
        next[memberId] = { read: true, side_chat: false };
      } else {
        delete next[memberId];
      }
      return next;
    });
  }

  function applyBulkEditable(mode: 'none' | 'read' | 'side_chat') {
    setDraft(prev => {
      const next = { ...prev };
      for (const r of editableRows) {
        if (mode === 'none') delete next[r.id];
        else if (mode === 'read') next[r.id] = { read: true, side_chat: false };
        else next[r.id] = { read: true, side_chat: true };
      }
      return next;
    });
  }

  const stats = useMemo(() => {
    let readOnly = 0;
    let withSideChat = 0;
    for (const r of editableRows) {
      const cur = draft[r.id];
      if (!cur?.read && !cur?.side_chat) continue;
      if (cur.side_chat) withSideChat += 1;
      else readOnly += 1;
    }
    return { readOnly, withSideChat, total: readOnly + withSideChat };
  }, [editableRows, draft]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const payload = editableRows
      .map(r => {
        const cur = draft[r.id];
        const sideChat = Boolean(cur?.side_chat);
        const read = sideChat || Boolean(cur?.read);
        if (!read) return null;
        return { member_id: r.id, read: true, side_chat: sideChat };
      })
      .filter((x): x is { member_id: string; read: boolean; side_chat: boolean } => Boolean(x));
    await onSave(payload);
  }

  return (
    <form className="perm-config-form" onSubmit={e => void handleSubmit(e)} data-testid="member-permissions-form">
      <div className="perm-config-notice">
        <strong>权限边界说明：</strong>
        <span>
          编辑、修改目标、派单、启停、收尾、验收与删除等完全控制权限<strong>仅归任务创建者（Lead）所有</strong>，不在此开放；
          Lead 与子任务所属成员默认拥有「只读 + 问进展」权限（锁定不可修改）；其他群组成员默认不可见，可按需勾选开放「只读」或「只读 + 问进展」。
        </span>
      </div>

      <div className="perm-config-toolbar">
        <input
          type="search"
          className="perm-config-search"
          value={search}
          placeholder="搜索成员姓名或账号…"
          data-testid="perm-member-search"
          onChange={e => setSearch(e.target.value)}
        />
        {editableRows.length > 0 && (
          <div className="perm-config-bulk">
            <button type="button" className="dag-mini-btn" disabled={busy} onClick={() => applyBulkEditable('read')}>
              全员只读
            </button>
            <button type="button" className="dag-mini-btn" disabled={busy} onClick={() => applyBulkEditable('side_chat')}>
              全员只读+问进展
            </button>
            <button type="button" className="dag-mini-btn" disabled={busy} onClick={() => applyBulkEditable('none')}>
              清空其他授权
            </button>
          </div>
        )}
      </div>

      <div className="perm-config-table-wrap">
        <table className="perm-config-table" data-testid="perm-members-table">
          <thead>
            <tr>
              <th>成员</th>
              <th style={{ width: 112, textAlign: 'center' }}>只读权限</th>
              <th style={{ width: 124, textAlign: 'center' }}>问进展权限</th>
            </tr>
          </thead>
          <tbody>
            {filteredRows.length === 0 ? (
              <tr>
                <td colSpan={3} className="muted" style={{ textAlign: 'center', padding: 18 }}>
                  未找到匹配的成员
                </td>
              </tr>
            ) : (
              filteredRows.map(r => {
                const cur = draft[r.id];
                const isReadChecked = r.locked ? true : Boolean(cur?.read || cur?.side_chat || r.kind === 'overseer');
                const isSideChatChecked = r.locked ? true : Boolean(cur?.side_chat);
                const readDisabled = busy || r.locked || r.kind === 'overseer';
                const sideChatDisabled = busy || r.locked;
                return (
                  <tr
                    key={r.id}
                    className={r.locked ? 'is-locked' : (isReadChecked ? 'is-granted' : '')}
                    data-testid={`perm-row-${r.id}`}
                  >
                    <td>
                      <div className="perm-member-cell">
                        <div className="perm-member-main">
                          <strong>{r.name}</strong>
                          <span className="muted mono" style={{ fontSize: '.74rem' }}>@{r.id}</span>
                        </div>
                        <div className="perm-member-badges">
                          <span className={`tuning-pill ${r.badgeCls}`}>{r.badgeText}</span>
                          {r.locked && <span className="perm-lock-tag">🔒 默认锁定</span>}
                        </div>
                      </div>
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <label className="perm-check-label" title={r.locked ? '默认拥有且不可修改' : (r.kind === 'overseer' ? '独立监管成员默认只读可见' : '允许在列表与详情中只读查看本任务')}>
                        <input
                          type="checkbox"
                          checked={isReadChecked}
                          disabled={readDisabled}
                          data-testid={`perm-read-${r.id}`}
                          onChange={e => toggleRead(r.id, e.target.checked)}
                        />
                        <span>只读</span>
                      </label>
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <label className="perm-check-label" title={r.locked ? '默认拥有且不可修改' : '允许向各分支发起不打断主会话的侧聊问进展（自动含只读）'}>
                        <input
                          type="checkbox"
                          checked={isSideChatChecked}
                          disabled={sideChatDisabled}
                          data-testid={`perm-sidechat-${r.id}`}
                          onChange={e => toggleSideChat(r.id, e.target.checked)}
                        />
                        <span>问进展</span>
                      </label>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div className="perm-config-footer">
        <span className="muted" style={{ fontSize: '.8rem' }}>
          已向其他成员开放：<strong>{stats.total}</strong> 人（仅只读 {stats.readOnly} 人 · 只读+问进展 {stats.withSideChat} 人）
        </span>
        <div className="row-actions">
          <button type="button" className="button" onClick={onCancel} disabled={busy}>取消</button>
          <button type="submit" className="button primary" disabled={busy} data-testid="perm-save-btn">
            {busy ? '保存中…' : '保存权限配置'}
          </button>
        </div>
      </div>
    </form>
  );
}
