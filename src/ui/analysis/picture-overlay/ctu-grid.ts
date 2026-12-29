import type { ReadonlyAnalysisResult } from '../../../../shared/analysis/bitstream/contract.ts';
import type { CodingFeatures } from '../../../../shared/media/codecs/coding-features.ts';
import type { SaoTrace } from '../../../../shared/analysis/bitstream/ctu.ts';

export const colors = ['#334155', '#2284da', '#12a789', '#c89a27', '#a366cf', '#e46c39'];
export const types = ['Off', 'BO', 'EO 0°', 'EO 90°', 'EO 135°', 'EO 45°'];
export const component = (cell: number[], k: number) => cell[k] === 2 ? 2 + cell[k+1] : cell[k];

export function pictureCtuSize(frame: ReadonlyAnalysisResult, features?: CodingFeatures) {
  if (frame.codec === 'h264') return;
  const sets = frame.containerHeader?.parameterSets ?? features?.parameterSets ?? [];
  const sizes = new Set(sets.filter(s => s.kind === 'SPS' && (!s.codedWidth || s.codedWidth === frame.width) &&
    (!s.codedHeight || s.codedHeight === frame.height)).map(s => s.ctuSize));
  const size = sizes.size === 1 ? [...sizes][0] : undefined;
  return size && [16, 32, 64, 128].includes(size) ? size : undefined;
}

export interface CtuLayer {
  size: number;
  plane: number;
  grid: boolean;
  trace?: SaoTrace;
}

export function drawCtuGrid(ctx: CanvasRenderingContext2D, width: number, height: number,
  { size, plane, grid, trace }: CtuLayer, project: (x: number, y: number) => { x: number; y: number }, only?: number, addresses = true) {
  ctx.save();
  ctx.font = 'bold 13px monospace';
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.lineWidth = 1.5;
  if (trace?.schema === 'vvc-ctu-1' && plane >= 4 && plane <= 7) drawVvc(ctx, trace, plane, project, only);
  let id = 0;
  for (let y = 0; y < height; y += size) for (let x = 0; x < width; x += size) {
    const address = id++;
    if (only !== undefined && address !== only) continue;
    const a = project(x, y), b = project(Math.min(width, x + size), Math.min(height, y + size));
    const left = Math.min(a.x, b.x), top = Math.min(a.y, b.y);
    const w = Math.abs(a.x-b.x), h = Math.abs(a.y-b.y);
    const cell = trace?.cells[address];
    if (trace?.schema === 'vvc-ctu-1' && plane === 8) {
      ctx.fillStyle = trace.alf[address][0] ? '#168984' : '#334155';
      ctx.fillRect(left, top, w, h);
    }
    if (cell && plane && plane <= 3) {
      ctx.fillStyle = colors[component(cell, 1 + 6 * (plane-1))];
      ctx.fillRect(left, top, w, h);
    }
    if (!grid) continue;
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#111827';
    ctx.strokeRect(left, top, w, h);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#ffffff';
    ctx.strokeRect(left, top, w, h);
    if (!addresses) continue;
    const label = String(address) + (cell && plane && plane <= 3 ? ['', '←', '↑'][cell[0]] : '');
    if (w > label.length * 9 + 6 && h > 19) {
      ctx.strokeStyle = '#131920';
      ctx.fillStyle = '#fff';
      ctx.strokeText(label, left+4, top+4);
      ctx.fillText(label, left+4, top+4);
    }
  }
  ctx.restore();
}

export const vvcLayers = ['TU · Y', 'MV L0', 'MV L1', 'MTT', 'ALF Y'];
export const depthColors = ['#304567', '#276987', '#168984', '#d4973e', '#c6604e', '#a04273'];
type Project = (x: number, y: number) => { x: number; y: number };

function drawVvc(ctx: CanvasRenderingContext2D, trace: Extract<SaoTrace, { schema: 'vvc-ctu-1' }>,
  plane: number, project: Project, only?: number) {
  const cols = Math.ceil(trace.width/trace.size);
  const rect = (x: number, y: number, w: number, h: number) => {
    const a = project(x, y), b = project(x+w, y+h);
    return [a.x, a.y, b.x-a.x, b.y-a.y] as const;
  };
  ctx.lineWidth = 1.5;
  for (const [x, y, w, h, , qt, , , , , , , , , path, tus, runs] of trace.blocks) {
    if (only !== undefined && Math.floor(y/trace.size)*cols + Math.floor(x/trace.size) !== only) continue;
    if (plane === 4) {
      for (const [tx, ty, tw, th, cbf] of tus) {
        ctx.strokeStyle = cbf & 1 ? '#ffdf78' : '#9acff9';
        ctx.strokeRect(...rect(tx, ty, tw, th));
      }
    } else if (plane === 7) {
      ctx.fillStyle = depthColors[Math.min(path.length-qt, depthColors.length-1)];
      ctx.fillRect(...rect(x, y, w, h));
      ctx.strokeStyle = '#132238';
      ctx.strokeRect(...rect(x, y, w, h));
    } else if (plane === 5 || plane === 6) {
      const k = plane === 5 ? 1 : 5;
      ctx.strokeStyle = k === 1 ? '#ff0000' : '#0066ff';
      let start = 0;
      for (const run of runs) {
        const index = start + Math.floor((run[0]-1)/2);
        start += run[0];
        if (run[k] < 0) continue;
        // Uniform CUs get one centered arrow. Otherwise sample the middle 4×4 cell of each run.
        const cx = x + (runs.length === 1 ? w/2 : (index % (w/4))*4 + 2);
        const cy = y + (runs.length === 1 ? h/2 : Math.floor(index/(w/4))*4 + 2);
        const a = project(cx, cy), b = project(cx + run[k+2]/16, cy + run[k+3]/16);
        const dx = b.x-a.x, dy = b.y-a.y, len = Math.hypot(dx, dy);
        if (!len) continue;
        const s = Math.min(.4, 5/len);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.lineTo(b.x-s*(dx+dy), b.y-s*(dy-dx));
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x-s*(dx-dy), b.y-s*(dy+dx));
        ctx.stroke();
      }
    }
  }
}
