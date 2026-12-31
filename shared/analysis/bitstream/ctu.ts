import { validateVvc, type VvcData } from './vvc-blocks.ts';
import type { ReadonlyAnalysisResult } from './contract.ts';
import { nalPayload } from '../../media/codecs/parameter-bits.ts';
import type { NaluRecord } from '../../media/codecs/configuration-nalus.ts';

// Retain syntax values, not packet bytes. The checksum guards against picking a trace from another encode.
export function sliceInfo(codec: ReadonlyAnalysisResult['codec'], n: NaluRecord, bytes: Uint8Array) {
  const prefix = bytes.subarray(n.offset, n.offset + Math.min(n.size, 64));
  const b = nalPayload(prefix, codec === 'h264' ? 1 : 2);
  try {
    if (codec === 'h264' && [1, 5].includes(n.type))
      return { first_mb_in_slice: b.ue(), slice_type: b.ue(9), pic_parameter_set_id: b.ue(255) };
    let hash = 2166136261;
    for (const byte of prefix) hash = Math.imul(hash ^ byte, 16777619);
    if (codec === 'vvc' && n.type <= 11) return { sh_picture_header_in_slice_header_flag: b.read(1), prefixHash: hash >>> 0 };
    if (codec !== 'hevc' || n.type > 31) return;
    const first = b.read(1);
    const noOutput = n.type >= 16 && n.type <= 23 ? b.read(1) : undefined;
    return { first_slice_segment_in_pic_flag: first, no_output_of_prior_pics_flag: noOutput,
      slice_pic_parameter_set_id: b.ue(63), prefixHash: hash >>> 0 };
  } catch { return; }
}

export function ctuAt(frame: ReadonlyAnalysisResult, size: number, x: number, y: number,
  native?: ReadonlyMap<number, VvcData['blocks'][number]>, candidates?: readonly number[]) {
  const col = Math.floor(x / size), row = Math.floor(y / size);
  const address = row * Math.ceil(frame.width / size) + col;
  let pixels = 0, min = Infinity, max = -Infinity;
  let samples = 0, sum = 0, count = 0, bits = 0, known = true;
  const modes = { intra: 0, inter: 0, skip: 0 };
  for (const b of candidates ? candidates.map(i => frame.blocks[i]) : frame.blocks) {
    if (Math.floor(b.x / size) !== col || Math.floor(b.y / size) !== row) continue;
    count++;
    modes[b.mode]++;
    if (b.bits === undefined) known = false;
    else bits += b.bits;
    pixels += b.width * b.height;
    const qp = b.qp ?? native?.get(b.y * frame.width + b.x)?.[4];
    if (qp !== undefined) {
      samples += b.width * b.height;
      sum += qp * b.width * b.height;
      min = Math.min(min, qp);
      max = Math.max(max, qp);
    }
  }
  return { address, col, row, size, count, ...modes, meanQP: samples ? +(sum / samples).toFixed(2) : null,
    pixels, qpPixels: samples, minQP: samples ? min : null, maxQP: samples ? max : null,
    estimatedBits: known ? bits : null };
}

export type SaoTrace = ({ schema: 'hevc-ctu-1' } | ({ schema: 'vvc-ctu-1' } & VvcData)) & {
  source: string;
  au: number;
  poc: number;
  width: number;
  height: number;
  size: number;
  prefixHash: number;
  cells: number[][];
  syntax: { title: string; packet: number; fields: string[] }[];
}

export function parseTrace(text: string, frame: ReadonlyAnalysisResult): SaoTrace {
  const data = JSON.parse(text);
  return validateTrace(data?.schema === 'voidplayer-inspection-1' || (data?.picture && data?.trace && !data.schema)
    ? data.trace : data, frame);
}

