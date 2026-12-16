export const FREEZE_REASONS = new Set(['frontmost', 'failed_before', 'busy', 'no_record', 'already_frozen', 'closing',
  'owner_changed', 'old_bridge', 'orphan_not_keepopen', 'idle_unknown', 'not_idle', 'window_state',
  'identity_changed', 'update_failed', 'froze', 'failed', 'no_proven_target']);

export const FREEZE_VERIFY_REASONS = new Set(['baseline_missing', 'target_ownership_unavailable', 'frame_pid_mapping_missing',
  'shared_renderer', 'renderer_identity_unavailable', 'interval_unavailable', 'targets_changed', 'process_snapshot_unavailable']);

export function freezeTickSummary(outcomes, registry, notAgent, idleFreezeMs) {
  const current = new Map(registry.filter(entry => !entry.pending).map(entry => [entry.windowId, entry]));
  const props = { agentWindows: outcomes.length, notAgent, frozenStock: registry.filter(entry => !entry.pending && entry.frozen).length,
    froze: 0, failed: 0, staleCleared: 0, reasons: {}, windows: [], windowsTruncated: Math.max(0, outcomes.length - 30), idleFreezeMs,
    idleNotFrozen: 0, idleNotFrozenReasons: {} };
  for (const outcome of outcomes) {
    const { reason, idleMs, staleCleared, ...row } = outcome;
    if (staleCleared) props.staleCleared++;
    const frozen = Boolean(current.get(row.windowId)?.frozen);
    props.reasons[reason] = (props.reasons[reason] || 0) + 1;
    if (reason === 'froze' || reason === 'failed') props[reason]++;
    if (idleMs !== null && idleMs >= idleFreezeMs && !frozen) {
      props.idleNotFrozen++;
      props.idleNotFrozenReasons[reason] = (props.idleNotFrozenReasons[reason] || 0) + 1;
    }
    if (props.windows.length < 30) props.windows.push({ ...row, idleSec: idleMs === null ? null : Math.round(idleMs / 1000), frozen, reason, ...(staleCleared ? { staleCleared: true } : {}) });
  }
  return props;
}
