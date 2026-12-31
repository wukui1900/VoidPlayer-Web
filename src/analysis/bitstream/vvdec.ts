import { readVvcOverlay, type VvcOverlay } from '../../../shared/analysis/bitstream/vvc-overlay.ts';
import { readBoundedResponse } from '../../../shared/analysis/bitstream/products.ts';
import { unpackVvcTrace, type SaoTrace } from '../../../shared/analysis/bitstream/ctu.ts';
import type { ReadonlyAnalysisResult } from '../../../shared/analysis/bitstream/contract.ts';
import type { RandomAccessInput } from '../../../shared/media/io/range-reader.ts';

// Scoped to a single track generation. Retain compact worker output, never
// decoder heaps or expanded CTU objects. Revalidate on each presentation.
type TraceData = { words: Int32Array; prefixHash: number; native?: boolean; preview?: boolean; au?: number; version?: string };
export type VvcHistory = Map<string, TraceData>;
// Only successful, idle workers may be reused. In-flight cancellation always
// terminates the worker, including native code that cannot observe AbortSignal.
type WarmWorker = { worker: Worker; timer: ReturnType<typeof setTimeout>; file?: Blob; version: string };
const idle = new WeakMap<VvcHistory, WarmWorker>();
type Input = { source: RandomAccessInput; annex: boolean };
function nativeResponse(input: Input, au: number, start: number, overlay: boolean, signal: AbortSignal) {
  if ('url' in input.source) {
    const url = new URL(input.source.url, location.href);
    if (url.origin === location.origin && /^\/api\/media\/[a-f0-9]{24}(\/content)?$/.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/content$/, '') + '/bitstream-analysis/vvc-trace';
      return fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-voidplayer-action': 'bitstream-analysis' },
        body: JSON.stringify({ au, start, annex: input.annex, overlay }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      });
    }
  }
}

// Overlap the native decode with block analysis when a verified GOP is known.
// Neither the response nor the speculative anchor is trusted until accept().
const previews = new WeakMap<VvcHistory, {
  au: number; start: number; version: string; controller: AbortController; response: Promise<Response | undefined>;
}>();
export function prepareVvcPreview(input: Input, history: VvcHistory, version: string, au: number, start: number, signal: AbortSignal) {
  previews.get(history)?.controller.abort();
  previews.delete(history);
  for (const item of history.values()) {
    if (item.au === au && item.version === version) return;
  }
  const controller = new AbortController();
  const response = nativeResponse(input, au, start, true, AbortSignal.any([signal, controller.signal]));
  if (response) previews.set(history, { au, start, version, controller, response: response.catch(() => undefined) });
}

export function releaseVvcWorker(history?: VvcHistory) {
  if (history) { previews.get(history)?.controller.abort(); previews.delete(history); }
  const current = history && idle.get(history);
  if (!history || !current) return;
  clearTimeout(current.timer);
  idle.delete(history);
  current.worker.terminate();
}

export interface VvcTiming { origin: string; elapsed: string; unpack: string; server?: string }

