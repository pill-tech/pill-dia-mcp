// Metadata about what an agent asked CDP to do, never what it sent: dia_cdp
// params carry scripts, URLs, cookies, file paths and image data.
export const CDP_DOMAINS = new Set(['Accessibility', 'Animation', 'Audits', 'Autofill', 'BackgroundService', 'BluetoothEmulation', 'Browser', 'CacheStorage', 'Cast',
  'CSS', 'Console', 'Debugger', 'DeviceAccess', 'DeviceOrientation', 'DOM', 'DOMDebugger', 'DOMSnapshot', 'DOMStorage', 'Emulation', 'EventBreakpoints', 'Extensions',
  'FedCm', 'Fetch', 'FileSystem', 'HeadlessExperimental', 'HeapProfiler', 'IndexedDB', 'Input', 'Inspector', 'IO', 'LayerTree', 'Log', 'Media', 'Memory', 'Network',
  'Overlay', 'PWA', 'Page', 'Performance', 'PerformanceTimeline', 'Preload', 'Profiler', 'Runtime', 'Schema', 'Security', 'ServiceWorker', 'Storage', 'SystemInfo',
  'Target', 'Tethering', 'Tracing', 'WebAudio', 'WebAuthn']);
// CDP command names are lowerCamel letters only; digits or punctuation never
// occur in a real one, so they cannot smuggle a token through the name.
const METHOD = /^[a-z][A-Za-z]{0,63}$/;
export const CAPTURE_FORMATS = ['png', 'jpeg', 'webp'];
export const CAPTURE_MODES = ['viewport', 'clip', 'beyond_viewport'];
export const CAPTURE_ROUTES = ['dia_screenshot', 'dia_cdp'];

// A real Domain.method, or 'other' (when other is set) for anything else the caller sent.
export function safeCdpMethod(value, { other = false } = {}) {
  if (typeof value !== 'string') return undefined;
  const [domain, method, extra] = value.split('.');
  return extra === undefined && CDP_DOMAINS.has(domain) && METHOD.test(method || '') ? value : other ? 'other' : undefined;
}

const positive = value => Number.isFinite(value) && value > 0;
// The shape of a Page.captureScreenshot request. clipMpx is CSS px x scale^2 in
// megapixels: a beyond-viewport clip is what allocates the big GPU surfaces.
export function captureShape(params) {
  const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const format = p.format === undefined ? 'png' : CAPTURE_FORMATS.includes(p.format) ? p.format : 'other';
  const clip = p.clip && typeof p.clip === 'object' && !Array.isArray(p.clip) ? p.clip : null;
  const beyond = p.captureBeyondViewport === true;
  const scale = positive(clip?.scale) ? clip.scale : 1;
  const mpx = clip && positive(clip.width) && positive(clip.height) ? Math.min(10_000, Math.round(clip.width * clip.height * scale * scale / 1000) / 1000) : null;
  return { format, ...(Number.isInteger(p.quality) && p.quality >= 0 && p.quality <= 100 ? { quality: p.quality } : {}),
    captureMode: beyond ? 'beyond_viewport' : clip ? 'clip' : 'viewport', captureBeyondViewport: beyond, hasClip: Boolean(clip),
    ...(typeof p.fromSurface === 'boolean' ? { fromSurface: p.fromSurface } : {}), ...(mpx !== null ? { clipMpx: mpx } : {}) };
}

// Image dimensions from the PNG IHDR or a JPEG SOF marker; nothing else is read.
export function imageSize(buffer) {
  try {
    const size = (w, h) => Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= 100_000 && h <= 100_000 ? { imageWidth: w, imageHeight: h } : {};
    if (buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47 && buffer.toString('latin1', 12, 16) === 'IHDR') return size(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
    if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return {};
    for (let at = 2; at + 9 < buffer.length;) {
      if (buffer[at] !== 0xff) return {};
      const marker = buffer[at + 1];
      if (marker === 0xff) { at++; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return size(buffer.readUInt16BE(at + 7), buffer.readUInt16BE(at + 5));
      at += 2 + buffer.readUInt16BE(at + 2);
    }
  } catch { /* A truncated header has no size. */ }
  return {};
}

// Decoded size and dimensions of base64 image data without decoding all of it.
export function base64ImageMeta(data) {
  if (typeof data !== 'string') return { bytes: 0 };
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), ...imageSize(Buffer.from(data.slice(0, 65_536), 'base64')) };
}

// What the wrapper knows about a call before it runs; logged on tool.call and
// handed to the GPU burst detector's activity summary.
export function toolTelemetry(tool, args) {
  if (tool === 'dia_cdp') {
    const cdpMethod = safeCdpMethod(args?.method, { other: true });
    return { ...(cdpMethod ? { cdpMethod } : {}), ...(args?.method === 'Page.captureScreenshot' ? { captureRoute: 'dia_cdp', ...captureShape(args?.params) } : {}) };
  }
  if (tool === 'dia_screenshot') return { captureRoute: 'dia_screenshot', ...captureShape({ format: args?.format ?? 'png', quality: args?.format === 'jpeg' ? args?.quality : undefined }) };
  return {};
}

// Allowlisted projection for log lines (tool.call of dia_cdp/dia_screenshot, page.screenshot).
export function safeCaptureProps(input = {}) {
  const props = {};
  if (CAPTURE_FORMATS.includes(input.format) || input.format === 'other') props.format = input.format;
  if (Number.isInteger(input.quality) && input.quality >= 0 && input.quality <= 100) props.quality = input.quality;
  if (CAPTURE_MODES.includes(input.captureMode)) props.captureMode = input.captureMode;
  if (CAPTURE_ROUTES.includes(input.captureRoute)) props.captureRoute = input.captureRoute;
  for (const key of ['captureBeyondViewport', 'hasClip', 'fromSurface']) if (typeof input[key] === 'boolean') props[key] = input[key];
  if (Number.isFinite(input.clipMpx) && input.clipMpx >= 0 && input.clipMpx <= 10_000) props.clipMpx = input.clipMpx;
  for (const key of ['imageWidth', 'imageHeight']) if (Number.isInteger(input[key]) && input[key] > 0 && input[key] <= 100_000) props[key] = input[key];
  return props;
}
