import type { ReadonlyAnalysisResult } from './contract.ts';

type Transform = [x: number, y: number, w: number, h: number, cbf: number, mts: number];
// Run length counts raster-ordered 4×4 positions within one CU. Motion is in sixteenths.
type MotionRun = [count: number, ref0: number, poc0: number, x0: number, y0: number,
  ref1: number, poc1: number, x1: number, y1: number];
export type VvcBlock = [x: number, y: number, w: number, h: number, qp: number, qt: number,
  prediction: number, skip: number, merge: number, affine: number, gpm: number, ciip: number,
  dmvr: number, mip: number, splits: string, transforms: Transform[], runs: MotionRun[], lfnst?: number, imv?: number | null, mergeTool?: 1 | 2 | null,
  mergePair?: [x0: number, y0: number, x1: number, y1: number]];

export interface VvcData {
  blocks: VvcBlock[];
  alf: number[][];
}

function integers(row: unknown, count: number) {
  return Array.isArray(row) && row.length === count && row.every(Number.isSafeInteger);
}

function validateSplits(block: VvcBlock, size: number) {
  const [x, y, w, h] = block;
  let left = x - x % size, top = y - y % size, width = size, height = size, qt = 0;
  const path = block[14];
  if (typeof path !== 'string' || !/^[1-5]{0,15}$/.test(path)) throw Error('VVC split path');
  for (const split of path) {
    if (split === '1') qt++;
    if ('135'.includes(split)) {
      const q = width/4;
      const offset = split === '5' ? (x < left+q ? 0 : x < left+3*q ? 1 : 3) : (x < left+2*q ? 0 : 2);
      left += offset*q;
      width = split === '5' && offset !== 1 ? q : q*2;
    }
    if ('124'.includes(split)) {
      const q = height/4;
      const offset = split === '4' ? (y < top+q ? 0 : y < top+3*q ? 1 : 3) : (y < top+2*q ? 0 : 2);
      top += offset*q;
      height = split === '4' && offset !== 1 ? q : q*2;
    }
  }
  if (qt !== block[5] || left !== x || top !== y || width !== w || height !== h) throw Error('VVC partition');
}

