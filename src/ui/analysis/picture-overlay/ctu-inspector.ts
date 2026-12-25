import { vvcDetail } from '../../../../shared/analysis/bitstream/vvc-blocks.ts';
import type { ReadonlyAnalysisResult } from '../../../../shared/analysis/bitstream/contract.ts';
import type { CodingFeatures } from '../../../../shared/media/codecs/coding-features.ts';
import { ctuAt, parseTrace, type SaoTrace } from '../../../../shared/analysis/bitstream/ctu.ts';
import { describeIntraRecord, describeInterRecord, intraDirectionVector, type IntraFrame } from './prediction-model.ts';
import type { InterFrame } from './inter-prediction.ts';
import { msg, t } from '../../../i18n.ts';
import { colors, types, component, drawCtuGrid, depthColors, vvcLayers, type CtuLayer } from './ctu-grid.ts';

const fmt = (record: object) => Object.entries(record).filter(([, v]) => v !== undefined)
  .map(([key, value]) => key + '  ' + (value ?? '—')).join('\n');

export function inspectCtu(frame: ReadonlyAnalysisResult, name: string, features: CodingFeatures | undefined,
  initial: {x: number; y: number}, signal: AbortSignal, apply: (layer: CtuLayer | null) => void, previous?: CtuLayer) {
  const dialog = document.createElement('dialog');
  dialog.className = 'ctu-inspector';
  dialog.innerHTML = `<header><strong></strong><button type="button">×</button></header>
    <section><div><nav><button type="button">CTU</button><button type="button">+</button>
    <select><option>CU</option><option>SAO Y</option><option>SAO Cb</option><option>SAO Cr</option></select>
    <button type="button">JSON ↓</button><label>SAO JSON ↑<input type="file" accept=".json" hidden></label><button type="button"></button><button type="button"></button></nav>
    <canvas></canvas><output></output><details hidden><summary></summary><pre></pre></details></div><aside><pre></pre><div></div></aside></section>`;
  const canvas = dialog.querySelector('canvas')!;
  const ctx = canvas.getContext('2d')!;
  const text = dialog.querySelector('aside pre')!;
  const tree = dialog.querySelector('aside div')!;
  const [close, grid, zoom, save, overlay, clear] = dialog.querySelectorAll('button');
  const file = dialog.querySelector('input')!;
  const layer = dialog.querySelector('select')!;
  const vvc = frame.codec === 'vvc';
  if (vvc) {
    for (const name of vvcLayers) layer.add(new Option(name));
    file.parentElement!.firstChild!.textContent = 'VVdeC JSON ↑';
  }
  const status = dialog.querySelector('output')!;
  const sets = frame.containerHeader?.parameterSets ?? features?.parameterSets ?? [];
  const config = frame.containerHeader?.parameterSets ? 'Config #' + frame.picture.configuration : t(msg('ctu.initial', '初始配置'));
  const sizes = new Set(sets.filter(s => s.kind === 'SPS' && (!s.codedWidth || s.codedWidth === frame.width) &&
    (!s.codedHeight || s.codedHeight === frame.height)).map(s => s.ctuSize));
  const configured = sizes.size === 1 ? [...sizes][0] : undefined;
  let size = frame.codec === 'h264' || !configured || ![16, 32, 64, 128].includes(configured) ? undefined : configured;
  let point = initial, showGrid = true, focus = false;
  let trace = previous?.trace;
  if (previous) { size = previous.size; layer.selectedIndex = previous.plane; showGrid = previous.grid; }
  let complete = false;
  let intra: IntraFrame | undefined, inter: InterFrame | undefined;
  let view = { x: 0, y: 0, width: frame.width, height: frame.height };
  const title = name + '  ·  ' + frame.codec.toUpperCase() + '  ·  AU ' + frame.picture.au + '  ·  ' + frame.width + '×' + frame.height;
  dialog.querySelector('strong')!.textContent = title;
  dialog.setAttribute('aria-label', title);
  close.title = t(msg('ctu.close', '关闭检查器'));
  zoom.title = t(msg('ctu.zoom', '放大选中的 CTU'));
  file.parentElement!.hidden = frame.codec === 'h264';
  const help = dialog.querySelector('details')!;
  help.hidden = frame.codec === 'h264';
  help.querySelector('summary')!.textContent = vvc ? t(msg('ctu.vvcHelp', '如何采集 VVC 划分、变换、运动场和滤波参数？')) : t(msg('ctu.help', '如何采集 HEVC 语法和 SAO 参数？'));
  help.querySelector('pre')!.textContent = `bash scripts/${frame.codec}-inspect/build.sh\npython3 scripts/${frame.codec}-inspect/export.py VIDEO ` +
    frame.picture.au + ' > trace.json';
  layer.setAttribute('aria-label', vvc ? 'CU / SAO / TU / MV / MTT / ALF' : 'CU / SAO');
  save.title = t(msg('ctu.export', '导出选中块和已载入的分析数据'));
  overlay.textContent = t(msg('ctu.overlay', '叠加到画面'));
  clear.textContent = t(msg('ctu.clear', '清除叠加'));
  clear.disabled = !previous;
  overlay.onclick = () => {
    if (size) apply({ size, plane: layer.selectedIndex, grid: showGrid, trace });
    dialog.close();
  };
  clear.onclick = () => { apply(null); dialog.close(); };
  close.onclick = () => dialog.close();
  const stop = () => dialog.close();
  signal.addEventListener('abort', stop, { once: true });
  dialog.onclose = () => {
    signal.removeEventListener('abort', stop);
    dialog.remove();
  };
  dialog.onkeydown = e => e.stopPropagation();
  document.body.append(dialog);
  dialog.showModal();

  function branch(label: string, content: string) {
    const details = document.createElement('details'), summary = document.createElement('summary'), pre = document.createElement('pre');
    summary.textContent = label;
    pre.textContent = content;
    details.append(summary, pre);
    tree.append(details);
  }
  function syntax() {
    tree.replaceChildren();
    for (const set of sets) branch(set.kind + ' #' + set.id + ' · ' + config, fmt(set));
    for (const n of frame.nalus ?? []) {
      const { slice, ...nal } = n;
      branch((slice ? 'Slice Header' : 'NAL') + ' · ' + n.type + ' @' + n.offset,
        fmt(nal) + '\n' + fmt({ ...slice, prefixHash: undefined }));
    }
    for (const group of trace?.syntax ?? []) branch(group.title + (group.packet < 0 ? '' : ' · AU ' + group.packet), group.fields.join('\n'));
  }

  function draw() {
    const b = frame.blocks.find(r => point.x >= r.x && point.y >= r.y && point.x < r.x+r.width && point.y < r.y+r.height);
    if (!b) return;
    const ctu = size ? ctuAt(frame, size, point.x, point.y) : null;
    view = focus && ctu ? { x: ctu.col * ctu.size, y: ctu.row * ctu.size, width: ctu.size, height: ctu.size }
      : { x: 0, y: 0, width: frame.width, height: frame.height };
    const scale = Math.min(1800 / view.width, 1100 / view.height);
    canvas.width = Math.round(view.width * scale);
    canvas.height = Math.round(view.height * scale);
    ctx.setTransform(scale, 0, 0, scale, -view.x * scale, -view.y * scale);
    grid.disabled = zoom.disabled = !size;
    grid.setAttribute('aria-pressed', String(showGrid && !!size));
    zoom.textContent = focus ? '−' : '+';
    layer.disabled = !trace;
    ctx.lineWidth = 1 / scale;
    for (const block of frame.blocks) {
      if (block.x < view.x || block.y < view.y || block.x >= view.x + view.width || block.y >= view.y + view.height) continue;
      ctx.fillStyle = { intra: '#9073d4', skip: '#344968', inter: '#147d81' }[block.mode];
      ctx.fillRect(block.x, block.y, block.width, block.height);
      ctx.strokeStyle = '#152334';
      ctx.strokeRect(block.x, block.y, block.width, block.height);
    }
    const plane = layer.selectedIndex;
    overlay.disabled = !size || (!showGrid && !plane);
    if (size && (showGrid || plane)) {
      ctx.save();
      ctx.resetTransform();
      drawCtuGrid(ctx, frame.width, frame.height, { size, plane, grid: showGrid, trace },
        (x, y) => ({ x: (x-view.x)*scale, y: (y-view.y)*scale }), focus ? ctu?.address : undefined);
      ctx.restore();
    }
    ctx.lineWidth = 4 / scale;
    ctx.strokeStyle = '#ffda52';
    ctx.strokeRect(b.x, b.y, b.width, b.height);
    const refs = frame.references;
    const lines = [fmt({ AU: frame.picture.au, POC: refs?.poc, type: refs?.frameType, PTS_µs: frame.sourcePtsUs,
      DTS_µs: frame.sourceDtsUs ?? null, QP: frame.qp.mean?.toFixed(2) ?? null, blocks: frame.blocks.length }),
      ...(refs?.edges ?? []).map(e => 'L' + e.list + ' → AU ' + e.au)];
    if (ctu) lines.push('\nCTU  ·  ' + (trace ? (vvc ? 'VVdeC' : 'libde265') : config), fmt(ctu));
    lines.push('\n' + (frame.codec === 'h264' ? 'MB' : 'CU'), fmt(b));
    const native = trace?.schema === 'vvc-ctu-1' ? trace : null;
    const row = native?.blocks.find(([x, y]) => x === b.x && y === b.y);
    const detail = row && vvcDetail(row, point);
    if (detail) {
      const { tu, motion, ...cu } = detail;
      lines.push(cu.split, fmt({ ...cu, split: undefined }), '\nTU · Y', fmt(tu));
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2/scale;
      ctx.strokeRect(tu.x, tu.y, tu.width, tu.height);
      if (motion) {
        lines.push('\nMV · 4×4  (' + motion.x + ', ' + motion.y + ')');
        ctx.strokeStyle = '#ff9940';
        ctx.strokeRect(motion.x, motion.y, 4, 4);
        for (const [i, mv] of [motion.l0, motion.l1].entries()) if (mv) {
          lines.push('L' + i + '[' + mv.index + '] → POC ' + mv.poc + '  (' + mv.dx + ', ' + mv.dy + ') px');
          arrow(mv.dx, mv.dy, i ? '#ff93de' : '#57ffff', { x: motion.x, y: motion.y, width: 4, height: 4 });
        }
      }
    }
    const record = inter?.recordAt(point);
    const y = intra?.recordAt('Y', point), chroma = intra?.recordAt('CbCr', point);
    function arrow(dx: number, dy: number, color: string, rect: { x: number; y: number; width: number; height: number }) {
      if (!dx && !dy) return;
      ctx.save();
      ctx.translate(rect.x + rect.width/2, rect.y + rect.height/2);
      ctx.rotate(Math.atan2(dy, dx));
      const length = Math.hypot(dx, dy);
      const tip = Math.min(length/2, 10/scale);
      ctx.strokeStyle = color;
      ctx.lineWidth = 3/scale;
      ctx.beginPath();
      ctx.moveTo(0, 0); ctx.lineTo(length, 0);
      ctx.lineTo(length-tip, -tip); ctx.moveTo(length, 0); ctx.lineTo(length-tip, tip);
      ctx.stroke();
      ctx.restore();
    }
    for (const r of [y, chroma]) if (r) {
      const info = describeIntraRecord(frame.codec, r);
      lines.push('\nPU ' + r.components + ' · ' + info.modeText, info.tags.join(' '), fmt(r));
      const v = intraDirectionVector(frame.codec, r);
      if (v) {
        lines.push('θ ↻  ' + (Math.atan2(v.dy, v.dx)*180/Math.PI).toFixed(2) + '°');
        const d = Math.min(r.width, r.height) * .45;
        if (r === y) arrow(v.dx*d, v.dy*d, '#fff', r);
      }
    }
    if (record) {
      const { l0, l1, ...rest } = record;
      lines.push('\nPU · ' + describeInterRecord(frame.codec, record).join(' '), fmt(rest));
      for (const [i, mv] of [l0, l1].entries()) if (mv) {
        const dx = mv.x/mv.denominator, dy = mv.y/mv.denominator;
        lines.push('L' + i + ' → AU ' + mv.au + '  (' + dx + ', ' + dy + ') px', '|MV| ' + Math.hypot(dx, dy).toFixed(2));
        arrow(dx, dy, i ? '#ff93de' : '#57ffff', record);
      }
    }
    if (!record && !y && !chroma) lines.push(complete ? t(msg('ctu.noPu', '当前块没有可用的预测明细')) :
      t(msg('ctu.loading', '正在读取预测明细…')));
    const cell = ctu && trace?.cells[ctu.address];
    if (cell) {
      lines.push('\nSAO · Merge ' + ['—', '←', '↑'][cell[0]]);
      for (const [i, label] of ['Y', 'Cb', 'Cr'].entries()) {
        const k = 1 + i*6;
        lines.push(label + '  ' + types[component(cell, k)] + (cell[k] === 1 ? ' @' + cell[k+1] : ''));
        if (cell[k]) lines.push('Δ  ' + cell.slice(k+2, k+6).join('  '));
      }
    }
    if (ctu && native) {
      const [Y, Cb, Cr, filter] = native.alf[ctu.address];
      lines.push('\nALF', fmt({ Y, Cb, Cr, filter: Y ? filter : null }));
    }
    text.textContent = lines.join('\n');
    status.replaceChildren();
    const legend = plane === 7 ? depthColors.map((_, i) => 'MTT ' + i + (i === 5 ? '+' : '')) : types;
    if (plane === 4) status.textContent = t(msg('ctu.tuLegend', '黄色 亮度 CBF = 1 · 浅蓝 亮度 CBF = 0'));
    else if (plane === 5 || plane === 6) status.textContent = t(msg('ctu.mvLegend', '箭头按相同运动信息的连续区域抽样，点击查看 4×4 子块的实际位移。'));
    else if (plane === 8) status.textContent = t(msg('ctu.alfLegend', '青色 亮度 ALF 开启 · 蓝灰 关闭'));
    else if (plane) legend.forEach((label, index) => {
      const tag = document.createElement('span');
      tag.style.background = (plane === 7 ? depthColors : colors)[index];
      tag.textContent = label;
      status.append(tag);
    });
    else status.textContent = t(msg('ctu.legend', '紫色 帧内 · 青色 帧间 · 蓝灰 跳过 · 点击选择块'));
    save.onclick = () => {
      const data = { picture: frame.picture, sourcePtsUs: frame.sourcePtsUs, ctu, block: b, vvc: detail, y, chroma, inter: record, sets, nalus: frame.nalus, trace };
      const link = document.createElement('a');
      link.download = 'AU-' + frame.picture.au + '.json';
      link.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
  }
  canvas.onclick = e => {
    const r = canvas.getBoundingClientRect();
    const x = view.x + (e.clientX-r.left) * view.width/r.width, y = view.y + (e.clientY-r.top) * view.height/r.height;
    if (x < frame.width && y < frame.height) { point = { x, y }; draw(); }
  };
  zoom.onclick = () => { focus = !focus; draw(); };
  grid.onclick = () => { showGrid = !showGrid; draw(); };
  layer.onchange = draw;
  file.onchange = async () => {
    const input = file.files?.[0];
    if (!input) return;
    try {
      if (input.size > (vvc ? 32 : 8) * 1024 * 1024) throw Error('size');
      const result = parseTrace(await input.text(), frame);
      if (!dialog.open) return;
      trace = result;
      size = trace.size;
      layer.selectedIndex = vvc ? 4 : 1;
      syntax();
      draw();
    } catch {
      status.textContent = vvc ? t(msg('ctu.vvcInvalid', '无法导入，请核对 VVC 源文件、AU、块结构和采集数据（上限 32 MiB）。')) :
        t(msg('ctu.invalid', '无法导入，请核对 HEVC 源文件、AU 和采集数据（上限 8 MiB）。'));
    } finally { file.value = ''; }
  };
  syntax();
  draw();
  return { dialog, update(a?: IntraFrame, b?: InterFrame, done = false) {
    complete = done;
    intra = a;
    inter = b;
    if (dialog.open) draw();
  } };
}
