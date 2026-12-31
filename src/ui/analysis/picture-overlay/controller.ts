import { overlayMode } from '../../../../shared/analysis/bitstream/vvc-overlay.ts';
import { overlayDevice } from '../../../presentation/webgpu-presenter.ts';
import { createGpuFill } from './gpu-fill.mjs';
import { pictureCtuSize, drawCtuGrid, type CtuLayer } from './ctu-grid.ts';
import { pictureId, matchesAnalysisLayout } from "../../../../shared/analysis/bitstream/contract.ts";
import type {
  AnalysisBlock,
  ReadonlyAnalysisResult,
  PresentedFrameToken,
} from "../../../../shared/analysis/bitstream/contract.ts";
import { codedToViewport, viewportToCoded } from "./geometry.ts";
import { observePresentationGeometry } from "../../../presentation/presenter.ts";
import { presentationRect } from "../../../presentation/presentation-surface.ts";
import type { PresentationGeometry } from "../../../presentation/presentation-surface.ts";
import type { ReviewSession } from "../../../session.ts";
import type { Slot } from "../../../../shared/review/model.ts";
import { analyzeBlockQuality } from '../../../../shared/analysis/bitstream/quality.ts';
import type { BlockTemporalHint } from '../../../../shared/analysis/bitstream/quality.ts';
import { blockColor, predictionType, blockKeyInFrame, blockQualityFill, matchesBlockFilter } from './block-display.ts';
import type { BlockFilter, FillMode } from './block-display.ts';
import { drawPredictionInterLayer, drawPredictionIntraLayer } from './prediction-canvas.ts';
import type { PredictionOverlayOptions } from './prediction-canvas.ts';
type Point = { x: number; y: number };