export async function analyzeVvc(input: { source: RandomAccessInput; annex: boolean },
  frame: ReadonlyAnalysisResult, signal: AbortSignal, history?: VvcHistory,
  report?: (stats: VvcTiming) => void, overlay = false): Promise<SaoTrace | VvcOverlay> {
  signal.throwIfAborted();
  const base = JSON.stringify([frame.buildId, frame.picture, frame.sourcePtsUs]);
  const key = overlay && 'url' in input.source && !history?.has(base) ? base + '/overlay' : base;
  const begin = performance.now();
  function accept(data: TraceData, origin = 'wasm', server?: string) {
    signal.throwIfAborted();
    const decoded = performance.now();
    const trace = data.preview ? readVvcOverlay(data.words, frame)
      : unpackVvcTrace(data.words, data.prefixHash, frame);
    if (data.native && trace.schema !== 'vvc-overlay') trace.source = 'VVdeC 3.0 native';
    const detail = { au: frame.picture.au, origin, bytes: data.words.byteLength };
    const end = performance.now();
    for (const name of ['VoidPlayer.VVdeC.fetch-decode', 'VoidPlayer.VVdeC.unpack']) performance.clearMeasures(name);
    performance.measure('VoidPlayer.VVdeC.fetch-decode', { start: begin, end: decoded, detail });
    performance.measure('VoidPlayer.VVdeC.unpack', { start: decoded, end, detail });
    report?.({ origin, elapsed: (decoded - begin).toFixed(1), unpack: (end - decoded).toFixed(1), server });
    const budget = 8 * 1024 * 1024;
    if (history && data.words.byteLength <= budget) {
      let bytes = data.words.byteLength;
      for (const item of history.values()) bytes += item.words.byteLength;
      for (const [old, item] of history) {
        if (bytes <= budget && history.size < 8) break;
        bytes -= item.words.byteLength;
        history.delete(old);
      }
      history.set(trace.schema === 'vvc-overlay' ? key : base, {
        ...data, au: frame.picture.au, version: frame.picture.sourceVersion,
      });
    }
    return trace;
  }
  const hit = history?.get(key);
  if (hit) {
    history!.delete(key);
    return accept(hit, 'browser-cache');
  }
  const early = history && previews.get(history);
  if (history) previews.delete(history);
  const match = early && overlay && early.au === frame.picture.au && early.start === frame.metrics.startAu &&
    early.version === frame.picture.sourceVersion;
  if (early && !match) early.controller.abort();
  if (match && early) signal.addEventListener('abort', () => early.controller.abort(), { once: true });
  const response = (match && early ? await early.response : undefined) ??
    await nativeResponse(input, frame.picture.au, frame.metrics.startAu, overlay, signal);
  signal.throwIfAborted();
  if (response) {
    if (response.ok) {
      const bytes = await readBoundedResponse(response, 32 * 1024 * 1024, response.headers.get('x-voidplayer-raw-length'));
      const ms = response.headers.get('server-timing')?.match(/vvdec;dur=([0-9.]+)/)?.[1];
      if (bytes.length < 24 || bytes.length % 4) throw Error('Invalid VVdeC response');
      const isOverlay = new DataView(bytes.buffer).getInt32(4, true) === -200;
      if (isOverlay && !overlay) throw Error('Incomplete VVdeC response');
      return accept({ words: new Int32Array(bytes.buffer, isOverlay ? 0 : 4), prefixHash: new DataView(bytes.buffer).getUint32(0, true),
        native: true, preview: isOverlay }, response.headers.get('x-voidplayer-vvc') ?? 'server', ms);
    }
    if (![404, 405, 422, 503].includes(response.status)) throw Error('VVdeC request rejected');
    await response.body?.cancel();
    signal.throwIfAborted();
  }
  const file = 'file' in input.source ? input.source.file : undefined;
  const version = frame.picture.sourceVersion;
  let warm = history && idle.get(history);
  if (warm && (warm.file !== file || warm.version !== version)) {
    releaseVvcWorker(history);
    warm = undefined;
  }
  if (warm && history) {
    clearTimeout(warm.timer);
    idle.delete(history);
  }
  let successful = false;
  const worker = warm?.worker ?? new Worker(new URL('./vvdec-worker.ts', import.meta.url), { type: 'module' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  try {
    return await new Promise<SaoTrace | VvcOverlay>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('VVdeC timeout')), 60000);
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = worker.onmessageerror = () => reject(Error('VVdeC worker'));
      worker.onmessage = ({ data }) => {
        try {
          if (data.error) throw Error(data.error);
          signal.throwIfAborted();
          const trace = accept(data);
          successful = true;
          resolve(trace);
        } catch (error) { reject(error); }
      };
      worker.postMessage({ ...input, au: frame.picture.au, start: frame.metrics.startAu,
        version: frame.picture.sourceVersion, url: new URL('/vvdec/decoder.js', location.href).href });
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    if (successful && history && !signal.aborted) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      releaseVvcWorker(history);
      idle.set(history, { worker, file, version, timer: setTimeout(() => releaseVvcWorker(history), 8000) });
    } else worker.terminate();
  }
}
