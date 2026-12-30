import { RangeReader, type RandomAccessInput } from '../../../shared/media/io/range-reader.ts';
import { openAnalysisInput } from '../../../shared/analysis/bitstream/input.ts';
import { openJsPacketAnalysisInput } from '../../../shared/analysis/bitstream/js-ts-input.ts';
import { readContainerHeader, readNalus } from '../../../shared/media/codecs/configuration-nalus.ts';
import { sliceInfo } from '../../../shared/analysis/bitstream/ctu.ts';

interface Decoder {
  HEAPU8: Uint8Array;
  HEAP32: Int32Array;
  _malloc(size: number): number;
  _free(ptr: number): void;
  _start(target: number): number;
  _feed(ptr: number, size: number): number;
  _output(): number;
}

type Request = { source: RandomAccessInput; annex: boolean; au: number; start: number; version: string; url: string };

let decoder: Decoder | undefined;
let localInput: Awaited<ReturnType<typeof openAnalysisInput>> | undefined;

async function decode({ source, annex, au, start, version, url }: Request) {
  const reader = new RangeReader(source);
  const signal = new AbortController().signal;
  // The owner restricts reuse to the same immutable Blob and source generation.
  // URL inputs retain the normal range validation on every request.
  const input = localInput ?? (annex ? await openJsPacketAnalysisInput('annexb', reader, version, signal)
    : await openAnalysisInput(reader, signal));
  if ('file' in source) localInput = input;
  try {
    if (input.codec !== 'vvc' || start > au || au - start > 2048) throw Error('VVC range');
    await input.ensure?.(au);
    const description = input.configurations[input.packets[au].configuration];
    const create = (await import(/* @vite-ignore */ url)).default;
    const core: Decoder = decoder ??= await create();
    if (!core._start(au - start)) throw Error('VVdeC initialization');
    let count = 0, prefixHash: number | undefined;
    function feed(bytes: Uint8Array, offset: number, size: number) {
      const ptr = core._malloc(size + 4);
      if (!ptr) throw Error('VVdeC allocation');
      core.HEAPU8.set([0, 0, 0, 1], ptr);
      core.HEAPU8.set(bytes.subarray(offset, offset + size), ptr + 4);
      count = core._feed(ptr, size + 4);
      core._free(ptr);
      if (count < 0) throw Error('VVdeC decode ' + count);
    }
    for (const n of readContainerHeader('vvc', description).nalus) {
      if (n.type >= 12 && n.type <= 18) feed(description, n.offset, n.size);
    }
    for (let i = start; i <= au; i++) {
      const packet = input.packets[i];
      if (input.configurations[packet.configuration] !== description) throw Error('VVC configuration');
      const bytes = await input.readUnit(packet);
      for (const n of readNalus('vvc', description, bytes)) {
        if (i === au && n.type <= 11 && prefixHash === undefined) prefixHash = sliceInfo('vvc', n, bytes)?.prefixHash;
        feed(bytes, n.offset, n.size);
        if (count) break;
      }
      if (count) break;
    }
    for (let i = 0; !count && i < 32; i++) count = core._feed(0, 0);
    if (count <= 0 || prefixHash === undefined) throw Error('Missing VVdeC picture');
    const begin = core._output() >>> 2;
    return { words: core.HEAP32.slice(begin, begin + count), prefixHash };
  } finally { if (!localInput) input.close(); }
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    const result = await decode(data);
    self.postMessage(result, { transfer: [result.words.buffer] });
  } catch (error) { self.postMessage({ error: String(error) }); }
};
