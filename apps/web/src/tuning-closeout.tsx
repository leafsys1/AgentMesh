import { useMemo, useState } from 'react';
import { ErrorMessage, Field, type Row } from './core';
import { MarkdownDocument } from './markdown-document';

type StabilityRunDraft = {
  ttft_ms: string;
  tpot_ms: string;
  throughput_tps: string;
  accuracy_ok: boolean;
  evidence_ref: string;
  note: string;
};

function fmtNum(v: unknown, unit = '') {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const readable = Math.abs(n) > 0 && Math.abs(n) < 0.001 ? n.toExponential(2) : Number(n.toFixed(3));
  return `${readable}${unit}`;
}

function fmtPct(v: unknown) {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function isValidChecksumRef(raw: string): boolean {
  const s = String(raw || '').trim();
  if (s.length < 6 || /\s/.test(s)) return false;
  if (/^sha256:/i.test(s)) return /^sha256:[0-9a-f]{64}$/i.test(s);
  if (/^[0-9a-f]{64}$/i.test(s)) return true;
  if ((s.includes('/') || s.includes('.')) && /(sha256|sums)/i.test(s) && !/[<>|*?"]/.test(s)) return true;
  return false;
}

function isValidEv(raw: string): boolean {
  const s = String(raw || '').trim();
  return s.length >= 3 && s !== 'baseline-init';
}

function pkgIdentityKey(pkg: {
  image_ref: string;
  source_ref: string;
  launch_cmd_ref: string;
  package_path: string;
  checksum_sha256: string;
}) {
  return JSON.stringify([
    pkg.image_ref.trim(),
    pkg.source_ref.trim(),
    pkg.launch_cmd_ref.trim(),
    pkg.package_path.trim(),
    pkg.checksum_sha256.trim(),
  ]);
}

function canonicalStabilityKey(args: {
  objectiveVersion: number;
  objective: Row;
  pkg: { image_ref: string; source_ref: string; launch_cmd_ref: string; package_path: string; checksum_sha256: string };
  runs: Array<{ ttft_ms: number | null; tpot_ms: number | null; throughput_tps: number | null; accuracy_ok: boolean; evidence_ref: string }>;
}) {
  const obj = args.objective || {};
  return JSON.stringify({
    v: Number(args.objectiveVersion || 1),
    ttft_ms: obj.ttft_ms == null ? null : Number(obj.ttft_ms),
    tpot_ms: obj.tpot_ms == null ? null : Number(obj.tpot_ms),
    throughput_tps: obj.throughput_tps == null ? null : Number(obj.throughput_tps),
    pkg: [
      args.pkg.image_ref.trim(),
      args.pkg.source_ref.trim(),
      args.pkg.launch_cmd_ref.trim(),
      args.pkg.package_path.trim(),
      args.pkg.checksum_sha256.trim(),
    ],
    runs: args.runs.map(r => [
      r.ttft_ms == null ? null : Number(r.ttft_ms),
      r.tpot_ms == null ? null : Number(r.tpot_ms),
      r.throughput_tps == null ? null : Number(r.throughput_tps),
      r.accuracy_ok === true,
      String(r.evidence_ref || '').trim(),
    ]),
  });
}

function verdictBadge(verdict: string) {
  if (verdict === 'stable') return { cls: 'overlay', text: '收益稳定' };
  if (verdict === 'fluctuating') return { cls: 'warn', text: '存在波动（已如实记录）' };
  if (verdict === 'regressed') return { cls: 'danger', text: '复测存在回退' };
  return { cls: '', text: '待录入复测轮次' };
}

function emptyRun(): StabilityRunDraft {
  return { ttft_ms: '', tpot_ms: '', throughput_tps: '', accuracy_ok: true, evidence_ref: '', note: '' };
}

function runsFromSource(co: Row): StabilityRunDraft[] {
  const existing: Row[] = Array.isArray(co?.stability_check?.runs) ? co.stability_check.runs : [];
  if (existing.length > 0) {
    return existing.map(r => ({
      ttft_ms: r.ttft_ms != null ? String(r.ttft_ms) : '',
      tpot_ms: r.tpot_ms != null ? String(r.tpot_ms) : '',
      throughput_tps: r.throughput_tps != null ? String(r.throughput_tps) : '',
      accuracy_ok: r.accuracy_ok === true,
      evidence_ref: String(r.evidence_ref || ''),
      note: String(r.note || ''),
    }));
  }
  return [emptyRun(), emptyRun()];
}

export function CloseoutModal({
  wf,
  branches,
  overseers = [],
  findings = [],
  goalEval,
  closeoutState,
  candidate,
  busy,
  onOpenOversight,
  onControl,
  onClose,
}: {
  wf: Row;
  branches: Row[];
  overseers?: Row[];
  findings?: Row[];
  goalEval: Row;
  closeoutState: Row;
  candidate: Row;
  busy: boolean;
  onOpenOversight?: () => void;
  onControl: (body: Record<string, unknown>, okMsg: string) => Promise<Row | void>;
  onClose: () => void;
}) {
  const readOnly = wf.status === 'waiting_review' || wf.status === 'completed';
  // M04 & M11: In read-only mode, ONLY trust the immutable frozen delivery snapshot — NEVER fall back to stale wf.closeout_json or unsaved local state!
  const snap = readOnly ? (wf.delivery_review_json?.snapshot || null) : null;
  const frozenCo: Row | null = readOnly ? (snap?.closeout && typeof snap.closeout === 'object' ? snap.closeout : null) : null;
  const liveCo: Row = wf.closeout_json && typeof wf.closeout_json === 'object' ? wf.closeout_json : {};

  const curVer = Number(wf.objective_version || 1);
  const curCandId = candidate?.experiment_id ? String(candidate.experiment_id) : '';
  const curRev = Number(liveCo.revision || 0);
  const isInvalidated = !readOnly && closeoutState?.status === 'invalidated';
  const initCo: Row = isInvalidated ? {} : liveCo;
  const obj = wf.objective_json || {};

  const [baseVer, setBaseVer] = useState<number>(curVer);
  const [baseCandId, setBaseCandId] = useState<string>(curCandId);
  const [baseRev, setBaseRev] = useState<number>(curRev);
  const [err, setErr] = useState<unknown>(null);
  const [localOk, setLocalOk] = useState<string>('');
  const [pkgResetNotice, setPkgResetNotice] = useState<string>('');
  const [isDirty, setIsDirty] = useState<boolean>(false);

  const initPkg = initCo.repro_package || {};
  const initRep = initCo.independent_repro || {};
  const initStab = initCo.stability_check || {};

  const [ownerKey, setOwnerKey] = useState<string>(
    String(initCo.owner_branch_key || candidate?.branch_key || branches.find(b => b.role === 'master')?.branch_key || 'lead'),
  );
  const [imageRef, setImageRef] = useState<string>(String(initPkg.image_ref || ''));
  const [sourceRef, setSourceRef] = useState<string>(String(initPkg.source_ref || ''));
  const [launchCmdRef, setLaunchCmdRef] = useState<string>(String(initPkg.launch_cmd_ref || ''));
  const [packagePath, setPackagePath] = useState<string>(String(initPkg.package_path || ''));
  const [checksumSha, setChecksumSha] = useState<string>(String(initPkg.checksum_sha256 || ''));
  const [integrityChecked, setIntegrityChecked] = useState<boolean>(Boolean(initPkg.integrity_checked));
  const [integrityNote, setIntegrityNote] = useState<string>(String(initPkg.integrity_note || ''));

  const [reproVerified, setReproVerified] = useState<boolean>(Boolean(initRep.verified));
  const [cleanEnvNote, setCleanEnvNote] = useState<string>(String(initRep.clean_env_note || ''));
  const [accReproduced, setAccReproduced] = useState<boolean>(Boolean(initRep.accuracy_reproduced));
  const [reproEvidenceRef, setReproEvidenceRef] = useState<string>(String(initRep.evidence_ref || ''));

  const [runs, setRuns] = useState<StabilityRunDraft[]>(() => runsFromSource(initCo));
  const [conclusion, setConclusion] = useState<string>(String(initStab.conclusion || ''));

  // Track the package identity key that current integrity/repro/runs proofs belong to (M05)
  const initialPkgObj = {
    image_ref: String(initPkg.image_ref || ''),
    source_ref: String(initPkg.source_ref || ''),
    launch_cmd_ref: String(initPkg.launch_cmd_ref || ''),
    package_path: String(initPkg.package_path || ''),
    checksum_sha256: String(initPkg.checksum_sha256 || ''),
  };
  const [boundPkgKey, setBoundPkgKey] = useState<string>(() => pkgIdentityKey(initialPkgObj));

  // Track exact canonical stability key for which deviation was explicitly confirmed (M06)
  const [deviationConfirmedKey, setDeviationConfirmedKey] = useState<string | null>(() => {
    if (initStab.accept_deviation !== true) return null;
    if (initStab.deviation_confirmed_fingerprint && initStab.stability_fingerprint && initStab.deviation_confirmed_fingerprint !== initStab.stability_fingerprint) {
      return null;
    }
    const existingRuns = (Array.isArray(initStab.runs) ? initStab.runs : []).map((r: Row) => ({
      ttft_ms: r.ttft_ms != null ? Number(r.ttft_ms) : null,
      tpot_ms: r.tpot_ms != null ? Number(r.tpot_ms) : null,
      throughput_tps: r.throughput_tps != null ? Number(r.throughput_tps) : null,
      accuracy_ok: r.accuracy_ok === true,
      evidence_ref: String(r.evidence_ref || ''),
    }));
    return canonicalStabilityKey({ objectiveVersion: curVer, objective: obj, pkg: initialPkgObj, runs: existingRuns });
  });

  function reloadFromServer(nextCoInput?: Row) {
    const src = (nextCoInput && typeof nextCoInput === 'object') ? nextCoInput : (wf.closeout_json && typeof wf.closeout_json === 'object' ? wf.closeout_json : {});
    const inv = src.status === 'invalidated';
    const c = inv ? {} : src;
    const p = c.repro_package || {};
    const r = c.independent_repro || {};
    const s = c.stability_check || {};
    const pObj = {
      image_ref: String(p.image_ref || ''),
      source_ref: String(p.source_ref || ''),
      launch_cmd_ref: String(p.launch_cmd_ref || ''),
      package_path: String(p.package_path || ''),
      checksum_sha256: String(p.checksum_sha256 || ''),
    };
    setBaseVer(curVer);
    setBaseCandId(curCandId);
    setBaseRev(Number(src.revision || 0));
    setOwnerKey(String(c.owner_branch_key || candidate?.branch_key || branches.find(b => b.role === 'master')?.branch_key || 'lead'));
    setImageRef(pObj.image_ref);
    setSourceRef(pObj.source_ref);
    setLaunchCmdRef(pObj.launch_cmd_ref);
    setPackagePath(pObj.package_path);
    setChecksumSha(pObj.checksum_sha256);
    setIntegrityChecked(Boolean(p.integrity_checked));
    setIntegrityNote(String(p.integrity_note || ''));
    setReproVerified(Boolean(r.verified));
    setCleanEnvNote(String(r.clean_env_note || ''));
    setAccReproduced(Boolean(r.accuracy_reproduced));
    setReproEvidenceRef(String(r.evidence_ref || ''));
    const loadedRuns = runsFromSource(c);
    setRuns(loadedRuns);
    setConclusion(String(s.conclusion || ''));
    setBoundPkgKey(pkgIdentityKey(pObj));
    if (s.accept_deviation === true && (!s.deviation_confirmed_fingerprint || s.deviation_confirmed_fingerprint === s.stability_fingerprint)) {
      const parsed = (Array.isArray(s.runs) ? s.runs : []).map((x: Row) => ({
        ttft_ms: x.ttft_ms != null ? Number(x.ttft_ms) : null,
        tpot_ms: x.tpot_ms != null ? Number(x.tpot_ms) : null,
        throughput_tps: x.throughput_tps != null ? Number(x.throughput_tps) : null,
        accuracy_ok: x.accuracy_ok === true,
        evidence_ref: String(x.evidence_ref || ''),
      }));
      setDeviationConfirmedKey(canonicalStabilityKey({ objectiveVersion: curVer, objective: obj, pkg: pObj, runs: parsed }));
    } else {
      setDeviationConfirmedKey(null);
    }
    setIsDirty(false);
    setErr(null);
    setPkgResetNotice('');
    setLocalOk(`已载入线上最新收尾草稿 (rev ${Number(src.revision || 0)})`);
  }

  // M05: Changing ANY package identity field immediately resets dependent integrity/repro/stability confirmations!
  function onEditPackageField(field: 'image_ref' | 'source_ref' | 'launch_cmd_ref' | 'package_path' | 'checksum_sha256', val: string) {
    setIsDirty(true);
    const nextPkg = {
      image_ref: field === 'image_ref' ? val : imageRef,
      source_ref: field === 'source_ref' ? val : sourceRef,
      launch_cmd_ref: field === 'launch_cmd_ref' ? val : launchCmdRef,
      package_path: field === 'package_path' ? val : packagePath,
      checksum_sha256: field === 'checksum_sha256' ? val : checksumSha,
    };
    if (field === 'image_ref') setImageRef(val);
    if (field === 'source_ref') setSourceRef(val);
    if (field === 'launch_cmd_ref') setLaunchCmdRef(val);
    if (field === 'package_path') setPackagePath(val);
    if (field === 'checksum_sha256') setChecksumSha(val);

    const nextKey = pkgIdentityKey(nextPkg);
    const hadPriorProof = Boolean(
      integrityChecked
      || reproVerified
      || accReproduced
      || reproEvidenceRef.trim().length > 0
      || runs.some(r => r.ttft_ms.trim() || r.tpot_ms.trim() || r.throughput_tps.trim() || r.evidence_ref.trim()),
    );
    if (boundPkgKey !== pkgIdentityKey({ image_ref: '', source_ref: '', launch_cmd_ref: '', package_path: '', checksum_sha256: '' }) && nextKey !== boundPkgKey && hadPriorProof) {
      setIntegrityChecked(false);
      setReproVerified(false);
      setAccReproduced(false);
      setReproEvidenceRef('');
      setRuns([emptyRun(), emptyRun()]);
      setDeviationConfirmedKey(null);
      setBoundPkgKey(nextKey);
      setPkgResetNotice('检测到交付包定义（镜像/源码/启动脚本/路径/校验和）已变更，已自动重置完整性声明、独立复现与稳态复测，请针对新交付包重新核验并填入新证据。');
    }
  }

  const liveRuns = useMemo(() => runs
    .map((r, idx) => ({
      round: idx + 1,
      ttft_ms: r.ttft_ms.trim() ? Number(r.ttft_ms) : null,
      tpot_ms: r.tpot_ms.trim() ? Number(r.tpot_ms) : null,
      throughput_tps: r.throughput_tps.trim() ? Number(r.throughput_tps) : null,
      accuracy_ok: r.accuracy_ok,
      evidence_ref: r.evidence_ref.trim(),
      note: r.note.trim(),
    }))
    .filter(r => r.ttft_ms !== null || r.tpot_ms !== null || r.throughput_tps !== null || r.evidence_ref.length > 0), [runs]);

  const livePkgObj = useMemo(() => ({
    image_ref: imageRef,
    source_ref: sourceRef,
    launch_cmd_ref: launchCmdRef,
    package_path: packagePath,
    checksum_sha256: checksumSha,
  }), [imageRef, sourceRef, launchCmdRef, packagePath, checksumSha]);

  const liveStabCanonKey = useMemo(() => canonicalStabilityKey({
    objectiveVersion: baseVer,
    objective: obj,
    pkg: livePkgObj,
    runs: liveRuns,
  }), [baseVer, obj, livePkgObj, liveRuns]);

  const isDeviationConfirmed = Boolean(deviationConfirmedKey && deviationConfirmedKey === liveStabCanonKey);
  const deviationStaleAfterEdit = Boolean(deviationConfirmedKey && deviationConfirmedKey !== liveStabCanonKey);

  // M09: Compute live stability stats with 100% IDENTICAL formula to backend tuning.js (both spread > 8% AND unfavorable drift > 8%)!
  const liveComputed = useMemo(() => {
    const validNums = (arr: (number | null)[]) => arr.filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
    const ttftVals = validNums(liveRuns.map(r => r.ttft_ms));
    const tpotVals = validNums(liveRuns.map(r => r.tpot_ms));
    const tpsVals = validNums(liveRuns.map(r => r.throughput_tps));
    const meanOf = (vs: number[]) => (vs.length ? Number((vs.reduce((a, b) => a + b, 0) / vs.length).toFixed(3)) : null);
    const spreadPct = (vs: number[]) => {
      if (vs.length < 2) return null;
      const mn = Math.min(...vs);
      const mx = Math.max(...vs);
      const avg = vs.reduce((a, b) => a + b, 0) / vs.length;
      return avg > 0 ? Number((((mx - mn) / avg) * 100).toFixed(2)) : null;
    };
    const driftPct = (avg: number | null, ref: unknown) => (avg != null && ref != null && Number(ref) > 0
      ? Number((((avg - Number(ref)) / Number(ref)) * 100).toFixed(2))
      : null);
    const meanTtft = meanOf(ttftVals);
    const meanTpot = meanOf(tpotVals);
    const meanTps = meanOf(tpsVals);
    const worstTtft = ttftVals.length ? Math.max(...ttftVals) : null;
    const worstTpot = tpotVals.length ? Math.max(...tpotVals) : null;
    const worstTps = tpsVals.length ? Math.min(...tpsVals) : null;
    const spreads = [spreadPct(ttftVals), spreadPct(tpotVals), spreadPct(tpsVals)].filter((v): v is number => v !== null);
    const maxSpread = spreads.length ? Math.max(...spreads) : null;
    const ttftDrift = driftPct(meanTtft, candidate?.ttft_ms);
    const tpotDrift = driftPct(meanTpot, candidate?.tpot_ms);
    const tpsDrift = driftPct(meanTps, candidate?.throughput_tps);
    const allAccOk = liveRuns.length > 0 && liveRuns.every(r => r.accuracy_ok === true);
    const allMeet = liveRuns.length > 0 && liveRuns.every(r =>
      r.accuracy_ok
      && (obj.ttft_ms == null || (r.ttft_ms != null && r.ttft_ms <= Number(obj.ttft_ms)))
      && (obj.tpot_ms == null || (r.tpot_ms != null && r.tpot_ms <= Number(obj.tpot_ms)))
      && (obj.throughput_tps == null || (r.throughput_tps != null && r.throughput_tps >= Number(obj.throughput_tps))),
    );
    const maxUnfavorableDrift = Math.max(
      0,
      ttftDrift != null && ttftDrift > 0 ? ttftDrift : 0,
      tpotDrift != null && tpotDrift > 0 ? tpotDrift : 0,
      tpsDrift != null && tpsDrift < 0 ? Math.abs(tpsDrift) : 0,
    );
    let verdict = 'pending';
    if (liveRuns.length > 0) {
      if (!allAccOk || !allMeet) verdict = 'regressed';
      else if ((maxSpread != null && maxSpread > 8) || maxUnfavorableDrift > 8) verdict = 'fluctuating';
      else verdict = 'stable';
    }
    return {
      rounds_count: liveRuns.length,
      all_accuracy_ok: allAccOk,
      all_meet_objective: allMeet,
      mean_ttft_ms: meanTtft,
      mean_tpot_ms: meanTpot,
      mean_throughput_tps: meanTps,
      worst_ttft_ms: worstTtft,
      worst_tpot_ms: worstTpot,
      worst_throughput_tps: worstTps,
      ttft_drift_pct: ttftDrift,
      tpot_drift_pct: tpotDrift,
      tps_drift_pct: tpsDrift,
      max_spread_pct: maxSpread,
      max_unfavorable_drift_pct: Number(maxUnfavorableDrift.toFixed(2)),
      stable_verdict: verdict,
    };
  }, [liveRuns, candidate, obj]);

  const remoteChanged = !readOnly && (curVer !== baseVer || (baseCandId !== '' && curCandId !== '' && baseCandId !== curCandId));
  const remoteRevChanged = !readOnly && !remoteChanged && curRev !== baseRev;

  function buildPayload(extra: Record<string, unknown> = {}) {
    return {
      expected_objective_version: baseVer,
      ...(baseCandId ? { expected_candidate_id: baseCandId } : {}),
      expected_closeout_revision: baseRev,
      owner_branch_key: ownerKey,
      repro_package: {
        image_ref: imageRef.trim(),
        source_ref: sourceRef.trim(),
        launch_cmd_ref: launchCmdRef.trim(),
        package_path: packagePath.trim(),
        checksum_sha256: checksumSha.trim(),
        integrity_checked: integrityChecked,
        integrity_note: integrityNote.trim(),
      },
      independent_repro: {
        verified: reproVerified,
        clean_env_note: cleanEnvNote.trim(),
        accuracy_reproduced: accReproduced,
        evidence_ref: reproEvidenceRef.trim(),
      },
      stability_check: {
        runs: liveRuns,
        conclusion: conclusion.trim(),
        accept_deviation: isDeviationConfirmed,
        ...(isDeviationConfirmed ? { deviation_confirmed_key: liveStabCanonKey } : {}),
      },
      ...extra,
    };
  }

  async function runAction(action: 'start_closeout' | 'update_closeout' | 'complete_closeout', okMsg: string, extra: Record<string, unknown> = {}) {
    setErr(null);
    setLocalOk('');
    try {
      const res = await onControl({ action, ...buildPayload(extra) }, okMsg);
      const nextRev = Number(res?.closeout?.revision ?? res?.closeout_state?.revision ?? (baseRev + 1));
      setBaseRev(nextRev);
      setBoundPkgKey(pkgIdentityKey(livePkgObj));
      setIsDirty(false);
      if (action === 'start_closeout') {
        const cap = res?.dispatch_capability;
        const deferred = res?.dispatch_deferred === true;
        const msg = deferred
          ? `分支 ${ownerKey} 正在等待跨分支答复（${res?.pending_waits || 1} 项），收尾派发已入队，答复收齐后自动唤醒执行`
          : cap === 'bind_only_manual_start'
            ? `已将收尾指令绑定至 ${ownerKey} 会话（已绑定，待在 Codex/AGY 手动启动执行；不计入模型执行轮次）`
            : okMsg;
        setLocalOk(msg);
      } else if (action === 'update_closeout') {
        setLocalOk(`${okMsg} (rev ${nextRev})`);
      }
    } catch (e) {
      setErr(e);
    }
  }

  // ==================== M04 & M11: DEDICATED READ-ONLY FROZEN VIEW ====================
  if (readOnly) {
    const fc: Row = frozenCo?.stability_check?.computed || {};
    const frozenVerdict = verdictBadge(String(fc.stable_verdict || 'pending'));
    const frozenRuns: Row[] = Array.isArray(frozenCo?.stability_check?.runs) ? frozenCo.stability_check.runs : [];
    const snapCand = snap?.candidate || candidate || {};
    return (
      <div className="am-modal-backdrop">
        <div className="am-compact-modal wide" role="dialog" aria-modal="true" aria-label="交付收尾：冻结归档" data-testid="closeout-modal">
          <div className="am-modal-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: '.96rem' }}>
                交付收尾 · 冻结归档（v{snap?.objective_version ?? curVer}）
              </strong>
              <span className="tuning-pill formal">已随送审快照冻结 · 只读</span>
              {frozenCo ? (
                <span className={`tuning-pill ${frozenVerdict.cls}`}>{frozenVerdict.text}</span>
              ) : snap?.closeout_waived ? (
                <span className="tuning-pill warn">收尾已人工豁免（无复现包归档）</span>
              ) : (
                <span className="tuning-pill">无收尾归档</span>
              )}
            </div>
            <button type="button" className="dag-mini-btn" onClick={onClose} disabled={busy} aria-label="关闭">✕</button>
          </div>

          <div className="am-modal-body">
            {isDirty && (
              <div className="tuning-pill warn" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal' }} data-testid="closeout-unsaved-separated-banner">
                检测到另一窗口已提交送审或签收，下方展示的是服务端冻结归档（您此前在本地未保存的草稿不会混入归档）。
                <details style={{ marginTop: 4 }}>
                  <summary style={{ cursor: 'pointer', fontWeight: 600 }}>查看本地未保存草稿（未写入服务端）</summary>
                  <div className="mono" style={{ fontSize: '.74rem', marginTop: 4 }}>
                    镜像={imageRef || '空'} · 源码={sourceRef || '空'} · 校验和={checksumSha || '空'} · 草稿轮次={liveRuns.length}
                  </div>
                </details>
              </div>
            )}

            <div className="tuning-summary-box" style={{ fontSize: '.8rem' }}>
              <b>送审冻结候选：</b>{snap?.run_label || snapCand?.run_label || '无达标候选（豁免送审）'}
              <span className="muted" style={{ marginLeft: 8 }}>
                TTFT {fmtNum(snapCand?.ttft_ms, 'ms')} · TPOT {fmtNum(snapCand?.tpot_ms, 'ms')} · TPS {fmtNum(snapCand?.throughput_tps)}
              </span>
            </div>

            {!frozenCo ? (
              <div className="tuning-form-section" data-testid="closeout-readonly-empty">
                <div className="tuning-form-section-title">
                  <span>{snap?.closeout_waived ? '本送审单已豁免交付收尾（未生成复现包与稳态复测）' : '本送审单无交付收尾归档'}</span>
                </div>
                <div className="muted" style={{ fontSize: '.82rem', lineHeight: 1.5 }}>
                  {snap?.closeout_waived
                    ? `豁免原因：${snap?.waiver?.reason || '已记录人工收尾豁免'}（审核人已在签收时知晓未附带复现包与稳态复测）。系统严格展示本次送审单快照，不回退展示其他候选或旧目标的历史复现包。`
                    : closeoutState?.status === 'legacy_completed'
                      ? '本工作流在交付收尾流程上线前已完成独立验收签收，无历史收尾归档。'
                      : '当前冻结送审快照中未包含交付收尾数据。'}
                </div>
              </div>
            ) : (
              <>
                <div className="tuning-form-section" data-testid="closeout-readonly-package">
                  <div className="tuning-form-section-title">
                    <span>1. 验收复现包清单与完整性核验</span>
                    <span className="tuning-pill overlay">复现包已核验</span>
                  </div>
                  <div className="closeout-kv-grid">
                    <div className="closeout-kv-item"><span className="closeout-kv-label">调优后框架镜像</span><span className="closeout-kv-val mono">{String(frozenCo.repro_package?.image_ref || '—')}</span></div>
                    <div className="closeout-kv-item"><span className="closeout-kv-label">调优源码版本 / 补丁</span><span className="closeout-kv-val mono">{String(frozenCo.repro_package?.source_ref || '—')}</span></div>
                    <div className="closeout-kv-item"><span className="closeout-kv-label">启动配置与压测脚本</span><span className="closeout-kv-val mono">{String(frozenCo.repro_package?.launch_cmd_ref || '—')}</span></div>
                    <div className="closeout-kv-item"><span className="closeout-kv-label">校验和 / SHA256SUMS</span><span className="closeout-kv-val mono">{String(frozenCo.repro_package?.checksum_sha256 || '—')}</span></div>
                    {frozenCo.repro_package?.package_path && <div className="closeout-kv-item"><span className="closeout-kv-label">复现包归档路径</span><span className="closeout-kv-val mono">{String(frozenCo.repro_package.package_path)}</span></div>}
                    {frozenCo.repro_package?.integrity_note && <div className="closeout-kv-item"><span className="closeout-kv-label">完整性检查说明</span><span className="closeout-kv-val">{String(frozenCo.repro_package.integrity_note)}</span></div>}
                  </div>
                </div>

                <div className="tuning-form-section">
                  <div className="tuning-form-section-title">
                    <span>2. 独立复现验证</span>
                    <span className="tuning-pill overlay">独立复现通过</span>
                  </div>
                  <div className="closeout-kv-grid">
                    <div className="closeout-kv-item"><span className="closeout-kv-label">独立复现环境说明</span><span className="closeout-kv-val">{String(frozenCo.independent_repro?.clean_env_note || '—')}</span></div>
                    <div className="closeout-kv-item"><span className="closeout-kv-label">独立复现证据 / 日志</span><span className="closeout-kv-val mono">{String(frozenCo.independent_repro?.evidence_ref || '—')}</span></div>
                  </div>
                </div>

                <div className="tuning-form-section" data-testid="closeout-readonly-stability">
                  <div className="tuning-form-section-title">
                    <span>3. 收益稳定性复测（{fc.rounds_count || frozenRuns.length} 轮）</span>
                    <span className={`tuning-pill ${frozenVerdict.cls}`} data-testid="closeout-readonly-verdict">{frozenVerdict.text}</span>
                  </div>
                  <div className="tuning-summary-box" style={{ fontSize: '.78rem' }}>
                    <b>服务端冻结统计：</b>
                    均值 TTFT <b>{fmtNum(fc.mean_ttft_ms, 'ms')}</b> ({fmtPct(fc.ttft_drift_pct)}) ·
                    TPOT <b>{fmtNum(fc.mean_tpot_ms, 'ms')}</b> ({fmtPct(fc.tpot_drift_pct)}) ·
                    TPS <b>{fmtNum(fc.mean_throughput_tps)}</b> ({fmtPct(fc.tps_drift_pct)})
                    {fc.max_spread_pct != null && <> · 轮间波动 <b>{Number(fc.max_spread_pct).toFixed(2)}%</b></>}
                    {' · '}
                    <span>{fc.all_meet_objective ? '各轮均达原目标' : `存在回退轮次（最差 TTFT ${fmtNum(fc.worst_ttft_ms, 'ms')} / TPOT ${fmtNum(fc.worst_tpot_ms, 'ms')} / TPS ${fmtNum(fc.worst_throughput_tps)}）`}</span>
                  </div>
                  {frozenRuns.length > 0 && (
                    <div className="table-wrap">
                      <table className="table" style={{ fontSize: '.78rem' }}>
                        <thead>
                          <tr>
                            <th>轮次</th><th>TTFT (ms)</th><th>TPOT (ms)</th><th>吞吐 (tok/s)</th><th>精度</th><th>日志引用</th>
                          </tr>
                        </thead>
                        <tbody>
                          {frozenRuns.map((r, idx) => (
                            <tr key={idx}>
                              <td className="mono">第 {idx + 1} 轮</td>
                              <td>{fmtNum(r.ttft_ms)}</td>
                              <td>{fmtNum(r.tpot_ms)}</td>
                              <td>{fmtNum(r.throughput_tps)}</td>
                              <td>{r.accuracy_ok ? '通过' : '未过'}</td>
                              <td className="mono">{String(r.evidence_ref || '—')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {frozenCo.stability_check?.conclusion && (
                    <div className="tuning-summary-box tuning-md">
                      <div className="wb-qa-role-tag"><b>收尾稳定性总结：</b></div>
                      <MarkdownDocument source={String(frozenCo.stability_check.conclusion)} />
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="am-modal-foot">
            <button type="button" className="button" onClick={onClose} disabled={busy}>关闭</button>
          </div>
        </div>
      </div>
    );
  }

  // ==================== A2A AUTONOMOUS CLOSEOUT & OVERSIGHT REVIEW BOARD ====================
  const executableBranches = branches.filter(b => ['idle', 'running', 'waiting_answer'].includes(b.status));
  const selectedOwnerBranch = branches.find(b => b.branch_key === ownerKey);
  const selectedOwnerHarness = String(selectedOwnerBranch?.harness || 'dsh').toLowerCase();
  const verdictMeta = verdictBadge(liveComputed.stable_verdict);
  const pkgChecksumValid = isValidChecksumRef(checksumSha);
  const pkgReadyLocal = integrityChecked && imageRef.trim().length >= 3 && sourceRef.trim().length >= 3 && launchCmdRef.trim().length >= 3 && pkgChecksumValid;
  const reproReadyLocal = reproVerified && accReproduced && cleanEnvNote.trim().length >= 3 && isValidEv(reproEvidenceRef);
  const lastReceipt = closeoutState?.last_dispatch_receipt || liveCo.last_dispatch_receipt || null;

  const activeOverseers = (overseers || []).filter(o => o.status === 'active');
  const openBlockers = (findings || []).filter(
    f => Number(f.objective_version) === curVer && f.severity === 'blocker' && ['open', 'acknowledged'].includes(f.status),
  );
  const coOvReview: Row | null = liveCo?.oversight_review && typeof liveCo.oversight_review === 'object' ? liveCo.oversight_review : null;
  const coOvMap: Record<string, Row> = (coOvReview?.reviews && typeof coOvReview.reviews === 'object') ? coOvReview.reviews : {};
  const closeoutDone = closeoutState?.status === 'completed';
  const goalOrWaived = Boolean(goalEval?.met || wf.waiver_json || closeoutState?.waived);
  const ovCleared = activeOverseers.length === 0 || (
    closeoutDone
    && !closeoutState?.oversight_hold
    && openBlockers.length === 0
    && activeOverseers.every(o => {
      const rec = coOvMap[String(o.id)];
      return !rec || ['passed', 'overridden', 'manual_override'].includes(String(rec.status || ''));
    })
  );
  const canHumanSubmitReview = Boolean(
    wf.status === 'running'
    && goalOrWaived
    && (closeoutDone || closeoutState?.waived)
    && !closeoutState?.oversight_hold
    && openBlockers.length === 0,
  );
  const hasAnyAutoFilledPkg = Boolean(imageRef.trim() || sourceRef.trim() || launchCmdRef.trim() || checksumSha.trim() || packagePath.trim());
  const hasAnyAutoFilledRepro = Boolean(cleanEnvNote.trim() || reproEvidenceRef.trim() || reproVerified || accReproduced);

  const ovStatusLabel = (st?: string) => {
    if (st === 'passed') return { text: '✅ 对抗核验通过', cls: 'overlay' };
    if (st === 'overridden' || st === 'manual_override') return { text: '✍️ 监管人工放行', cls: 'overlay' };
    if (st === 'in_flight') return { text: '🤖 A2A 对抗核验中', cls: 'formal' };
    if (st === 'queued') return { text: '⏳ 排队等待对抗核验', cls: 'warn' };
    if (st === 'failed' || st === 'verdict_missing') return { text: '⚠️ 核验异常需重审', cls: 'danger' };
    if (st === 'blocked') return { text: '🔴 发现阻断待整改', cls: 'danger' };
    return { text: '待触发对抗核验', cls: '' };
  };

  async function triggerAllOverseersCloseoutAudit() {
    if (!activeOverseers.length) return;
    setErr(null);
    setLocalOk('');
    try {
      for (const ov of activeOverseers) {
        await onControl(
          {
            action: 'trigger_oversight_review',
            overseer_id: ov.id,
            focus: 'evidence_audit',
            target_scope: 'workflow',
            note: `请针对目标 v${curVer} 交付收尾（rev ${curRev}）开展独立对抗验收核查：核对复现包镜像/源码/脚本/SHA256、独立重建真实性、精度零回退与 1–2 轮稳态收益一致性，并输出结构化放行或阻断判定。`,
            auto_dispatch_challenge: true,
          },
          `已唤起独立监管同事 @${ov.overseer_member_id} 的 Agent 开展 A2A 对抗验收核查`,
        );
      }
      setLocalOk(`已唤起 ${activeOverseers.length} 位独立监管同事 Agent 开展 A2A 对抗验收核查`);
    } catch (e) {
      setErr(e);
    }
  }

  return (
    <div className="am-modal-backdrop">
      <div className="am-compact-modal wide" role="dialog" aria-modal="true" aria-label="交付收尾与独立监管对抗验收" data-testid="closeout-modal">
        <div className="am-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '.96rem' }}>
              交付收尾与独立监管对抗验收（v{baseVer} · rev {baseRev}）
            </strong>
            {wf.forced_closeout_lock?.locked === true && (
              <span className="tuning-pill danger" data-testid="closeout-modal-forced-pill">🛑 强制封版锁定</span>
            )}
            {closeoutState?.oversight_hold ? (
              <span className="tuning-pill warn">独立监管对抗复核中 · 尚未送审</span>
            ) : closeoutDone ? (
              <span className="tuning-pill overlay">A2A 收尾已完成 ({closeoutState.rounds_count} 轮)</span>
            ) : closeoutState?.status === 'in_progress' ? (
              <span className="tuning-pill formal">A2A 收尾执行中 ({closeoutState.completed_steps}/3)</span>
            ) : closeoutState?.status === 'invalidated' ? (
              <span className="tuning-pill warn">旧收尾已失效，待重做</span>
            ) : (
              <span className="tuning-pill">待启动 A2A 收尾</span>
            )}
          </div>
          <button type="button" className="dag-mini-btn" onClick={onClose} disabled={busy} aria-label="关闭">✕</button>
        </div>

        <div className="am-modal-body">
          {/* 3-Step A2A Autonomous Closeout Flow Indicator */}
          <div className="closeout-stepper" data-testid="closeout-a2a-stepper">
            <div className={`closeout-step-card ${closeoutDone ? 'is-done' : closeoutState?.status === 'in_progress' ? 'is-active' : ''}`}>
              <div className="closeout-step-title">
                <span>① 智能体自动打包复测</span>
                <span className={`tuning-pill ${closeoutDone ? 'overlay' : closeoutState?.status === 'in_progress' ? 'formal' : ''}`}>
                  {closeoutDone ? '已回填' : closeoutState?.status === 'in_progress' ? `${closeoutState.completed_steps}/3` : '待启动'}
                </span>
              </div>
              <span className="muted">主控/执行分支自动打包镜像、SHA256、独立冷启复现与 1–2 轮稳态测试，免人工填表</span>
            </div>
            <div className={`closeout-step-card ${openBlockers.length > 0 ? 'is-danger' : closeoutState?.oversight_hold ? 'is-warn' : (closeoutDone && ovCleared) ? 'is-done' : ''}`}>
              <div className="closeout-step-title">
                <span>② 独立监管对抗验收</span>
                <span className={`tuning-pill ${openBlockers.length > 0 ? 'danger' : closeoutState?.oversight_hold ? 'warn' : (closeoutDone && ovCleared) ? 'overlay' : ''}`}>
                  {openBlockers.length > 0 ? `阻断 ${openBlockers.length}` : closeoutState?.oversight_hold ? '对抗核验中' : activeOverseers.length === 0 ? '未配置' : closeoutDone ? '核验通过' : '待触发'}
                </span>
              </div>
              <span className="muted">同事监管 Agent A2A 独立核验复现包真实性、精度零回退与稳态波动，有异议自动退回整改</span>
            </div>
            <div className={`closeout-step-card ${canHumanSubmitReview ? 'is-active' : ''}`}>
              <div className="closeout-step-title">
                <span>③ 人工审阅并点验收</span>
                <span className={`tuning-pill ${canHumanSubmitReview ? 'formal' : ''}`}>
                  {canHumanSubmitReview ? '可一键验收' : '待前置完成'}
                </span>
              </div>
              <span className="muted">人只需审阅最终成果数据、文档与复现核验结论，满足即一键提交验收</span>
            </div>
          </div>

          {closeoutState?.oversight_hold && (
            <div role="status" className="tuning-pill warn" style={{ whiteSpace: 'normal', padding: '7px 10px' }}>
              独立监管 Agent 正在或尚未完成对当前收尾修订 (rev {curRev}) 的 A2A 对抗复核；待监管放行后即可提交最终验收。
            </div>
          )}
          {localOk && <div className="notice-ok" role="status">{localOk}</div>}
          {pkgResetNotice && (
            <div className="tuning-pill warn" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal' }} data-testid="closeout-pkg-reset-banner">
              {pkgResetNotice}
            </div>
          )}
          <ErrorMessage error={err} />

          {remoteChanged && (
            <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span>检测到线上目标或最优候选已变更（当前 v{curVer} · {candidate?.run_label || '最新候选'}），请载入最新成果核对。</span>
              <button type="button" className="dag-mini-btn" disabled={busy} onClick={() => reloadFromServer()}>载入最新候选</button>
            </div>
          )}

          {remoteRevChanged && (
            <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }} data-testid="closeout-rev-conflict-banner">
              <span>检测到线上收尾数据已由智能体或其他窗口更新至 rev {curRev}（当前视图基于 rev {baseRev}）。</span>
              <button type="button" className="dag-mini-btn" disabled={busy} onClick={() => reloadFromServer()}>载入线上最新数据 (rev {curRev})</button>
            </div>
          )}

          {isInvalidated && closeoutState?.stale_reason && (
            <div className="tuning-pill warn" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal' }}>
              原收尾记录已失效：{closeoutState.stale_reason}
            </div>
          )}

          {!goalOrWaived && (
            <div className="tuning-pill warn" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal' }}>
              当前目标 v{curVer} 尚未达到验收标准（或未登记豁免）。调优达标后将自动由主控与子任务完成复现包打包和 1–2 轮稳态复测，再由独立监管 Agent 做 A2A 对抗检查，全程无需人工填空。
            </div>
          )}

          {/* Outcome & Candidate Review Banner */}
          <div className="tuning-summary-box" style={{ fontSize: '.8rem' }} data-testid="closeout-review-summary">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <b>最终成果候选：</b>{candidate?.run_label || '尚无已验证候选'}
                <span className="muted" style={{ marginLeft: 8 }}>
                  TTFT <b>{fmtNum(candidate?.ttft_ms, 'ms')}</b>
                  {' · '}TPOT <b>{fmtNum(candidate?.tpot_ms, 'ms')}</b>
                  {' · '}TPS <b>{fmtNum(candidate?.throughput_tps)}</b>
                </span>
              </div>
              {wf.status === 'running' && goalOrWaived && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <select
                    aria-label="指派收尾分支"
                    value={ownerKey}
                    onChange={e => setOwnerKey(e.target.value)}
                    style={{ height: 28, fontSize: '.76rem', width: 'auto', padding: '0 8px' }}
                  >
                    {(executableBranches.length ? executableBranches : branches).map(b => (
                      <option key={b.id} value={b.branch_key}>{b.branch_key} ({(b.harness || 'dsh').toUpperCase()})</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className={`button small ${closeoutState?.status === 'in_progress' && !isInvalidated && lastReceipt ? '' : 'primary'}`}
                    disabled={busy}
                    data-testid="closeout-dispatch-agent-btn"
                    title={closeoutState?.status === 'in_progress' && !isInvalidated && lastReceipt
                      ? `已派发至 ${lastReceipt.branch_key || ownerKey}（若会话忙碌会自动排队，重新派发会自动去重覆盖旧排队指令）`
                      : '派发智能体自动完成复现包打包、独立冷启复现与 1–2 轮稳态测试'}
                    onClick={() => void runAction(
                      'start_closeout',
                      `已派发 ${ownerKey} (${selectedOwnerHarness.toUpperCase()}) 自动执行收尾打包、独立复现与稳态复测`,
                      { dispatch_agent: true, retry: true, request_id: `ui_${Date.now().toString(36)}` },
                    )}
                  >
                    {closeoutState?.status === 'in_progress' && !isInvalidated && lastReceipt
                      ? '🔄 重新派发收尾指令'
                      : '🚀 派发智能体自动执行收尾'}
                  </button>
                </div>
              )}
            </div>
            {lastReceipt && (
              <div className="muted" style={{ marginTop: 4, fontSize: '.74rem', lineHeight: 1.45 }} data-testid="closeout-dispatch-receipt">
                <b>最近自动收尾派发回执：</b>
                {lastReceipt.branch_key} ({String(lastReceipt.harness || '').toUpperCase()} · 第 {lastReceipt.attempt || 1} 次) ·{' '}
                {lastReceipt.summary
                  ? String(lastReceipt.summary)
                  : lastReceipt.model_turn_executed
                    ? `已自动执行（消耗 ${lastReceipt.tokens_delta || 0} tok）`
                    : '已下发至目标会话'}
              </div>
            )}
          </div>

          {/* Read-only A2A Deliverables Review Cards (Zero manual form boxes!) */}
          <div className="tuning-form-section" data-testid="closeout-a2a-deliverables-view">
            <div className="tuning-form-section-title">
              <span>1. 复现包与独立复现交付件（由主控/子任务 A2A 自动回填）</span>
              <div className="tuning-tags">
                <span className={`tuning-pill ${pkgReadyLocal ? 'overlay' : ''}`}>{pkgReadyLocal ? '复现包完整' : '待智能体回填'}</span>
                <span className={`tuning-pill ${reproReadyLocal ? 'overlay' : ''}`}>{reproReadyLocal ? '独立复现通过' : '待独立复现'}</span>
              </div>
            </div>
            {!hasAnyAutoFilledPkg && !hasAnyAutoFilledRepro ? (
              <div className="muted" style={{ fontSize: '.8rem', lineHeight: 1.5 }}>
                尚无智能体回填的复现包与独立复现记录。达标后点击上方「🚀 派发智能体自动执行收尾」（或由主控自动调用 MCP <code>tuning_closeout_complete</code>），系统将自动填充镜像、源码版本、启动脚本、SHA256 与独立冷启复现证据，无需人工录入。
              </div>
            ) : (
              <div className="closeout-kv-grid">
                <div className="closeout-kv-item"><span className="closeout-kv-label">调优后框架镜像</span><span className="closeout-kv-val mono">{imageRef || '待回填'}</span></div>
                <div className="closeout-kv-item"><span className="closeout-kv-label">调优源码版本 / 补丁</span><span className="closeout-kv-val mono">{sourceRef || '待回填'}</span></div>
                <div className="closeout-kv-item"><span className="closeout-kv-label">启动与压测脚本入口</span><span className="closeout-kv-val mono">{launchCmdRef || '待回填'}</span></div>
                <div className="closeout-kv-item"><span className="closeout-kv-label">SHA256 校验和</span><span className="closeout-kv-val mono">{checksumSha || '待回填'}</span></div>
                {packagePath && <div className="closeout-kv-item"><span className="closeout-kv-label">复现包归档路径</span><span className="closeout-kv-val mono">{packagePath}</span></div>}
                {integrityNote && <div className="closeout-kv-item"><span className="closeout-kv-label">完整性检查说明</span><span className="closeout-kv-val">{integrityNote}</span></div>}
                <div className="closeout-kv-item"><span className="closeout-kv-label">独立复现环境</span><span className="closeout-kv-val">{cleanEnvNote || '待回填'}</span></div>
                <div className="closeout-kv-item"><span className="closeout-kv-label">独立复现证据 / 精度</span><span className="closeout-kv-val mono">{reproEvidenceRef || '待回填'} {reproVerified ? '· ✅ 独立拉起' : ''} {accReproduced ? '· ✅ 精度无退化' : ''}</span></div>
              </div>
            )}
          </div>

          {/* Read-only Stability Runs & Markdown Conclusion */}
          <div className="tuning-form-section" data-testid="closeout-a2a-stability-view">
            <div className="tuning-form-section-title">
              <span>2. 收益稳定性复测结果（{liveRuns.length} 轮）</span>
              <span className={`tuning-pill ${verdictMeta.cls}`} data-testid="closeout-live-verdict">{verdictMeta.text}</span>
            </div>
            {liveRuns.length === 0 ? (
              <div className="muted" style={{ fontSize: '.8rem' }}>
                暂无稳态复测轮次数据；由主控/执行分支在干净环境跑完 1–2 轮同口径独立复测后自动呈现在此。
              </div>
            ) : (
              <>
                <div className="tuning-summary-box" style={{ fontSize: '.78rem', padding: '7px 10px' }} data-testid="closeout-stability-preview">
                  <b>复测统计（{liveRuns.length} 轮）：</b>
                  均值 TTFT <b>{fmtNum(liveComputed.mean_ttft_ms, 'ms')}</b> ({fmtPct(liveComputed.ttft_drift_pct)}) ·
                  TPOT <b>{fmtNum(liveComputed.mean_tpot_ms, 'ms')}</b> ({fmtPct(liveComputed.tpot_drift_pct)}) ·
                  TPS <b>{fmtNum(liveComputed.mean_throughput_tps)}</b> ({fmtPct(liveComputed.tps_drift_pct)})
                  {liveComputed.max_spread_pct != null && <> · 轮间最大波动 <b>{liveComputed.max_spread_pct.toFixed(2)}%</b></>}
                  {' · '}
                  <span>{liveComputed.all_meet_objective ? '各轮均达原目标' : `存在回退轮次（最差 TTFT ${fmtNum(liveComputed.worst_ttft_ms, 'ms')} / TPOT ${fmtNum(liveComputed.worst_tpot_ms, 'ms')} / TPS ${fmtNum(liveComputed.worst_throughput_tps)}）`}</span>
                </div>
                <div className="table-wrap">
                  <table className="table" style={{ fontSize: '.78rem' }}>
                    <thead>
                      <tr><th>轮次</th><th>TTFT (ms)</th><th>TPOT (ms)</th><th>吞吐 (tok/s)</th><th>精度</th><th>本轮日志引用</th></tr>
                    </thead>
                    <tbody>
                      {liveRuns.map((r, idx) => (
                        <tr key={idx}>
                          <td className="mono">第 {idx + 1} 轮</td>
                          <td>{fmtNum(r.ttft_ms)}</td>
                          <td>{fmtNum(r.tpot_ms)}</td>
                          <td>{fmtNum(r.throughput_tps)}</td>
                          <td>{r.accuracy_ok ? '✅ 通过' : '❌ 未过'}</td>
                          <td className="mono">{r.evidence_ref || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            {conclusion.trim() && (
              <div className="tuning-summary-box tuning-md" style={{ marginTop: 4 }}>
                <div className="wb-qa-role-tag"><b>交付收尾总结文档：</b></div>
                <MarkdownDocument source={conclusion} />
              </div>
            )}
          </div>

          {/* Section 3: Independent Oversight Adversarial Verification (A2A) */}
          <div className="tuning-form-section" data-testid="closeout-a2a-oversight-panel">
            <div className="tuning-form-section-title">
              <span>3. 🛡️ 独立监管 Agent · A2A 对抗验收检查</span>
              <div className="tuning-tags">
                {activeOverseers.length > 0 && wf.status === 'running' && (
                  <button
                    type="button"
                    className="dag-mini-btn"
                    disabled={busy}
                    data-testid="closeout-trigger-oversight-btn"
                    onClick={() => void triggerAllOverseersCloseoutAudit()}
                  >
                    🛡️ 立即唤起对抗验收核查
                  </button>
                )}
                {onOpenOversight && (
                  <button type="button" className="dag-mini-btn" onClick={onOpenOversight}>
                    查看完整对抗记录 →
                  </button>
                )}
              </div>
            </div>
            {activeOverseers.length === 0 ? (
              <div className="muted" style={{ fontSize: '.8rem', lineHeight: 1.5 }}>
                当前尚未接入独立监管同事 Agent。建议在「独立监管与对抗」邀请同事接入其 CodexWeb 对复现包与数据开展 A2A 对抗抽检；未配置监管时由人工直接审阅上方成果与证据后验收。
              </div>
            ) : (
              <div className="closeout-oversight-list">
                {activeOverseers.map(ov => {
                  const rec = coOvMap[String(ov.id)];
                  const stMeta = ovStatusLabel(rec?.status);
                  return (
                    <div key={ov.id} className="closeout-oversight-row">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span>
                          <b>@{ov.overseer_member_id}</b>（{String(ov.harness || 'dsh').toUpperCase()} · {ov.auto_mode === false ? '手动模式' : '自动对抗巡检'}）
                        </span>
                        <span className={`tuning-pill ${stMeta.cls}`}>{stMeta.text}</span>
                      </div>
                      {ov.last_review_summary && (
                        <div className="tuning-md" style={{ background: '#f7f5fc', padding: '6px 9px', borderRadius: 6 }}>
                          <MarkdownDocument source={String(ov.last_review_summary)} />
                        </div>
                      )}
                    </div>
                  );
                })}
                {openBlockers.length > 0 && (
                  <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '7px 10px', whiteSpace: 'normal' }}>
                    🔴 尚有 {openBlockers.length} 项未关闭的独立监管阻断发现：{openBlockers.map(f => `「${f.title}」(@${f.overseer_member_id})`).join('；')}。主控与执行分支整改并经监管复核关闭后方可验收。
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Collapsible Emergency Manual Fallback (Closed by default — never clutter human review!) */}
          <details className="closeout-manual-fallback" data-testid="closeout-manual-fallback">
            <summary>⚙️ 高级：人工补录或修正收尾字段（默认由主控/执行分支 A2A 自动回填，仅异常兜底时展开）</summary>
            <div style={{ display: 'grid', gap: 10 }}>
              <div className="tuning-form-section">
                <div className="tuning-form-section-title">
                  <span>1. 验收复现包准备与完整性检查</span>
                  <span className={`tuning-pill ${pkgReadyLocal ? 'overlay' : ''}`}>
                    {pkgReadyLocal ? '填报已声明完整性' : '待完善'}
                  </span>
                </div>
                <div className="tuning-form-grid">
                  <Field label="调优后框架镜像（tag / digest 或离线 tar）">
                    <input name="image_ref" disabled={busy} value={imageRef} onChange={e => onEditPackageField('image_ref', e.target.value)} placeholder="如 vllm-ascend:deepseek-v4-opt-r2 或 artifacts/vllm-opt.tar.gz" />
                  </Field>
                  <Field label="调优源码版本（repo commit / patch / zip）">
                    <input name="source_ref" disabled={busy} value={sourceRef} onChange={e => onEditPackageField('source_ref', e.target.value)} placeholder="如 git:vllm-ascend@a1b2c3d + artifacts/repro-src.zip" />
                  </Field>
                  <Field label="启动配置与压测命令入口">
                    <input name="launch_cmd_ref" disabled={busy} value={launchCmdRef} onChange={e => onEditPackageField('launch_cmd_ref', e.target.value)} placeholder="如 repro/run_serve_and_bench.sh --tp 8" />
                  </Field>
                  <Field label="校验和（sha256:64位十六进制 或 SHA256SUMS 路径）">
                    <input name="checksum_sha256" disabled={busy} value={checksumSha} onChange={e => onEditPackageField('checksum_sha256', e.target.value)} placeholder="如 sha256:9f86d081...（64位hex）或 artifacts/SHA256SUMS" />
                  </Field>
                </div>
                {checksumSha.trim().length > 0 && !pkgChecksumValid && (
                  <div style={{ fontSize: '.74rem', color: '#b4233b' }}>
                    校验和格式无效：带 sha256: 前缀或裸摘要必须为 64 位十六进制，或填写包含路径的 SHA256SUMS 清单引用。
                  </div>
                )}
                <div className="tuning-form-grid">
                  <Field label="复现包归档路径（选填）">
                    <input name="package_path" disabled={busy} value={packagePath} onChange={e => onEditPackageField('package_path', e.target.value)} placeholder="如 /data/deliverables/TASK-6-repro-bundle.tar.gz" />
                  </Field>
                  <Field label="完整性检查备注（镜像 load / 依赖核验）">
                    <input name="integrity_note" disabled={busy} value={integrityNote} onChange={e => { setIsDirty(true); setIntegrityNote(e.target.value); }} placeholder="如 docker load 验证通过，补丁与脚本齐全，0 缺失文件" />
                  </Field>
                </div>
                <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
                  <input type="checkbox" name="integrity_checked" disabled={busy} checked={integrityChecked} onChange={e => { setIsDirty(true); setIntegrityChecked(e.target.checked); }} />
                  <span>确认当前交付包完整性核查通过（调优后镜像、源码/补丁、启动配置与压测脚本完整一致）</span>
                </label>
              </div>

              <div className="tuning-form-section">
                <div className="tuning-form-section-title">
                  <span>2. 独立复现验证</span>
                  <span className={`tuning-pill ${reproReadyLocal ? 'overlay' : ''}`}>
                    {reproReadyLocal ? '独立复现已填报' : '待验证'}
                  </span>
                </div>
                <div className="tuning-form-grid">
                  <Field label="独立复现环境说明（干净容器 / 清缓存 / 卡位）">
                    <input name="clean_env_note" disabled={busy} value={cleanEnvNote} onChange={e => { setIsDirty(true); setCleanEnvNote(e.target.value); }} placeholder="如 全新容器加载交付镜像，910B1 8 卡冷启拉起" />
                  </Field>
                  <Field label="独立复现证据/日志引用">
                    <input name="repro_evidence_ref" disabled={busy} value={reproEvidenceRef} onChange={e => { setIsDirty(true); setReproEvidenceRef(e.target.value); }} placeholder="如 repro/independent_repro_report.json" />
                  </Field>
                </div>
                <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                  <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
                    <input type="checkbox" name="repro_verified" disabled={busy} checked={reproVerified} onChange={e => { setIsDirty(true); setReproVerified(e.target.checked); }} />
                    <span>已脱离开发现场独立拉起当前交付包并成功运行</span>
                  </label>
                  <label className="checkline" style={{ margin: 0, fontSize: '.8rem' }}>
                    <input type="checkbox" name="accuracy_reproduced" disabled={busy} checked={accReproduced} onChange={e => { setIsDirty(true); setAccReproduced(e.target.checked); }} />
                    <span>独立复现精度核验通过（与达标版本一致无退化）</span>
                  </label>
                </div>
              </div>

              <div className="tuning-form-section">
                <div className="tuning-form-section-title">
                  <span>3. 收益稳定性复测录入（建议 1–2 轮）</span>
                  {runs.length < 10 && (
                    <button
                      type="button"
                      className="dag-mini-btn"
                      disabled={busy}
                      onClick={() => { setIsDirty(true); setRuns(prev => [...prev, emptyRun()]); }}
                    >
                      + 添加一轮
                    </button>
                  )}
                </div>
                <div className="table-wrap">
                  <table className="table" style={{ fontSize: '.78rem' }}>
                    <thead>
                      <tr>
                        <th style={{ width: 54 }}>轮次</th>
                        <th>TTFT (ms)</th>
                        <th>TPOT (ms)</th>
                        <th>吞吐 (tok/s)</th>
                        <th style={{ width: 70 }}>精度通过</th>
                        <th>本轮日志引用（必填）</th>
                        <th style={{ width: 42 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {runs.map((r, idx) => (
                        <tr key={idx}>
                          <td className="mono">第 {idx + 1} 轮</td>
                          <td><input type="number" step="any" min="0.001" disabled={busy} aria-label={`第 ${idx + 1} 轮 TTFT`} value={r.ttft_ms} onChange={e => { setIsDirty(true); setRuns(prev => prev.map((x, i) => (i === idx ? { ...x, ttft_ms: e.target.value } : x))); }} style={{ height: 30, fontSize: '.78rem' }} /></td>
                          <td><input type="number" step="any" min="0.001" disabled={busy} aria-label={`第 ${idx + 1} 轮 TPOT`} value={r.tpot_ms} onChange={e => { setIsDirty(true); setRuns(prev => prev.map((x, i) => (i === idx ? { ...x, tpot_ms: e.target.value } : x))); }} style={{ height: 30, fontSize: '.78rem' }} /></td>
                          <td><input type="number" step="any" min="0.001" disabled={busy} aria-label={`第 ${idx + 1} 轮吞吐`} value={r.throughput_tps} onChange={e => { setIsDirty(true); setRuns(prev => prev.map((x, i) => (i === idx ? { ...x, throughput_tps: e.target.value } : x))); }} style={{ height: 30, fontSize: '.78rem' }} /></td>
                          <td style={{ textAlign: 'center' }}><input type="checkbox" disabled={busy} aria-label={`第 ${idx + 1} 轮精度通过`} checked={r.accuracy_ok} onChange={e => { setIsDirty(true); setRuns(prev => prev.map((x, i) => (i === idx ? { ...x, accuracy_ok: e.target.checked } : x))); }} /></td>
                          <td><input type="text" disabled={busy} aria-label={`第 ${idx + 1} 轮日志引用`} value={r.evidence_ref} onChange={e => { setIsDirty(true); setRuns(prev => prev.map((x, i) => (i === idx ? { ...x, evidence_ref: e.target.value } : x))); }} placeholder={`repro/round${idx + 1}.json`} style={{ height: 30, fontSize: '.78rem' }} /></td>
                          <td>{runs.length > 1 && <button type="button" className="dag-mini-btn" disabled={busy} onClick={() => { setIsDirty(true); setRuns(prev => prev.filter((_, i) => i !== idx)); }} title="移除此轮">×</button>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {liveComputed.stable_verdict === 'regressed' && (
                  <>
                    {deviationStaleAfterEdit && (
                      <div className="tuning-pill danger" style={{ borderRadius: 8, padding: '6px 10px', whiteSpace: 'normal' }} data-testid="closeout-deviation-stale-banner">
                        复测数值或交付包已变更，此前偏差确认已自动清除；请重新核对当前最差轮指标并更新收尾结论后再勾选确认。
                      </div>
                    )}
                    <label className="checkline" style={{ margin: 0, fontSize: '.79rem', color: '#9d2d41' }}>
                      <input
                        type="checkbox"
                        name="accept_deviation"
                        disabled={busy}
                        checked={isDeviationConfirmed}
                        onChange={e => {
                          setIsDirty(true);
                          setDeviationConfirmedKey(e.target.checked ? liveStabCanonKey : null);
                        }}
                      />
                      <span>
                        复测存在低于原目标的轮次（最差 TTFT {fmtNum(liveComputed.worst_ttft_ms, 'ms')} / TPOT {fmtNum(liveComputed.worst_tpot_ms, 'ms')} / TPS {fmtNum(liveComputed.worst_throughput_tps)}），已核查偏差原因并如实说明
                      </span>
                    </label>
                  </>
                )}

                <Field label="收尾稳定性结论（支持 Markdown）">
                  <textarea
                    name="stability_conclusion"
                    rows={2}
                    disabled={busy}
                    value={conclusion}
                    onChange={e => { setIsDirty(true); setConclusion(e.target.value); }}
                    placeholder="例如：独立拉起交付镜像连续复测 2 轮，TTFT/TPOT/吞吐均稳定复现，轮间波动 <2%，精度 100% 一致"
                  />
                </Field>
                <div className="row-actions" style={{ justifyContent: 'flex-end' }}>
                  <button type="button" className="button small" disabled={busy} data-testid="closeout-save-btn" onClick={() => void runAction('update_closeout', '已保存交付收尾进度')}>保存补录草稿</button>
                  <button type="button" className="button small" disabled={busy} data-testid="closeout-complete-btn" onClick={() => void runAction('complete_closeout', '已保存收尾结果并触发监管复核')}>提交补录并触发监管复核</button>
                  <button type="button" className="button small primary" disabled={busy} data-testid="closeout-complete-submit-btn" onClick={() => void runAction('complete_closeout', '已保存收尾结果', { auto_submit_delivery: true })}>补录完成并送审</button>
                </div>
              </div>
            </div>
          </details>
        </div>

        <div className="am-modal-foot">
          <button type="button" className="button" onClick={onClose} disabled={busy}>关闭</button>
          <div className="row-actions">
            {wf.status === 'running' && goalOrWaived && !closeoutDone && (
              <button
                type="button"
                className="button primary"
                disabled={busy}
                data-testid="closeout-foot-dispatch-btn"
                onClick={() => void runAction(
                  'start_closeout',
                  `已派发 ${ownerKey} (${selectedOwnerHarness.toUpperCase()}) 自动执行交付收尾，完成后自动触发独立监管对抗验收`,
                  { dispatch_agent: true, retry: true, request_id: `ui_${Date.now().toString(36)}` },
                )}
              >
                🚀 启动 A2A 自动收尾
              </button>
            )}
            {wf.status === 'running' && closeoutDone && activeOverseers.length > 0 && !ovCleared && (
              <button
                type="button"
                className="button primary"
                disabled={busy}
                onClick={() => void triggerAllOverseersCloseoutAudit()}
              >
                🛡️ 唤起独立监管对抗验收
              </button>
            )}
            {canHumanSubmitReview && (
              <button
                type="button"
                className="button primary"
                disabled={busy}
                data-testid="closeout-human-accept-submit-btn"
                onClick={() => void onControl(
                  { action: 'submit_delivery', summary: conclusion.trim() || '人工审阅通过：成果数据、复现包与独立监管对抗核验均满足要求，提交最终验收闭环' },
                  '已审阅通过并提交最终验收',
                )}
              >
                ✅ 审阅通过 · 提交最终验收
              </button>
            )}
            {wf.status === 'running' && wf.forced_closeout_lock?.locked === true && (
              <button
                type="button"
                className={`button ${canHumanSubmitReview ? '' : 'primary'}`}
                style={!canHumanSubmitReview ? { background: '#b91c1c', borderColor: '#b91c1c', color: '#fff' } : { borderColor: '#dc2626', color: '#b91c1c' }}
                disabled={busy}
                data-testid="closeout-forced-complete-now-btn"
                title="以当前锁定候选直接完成结项（0 额外 Token；若收尾已回填则完整保留复现包与监管记录归档）"
                onClick={() => void onControl(
                  {
                    action: 'force_closeout',
                    mode: 'complete_now',
                    candidate_experiment_id: String(wf.forced_closeout_lock?.candidate_experiment_id || candidate?.experiment_id || '') || undefined,
                    reason: String(wf.forced_closeout_lock?.reason || conclusion.trim() || '人工强制封版直接结项'),
                  },
                  '已强制封版并直接结项（0 额外 Token，保留完整收尾归档）',
                )}
              >
                🛑 直接封版结项（0 Token）
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