export function validateVvc(data: VvcData, frame: ReadonlyAnalysisResult, size: number, count: number) {
  if (!Array.isArray(data.alf) || data.alf.length !== count || data.alf.some(a => !integers(a, 4) ||
    a.slice(0, 3).some(v => v !== 0 && v !== 1) || (a[0] ? a[3] < 0 || a[3] > 31 : a[3] !== -1))) throw Error('VVC ALF');
  if (!Array.isArray(data.blocks) || data.blocks.length !== frame.blocks.length) throw Error('VVC CU count');
  const byPosition = new Map(frame.blocks.map(b => [b.y*frame.width + b.x, b]));
  const used = new Uint8Array(size*size);
  for (const row of data.blocks) {
    if (!Array.isArray(row) || (row.length !== 17 &&
        !(row.length === 18 && [1,2].includes(row[17]!)) &&
        !(row.length === 21 && row[6] === 0 && row[8] === 1 && !row[9] && row[10] === -1 &&
          !row[11] && row[12] === 1 && row[17] === 0 && row[18] === null && row[19] === null &&
          integers(row[20], 4) && row[20]!.every(v => v >= -131072 && v <= 131071)) &&
        !(row.length === 20 && row[6] === 0 && row[8] === 1 && row[17] === 0 &&
          row[18] === null && (row[19] === 1 || row[19] === 2)) &&
        !(row.length === 19 && row[6] === 0 && !row[8] && row[17] === 0 &&
          (row[9] ? [0,1,2] : [0,1,2,3]).includes(row[18]!))) || !integers(row.slice(0, 14), 14)) throw Error('VVC CU');
    const [x, y, w, h, qp, qt, pred, skip, merge, affine, gpm, ciip, dmvr, mip, , tus, runs] = row;
    const key = y*frame.width + x, b = byPosition.get(key);
    if (!b || b.x !== x || b.y !== y || b.width !== w || b.height !== h || b.depth !== qt ||
        (b.qp !== null && b.qp !== qp) || qp < -12 || qp > 63 || ![0, 1, 2].includes(pred) ||
        (pred !== 2 && b.mode !== (pred === 1 ? 'intra' : skip ? 'skip' : 'inter')) ||
        [skip, merge, ciip, dmvr, mip].some(v => v !== 0 && v !== 1) ||
        affine < 0 || affine > 2 || gpm < -1 || gpm > 63) throw Error('VVC CU mismatch');
    byPosition.delete(key);
    validateSplits(row, size);
    if (!Array.isArray(tus) || !Array.isArray(runs)) throw Error('VVC records');
    if (tus.length > 1) used.fill(0, 0, w*h);
    let area = 0;
    for (const tu of tus) {
      if (!integers(tu, 6)) throw Error('VVC TU');
      const [tx, ty, tw, th, cbf, mts] = tu;
      if (tx < x || ty < y || tw <= 0 || th <= 0 || tx+tw > x+w || ty+th > y+h ||
          cbf < 0 || cbf > 7 || mts < 0 || mts > 5) throw Error('VVC TU bounds');
      if (tus.length > 1) for (let j = ty-y; j < ty-y+th; ++j) for (let i = tx-x; i < tx-x+tw; ++i) {
        if (used[j*w+i]++) throw Error('VVC TU overlap');
      }
      area += tw*th;
    }
    if (area !== w*h) throw Error('VVC TU coverage');
    let cells = 0;
    for (const run of runs) {
      if (!integers(run, 9) || run[0] <= 0 || (run[1] < 0 && run[5] < 0)) throw Error('VVC motion');
      for (const k of [1, 5]) {
        if (run[k] < -1 || run[k] > 14 || Math.abs(run[k+1]) > 2147483647 ||
            run[k+2] < -131072 || run[k+2] > 131071 || run[k+3] < -131072 || run[k+3] > 131071) throw Error('VVC reference');
      }
      cells += run[0];
    }
    if (cells !== (pred === 0 ? w*h/16 : 0)) throw Error('VVC MV coverage');
  }
}

const splitNames = ['CTU', 'QT', 'BT-H', 'BT-V', 'TT-H', 'TT-V'];
export function vvcDetail(block: VvcBlock, point: { x: number; y: number }) {
  const [x, y, w, h, , qt, pred, skip, merge, affine, gpm, ciip, dmvr, mip, path, transforms, runs] = block;
  const col = Math.floor((point.x-x)/4), row = Math.floor((point.y-y)/4);
  if (col < 0 || row < 0 || col*4 >= w || row*4 >= h) return;
  let index = row*(w/4) + col;
  const mv = runs.find(r => (index -= r[0]) < 0);
  const ref = (k: number) => mv && mv[k] >= 0 ? { index: mv[k], poc: mv[k+1], dx: mv[k+2]/16, dy: mv[k+3]/16 } : null;
  const [tx, ty, width, height, cbf, mts] = transforms.find(([a, b, c, d]) =>
    point.x >= a && point.x < a+c && point.y >= b && point.y < b+d)!;
  return {
    split: ['CTU', ...Array.from(path, s => splitNames[+s])].join(' → '), mttDepth: path.length-qt, lfnst: block[17] || undefined,
    SbTMVP: block[19] === 1, MMVD: block[19] === 2,
    amvr: block[18] == null ? undefined : (affine
      ? ['1/4-pel', '1/16-pel', '1-pel']
      : ['1/4-pel', '1-pel', '4-pel', '1/2-pel'])[block[18]],
    mode: ['Inter', 'Intra', 'IBC'][pred], skip, merge, affine: block[19] === 1 ? '—' : ['—', '4p', '6p'][affine], gpm: gpm < 0 ? null : gpm, ciip, dmvr, mip,
    tu: { x: tx, y: ty, width, height, cbf, mts }, motion: mv ? { x: x+4*col, y: y+4*row, l0: ref(1), l1: ref(5) } : null,
  };
}
