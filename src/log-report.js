import { resolve } from 'node:path';
import { isMainModule } from "./main-module.js";
import { fileURLToPath } from 'node:url';
import { readRegistry, pidAlive, windowAge } from './windows.js';
import { summarizeDay, readDailyTrend, validateDay, validateOrigin } from './log-rollup.js';
import { entryAlive } from './session-owner.js';
import { OWNER_CLASSES, BRIDGE_AGE_BANDS } from './resource-sample.js';

const usage = 'Usage: node src/log-report.js [--day YYYY-MM-DD] [--days N] [--origin live|dev|all] [--tool X] [--profile Y] [--slow N] [--json]';
export function reportOptions(args, now = new Date()) {
  const options = { day: now.toISOString().slice(0, 10), days: 1, origin: 'live', slow: 10, json: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error(usage);
    seen.add(flag);
    if (flag === '--json') { options.json = true; continue; }
    if (!['--day', '--days', '--origin', '--tool', '--profile', '--slow'].includes(flag)) throw new Error(usage);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(usage);
    options[flag.slice(2)] = value;
  }
  validateDay(options.day);
  validateOrigin(options.origin);
  if (!/^\d+$/.test(String(options.slow)) || Number(options.slow) > 1000) throw new Error(usage);
  options.slow = Number(options.slow);
  if (!/^\d+$/.test(String(options.days)) || Number(options.days) < 1 || Number(options.days) > 366) throw new Error(usage);
  options.days = Number(options.days);
  return options;
}
const rate = value => value === null ? '-' : `${(100 * value).toFixed(1)}%`;
const ms = value => value === null ? '-' : value.toFixed(1);
const mib = value => Number.isFinite(value) ? (value / 1024).toFixed(1) : '-';
const clock = value => value ? `${value.slice(11, 19)}Z` : '-';
const hoursText = seconds => Number.isFinite(seconds) ? `${(seconds / 3600).toFixed(1)} h` : '-';
function daemonLines(daemon) {
  if (!daemon) return [];
  if (!daemon.daemons.length) return ['', 'Shared daemon: none seen'];
  const spread = value => `${value.p50 ?? '-'}/${value.p95 ?? '-'}/${value.max ?? '-'}`;
  return ['', `Shared daemon: ${daemon.daemons.length} pid(s), restarts ${daemon.restarts}; live sessions p50/p95/max ${spread(daemon.liveSessions)} (${daemon.liveSessions.count} samples); daemon RSS p50/max ${mib(daemon.rssKiB.p50)}/${mib(daemon.rssKiB.max)} MiB (${daemon.rssKiB.count} samples)`,
    'origin  pid  build  started  start  seen  uptime at last  exit  samples  sessions p50/p95/max (unknown)  RSS p50/max MiB',
    ...daemon.daemons.map(row => `${row.origin}  ${row.pid}  ${row.build}  ${row.startedAt ? `${row.startedAt.slice(0, 10)} ${clock(row.startedAt)}` : '-'}${row.startSource === 'sample_uptime' ? ' (from uptime)' : ''}  ${row.start}  ${clock(row.firstAt)}–${clock(row.lastAt)}  ${hoursText(row.uptimeSecAtLast)}  ${row.exit ? `${row.exit.reason} ${clock(row.exit.at)}` : 'none logged'}  ${row.samples}  ${spread(row.liveSessions)} (${row.liveSessions.unknown})  ${mib(row.rssKiB.p50)}/${mib(row.rssKiB.max)}`),
    'Daemon by hour: hour  samples  sessions p50/max  RSS p50/max MiB',
    ...Object.entries(daemon.hours).map(([hour, row]) => `${hour}  ${row.samples}  ${row.liveSessions.p50 ?? '-'}/${row.liveSessions.max ?? '-'}  ${mib(row.rssKiB.p50)}/${mib(row.rssKiB.max)}`)];
}
function statsRows(groups) {
  return Object.entries(groups).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) =>
    `${key}  ${value.count}  ${rate(value.okRate)}  ${ms(value.durationMs.p50)}  ${ms(value.durationMs.p95)}  ${ms(value.durationMs.max)}`);
}
export function keepOpenOrphanReport(registry, now = Date.now(), alive = pidAlive) {
  const orphans = registry.filter(entry => !entry.pending && entry.keepOpen && !entryAlive(entry, { alive }));
  return { count: orphans.length, oldestAgeMs: Math.max(0, ...orphans.map(entry => windowAge(entry, now) || 0)),
    labels: orphans.map(entry => String(entry.label || '').replace(/[\r\n\t]/g, ' ').slice(0, 80)).filter(Boolean) };
}
const age = ms => ms >= 86_400_000 ? `${Math.floor(ms / 86_400_000)}d` : ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)}h` : `${Math.floor(ms / 60_000)}m`;
// guardMs is the frontmost read alone; focusGuardAfter holds what is left of the 250 ms
// settle, which starts at the native tab creation.
function focusGuardLines(guard) {
  if (!guard) return ['Focus guard reads: not in this rollup'];
  return ['Focus guard reads (read only; focusGuardAfter holds only what is left of the after settle): read  samples  p50 ms  p95 ms  max ms  lsappinfo  jxa  failed',
    ...Object.entries(guard.reads).map(([read, row]) => `${read}  ${row.count || '-'}  ${ms(row.p50)}  ${ms(row.p95)}  ${ms(row.max)}  ${row.sources.lsappinfo}  ${row.sources.jxa}  ${row.sources.failed}`),
    `Focus guard after-read: ran ${guard.afterRead.ran}; skipped dia_frontmost ${guard.afterRead.dia_frontmost}, before_unavailable ${guard.afterRead.before_unavailable}, create_failed ${guard.afterRead.create_failed}; legacy (no guard fields) ${guard.legacy}`];
}
function phaseLines(groups, definitions = [['dia_window_create', 'Window create phases'], ['dia_window_close', 'Window close phases']]) {
  return definitions.flatMap(([tool, title]) => {
    const group = groups?.[tool];
    const evaluate = tool === 'dia_evaluate';
    return ['', title, 'Outcome  phase  samples  p50 ms  p95 ms  max ms',
      ...Object.entries(group?.outcomes || {}).flatMap(([outcome, row]) => [
        `${outcome}: ${row.count} calls; legacy: no phases ${row.legacy}`,
        ...Object.entries(row.phases).filter(([, stats]) => !evaluate || stats.count).map(([phase, stats]) =>
          `${outcome}  ${phase}  ${stats.count || '-'}  ${ms(stats.p50)}  ${ms(stats.p95)}  ${ms(stats.max)}`)
      ]),
      ...(tool === 'dia_window_create' ? focusGuardLines(group?.focusGuard) : []),
      `Top 5 slowest: ms  outcome  callId  phase ms  ${evaluate ? 'result bytes  await promise' : 'unattributed ms  polls'}  in-flight at start  screen locked at start`,
      ...(group?.slowest || []).map(row => `${ms(row.durationMs)}  ${row.outcome}  ${row.callId || '-'}  ${row.phaseMs ? Object.entries(row.phaseMs).map(([phase, value]) => `${phase}:${ms(value)}`).join(', ') : 'legacy: no phases'}  ${evaluate ? `${row.resultBytes ?? '-'}  ${row.awaitPromise ?? 'unknown'}` : `${ms(row.unattributed)}  ${row.attempts ?? '-'}`}  ${row.inFlightMachine ?? 'unknown'}  ${row.screenLocked ?? 'unknown'}`)
    ];
  });
}
// dia_tab_create (#81). versionFetch counts /json/version attempts (they repeat inside
// wake discovery, so they are not a phase); cancel causes are once per call.
function tabCreateLines(group) {
  if (!group) return ['', 'Tab create phases: not in this rollup'];
  const fetch = group.versionFetch, causes = Object.entries(group.cdpCancelledCauses || {});
  const fetchText = row => row.versionFetch ? `${row.versionFetch.attempts}/${row.versionFetch.cancelled}/${ms(row.versionFetch.maxMs)}` : '-';
  const cancelText = row => row.cdpCancelled ? Object.entries(row.cdpCancelled.causes).map(([cause, n]) => `${cause}:${n}`).join(',') || '-' : '-';
  return ['', 'Tab create phases', 'Outcome  phase  samples  p50 ms  p95 ms  max ms',
    ...Object.entries(group.outcomes || {}).flatMap(([outcome, row]) => [
      `${outcome}: ${row.count} calls; legacy: no phases ${row.legacy}`,
      // Each call path runs only some phases (all are logged, 0 when skipped); list the ones that ran.
      ...Object.entries(row.phases).filter(([phase, stats]) => stats.count && (stats.max > 0 || phase === 'unattributed')).map(([phase, stats]) => `${outcome}  ${phase}  ${stats.count}  ${ms(stats.p50)}  ${ms(stats.p95)}  ${ms(stats.max)}`)
    ]),
    `Version fetches (/json/version; repeat inside wake discovery): calls ${fetch?.calls || 0}; attempts per call p50/max ${fetch?.attemptsPerCall?.p50 ?? '-'}/${fetch?.attemptsPerCall?.max ?? '-'}; slowest attempt max ${ms(fetch?.maxAttemptMs?.max ?? null)} ms; cancelled ${fetch?.cancelled || 0}; failed ${fetch?.failed || 0}`,
    `CDP cancellations by cause (once per call): ${causes.map(([cause, n]) => `${cause} ${n}`).join(', ') || '-'}`,
    'Top 5 slowest: ms  outcome  callId  phase ms  unattributed ms  version fetch attempts/cancelled/max ms  cancel causes  tab age  in-flight at start  screen locked at start',
    ...(group.slowest || []).map(row => `${ms(row.durationMs)}  ${row.outcome}  ${row.callId || '-'}  ${row.phaseMs ? Object.entries(row.phaseMs).filter(([, value]) => value > 0).map(([phase, value]) => `${phase}:${ms(value)}`).join(', ') : 'legacy: no phases'}  ${ms(row.unattributed ?? null)}  ${fetchText(row)}  ${cancelText(row)}  ${row.tabAgeBucket ?? 'unknown'}  ${row.inFlightMachine ?? 'unknown'}  ${row.screenLocked ?? 'unknown'}`)];
}
// acquire_lock failures (#81): legacy lines are classified by a same-writer
// bridge.exit during the sweep; anything unexplained stays other with a sample.
function sweepLockLines(rows) {
  if (!rows) return ['', 'Sweep lock failures (acquire_lock): not in this rollup'];
  return ['', 'Sweep lock failures (acquire_lock): class  source  causeCode  stage  count  holder alive/dead/unknown  lock age p50/max ms  sample pid@ts',
    ...rows.map(row => `${row.class}  ${row.source}  ${row.causeCode ?? '-'}  ${row.stage ?? '-'}  ${row.count}  ${row.holderAlive.true}/${row.holderAlive.false}/${row.holderAlive.unknown}  ${ms(row.lockAgeMs.p50)}/${ms(row.lockAgeMs.max)}  ${row.sample.pid || '-'}@${row.sample.ts || '-'}`)];
}
const gib = value => Number.isFinite(value) ? (value / 1048576).toFixed(2) : '-';
const pair = stats => `${gib(stats?.p50)}/${gib(stats?.max)}`;
// Days before #89 carry no Dia tree fields; say so once instead of printing dashes.
function diaMemoryLines(resources) {
  const procs = resources.diaProcCount;
  if (!procs?.count) return ['Dia processes and memory: not logged (samples predate Dia tree fields)'];
  const rss = resources.diaRssKiB || {}, footprint = resources.diaFootprintKiB || {};
  const errors = Object.entries(resources.diaFootprintErrors || {}).map(([error, count]) => `${error} ${count}`).join(', ');
  return [`Dia processes p50/max ${procs.p50}/${procs.max} (renderers p50/max ${resources.diaRendererCount?.p50 ?? '-'}/${resources.diaRendererCount?.max ?? '-'}; ${procs.count} samples)`,
    `Dia footprint GiB p50/max: total ${pair(footprint.total)}, main ${pair(footprint.main)}, GPU ${pair(footprint.gpu)}, renderers ${pair(footprint.renderers)}, largest renderer max ${gib(footprint.maxRenderer?.max)} (${footprint.total?.count || 0} samples${errors ? `; unavailable ${errors}` : ''}; what Mac Guard reports)`,
    `Dia RSS GiB p50/max: total ${pair(rss.total)}, main ${pair(rss.main)}, GPU ${pair(rss.gpu)}, renderers ${pair(rss.renderers)}, largest renderer max ${gib(rss.maxRenderer?.max)} (ps RSS; leaves out compressed memory)`];
}
function rendererOwnerLine(buckets) {
  if (!buckets) return [];
  const part = (name, row) => row?.renderers ? `${name} ${row.footprintKiB !== null ? `${mib(row.footprintKiB)} MiB` : '-'} (${row.renderers})` : null;
  const hidden = Object.entries(buckets.hiddenByProfile || {}).map(([name, row]) => part(name, row)).filter(Boolean).join(', ');
  const parts = ['window', 'shared', 'hidden_window', 'extension', 'worker_only', 'no_window_target', 'no_frame_evidence']
    .map(name => name === 'hidden_window' && hidden && buckets[name]?.renderers ? `${part(name, buckets[name])} [${hidden}]` : part(name, buckets[name])).filter(Boolean);
  return [`Renderer memory by owner at ${String(buckets.ts || '').slice(11, 16) || '-'}Z: ${parts.join(', ') || '-'} (footprint, renderer count; latest long-lived pass)`];
}
function longLivedMemoryLines(longLived) {
  if (!longLived?.passes) return [];
  const owners = rendererOwnerLine(longLived.rendererBuckets);
  if (!longLived.topMemory?.length) return [`Long-lived window memory: none measured (${longLived.passes} hourly passes; needs a renderer mapped to one window)`, ...owners];
  const size = row => row.footprintKiB !== null ? `${mib(row.footprintKiB)} MiB footprint` : `${mib(row.rssKiB)} MiB RSS`;
  return [`Long-lived window memory: max per pass footprint ${mib(longLived.footprintKiBMax)} MiB, RSS ${mib(longLived.rssKiBMax)} MiB over ${longLived.memoryWindows} windows max; top: ${longLived.topMemory.map(row =>
    `${row.hosts?.[0] || '-'} ${row.owner}${row.keepOpen ? ' keepOpen' : ''} ${size(row)}, ${row.rendererCount ?? '-'} renderers, ${Number.isFinite(row.cpuPct) ? `${row.cpuPct.toFixed(1)}%` : 'cpu unavailable'}`).join('; ')}`, ...owners];
}
// #93: GPU footprint bursts and how agents drive pages through dia_cdp and screenshots.
function gpuBurstLines(bursts) {
  if (!bursts) return ['GPU footprint bursts: not in this rollup'];
  const activity = row => {
    const a = row.activity || {};
    const parts = [['windowCreate', 'window create'], ['tabCreate', 'tab create'], ['navigate', 'navigate'], ['screenshot', 'screenshot'], ['evaluate', 'evaluate'], ['windowClose', 'window close']]
      .filter(([key]) => a[key]).map(([key, label]) => `${label} ${a[key]}`);
    if (a.cdp) parts.push(`dia_cdp ${a.cdp} (capture ${a.cdpCapture || 0}, beyond-viewport ${a.cdpBeyondViewport || 0})`);
    const top = (row.topCdpMethods || []).map(item => `${item.method} ${item.count}`).join(', ');
    return `${parts.join(', ') || 'no tool calls'}${top ? `; top CDP ${top}` : ''}`;
  };
  return [`GPU footprint bursts: ${bursts.count} (${Object.entries(bursts.byTrigger || {}).map(([trigger, count]) => `${trigger} ${count}`).join(', ') || '-'}); peak ${gib(bursts.peakKiB)} GiB; largest jump ${Number.isFinite(bursts.maxDeltaKiB) ? `+${gib(bursts.maxDeltaKiB)}` : '-'} GiB (read-only ps + footprint; last 2 min of this bridge's tool calls)`,
    ...(bursts.latest || []).map(row => `  ${row.ts} ${row.trigger}: GPU ${gib(row.gpuFootprintKiB)} GiB${Number.isFinite(row.baselineKiB) ? ` (from ${gib(row.baselineKiB)}${row.baselineSource === 'previous' && Number.isFinite(row.baselineAgeMs) ? ` read ${(row.baselineAgeMs / 60_000).toFixed(1)} min before` : ''}, ${row.deltaKiB >= 0 ? '+' : ''}${gib(row.deltaKiB)})` : ''} via ${row.checkSource || '-'}${row.suppressedSinceLast ? `; ${row.suppressedSinceLast} suppressed before` : ''}; ${activity(row)}`)];
}
function toolOptionLines(result) {
  const cdp = result.cdpMethods, shots = result.screenshots;
  const lines = [];
  if (cdp) lines.push('', `dia_cdp methods: ${cdp.calls} calls${cdp.unlogged ? ` (${cdp.unlogged} without a method: logged before #93)` : ''}`,
    ...(cdp.methods || []).map(row => `  ${row.method}  ${row.calls}  failed ${row.failed}`));
  if (shots) lines.push('', 'Screenshots: route  mode  format  count  failed  bytes p50/max  image MP p50/max  clip MP max  ms p50 (legacy = logged before #93)',
    ...(shots.length ? shots.map(row => `  ${row.route}  ${row.mode}  ${row.format}  ${row.count}  ${row.failed}  ${row.bytes.p50 ?? '-'}/${row.bytes.max ?? '-'}  ${Number.isFinite(row.megapixels.p50) ? row.megapixels.p50.toFixed(1) : '-'}/${Number.isFinite(row.megapixels.max) ? row.megapixels.max.toFixed(1) : '-'}  ${Number.isFinite(row.clipMpx.max) ? row.clipMpx.max.toFixed(1) : '-'}  ${ms(row.durationMs.p50)}`) : ['  -']));
  return lines;
}
export function formatReport(result) {
  const devCalls = (result.perOrigin?.dev?.calls.count || 0) + (result.perOrigin?.test?.calls.count || 0);
  const devFailures = (result.perOrigin?.dev?.calls.failed || 0) + (result.perOrigin?.test?.calls.failed || 0);
  const inventory = result.inventorySize;
  const scripts = result.scriptConcurrency;
  const concurrency = value => value ? `p50 ${value.p50 ?? '-'}, p95 ${value.p95 ?? '-'}, max ${value.max ?? '-'} (${value.count} samples)` : '-';
  const resources = result.resources;
  const sweeps = resources?.windowSweeps;
  const bridges = resources?.bridges, closes = resources?.sweepCloses;
  const ticks = resources?.freezeTicks;
  const captures = resources?.gpuCaptures;
  const captureText = row => row?.windowId ? `${row.host || '-'} ${row.owner} share ${row.share === null ? '-' : `${(row.share * 100).toFixed(1)}%`} (renderer CPU)`
    : `unavailable (${row?.attributionReason || 'no unique CPU attribution'})`;
  const resourceLines = resources ? ['Resources', `Samples ${resources.samples}; failed ${resources.failedSamples}; GPU pcpu p50 ${ms(resources.gpuPcpu.p50)}, p95 ${ms(resources.gpuPcpu.p95)}, max ${ms(resources.gpuPcpu.max)} (${resources.gpuPcpu.count} GPU samples)`,
    ...(bridges ? [`Bridges: started ${bridges.started}, exited ${bridges.exited} (${Object.entries(bridges.exitReasons).sort(([a], [b]) => a.localeCompare(b)).map(([reason, n]) => `${reason} ${n}`).join(', ') || '-'}); bridge-hours by build ${Object.entries(bridges.hoursByBuild).sort(([a], [b]) => a.localeCompare(b)).map(([build, hours]) => `${build} ${hours.toFixed(3)}`).join(', ') || '-'} (observed starts; missing-exit fallbacks: sample ${bridges.fallbacks.sample}, range end ${bridges.fallbacks.rangeEnd}, legacy stdio (ended by #43 move) ${bridges.fallbacks.legacy ?? 0})`] : []),
    ...(closes ? [`Sweep closes: ${closes.count}, window age p50/max ${ms(closes.windowAgeMs.p50)}/${ms(closes.windowAgeMs.max)} ms (${closes.windowAgeMs.count} measured), owner idle p50/max ${ms(closes.ownerIdleMs.p50)}/${ms(closes.ownerIdleMs.max)} ms (${closes.ownerIdleMs.count} measured); truncated ${closes.truncated}`] : []),
    ...(sweeps ? [`Window sweeps: ${sweeps.failed}/${sweeps.total} failed (${rate(sweeps.total ? sweeps.failed / sweeps.total : null)}); by class ${Object.entries(sweeps.failuresByClass).sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => `${key} ${count} (${rate(count / sweeps.total)})`).join(', ') || '-'}`] : []),
    ...(resources.windowSweepFailures ? ['', 'Window sweep failures (sweep log lines)',
      'failedStep  errorCode  trigger  count  p50 ms  p95 ms  sample callId/pid  closed 0',
      ...resources.windowSweepFailures.map(row => `${row.failedStep}  ${row.errorCode}  ${row.trigger}  ${row.count}  ${ms(row.durationMs.p50)}  ${ms(row.durationMs.p95)}  ${row.sample.callId || '-'}/${row.sample.pid || '-'}  ${row.closedZero}`)] : []),
    ...(resources.windowSweepFailures ? sweepLockLines(result.sweepLockFailures) : []),
    ...(resources.resourceSampleFailures ? ['', 'Resource sample failures (sample log lines; overlap with sweep table, do not sum)',
      'failureCode  failedStep  trigger  count  step ms p50/p95 (samples)  bridges alive p50/p95 (latest observed; direct/unknown; age p95 ms)  aborted sweeps',
      ...resources.resourceSampleFailures.map(row => `${row.failureCode}  ${row.failedStep}  ${row.trigger}  ${row.count}  ${Object.entries(row.stepMs).map(([step, stats]) => `${step}:${ms(stats.p50)}/${ms(stats.p95)} (${stats.count})`).join(', ') || '-'}  ${ms(row.bridgesAlive.p50)}/${ms(row.bridgesAlive.p95)} (${row.bridgesAlive.direct}/${row.bridgesAlive.unavailable}; ${ms(row.bridgesAlive.observationAgeMs.p95)})  ${row.abortedSweeps.count}/${row.count} (${rate(row.abortedSweeps.fraction)})`), ''] : []),
    ...(resources.resourceSampleFailures || []).filter(row => row.bridgeCountAtFailure).map(row => {
      const count = row.bridgeCountAtFailure;
      return `Failure-time registered bridge PIDs (${count.source}; excludes unregistered bridges): ${row.failureCode}/${row.trigger} ${ms(count.p50)}/${ms(count.p95)} p50/p95 (${count.count} measured, ${count.unavailable} unknown; age p95 ${ms(count.observationAgeMs.p95)} ms)`;
    }),
    `Sample step failures: ${Object.entries(resources.failuresByStep || {}).map(([step, count]) => `${step} ${count}`).join(', ') || '-'}; startup skips ${resources.skippedStartups || 0}`,
    `Renderers max ${resources.rendererCountMax}; bridges max ${resources.bridgesMax}; keep-open orphans max ${resources.keepOpenOrphansMax ?? '-'}`,
    ...diaMemoryLines(resources),
    `Bridges idle ${resources.bridgeActivity?.idle ?? '-'} of ${resources.bridgeActivity?.total ?? '-'} (latest; unknown ${resources.bridgeActivity?.unknown ?? '-'}); RSS sum p50/max ${mib(resources.bridgeRssKiB?.p50)}/${mib(resources.bridgeRssKiB?.max)} MiB; per-bridge p50/max ${mib(resources.perBridgeRssKiB?.p50)}/${mib(resources.perBridgeRssKiB?.max)} MiB`,
    `Bridge age <10m/<1h/<6h/≥6h (latest): ${BRIDGE_AGE_BANDS.map(band => resources.bridgeAgeBands?.[band]?.count ?? '-').join('/')}; per-band RSS p50 ${BRIDGE_AGE_BANDS.map(band => mib(resources.bridgeAgeBands?.[band]?.rssP50KiB)).join('/')} MiB; spawned/exited per hour ${[resources.bridgeChurn?.spawnedPerHour, resources.bridgeChurn?.exitedPerHour].map(value => Number.isFinite(value) ? value.toFixed(1) : '-').join('/')}`,
    `Inventory samples ${resources.inventorySamples}; unavailable ${resources.unavailableInventorySamples}`,
    'Owner  windows max  tabs max', ...OWNER_CLASSES.map(owner => `${owner}  ${resources.windowsByOwnerMax[owner] ?? '-'}  ${resources.tabsByOwnerMax[owner] ?? '-'}`),
    `GPU alerts: high ${resources.alerts.high}, recovered ${resources.alerts.recovered}`,
    ...gpuBurstLines(resources.gpuBursts),
    ...(captures ? [`GPU captures: ${captures.count} (auto ${captures.auto} / manual ${captures.manual}); latest: ${captures.count ? captureText(captures.captures[0]) : '-'}`,
      'GPU capture failed steps (terminal failures; legacy unknown): step  errorClass  count',
      ...Object.entries(captures.failedSteps || {}).sort(([a], [b]) => a.localeCompare(b)).flatMap(([step, classes]) => Object.entries(classes).sort(([a], [b]) => a.localeCompare(b)).map(([errorClass, count]) => `  ${step}  ${errorClass}  ${count}`)),
      `GPU auto captures unavailable by reason: ${Object.entries(captures.unavailableAuto || {}).sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => `${reason} ${count}`).join(', ') || '-'}`,
      ...(Object.keys(captures.unavailableByReason || {}).length ? ['GPU auto unavailable rollup: reason  count  p50 ms  p50 trace MB  trace capped (p50 trace ms before cap)  abort sources',
        ...Object.entries(captures.unavailableByReason).map(([reason, row]) => `  ${reason}  ${row.count}  ${ms(row.durationMsP50)}  ${Number.isFinite(row.traceBytesP50) ? (row.traceBytesP50 / 1048576).toFixed(1) : '-'}  ${row.capped}${row.capped ? ` (${ms(row.capAtMsP50 ?? null)})` : ''}  ${Object.entries(row.abortSources || {}).sort(([a], [b]) => a.localeCompare(b)).map(([source, count]) => `${source} ${count}`).join(', ') || '-'}`)] : []),
      ...captures.captures.map(row => `  ${row.ts} ${row.reason}: window ${row.windowId || '-'} ${captureText(row)}${row.failedStep ? `; failed ${row.failedStep}/${row.errorClass}` : ''}${row.abortSource ? `; abort ${row.abortSource} at ${ms(row.abortAtMs)} ms${row.abortStep ? ` in ${row.abortStep} ${ms(row.abortStepMs)} ms` : ''}` : ''}${row.traceCapped ? `; trace capped after ${ms(row.traceCapAtMs ?? null)} ms of trace` : ''}${row.file ? `; ${row.file}` : ''}`)] : []),
    `Freeze/wake: freezes ${resources.freezes ?? 0}; wakes ok/failed ${resources.unfreezes ?? 0}/${resources.unfreezeFailures ?? 0}; stale marks cleared ${resources.freezeWake?.staleCleared ?? 0}; frozen age buckets ok/failed ${Object.entries(resources.freezeWake?.buckets || {}).map(([bucket, row]) => `${bucket} ${row.ok}/${row.failed}`).join(', ') || '-'}; worked step (pages) ${Object.entries(resources.freezeWake?.workedSteps || {}).map(([step, count]) => `${step} ${count}`).join(', ') || '-'}`,
    `Window freezes ${resources.freezes ?? 0}; unfreezes ${resources.unfreezes ?? 0}; freeze failures ${resources.freezeFailures ?? 0}; unfreeze failures ${resources.unfreezeFailures ?? 0}`,
    ...(resources.freezeVerify ? [`Freeze verify: ${resources.freezeVerify.checked} checked, ${resources.freezeVerify.ineffective} ineffective (top hosts: ${resources.freezeVerify.topHosts.map(row => `${row.host} ${row.count}`).join(', ') || '-'}); ${resources.freezeVerify.unavailable} unavailable`] : []),
    ...(ticks ? [`Freeze ticks ${ticks.count}; frozen stock mean/max ${ms(ticks.stockMean)}/${ticks.stockMax ?? '-'}; idle agent windows not frozen ${ticks.idleNotFrozen} (top reasons: ${Object.entries(ticks.reasons).sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 5).map(([reason, count]) => `${reason} ${count}`).join(', ') || '-'}; window-tick observations)${ticks.staleCleared > 0 ? `; stale cleared ${ticks.staleCleared}` : ''}`] : []),
    ...longLivedMemoryLines(resources.longLived),
    ...(resources.longLived ? [`Long-lived agent windows: flagged ${resources.longLived.flagged} (keepOpen ${resources.longLived.keepOpen}), hot ${resources.longLived.hot}; top: ${resources.longLived.windows.map(row => `${row.hosts?.[0] || '-'} ${row.owner} ${Number.isFinite(row.ageMs) ? `${(row.ageMs / 3_600_000).toFixed(1)}h` : '-'} ${Number.isFinite(row.cpuPct) ? `${row.cpuPct.toFixed(1)}%` : 'unavailable'}`).join(', ') || '-'} (${resources.longLived.passes} hourly passes; window observations)`] : []),
    `Dia launch flags seen: ${resources.flagsSeen.join(', ') || '-'}`] : [];
  const inventoryText = key => `${key === 'windowCount' ? 'windows' : 'tabs'} max ${inventory?.[key]?.max ?? '-'}, p95 ${inventory?.[key]?.p95 ?? '-'} (largest callIds: ${inventory?.[key]?.maxCallIds?.join(', ') || '-'})`;
  const lines = [`Dia log ${result.day}${result.partial ? ' (partial)' : ''} [origin ${result.origin || 'all'}]`,
    `Calls ${result.calls.count}; OK ${rate(result.calls.okRate)}; lines ${result.total}; invalid ${result.invalid}; excluded tests ${result.excludedTests}`,
    `OK rates exclude expected download_navigation outcomes; raw OK/failed counts remain in JSON`,
    `dev/test origin: ${devCalls} calls, ${devFailures} failures`,
    ...(result.invalidLines?.length ? ['Invalid lines (whole file; byte ranges [start,end)): class  prefix pid  count  offsets',
      ...result.invalidLines.map(row => `${row.class}  ${row.pid ?? 'unknown'}  ${row.count}  ${row.ranges.map(range => `${range.start}-${range.end}`).join(', ')}`)] : []),
    `keep-open orphans: ${result.keepOpenOrphans?.count || 0}, oldest ${result.keepOpenOrphans?.count ? age(result.keepOpenOrphans.oldestAgeMs) : '-'}${result.keepOpenOrphans?.labels.length ? ', ' + result.keepOpenOrphans.labels.join('; ') : ''}`,
    `Gone windows: ${resources?.goneWindows?.count || 0} (keepOpen ${resources?.goneWindows?.keepOpen || 0}); ${Object.entries(resources?.goneWindows?.byCause || {}).map(([cause, row]) => `${cause} ${row.count} (keepOpen ${row.keepOpen})`).join(', ') || '-'}; labels: ${resources?.goneWindows?.labels.join('; ') || '-'}`,
    `Window closes (observations): ${['native', 'cdp', 'deferred', 'unknown'].map(route => `${route} ${result.windowCloses?.[route] || 0}`).join(', ')}; close-requested sweeps ${result.windowCloses?.closeRequested || 0}`,
    '', 'Tool  calls  OK  p50 ms  p95 ms  max ms', ...statsRows(result.tools),
    '', 'Profile  calls  OK  p50 ms  p95 ms  max ms', ...statsRows(result.profiles),
    ...toolOptionLines(result),
    ...phaseLines(result.windowPhases),
    ...phaseLines({ dia_evaluate: result.evaluatePhases }, [['dia_evaluate', 'dia_evaluate phases']]),
    ...tabCreateLines(result.tabCreatePhases),
    `Tab recreates: ${result.names?.['tab.recreate']?.count || 0}; failed ${result.names?.['tab.recreate']?.failed || 0}`,
    `Inventory reuse: ${Object.entries(result.inventoryReuse?.counts || {}).map(([reason, count]) => `${reason} ${count}`).join('; ') || '-'}`,
    ...Object.entries(result.inventoryReuse?.durationMs || {}).map(([kind, stats]) => `Inventory ${kind}: total duration p50 ${ms(stats.p50)}, p95 ${ms(stats.p95)} ms (${stats.count} calls; all outcomes; fresh includes skip reasons)`),
    '', 'Download navigation (expected class; unobserved starts remain failures): class  lines  distinct callIds  started  not observed  legacy',
    `download_navigation  ${result.downloadNavigation?.lines || 0}  ${result.downloadNavigation?.distinctCallIds || 0}  ${result.downloadNavigation?.started || 0}  ${result.downloadNavigation?.notObserved || 0}  ${result.downloadNavigation?.legacy || 0}`,
    '', 'Dia busy episodes (failure log lines; gaps <=60s; legacy cdp_unreachable is unconfirmed)',
    'Start  end  duration ms  CDP timeouts by step  AppleScript timeouts  legacy cdp_unreachable  max in-flight  bridge pids  tools  screen locked (states)',
    ...(result.busyEpisodes || []).map(row => `${row.start}  ${row.end}  ${row.durationMs}  ${Object.entries(row.cdpTimeoutsByStep).map(([step, n]) => `${step}:${n}`).join(',') || '-'}  ${row.appleScriptTimeouts}  ${row.legacyCdpUnreachable}  ${row.maxInFlightMachine ?? '-'}  ${row.bridgePids.join(',') || '-'}  ${row.tools.join(',') || '-'}  ${row.screenLocked ?? 'unknown'} (${row.screenLockStates.join(',') || 'unknown'})`),
    '', 'Error tags (failures; tool.call wrappers excluded; sample callId)', ...result.errorTags.map(tag => `${tag.tag}  ${tag.count}  ${tag.sampleId || '-'}`),
    '', 'Error class x step (failures; tool.call wrappers excluded): errorClass  step  tag  count  sample callId  tabSeen  tabAgeBucket  causeErrorClass  median lastSuccessAgeMs (samples)  tool',
    ...result.errorDetails.map(row => `${row.errorClass}  ${row.step}  ${row.tag}  ${row.count}  ${row.sampleId || '-'}  ${row.tabSeen ?? 'unknown'}  ${row.tabAgeBucket}  ${row.causeErrorClass || '-'}  ${ms(row.medianLastSuccessAgeMs ?? null)} (${row.lastSuccessAgeSamples || 0})  ${row.sampleTool || '-'}`),
    '', 'Recovered internal errors (the step retried and the call went on; not in the failure tables above): name  source  tool  cdpMethod  causeErrorClass  calls  lines  sample callId',
    ...(result.recoveredErrors || []).map(row => `${row.name}  ${row.source}  ${row.tool || '-'}  ${row.cdpMethod || '-'}  ${row.causeErrorClass || '-'}  ${row.calls}  ${row.lines}  ${row.sampleId || '-'}`),
    `Recovered internal errors total: ${(result.recoveredErrors || []).reduce((sum, row) => sum + row.lines, 0)} lines in ${(result.recoveredErrors || []).reduce((sum, row) => sum + row.calls, 0)} calls`,
    `Failed calls without profile: ${result.failedCallsWithoutProfile} (unresolved ${result.unresolvedProfileFailures}; global ${result.globalProfileFailures})`,
    `AppleScript timeouts: ${result.osascriptTimeouts} correlated calls (unidentified lines counted separately)`,
    `Automation denied: ${result.automationDenied?.count || 0} (by parent process: ${result.automationDenied?.byParent.map(row => `${row.ppid}=${row.count}`).join(', ') || '-'})`,
    '', 'Tool.call wrappers (correlated; not counted): errorClass  step  causeErrorClass  tool  sample callId',
    ...(result.errorWrappers || []).map(row => `${row.errorClass}  ${row.step}  ${row.causeErrorClass}  ${row.tool || '-'}  ${row.sampleId}`),
    `Page evaluate timeouts (failures; tool.call wrappers excluded): ${['evaluate_pending', 'renderer_unresponsive'].map(tag => `${tag} ${result.errorTags.find(row => row.tag === tag)?.count || 0}`).join('; ')}`,
    `Renderer recoveries: ${result.rendererRecoveries || 0} lines (Runtime.terminateExecution, recovered:true)`,
    `Inventory size: ${inventoryText('windowCount')}; ${inventoryText('tabCount')}`,
    `Inventory sharing (reads): inflight ${result.inventoryShares?.inflight || 0}; hot ${result.inventoryShares?.hot || 0}; page ${result.inventoryShares?.page || 0}; fresh ${result.inventoryShares?.fresh || 0}; legacy ${result.inventoryShares?.legacy || 0}`,
    `Inventory recovery: memory ${result.inventoryRecovery.memory}; shared file ${result.inventoryRecovery.shared_file}; no snapshot ${result.inventoryRecovery.no_snapshot}; too old ${result.inventoryRecovery.too_old}`,
    `Inventory bulk fallback reasons (reads): ${Object.entries(result.inventoryFallbacks || {}).map(([reason, count]) => `${reason} ${count}`).join('; ') || '-'}`,
    `Inventory first bulk read (OK reads): p50 ${ms(result.bulkFirstMs?.p50 ?? null)}, max ${ms(result.bulkFirstMs?.max ?? null)} ms (${result.bulkFirstMs?.count || 0} samples)`,
    `AppleScript kill lag (failed osascript.call, ms past dispatch + timeout): ${Object.entries(result.killLagMs || {}).map(([path, row]) => `${path} ${row.calls} calls${row.count ? `, p50 ${row.p50}, p95 ${row.p95}, max ${row.max}` : ''}`).join('; ') || '-'} (legacy_* = lines before kill logging; no lag recorded)`,
    `Inventory read after kill (postKillMs): p50 ${result.postKillMs?.p50 ?? '-'}, max ${result.postKillMs?.max ?? '-'} ms (${result.postKillMs?.count || 0} reads); timed-out reads p50 ${ms(result.timedOutInventoryReads?.p50 ?? null)}, max ${ms(result.timedOutInventoryReads?.max ?? null)} ms, over 15.2 s ${result.timedOutInventoryReads?.over15200 ?? 0} of ${result.timedOutInventoryReads?.count || 0}`,
    'Failed inventory reads: last step  fallbackReason  bulkRetried  bulkRetrySkipped  count',
    ...(result.inventoryFailures || []).map(row => `${row.step}  ${row.fallbackReason ?? '-'}  ${row.bulkRetried ?? 'unknown'}  ${row.bulkRetrySkipped ?? 'unknown'}  ${row.count}`),
    `AppleScript in flight (machine): ${concurrency(scripts?.inFlightMachine)}`,
    'AppleScript timeouts by caller: caller  in-flight machine  unknown samples  1  2-3  4-8  >8  unknown',
    ...Object.entries(scripts?.callers || {}).map(([caller, row]) => `${caller}  ${concurrency(row.inFlightMachine)}  ${row.unknown}  ${['1', '2-3', '4-8', '>8', 'unknown'].map(key => row.timeouts[key]).join('  ')}`),
    ...(result.dailyTrend ? ['', 'Daily inventory trend (UTC): day  windows max  p95  tabs max  p95  bridges max  Dia procs max  Dia footprint max GiB  Dia RSS max GiB',
      ...result.dailyTrend.map(row => `${row.day}  ${row.windowCount.max ?? '-'}  ${row.windowCount.p95 ?? '-'}  ${row.tabCount.max ?? '-'}  ${row.tabCount.p95 ?? '-'}  ${row.bridgesMax ?? '-'}  ${row.diaProcMax ?? '-'}  ${gib(row.diaFootprintMaxKiB)}  ${gib(row.diaRssMaxKiB)}`)] : []),
    '', ...resourceLines,
    '', `HTTP sessions opened ${result.sessions?.opened || 0}; closed ${result.sessions?.closed || 0}; reasons ${JSON.stringify(result.sessions?.closeReasons || {})}`,
    ...Object.entries(result.sessions?.hours || {}).map(([hour, row]) => `${hour}: opened ${row.opened}; closed ${row.closed}`),
    ...daemonLines(result.daemon),
    '', `Bridges ${result.bridgePids}; launcher runs ${result.launcherRuns}; pids ${result.pids}`,
    'Writers: origin  pid  build  calls  OK  p50 ms  p95 ms  max ms',
    ...result.writers.map(writer => `${writer.origin}  ${writer.pid === 'launcher' ? `launcher (${writer.runs} runs)` : writer.pid}  ${writer.build}  ${writer.calls.count}  ${rate(writer.calls.okRate)}  ${ms(writer.calls.durationMs.p50)}  ${ms(writer.calls.durationMs.p95)}  ${ms(writer.calls.durationMs.max)}`),
    '', 'Slow calls: ms  tool  profile  outcome  callId  windowId  origin/pid/build',
    ...result.slowestCalls.map(call => `${ms(call.durationMs)}  ${call.tool}  ${call.profile}  ${call.ok === null ? 'unknown' : call.ok ? 'ok' : call.errorTag || 'failed'}  ${call.callId || '-'}  ${call.windowId || '-'}  ${call.origin}/${call.pid}/${call.build}`)];
  return lines.join('\n') + '\n';
}
export async function logReport(args, dir, now = new Date()) {
  const { day, days, json, ...options } = reportOptions(args, now);
  const result = await summarizeDay(day, dir, { ...options, now });
  if (days > 1) {
    result.dailyTrend = [];
    for (let offset = days - 1; offset >= 0; offset--) {
      const date = new Date(Date.parse(day) - offset * 86400000).toISOString().slice(0, 10);
      result.dailyTrend.push(date === day && result.source ? result.trend : await readDailyTrend(date, dir, { ...options, now }));
    }
  }
  result.keepOpenOrphans = keepOpenOrphanReport(readRegistry(), now.getTime());
  return json ? JSON.stringify(result, null, 2) + '\n' : formatReport(result);
}
if (isMainModule(import.meta.url, "log-report")) {
  try { process.stdout.write(await logReport(process.argv.slice(2))); }
  catch { process.stderr.write(`${usage}\nDia log report failed (check arguments and local log directory)\n`); process.exitCode = 1; }
}