export function validateTrace(trace: SaoTrace, frame: ReadonlyAnalysisResult): SaoTrace {
  const vvc = frame.codec === 'vvc';
  const hash = frame.nalus?.find(n => n.type <= (vvc ? 11 : 31))?.slice?.prefixHash;
  if ((!vvc && frame.codec !== 'hevc') || trace?.schema !== (vvc ? 'vvc-ctu-1' : 'hevc-ctu-1') || typeof trace.source !== 'string' ||
      trace.au !== frame.picture.au || trace.width !== frame.width || trace.height !== frame.height ||
      hash === undefined || trace.prefixHash !== hash || !Number.isSafeInteger(trace.poc) ||
      (frame.references?.state === 'ready' && trace.poc !== frame.references.poc) ||
      !(vvc ? [32, 64, 128] : [16, 32, 64]).includes(trace.size)) throw Error('AU');
  const cols = Math.ceil(frame.width / trace.size);
  if (!Array.isArray(trace.cells) || trace.cells.length !== cols * Math.ceil(frame.height / trace.size)) throw Error('CTU');
  for (const [i, cell] of trace.cells.entries()) {
    if (!Array.isArray(cell) || cell.length !== 19 || !cell.every(Number.isSafeInteger) ||
        ![0, 1, 2].includes(cell[0])) throw Error('SAO');
    for (const k of [1, 7, 13]) {
      if (![0, 1, 2].includes(cell[k]) || cell[k+1] < 0 || cell[k+1] > (cell[k] === 1 ? 31 : 3) ||
          cell.slice(k+2, k+6).some(v => Math.abs(v) > 31)) throw Error('SAO');
    }
    if (cell[0]) {
      const prev = trace.cells[i - (cell[0] === 1 ? 1 : cols)];
      if (!prev || (cell[0] === 1 && i % cols === 0) || cell.some((v, j) => j && v !== prev[j])) throw Error('Merge');
    }
  }
  if (!Array.isArray(trace.syntax) || trace.syntax.length > 512 || trace.syntax.some(s =>
    typeof s.title !== 'string' || !Number.isSafeInteger(s.packet) || !Array.isArray(s.fields) ||
    s.fields.some(v => typeof v !== 'string'))) throw Error('Syntax');
  if (trace.schema === 'vvc-ctu-1') validateVvc(trace, frame, trace.size, trace.cells.length);
  return trace;
}

/** Signed 32-bit records emitted by scripts/vvc-inspect/binary.py. */
export function unpackVvcTrace(words: Int32Array, prefixHash: number, frame: ReadonlyAnalysisResult) {
  let cursor = 0;
  const take = (n: number) => {
    if (cursor + n > words.length) throw Error('Incomplete VVdeC record');
    const row = new Array<number>(n);
    for (let k = 0; k < n; k++) row[k] = words[cursor + k];
    cursor += n;
    return row;
  };
  if (words[cursor++] !== -100) throw Error('VVdeC header');
  const [poc, width, height, size] = take(4);
  const cells: number[][] = [], alf: number[][] = [], blocks: VvcData['blocks'] = [];
  while (cursor < words.length) {
    const tag = words[cursor++];
    if (tag === -101) {
      cells.push(take(19));
      alf.push(take(4));
    } else if (tag === -102) {
      const fields = take(14);
      // The last tool word packs MIP in bit 0 and lfnstIdx in bits 1–2. Bits 3–5 hold imv + 1, bits 6–7 the merge tool.
      const lfnst = (fields[13] >> 1) & 3, precision = (fields[13] >>> 3) & 7, tool = fields[13] >>> 6;
      if (tool && precision) throw Error('Invalid VVdeC motion tools');
      fields[13] &= 1;
      let path = '';
      while (words[cursor] !== -1) {
        if (cursor >= words.length || path.length >= 15) throw Error('VVdeC split');
        path += words[cursor++];
      }
      cursor++;
      blocks.push([...fields, path, [], [], ...(tool ? [lfnst, null, tool] : precision ? [lfnst, precision - 1] : lfnst ? [lfnst] : [])] as unknown as VvcData['blocks'][number]);
    } else if (tag === -103) {
      blocks[blocks.length - 1][15].push(take(6) as VvcData['blocks'][number][15][number]);
    } else if (tag === -105) {
      const block = blocks[blocks.length - 1];
      if (!block || block.length !== 17 || !block[12]) throw Error('Invalid DMVR base');
      block.push(0, null, null, take(4) as [number, number, number, number]);
    } else if (tag === -104) {
      blocks[blocks.length - 1][16].push(take(9) as VvcData['blocks'][number][16][number]);
    } else throw Error('VVdeC record');
  }
  return validateTrace({ schema: 'vvc-ctu-1', source: 'VVdeC WASM', au: frame.picture.au,
    poc, width, height, size, prefixHash, cells, alf, blocks, syntax: [] }, frame);
}
