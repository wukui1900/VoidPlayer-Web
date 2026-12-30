import { unpackVvcTrace, type SaoTrace } from '../../../shared/analysis/bitstream/ctu.ts';
import type { ReadonlyAnalysisResult } from '../../../shared/analysis/bitstream/contract.ts';
import type { RandomAccessInput } from '../../../shared/media/io/range-reader.ts';

// Scoped to a single track generation. Retain compact worker output, never
// decoder heaps or expanded CTU objects. Revalidate on each presentation.
export type VvcHistory = Map<string, { words: Int32Array; prefixHash: number }>;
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
  const worker = new Worker(new URL('./vvdec-worker.ts', import.meta.url), { type: 'module' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<SaoTrace>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('VVdeC timeout')), 60000);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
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
          resolve(trace);
        } catch (error) { reject(error); }
      };
      worker.postMessage({ ...input, au: frame.picture.au, start: frame.metrics.startAu,
        version: frame.picture.sourceVersion, url: new URL('/vvdec/decoder.js', location.href).href });
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}
