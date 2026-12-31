import { uniformTranslation, type VvcOverlay } from '../../../../shared/analysis/bitstream/vvc-overlay.ts';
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
  preview?: VvcOverlay;
  translationOnly?: boolean;
}

export function drawCtuGrid(ctx: CanvasRenderingContext2D, width: number, height: number,
  { size, plane, grid, trace, preview, translationOnly }: CtuLayer, project: (x: number, y: number) => { x: number; y: number }, only?: number, addresses = true) {
  ctx.save();
  ctx.font = 'bold 13px monospace';
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.lineWidth = 1.5;
  if (preview && (plane === 5 || plane === 6)) {
    const words = preview.words;
    ctx.beginPath();
    for (const [key, i] of preview.offsets) {
      const count = words[i+4], mode = words[i+3];
      if ((mode === 2 || mode === 4) && count === 1) {
        if (words[i+5] !== plane-5) continue;
      } else if ((mode !== 3 && mode !== 4) || count !== 2 || words[i+5] !== 0 || words[i+8] !== 1) continue;
      const cx = key % width + (words[i + 1] >> 8) / 2, cy = Math.floor(key / width) + (words[i + 1] & 255) / 2;
      const j = i + 5 + (count === 1 ? 0 : (plane - 5) * 3);
      vector(ctx, project, cx, cy, words[j+1], words[j+2], plane);
    }
    strokeVectors(ctx, plane);
  } else if (trace?.schema === 'vvc-ctu-1' && plane >= 4 && plane <= 7) drawVvc(ctx, trace, plane, project, only, translationOnly);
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
  plane: number, project: Project, only?: number, translationOnly = false) {
  const cols = Math.ceil(trace.width/trace.size);
  const rect = (x: number, y: number, w: number, h: number) => {
    const a = project(x, y), b = project(x+w, y+h);
    return [a.x, a.y, b.x-a.x, b.y-a.y] as const;
  };
  ctx.lineWidth = 1.5;
  if (plane === 5 || plane === 6) ctx.beginPath();
  for (const [x, y, w, h, , qt, pred, , , affine, gpm, ciip, dmvr, , path, tus, runs, , , mergeTool, mergePair] of trace.blocks) {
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
      if (translationOnly && mergePair) {
        const offset = plane === 5 ? 0 : 2;
        vector(ctx, project, x+w/2, y+h/2, mergePair[offset], mergePair[offset+1], plane);
        continue;
      }
      if (!runs.length || (translationOnly && !uniformTranslation(pred, affine, gpm, ciip, dmvr, mergeTool ?? 0,
        runs.length))) continue;
      // The inspector can show the sampled field. Raster runs may wrap rows.
      let cell = 0;
      for (const run of runs) {
        const end = cell + run[0];
        if (run[k] >= 0) {
          if (runs.length === 1) vector(ctx, project, x+w/2, y+h/2, run[k+2], run[k+3], plane);
          else for (; cell < end; cell++) {
            vector(ctx, project, x+4*(cell%(w/4))+2, y+4*Math.floor(cell/(w/4))+2, run[k+2], run[k+3], plane);
          }
        }
        cell = end;
      }
    }
  }
  if (plane === 5 || plane === 6) strokeVectors(ctx, plane);
}

function vector(ctx: CanvasRenderingContext2D, project: Project, cx: number, cy: number,
  vx: number, vy: number, plane: number) {
  const a = project(cx, cy), b = project(cx + vx/16, cy + vy/16);
  const dx = b.x-a.x, dy = b.y-a.y, len = Math.hypot(dx, dy);
  if (!len) {
    ctx.moveTo(a.x+1.5,a.y);
    ctx.arc(a.x,a.y,1.5,0,Math.PI*2);
    return;
  }
  // Preserve the exact vector tip. Only the chevron has a minimum screen size.
  const s = (plane === 5 ? 5 : 3.5)/len;
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.lineTo(b.x-s*(dx+dy*.7), b.y-s*(dy-dx*.7));
  ctx.moveTo(b.x, b.y);
  ctx.lineTo(b.x-s*(dx-dy*.7), b.y-s*(dy+dx*.7));
}

function strokeVectors(ctx: CanvasRenderingContext2D, plane: number) {
  ctx.strokeStyle = 'rgba(10,14,22,.8)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.strokeStyle = plane === 5 ? '#ff0000' : '#00ff00';
  ctx.lineWidth = 1.5;
  ctx.stroke();
}
