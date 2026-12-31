import type { VvcBlock } from './vvc-blocks.ts';

const qpHueStops = [[0, 240], [20, 214], [27, 172], [30, 114], [33, 49], [40, 15], [63, 0]] as const;
export const qpColors = Array.from({ length: 64 }, (_, qp) => {
  const right = qpHueStops.findIndex(([stop]) => stop >= qp);
  const [upperQp, upperHue] = qpHueStops[Math.max(1, right)];
  const [lowerQp, lowerHue] = qpHueStops[Math.max(0, right - 1)];
  const hue = lowerHue + (upperHue - lowerHue) * (qp - lowerQp) / (upperQp - lowerQp);
  return `hsl(${hue},90%,50%)`;
});
export const qpGradient = `linear-gradient(to right,${qpColors.join(',')})`;

// Fixed logarithmic bands keep the same color meaning across frames and tracks.
export const bitBands = [0, 1, 8, 32, 128, 512, 2048, 8192, 32768] as const;
export const bitBandColors = bitBands.map((_, index) => `hsl(${240 - index * 240 / (bitBands.length - 1)},90%,50%)`);
export const predictionColors = {
  intra: '#fe4500', special: '#ab2523', uni: '#4169e1', bi: '#32cd32', skip: 'transparent', inter: '#9098a4', ibc: '#c6afd9',
};


export function nativePrediction(block: VvcBlock, x: number, y: number): keyof typeof predictionColors {
  if (block[7]) return 'skip';
  if (block[6] === 2) return 'ibc';
  if (block[6] === 1) return block[17] || block[13] || block[15].some(tu => tu[5]) ? 'special' : 'intra';
  let i = Math.floor((y-block[1])/4)*(block[2]/4) + Math.floor((x-block[0])/4);
  const run = block[16].find(r => (i -= r[0]) < 0);
  if (!run || (run[1] < 0 && run[5] < 0)) return 'inter';
  return run[1] >= 0 && run[5] >= 0 ? 'bi' : 'uni';
}

export function regionStats(blocks: Iterable<{
  x: number; y: number; width: number; height: number; qp: number | null; bits?: number; mode: string;
}>, x: number, y: number, width: number, height: number) {
  let pixels = 0, qpPixels = 0, qpSum = 0, bitPixels = 0, bits = 0, count = 0;
  const modes: Record<string, number> = {};
  for (const b of blocks) {
    const w = Math.min(x + width, b.x + b.width) - Math.max(x, b.x);
    const h = Math.min(y + height, b.y + b.height) - Math.max(y, b.y);
    if (w <= 0 || h <= 0) continue;
    const area = w * h;
    count++;
    pixels += area;
    modes[b.mode] = (modes[b.mode] ?? 0) + area;
    if (b.qp != null) { qpSum += b.qp * area; qpPixels += area; }
    if (b.bits != null) { bits += b.bits * area / (b.width * b.height); bitPixels += area; }
  }
  return { x,y,width,height,count,pixels,modes,qpPixels,bitPixels,qpMean:qpPixels ? qpSum/qpPixels : null,
    estimatedBits:bitPixels ? bits : null };
}
