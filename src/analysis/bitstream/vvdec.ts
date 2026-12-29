import { unpackVvcTrace, type SaoTrace } from '../../../shared/analysis/bitstream/ctu.ts';
import type { ReadonlyAnalysisResult } from '../../../shared/analysis/bitstream/contract.ts';
import type { RandomAccessInput } from '../../../shared/media/io/range-reader.ts';

export async function analyzeVvc(input: { source: RandomAccessInput; annex: boolean },
  frame: ReadonlyAnalysisResult, signal: AbortSignal): Promise<SaoTrace> {
  signal.throwIfAborted();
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
          resolve(unpackVvcTrace(data.words, data.prefixHash, frame));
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