export function createAnalysisOverlay(
  session: ReviewSession,
  slot: Slot,
  source: HTMLCanvasElement,
  geometryChanged?: () => void,
) {
  let gpu: ReturnType<typeof createGpuFill>;
  const canvas = document.createElement("canvas");
  canvas.className = "analysis-picture-overlay";
  canvas.id = `bitstream-overlay-${slot}`;
  canvas.setAttribute("aria-hidden", "true");
  canvas.hidden = true;
  const hover = document.createElement('div'), edge = document.createElement('div');
  hover.id = `bitstream-hover-${slot}`;
  hover.className = 'analysis-picture-hover';
  hover.style.setProperty('--hover-track-color', `var(--slot-${slot.toLowerCase()})`);
  hover.setAttribute('aria-hidden', 'true');
  hover.hidden = true;
  edge.className = 'analysis-picture-hover-edge';
  hover.append(edge);
  source.closest('.frame-stage')!.append(canvas, hover);
  let token: PresentedFrameToken | null = session.getPresentedFrame(slot),
    result: ReadonlyAnalysisResult | null = null,
    geometry: PresentationGeometry | null = null,
    filter: BlockFilter | null = null,
    fill: FillMode = "none",
    boundaries = true,
    ctuGrid = true,
    predictions: PredictionOverlayOptions | null = null;
  let selected: { picture: string; block: AnalysisBlock } | undefined;
  let ctuLayer: { picture: string; layer: CtuLayer; native?: Map<number, import('../../../../shared/analysis/bitstream/vvc-blocks.ts').VvcBlock> } | undefined;
  let lastDraw: {
    result: ReadonlyAnalysisResult;
    geometry: string;
    filter: BlockFilter | null;
    fill: FillMode;
    boundaries: boolean;
    ctuGrid: boolean;
    temporal: BlockTemporalHint | null;
    predictions: string;
  } | null = null;
  let hitCells: { result: ReadonlyAnalysisResult; columns: number; cells: Uint32Array } | null = null;
  const metrics = {
    presentations: 0,
    cacheHits: 0,
    draws: 0,
    skippedDraws: 0,
    resizes: 0,
    drawTimesMs: [] as number[],
  };
  // Bounded diagnostics, read only on explicit inspection by the perf harness.
  Object.defineProperty(canvas, "analysisMetrics", {
    get: () => ({ ...metrics, drawTimesMs: [...metrics.drawTimesMs] }),
  });
  const clear = () => {
    result = null;
    lastDraw = null;
    hitCells = null;
    hover.hidden = true;
    canvas.hidden = true;
    delete canvas.dataset.picture;
    delete canvas.dataset.labels;
  };
  let visible = true;
  const draw = () => {
    if (
      !result ||
      !token?.picture ||
      result.confidence !== "exact" ||
      result.sourcePtsUs !== token.sourcePtsUs || !matchesAnalysisLayout(result,token) ||
      pictureId(result.picture) !== pictureId(token.picture)
    ) {
      clear();
      return;
    }
    // Cached results may arrive before the initial geometry observation.
    // Retain the verified picture so that observation can draw it directly.
    if (!geometry) { canvas.hidden = true; hover.hidden = true; return; }
    if (!visible) {
      canvas.hidden = hover.hidden = true;
      lastDraw = null;
      if (selected?.picture === pictureId(result.picture)) setHoveredBlock(selected.block);
      return;
    }
    const g = geometry,
      rect = presentationRect(g);
    const signature = JSON.stringify([g, token.geometry, !!predictions?.interFrame, predictions?.mvL0, predictions?.mvL1]);
    const temporal = fill === 'quality' || (filter?.picture === result && filter.dimension === 'quality')
      ? session.bitstreamQualityTemporal(slot, result.picture) : null;
    const activePredictions = predictions;
    const hasIntraLayer = !!activePredictions?.intraFrame && (activePredictions.plane === 'CbCr' || activePredictions.intraDirections);
    const hasInterLayer = !!activePredictions?.interFrame;
    const predSig = `${hasIntraLayer ? `${activePredictions!.plane}:${activePredictions!.intraDirections}:${activePredictions!.intraFrame!.yRecords.length}:${activePredictions!.intraFrame!.chromaRecords.length}` : ''}|${hasInterLayer ? `${activePredictions!.mvL0}:${activePredictions!.mvL1}:${activePredictions!.interFrame!.allRecords().length}` : ''}`;
    if (
      lastDraw?.result === result &&
      lastDraw.geometry === signature &&
      lastDraw.fill === fill && lastDraw.filter === filter &&
      lastDraw.boundaries === boundaries && lastDraw.ctuGrid === ctuGrid &&
      lastDraw.temporal === temporal && lastDraw.predictions === predSig
    ) {
      metrics.skippedDraws++;
      canvas.dataset.commit = String(token.commit);
      return;
    }
    if (
      g.width * g.height * g.dpr * g.dpr > 32 * 1024 * 1024 ||
      g.width * g.dpr > 8192 ||
      g.height * g.dpr > 8192
    ) {
      clear();
      return;
    }
    if (hitCells?.result !== result) hitCells = null;
    const started = performance.now();
    const width = Math.max(1, Math.round(g.width * g.dpr));
    const height = Math.max(1, Math.round(g.height * g.dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      metrics.resizes++;
    }
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
    ctx.clearRect(0, 0, g.width, g.height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.width, rect.height);
    ctx.clip();
    // Canvas colors are opaque; the toolbar's single CSS opacity controls
    // the final mix with the video, including the 0% and 100% endpoints.
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = .75;
    const textLabels: { text: string; x: number; y: number; scale: number }[] = [];
    ctx.font = 'bold 14px monospace';
    // Keep every real edge, including subpixel blocks at fit. Discarding small
    // blocks creates holes exactly where partitioning is most detailed.
    // One batched stroke keeps shared edges from accumulating opacity.
    ctx.beginPath();
    const colors = new Map<string, string>();
    const highlight = filter?.picture === result ? filter : null;
    const qualityMap = fill === 'quality' || highlight?.dimension === 'quality' ? analyzeBlockQuality(result, temporal) : null;
    const applied = ctuLayer?.picture === pictureId(result.picture) ? ctuLayer : undefined;
    const layer = applied?.layer;
    const size = layer?.size ?? pictureCtuSize(result, result.containerHeader?.parameterSets ? undefined :
      session.getState().tracks.find(t => t.slot === slot)?.codecFeatures);
    const device = fill === 'modes' && !highlight && result.blocks.length >= 2048 &&
      result.blocks.length <= 524288 ? overlayDevice(source) : undefined;
    if (device && gpu?.device !== device) {
      gpu?.dispose();
      gpu = createGpuFill(device);
    }
    const batch = device ? gpu : undefined;
    batch?.begin(result.blocks.length, width, height, g.dpr);
    let blockIndex = 0;
    for (const b of result.blocks) {
      const idx = blockIndex++;
      const a = codedToViewport(b.x, b.y, token, g),
        z = codedToViewport(b.x + b.width, b.y + b.height, token, g),
        x = Math.min(a.x, z.x),
        y = Math.min(a.y, z.y),
        w = Math.abs(z.x - a.x),
        h = Math.abs(z.y - a.y);
      if (x + w < rect.x || y + h < rect.y || x > rect.x + rect.width || y > rect.y + rect.height ||
          x + w < 0 || y + h < 0 || x > g.width || y > g.height) continue;
      // Only the validated native trace distinguishes zero from negative Main10 QpY.
      const native = applied?.native?.get(b.y * result.width + b.x);
      const preview = layer?.preview, position = b.y * result.width + b.x;
      const qp = b.qp ?? native?.[4] ?? (preview && preview.words[preview.offsets.get(position)! + 2]);
      const key = fill === 'none' ? null : fill === 'qp' ? (qp === undefined ? null : String(Math.max(0, qp)))
        : fill === 'modes' ? (preview ? overlayMode(preview, position) : predictionType(b, activePredictions?.interFrame, native))
        : blockKeyInFrame(result, idx, b, fill, temporal);
      const match = highlight && matchesBlockFilter(result, idx, b, highlight, temporal);
      if (match) {
        ctx.fillStyle = 'rgb(255,224,76)';
        ctx.fillRect(x, y, w, h);
      } else if (!highlight && key !== null && fill !== 'none') {
        if (fill === 'quality' && qualityMap?.summary.state === 'ready') {
          ctx.fillStyle = blockQualityFill(qualityMap.degradation[idx]);
          ctx.fillRect(x, y, w, h);
        } else {
          let color = colors.get(key);
          if (!color) { color = blockColor(fill, key); colors.set(key, color); }
          if (color !== 'transparent') {
            if (batch) batch.add(x, y, w, h, color);
            else {
              ctx.fillStyle = color;
              ctx.fillRect(x, y, w, h);
            }
          }
        }
      }
      if (boundaries) ctx.rect(x, y, w, h);
      if (fill === 'qp' && x + w > 0 && y + h > 0 && x < g.width && y < g.height) {
        const text = String(qp ?? '—');
        const scale = Math.min(1, w / (text.length * 9 + 3), h / 17);
        textLabels.push({ text, x: x + w/2, y: y + h/2, scale });
      }
    }
    batch?.paint(ctx);
    canvas.dataset.renderer = batch ? 'webgpu' : 'canvas';
    if (boundaries) ctx.stroke();
    if (hasIntraLayer) {
      drawPredictionIntraLayer(ctx, activePredictions!.intraFrame!, activePredictions!, token, g, rect, boundaries, !!highlight);
    }
    if (hasInterLayer) {
      drawPredictionInterLayer(ctx, activePredictions!.interFrame!, activePredictions!, token, g, rect);
    }
    const grid = !!size && ctuGrid && (layer?.grid ?? true);
    const plane = fill === 'qp' || (fill === 'none' && !boundaries && !ctuGrid && activePredictions) ? 0 : layer?.plane ?? 0;
    if (size && (grid || plane)) {
      const current = token;
      drawCtuGrid(ctx, result.width, result.height, { size, plane, grid, trace: layer?.trace, translationOnly: true },
        (x, y) => codedToViewport(x, y, current, g), undefined, false);
    }
    if ((layer?.preview || layer?.trace?.schema === 'vvc-ctu-1') && activePredictions) {
      const current = token;
      for (const list of [5, 6]) {
        if (plane === list || !(list === 5 ? activePredictions.mvL0 : activePredictions.mvL1)) continue;
        drawCtuGrid(ctx, result.width, result.height, { ...layer, plane: list, grid: false, translationOnly: true },
          (x, y) => codedToViewport(x, y, current, g));
      }
    }
    canvas.dataset.ctuSize = grid ? String(size) : '';
    if (selected?.picture === pictureId(result.picture)) {
      const b = selected.block;
      const a = codedToViewport(b.x, b.y, token, g), z = codedToViewport(b.x+b.width, b.y+b.height, token, g);
      ctx.lineWidth = 5;
      ctx.strokeStyle = '#161514';
      ctx.strokeRect(a.x, a.y, z.x-a.x, z.y-a.y);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#ffda52';
      ctx.strokeRect(a.x, a.y, z.x-a.x, z.y-a.y);
    }
    // Paint after all fills/edges so adjacent blocks cannot cover the text.
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
    ctx.strokeStyle = '#000'; ctx.fillStyle = '#fff'; ctx.lineWidth = 2.5;
    for (const label of textLabels) {
      ctx.save();
      ctx.translate(label.x, label.y);
      ctx.scale(label.scale, label.scale);
      ctx.strokeText(label.text, 0, 0);
      ctx.fillText(label.text, 0, 0);
      ctx.restore();
    }
    ctx.restore();
    canvas.hidden = false;
    canvas.dataset.picture = pictureId(result.picture);
    canvas.dataset.commit = String(token.commit);
    canvas.dataset.blocks = String(result.blocks.length);
    canvas.dataset.labels = String(textLabels.length);
    canvas.dataset.fill = fill;
    canvas.dataset.filter = highlight ? `${highlight.dimension}:${highlight.key}` : '';
    canvas.dataset.predictionPlane = hasIntraLayer ? activePredictions!.plane : '';
    const motionReady = result.codec === 'vvc' ? !!layer?.preview || layer?.trace?.schema === 'vvc-ctu-1' : hasInterLayer;
    canvas.dataset.predictionDetail = [
      hasIntraLayer && activePredictions!.intraDirections && 'intra',
      motionReady && activePredictions?.mvL0 && 'l0',
      motionReady && activePredictions?.mvL1 && 'l1',
    ].filter(Boolean).join(',');
    lastDraw = { result, geometry: signature, fill, boundaries, ctuGrid, filter, temporal, predictions: predSig };
    metrics.draws++;
    if (metrics.drawTimesMs.length >= 2048) metrics.drawTimesMs.shift();
    metrics.drawTimesMs.push(performance.now() - started);
    canvas.dataset.drawMs = metrics.drawTimesMs.at(-1)!.toFixed(1);
  };
  function findBlock(x: number, y: number) {
    if ((visible && canvas.hidden) || !result || !token || !geometry || x < 0 || y < 0 || x >= geometry.width || y >= geometry.height) return null;
    const rect = presentationRect(geometry);
    if (x < rect.x || y < rect.y || x >= rect.x + rect.width || y >= rect.y + rect.height) return null;
    const p = viewportToCoded(x, y, token, geometry);
    if (p.x < 0 || p.y < 0 || p.x >= result.width || p.y >= result.height) return null;
    if (!hitCells || hitCells.result !== result) {
      // Exact results cover the coded picture on a 4×4 grid. Build once on
      // demand so moving over dense partitions does not scan the frame.
      const columns = result.width / 4;
      const cells = new Uint32Array(columns * result.height / 4);
      let id = 0;
      for (const b of result.blocks) {
        id++;
        for (let row = b.y / 4; row < (b.y + b.height) / 4; row++) {
          const left = row * columns + b.x / 4;
          cells.fill(id, left, left + b.width / 4);
        }
      }
      hitCells = { result, columns, cells };
    }
    const cell = hitCells.cells[Math.floor(p.y / 4) * hitCells.columns + Math.floor(p.x / 4)];
    const block = result.blocks[cell - 1];
    return block ? { block, index: cell - 1, coded: p } : null;
  }
  function imageCenter() {
    return geometry ? { x: geometry.width / 2 + geometry.offsetX, y: geometry.height / 2 + geometry.offsetY } : null;
  }
  function setHoveredBlock(block: Pick<AnalysisBlock, 'x' | 'y' | 'width' | 'height'> | null) {
    if (!visible && result && selected?.picture === pictureId(result.picture)) block = selected.block;
    if (!block || (visible && (!boundaries || canvas.hidden)) || !token || !geometry) { hover.hidden = true; return; }
    const rect = presentationRect(geometry);
    const a = codedToViewport(block.x, block.y, token, geometry);
    const b = codedToViewport(block.x + block.width, block.y + block.height, token, geometry);
    const left = Math.max(0, rect.x), top = Math.max(0, rect.y);
    const width = Math.min(geometry.width, rect.x + rect.width) - left;
    const height = Math.min(geometry.height, rect.y + rect.height) - top;
    hover.style.left = `${left}px`;
    hover.style.top = `${top}px`;
    hover.style.width = `${width}px`;
    hover.style.height = `${height}px`;
    edge.style.left = `${Math.min(a.x, b.x) - left}px`;
    edge.style.top = `${Math.min(a.y, b.y) - top}px`;
    edge.style.width = `${Math.abs(a.x - b.x)}px`;
    edge.style.height = `${Math.abs(a.y - b.y)}px`;
    hover.hidden = false;
  }
  const offGeometry = observePresentationGeometry(source, (g) => {
    geometry = g;
    draw();
    geometryChanged?.();
  });
  const offFrame = session.subscribePresentedFrames((changed, next) => {
    if (changed !== slot) return;
    const samePicture =
      token?.generation === next.generation &&
      token?.picture &&
      next.picture &&
      pictureId(token.picture) === pictureId(next.picture);
    if (!samePicture) clear();
    token = next;
    metrics.presentations++;
    const hit = session.cachedBitstreamAnalysis(slot, next);
    if (hit) {
      metrics.cacheHits++;
      result = hit;
      draw();
    } else clear();
  });
  const offState = session.subscribe(() => {
    const next = session.getPresentedFrame(slot);
    if (
      !next ||
      next.commit !== token?.commit ||
      next.generation !== token?.generation
    ) {
      clear();
      token = next;
    }
    const hit=session.cachedBitstreamAnalysis(slot,next ?? undefined);
    if(!hit)clear();else if(result!==hit){result=hit;draw();}

  });
  return {
    setSelection(frame: ReadonlyAnalysisResult, block?: AnalysisBlock) {
      if (block && selected?.block === block) return;
      selected = block ? { picture: pictureId(frame.picture), block } : undefined;
      lastDraw = null;
      draw();
    },
    setCtu(value: ReadonlyAnalysisResult, layer: CtuLayer | null) {
      const native = new Map<number, import('../../../../shared/analysis/bitstream/vvc-blocks.ts').VvcBlock>();
      if (layer?.trace?.schema === 'vvc-ctu-1') {
        for (const row of layer.trace.blocks) native.set(row[1] * value.width + row[0], row);
      }
      ctuLayer = layer ? { picture: pictureId(value.picture), layer, native } : undefined;
      lastDraw = null;
      draw();
    },
    setResult(value: ReadonlyAnalysisResult) {
      const current = session.getPresentedFrame(slot);
      if (
        !current ||
        current.commit !== token?.commit ||
        current.generation !== token?.generation ||
        !current.picture ||
        pictureId(current.picture) !== pictureId(value.picture)
      )
        return;
      result = session.cachedBitstreamAnalysis(slot, current);
      draw();
    },
    setDisplay(value: {
      visible?: boolean;
      fill: FillMode;
      boundaries: boolean;
      ctuGrid: boolean;
      filter?: BlockFilter | null;
      predictions?: PredictionOverlayOptions | null;
    }) {
      visible = value.visible ?? true;
      filter = value.filter ?? null;
      fill = value.fill;
      boundaries = value.boundaries;
      if (!boundaries) hover.hidden = true;
      ctuGrid = value.ctuGrid;
      predictions = value.predictions ?? null;
      draw();
    },
    timing: () => canvas.hidden ? undefined : { renderer: canvas.dataset.renderer, ms: canvas.dataset.drawMs },
    ready: () => visible ? !canvas.hidden : !!result && !!geometry && !!token,
    hit: (x: number, y: number) => findBlock(x, y)?.block ?? null,
    hitWithDisplacement(x: number, y: number) {
      const center = imageCenter(), hit = center && findBlock(x, y);
      return center && hit ? {...hit, displacement: {x: x - center.x, y: y - center.y}} : null;
    },
    hitDisplacement(point: Point) {
      const center = imageCenter();
      return center ? findBlock(center.x + point.x, center.y + point.y) : null;
    },
    setHoveredBlock,
    setOpacity(value: number) {
      canvas.style.opacity = hover.style.opacity = String(value);
    },
    dispose() {
      offFrame();
      offState();
      offGeometry();
      gpu?.dispose();
      canvas.remove();
      hover.remove();
    },
  };
}

export type ReturnOverlay = ReturnType<typeof createAnalysisOverlay>;
