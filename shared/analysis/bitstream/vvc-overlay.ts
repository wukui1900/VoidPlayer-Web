import type { ReadonlyAnalysisResult } from './contract.ts';

const modes = ['intra', 'special', 'uni', 'bi', 'skip', 'ibc'] as const;
export interface VvcOverlay {
  schema: 'vvc-overlay';
  size: number;
  words: Int32Array;
  offsets: Map<number, number>;
}
export function overlayMode(overlay: VvcOverlay, key: number) {
  return modes[overlay.words[overlay.offsets.get(key)! + 3]];
}

// Only a uniform translational motion field can be anchored at the CU center.
export function uniformTranslation(pred: number, affine: number, gpm: number, ciip: number,
  dmvr: number, mergeTool: number, runs: number) {
  return pred === 0 && !affine && gpm < 0 && !ciip && !dmvr && !mergeTool &&
    runs === 1;
}

// Header: hash, format, POC, width, height, CTU. Each CU stores its pixel index,
// dimensions, QP, mode, and a count of (list, dx, dy) triples in 1/16 pel.
export function projectVvcTrace(input: Int32Array) {
  if (input[1] !== -100) throw Error('Invalid trace');
  const out = new Int32Array(input.length);
  out.set(input.subarray(0, 6));
  out[1] = -200;
  let pos = 6, i = 6;
  while (i < input.length) {
    const tag = input[i++];
    if (tag === -101) { i += 23; continue; }
    if (tag !== -102) throw Error('Invalid CU');
    const x = input[i], y = input[i + 1], w = input[i + 2], h = input[i + 3];
    const qp = input[i + 4], pred = input[i + 6], skip = input[i + 7];
    const merge = input[i + 8], affine = input[i + 9], gpm = input[i + 10], ciip = input[i + 11], dmvr = input[i + 12];
    const mergeTool = input[i + 13] >>> 6;
    let special = !!(input[i + 13] & 7);
    i += 14;
    while (i < input.length && input[i] !== -1) i++;
    i++;
    while (input[i] === -103) {
      special ||= !!input[i + 6];
      i += 7;
    }
    const begin = pos;
    out[pos++] = y * input[3] + x;
    out[pos++] = w * 256 + h;
    out[pos++] = qp;
    pos += 2;
    let center = Math.floor(h / 8) * (w / 4) + Math.floor(w / 8);
    const base = input[i] === -105 ? i + 1 : 0;
    if (base) {
      if (!dmvr || pred || !merge || affine || gpm >= 0 || ciip || mergeTool || i+5 > input.length)
        throw Error('Invalid DMVR base');
      i += 5;
    }
    const first = i;
    let bi = false;
    while (input[i] === -104) {
      if (center >= 0 && (center -= input[i + 1]) < 0) bi = input[i + 2] >= 0 && input[i + 6] >= 0;
      i += 10;
    }
    if (base) {
      for (let list = 0; list < 2; list++) {
        out[pos++] = list;
        out[pos++] = input[base + list*2];
        out[pos++] = input[base + list*2 + 1];
      }
    } else if (uniformTranslation(pred, affine, gpm, ciip, dmvr, mergeTool, (i-first)/10)) {
      for (let list = 0; list < 2; list++) {
        const k = first + 2 + list * 4;
        if (input[k] < 0) continue;
        out[pos++] = list;
        out[pos++] = input[k + 2];
        out[pos++] = input[k + 3];
      }
    }
    out[begin + 3] = skip ? 4 : pred === 2 ? 5 : pred === 1 ? Number(special) : bi ? 3 : 2;
    out[begin + 4] = (pos - begin - 5) / 3;
  }
  if (i !== input.length || pos > out.length) throw Error('Incomplete trace');
  return out.subarray(0, pos);
}

export function readVvcOverlay(words: Int32Array, frame: ReadonlyAnalysisResult): VvcOverlay {
  const hash = frame.nalus?.find(n => n.type <= 11)?.slice?.prefixHash;
  const size = words[5];
  if (frame.codec !== 'vvc' || words[0] >>> 0 !== hash || words[1] !== -200 || words[3] !== frame.width ||
      words[4] !== frame.height || ![32, 64, 128].includes(size) ||
      (frame.references?.state === 'ready' && words[2] !== frame.references.poc)) throw Error('VVC overlay picture');
  const offsets = new Map<number, number>();
  for (let i = 6; i < words.length;) {
    const count = words[i + 4], next = i + 5 + count * 3;
    if (!Number.isSafeInteger(next) || count < 0 || next > words.length || !modes[words[i + 3]] ||
        words[i + 2] < -12 || words[i + 2] > 63 || offsets.has(words[i])) throw Error('VVC overlay CU');
    for (let j = i + 5; j < next; j += 3) {
      if (words[j] < 0 || words[j] > 1 || words[j + 1] < -131072 || words[j + 1] > 131071 ||
          words[j + 2] < -131072 || words[j + 2] > 131071) throw Error('VVC overlay vector');
    }
    offsets.set(words[i], i);
    i = next;
  }
  if (offsets.size !== frame.blocks.length) throw Error('VVC overlay count');
  for (const b of frame.blocks) {
    const i = offsets.get(b.y * frame.width + b.x);
    if (i === undefined || words[i + 1] !== b.width * 256 + b.height || (b.qp != null && words[i + 2] !== b.qp))
      throw Error('VVC overlay layout');
    const mode = modes[words[i + 3]];
    if (mode !== 'ibc' && b.mode !== (mode === 'intra' || mode === 'special' ? 'intra' : mode === 'skip' ? 'skip' : 'inter'))
      throw Error('VVC overlay prediction');
  }
  return { schema: 'vvc-overlay', size, words, offsets };
}
