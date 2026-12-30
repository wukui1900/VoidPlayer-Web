import { unpackVvcTrace, type SaoTrace } from '../../../shared/analysis/bitstream/ctu.ts';
import type { ReadonlyAnalysisResult } from '../../../shared/analysis/bitstream/contract.ts';
import type { RandomAccessInput } from '../../../shared/media/io/range-reader.ts';

// Scoped to a single track generation. Retain compact worker output, never
// decoder heaps or expanded CTU objects. Revalidate on each presentation.
export type VvcHistory = Map<string, { words: Int32Array; prefixHash: number }>;
// Only successful, idle workers may be reused. In-flight cancellation always
// terminates the worker, including native code that cannot observe AbortSignal.
type WarmWorker = { worker: Worker; timer: ReturnType<typeof setTimeout>; file?: Blob; version: string };
const idle = new WeakMap<VvcHistory, WarmWorker>();
export function releaseVvcWorker(history?: VvcHistory) {
  const current = history && idle.get(history);
  if (!history || !current) return;
  clearTimeout(current.timer);
  idle.delete(history);
  current.worker.terminate();
}

export async function analyzeVvc(input: { source: RandomAccessInput; annex: boolean },
  frame: ReadonlyAnalysisResult, signal: AbortSignal, history?: VvcHistory): Promise<SaoTrace> {
  signal.throwIfAborted();
  const key = JSON.stringify([frame.buildId, frame.picture, frame.sourcePtsUs]);
  const hit = history?.get(key);
  if (hit) {
    history!.delete(key);
    history!.set(key, hit);
    return unpackVvcTrace(hit.words, hit.prefixHash, frame);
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
    return await new Promise<SaoTrace>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('VVdeC timeout')), 60000);
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = worker.onmessageerror = () => reject(Error('VVdeC worker'));
      worker.onmessage = ({ data }) => {
        try {
          if (data.error) throw Error(data.error);
          signal.throwIfAborted();
          const trace = unpackVvcTrace(data.words, data.prefixHash, frame);
          const budget = 8 * 1024 * 1024;
          if (history && data.words.byteLength <= budget) {
            let bytes = data.words.byteLength;
            for (const item of history.values()) bytes += item.words.byteLength;
            for (const [old, item] of history) {
              if (bytes <= budget && history.size < 8) break;
              bytes -= item.words.byteLength;
              history.delete(old);
            }
            history.set(key, data);
          }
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
