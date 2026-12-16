const steps = new Set(['page_session', 'fresh_session', 'activate_nudge', 'terminate_active', 'diagnostics', 'discovery']);
const methods = new Set(['Page.setWebLifecycleState', 'Runtime.evaluate', 'Runtime.terminateExecution', 'Target.activateTarget', 'Target.getTargetInfo', 'Browser.getWindowBounds', 'Browser.setWindowBounds', 'target_list', 'window_membership']);
export function wakeMetadata(input, { opaque, tags, host }) {
  const out = {};
  if (Number.isFinite(input.frozenForMs) && input.frozenForMs >= 0) out.frozenForMs = input.frozenForMs;
  if (['this_session', 'other_agent', 'orphaned_agent'].includes(input.owner)) out.owner = input.owner;
  if (input.staleTargetsGone === true) out.staleTargetsGone = true;
  for (const key of ['ownerAlive', 'keepOpen']) if (typeof input[key] === 'boolean') out[key] = input[key];
  if (Array.isArray(input.loadavg) && input.loadavg.length === 3 && input.loadavg.every(n => Number.isFinite(n) && n >= 0)) out.loadavg = input.loadavg;
  if (Array.isArray(input.pages)) out.pages = input.pages.slice(0, 100).map(page => ({
    targetId: opaque(page.targetId), attribution: 'unavailable',
    inTargetList: typeof page.inTargetList === 'boolean' ? page.inTargetList : null,
    workedStep: steps.has(page.workedStep) ? page.workedStep : null,
    targetInfo: page.targetInfo ? {
      type: ['page', 'iframe', 'other'].includes(page.targetInfo.type) ? page.targetInfo.type : 'other',
      attached: typeof page.targetInfo.attached === 'boolean' ? page.targetInfo.attached : null,
      ...(host(page.targetInfo.host) ? { host: page.targetInfo.host.toLowerCase() } : {})
    } : null,
    steps: (Array.isArray(page.steps) ? page.steps : []).slice(0, 100).filter(row => steps.has(row?.step) && methods.has(row.cdpMethod) && Number.isFinite(row.ms) && row.ms >= 0 && typeof row.ok === 'boolean')
      .map(row => ({ step: row.step, cdpMethod: row.cdpMethod, ms: row.ms, ok: row.ok, tag: tags.has(row.tag) ? row.tag : null }))
  }));
  return out;
}
