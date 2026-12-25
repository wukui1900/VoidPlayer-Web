import type { SaoTrace } from '../../../../shared/analysis/bitstream/ctu.ts';

export const colors = ['#334155', '#2284da', '#12a789', '#c89a27', '#a366cf', '#e46c39'];
export const types = ['Off', 'BO', 'EO 0°', 'EO 90°', 'EO 135°', 'EO 45°'];
export const component = (cell: number[], k: number) => cell[k] === 2 ? 2 + cell[k+1] : cell[k];

export interface CtuLayer {
  size: number;
  plane: number;
  grid: boolean;
  trace?: SaoTrace;
}

export function drawCtuGrid(ctx: CanvasRenderingContext2D, width: number, height: number,
  { size, plane, grid, trace }: CtuLayer, project: (x: number, y: number) => { x: number; y: number }, only?: number) {
  ctx.save();
  ctx.font = 'bold 13px monospace';
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.lineWidth = 1.5;
  let id = 0;
  for (let y = 0; y < height; y += size) for (let x = 0; x < width; x += size) {
    const address = id++;
    if (only !== undefined && address !== only) continue;
    const a = project(x, y), b = project(Math.min(width, x + size), Math.min(height, y + size));
    const left = Math.min(a.x, b.x), top = Math.min(a.y, b.y);
    const w = Math.abs(a.x-b.x), h = Math.abs(a.y-b.y);
    const cell = trace?.cells[address];
    if (cell && plane) {
      ctx.fillStyle = colors[component(cell, 1 + 6 * (plane-1))];
      ctx.fillRect(left, top, w, h);
    }
    if (!grid) continue;
    ctx.strokeStyle = '#ecfaff';
    ctx.strokeRect(left, top, w, h);
    const label = String(address) + (cell && plane ? ['', '←', '↑'][cell[0]] : '');
    if (w > label.length * 9 + 6 && h > 19) {
      ctx.strokeStyle = '#131920';
      ctx.fillStyle = '#fff';
      ctx.strokeText(label, left+4, top+4);
      ctx.fillText(label, left+4, top+4);
    }
  }
  ctx.restore();
}
