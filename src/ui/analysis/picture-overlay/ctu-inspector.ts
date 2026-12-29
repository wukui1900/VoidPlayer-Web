import { vvcDetail, type VvcBlock } from '../../../../shared/analysis/bitstream/vvc-blocks.ts';
import type { AnalysisBlock, ReadonlyAnalysisResult } from '../../../../shared/analysis/bitstream/contract.ts';
import type { CodingFeatures } from '../../../../shared/media/codecs/coding-features.ts';
import { ctuAt, parseTrace, type SaoTrace } from '../../../../shared/analysis/bitstream/ctu.ts';
import { describeIntraRecord, describeInterRecord, intraDirectionVector, type IntraFrame } from './prediction-model.ts';
import type { InterFrame } from './inter-prediction.ts';
import { msg, t } from '../../../i18n.ts';
import { predictionType, predictionColors } from './block-display.ts';
import { pictureCtuSize, colors, types, component, drawCtuGrid, depthColors, vvcLayers, type CtuLayer } from './ctu-grid.ts';

const fmt = (record: object) => Object.entries(record).filter(([, v]) => v !== undefined)
  .map(([key, value]) => key + '  ' + (value ?? '—')).join('\n');

export function inspectCtu(frame: ReadonlyAnalysisResult, name: string, features: CodingFeatures | undefined,
  initial: {x: number; y: number}, signal: AbortSignal, apply: (layer: CtuLayer | null) => void, select: (block: AnalysisBlock) => void, previous?: CtuLayer) {
  const sidebar = document.createElement('aside');
  sidebar.className = 'ctu-inspector';
  sidebar.innerHTML = `<header><strong></strong><button type="button">×</button></header>
    <section><div class="ctu-summary" aria-live="polite"></div>
    <form class="ctu-jump"><label>X <input type="number" min="0" required></label><label>Y <input type="number" min="0" required></label><button type="submit"></button></form>
    <nav><button type="button">CTU</button><button type="button">+</button>
    <select><option>CU</option><option>SAO Y</option><option>SAO Cb</option><option>SAO Cr</option></select>
    </nav><canvas tabindex="0"></canvas><output></output><small></small><div class="vvdec-state" role="status"></div><div class="ctu-fields"></div><nav><button type="button">JSON ↓</button><label>SAO JSON ↑<input type="file" accept=".json" hidden></label><button type="button"></button><button type="button"></button></nav>
    <details hidden><summary></summary><pre></pre></details><div class="ctu-syntax"></div></section>`;
  const canvas = sidebar.querySelector('canvas')!;
  const ctx = canvas.getContext('2d')!;
  const progress = sidebar.querySelector('.vvdec-state')!;
  const summary = sidebar.querySelector('.ctu-summary')!;
  const fields = sidebar.querySelector('.ctu-fields')!;
  const tree = sidebar.querySelector('.ctu-syntax')!;
  const [close, jump, grid, zoom, save, overlay, clear] = sidebar.querySelectorAll('button');
  const file = sidebar.querySelector<HTMLInputElement>('input[type=file]')!;
  const form = sidebar.querySelector('form')!;
  const [xInput, yInput] = form.querySelectorAll('input');
  xInput.max = String(frame.width - 1);
  yInput.max = String(frame.height - 1);
  jump.textContent = t(msg('ctu.jump', '定位'));
  canvas.title = t(msg('ctu.neighbors', '点击选块，方向键跳到相邻块'));
  canvas.setAttribute('aria-label', canvas.title);
  form.onsubmit = e => {
    e.preventDefault();
    point = { x: xInput.valueAsNumber, y: yInput.valueAsNumber };
    draw();
    canvas.focus();
  };
  layerActions();
  function layerActions() {
    const actions = document.createElement('nav');
    actions.className = 'ctu-actions';
    actions.append(overlay, clear);
    canvas.after(actions);
  }
  const layer = sidebar.querySelector('select')!;
  const vvc = frame.codec === 'vvc';
  if (vvc) {
    for (const name of vvcLayers) layer.add(new Option(name));
    file.parentElement!.firstChild!.textContent = 'VVdeC JSON ↑';
  }
  const status = sidebar.querySelector('output')!;
  const sets = frame.containerHeader?.parameterSets ?? features?.parameterSets ?? [];
  const config = frame.containerHeader?.parameterSets ? 'Config #' + frame.picture.configuration : t(msg('ctu.initial', '初始配置'));
  let size = pictureCtuSize(frame, features);
  let point = initial, showGrid = true, focus = !!size;
  let trace = previous?.trace;
  let indexed: SaoTrace | undefined;
  const native = new Map<number, VvcBlock>();
  let lastIndex = -1;
  if (previous) { size = previous.size; layer.selectedIndex = previous.plane; showGrid = previous.grid; }
  let complete = false;
  let intra: IntraFrame | undefined, inter: InterFrame | undefined;
  let view = { x: 0, y: 0, width: frame.width, height: frame.height };
  const title = name + '  ·  ' + frame.codec.toUpperCase() + '  ·  AU ' + frame.picture.au + '  ·  ' + frame.width + '×' + frame.height;
  sidebar.querySelector('strong')!.textContent = title;
  sidebar.setAttribute('aria-label', title);
  sidebar.querySelector('small')!.textContent = t(msg('ctu.gestures', '左键选块 · Ctrl + 左键拖动画笔'));
  close.title = t(msg('ctu.close', '关闭检查器'));
  close.setAttribute('aria-label', close.title);
  zoom.title = t(msg('ctu.zoom', '放大选中的 CTU'));
  file.parentElement!.hidden = frame.codec === 'h264';
  const help = sidebar.querySelector('details')!;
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
    clear.disabled = false;
  };
  clear.onclick = () => { apply(null); clear.disabled = true; };
  function stop() {
    if (!sidebar.isConnected) return;
    signal.removeEventListener('abort', stop);
    document.removeEventListener('keydown', escape);
    sidebar.remove();
    sidebar.dispatchEvent(new Event('close'));
  }
  function escape(e: KeyboardEvent) {
    if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector(':modal')) stop();
  }
  close.onclick = stop;
  signal.addEventListener('abort', stop, { once: true });
  document.addEventListener('keydown', escape, { signal });
  document.querySelector('.comparison')!.append(sidebar);

  const categories = ['General', 'Size', 'PU', 'TU', 'MV', 'SAO', 'ALF'] as const;
  type Category = typeof categories[number];
  const sections = new Map<Category, HTMLElement>();
  function group(category: Category, values: object, title = '') {
    const rows = document.createElement('dl');
    for (const [key, value] of Object.entries(values)) {
      if (!value || value === '0' || value === '0.00' || value === '—' || value === 'off' || value === 'OFF') continue;
      const term = document.createElement('dt'), cell = document.createElement('dd');
      term.textContent = key;
      cell.textContent = String(value);
      rows.append(term, cell);
    }
    if (!rows.childElementCount) return;
    let section = sections.get(category);
    if (!section) {
      section = document.createElement('section');
      const heading = document.createElement('h4');
      heading.textContent = category;
      section.append(heading);
      sections.set(category, section);
    }
    if (title) {
      const caption = document.createElement('strong');
      caption.textContent = title;
      section.append(caption);
    }
    section.append(rows);
  }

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
    const index = frame.blocks.findIndex(r => point.x >= r.x && point.y >= r.y && point.x < r.x+r.width && point.y < r.y+r.height);
    const b = frame.blocks[index];
    if (!b) return;
    if (indexed !== trace) {
      indexed = trace;
      native.clear();
      if (trace?.schema === 'vvc-ctu-1') {
        for (const row of trace.blocks) native.set(row[1] * frame.width + row[0], row);
      }
    }
    if (!form.contains(document.activeElement)) {
      xInput.value = String(Math.floor(point.x));
      yInput.value = String(Math.floor(point.y));
    }
    canvas.onkeydown = event => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const next = { x: Math.floor(point.x), y: Math.floor(point.y) };
      switch (event.key) {
        case 'ArrowLeft': next.x = b.x - 1; break;
        case 'ArrowRight': next.x = b.x + b.width; break;
        case 'ArrowUp': next.y = b.y - 1; break;
        case 'ArrowDown': next.y = b.y + b.height; break;
        default: return;
      }
      event.stopPropagation();
      event.preventDefault();
      if (next.x < 0 || next.y < 0 || next.x >= frame.width || next.y >= frame.height) return;
      point = next;
      draw();
    };
    if (index !== lastIndex) {
      lastIndex = index;
      select(b);
    }
    const ctu = size ? ctuAt(frame, size, point.x, point.y, native) : null;
    view = focus && ctu ? { x: ctu.col * ctu.size, y: ctu.row * ctu.size, width: ctu.size, height: ctu.size }
      : { x: 0, y: 0, width: frame.width, height: frame.height };
    const scale = Math.min(720 / view.width, 540 / view.height);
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
      ctx.fillStyle = predictionColors[predictionType(block, inter, native.get(block.y*frame.width+block.x))];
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
    ctx.lineWidth = 8 / scale;
    ctx.strokeStyle = '#14191e';
    ctx.strokeRect(b.x, b.y, b.width, b.height);
    ctx.lineWidth = 5 / scale;
    ctx.strokeStyle = '#ffda52';
    ctx.strokeRect(b.x, b.y, b.width, b.height);
    const refs = frame.references;
    const row = native.get(b.y * frame.width + b.x);
    const detail = row && vvcDetail(row, point);
    const type = predictionType(b, inter, row, point);
    const typeName = type === 'special' ? 'INTRA · ' + [row?.[17] && 'LFNST', row?.[13] && 'MIP', row?.[15].some(tu => tu[5]) && 'MTS'].filter(Boolean).join(' + ') : type.toUpperCase();
    const unit = frame.codec === 'h264' ? 'MB' : 'CU';
    const qp = b.qp ?? row?.[4] ?? '—';
    const chip = document.createElement('i');
    chip.style.background = predictionColors[type];
    summary.replaceChildren(chip, unit + ' #' + index + ' · ' + b.width + '×' + b.height + ' · ' + typeName + ' · QP ' + qp);
    fields.replaceChildren();
    sections.clear();
    group('General', { [unit]: '#' + index, AU: '#' + frame.picture.au, POC: refs?.poc, type: refs?.frameType,
      prediction: typeName, QP: qp, LFNST: row?.[17],
      [t(msg('ctu.source', '数据来源'))]: trace ? (vvc ? 'VVdeC 3.0 + WASM' : 'libde265 + WASM') : 'WASM',
    });
    group('Size', { [unit]: b.width + '×' + b.height, split: detail?.split, MTT: detail?.mttDepth,
      [t(msg('ctu.position', '左上角'))]: b.x + ', ' + b.y,
      [t(msg('ctu.sample', '选中像素'))]: Math.floor(point.x) + ', ' + Math.floor(point.y),
      CTU: ctu ? '#' + ctu.address + '  (' + ctu.col + ', ' + ctu.row + ')' : undefined,
      [vvc ? 'QT' : t(msg('ctu.depth', '深度'))]: b.depth,
      [t(msg('ctu.bits', '估算比特'))]: b.bits,
      [t(msg('ctu.density', '估算 bit/像素'))]: b.bits === undefined ? undefined : (b.bits / (b.width * b.height)).toFixed(3),
      [t(msg('ctu.share', 'CTU 码量占比'))]: b.bits !== undefined && ctu?.estimatedBits ?
        (100 * b.bits / ctu.estimatedBits).toFixed(1) + '%' : undefined,
      'ΔQP · CTU': typeof qp === 'number' && ctu && ctu.meanQP !== null && ctu.qpPixels === ctu.pixels ?
        (qp - ctu.meanQP).toFixed(2) : undefined,
    });
    if (detail) {
      const { tu, motion, split, mttDepth, lfnst, ...cu } = detail;
      group('PU', cu, 'VVC');
      group('TU', tu, 'Y');
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2/scale;
      ctx.strokeRect(tu.x, tu.y, tu.width, tu.height);
      if (motion) {
        const location = 'MV · 4×4  (' + motion.x + ', ' + motion.y + ')';
        ctx.strokeStyle = '#ff9940';
        ctx.strokeRect(motion.x, motion.y, 4, 4);
        for (const [i, mv] of [motion.l0, motion.l1].entries()) if (mv) {
          group('MV', { POC: mv.poc, MV: '(' + mv.dx + ', ' + mv.dy + ') px' }, location + ' · L' + i + '[' + mv.index + ']');
          arrow(mv.dx, mv.dy, i ? '#0066ff' : '#ff0000', b);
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
      const tip = Math.max(5/scale, Math.min(length/2, 10/scale));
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
      const v = intraDirectionVector(frame.codec, r);
      group('PU', {
        'θ ↻': v ? (Math.atan2(v.dy, v.dx)*180/Math.PI).toFixed(2) + '°' : undefined,
        tools: info.tags.join(' ') || undefined, ...r,
      }, r.components + ' · ' + info.modeText);
      if (v) {
        const d = Math.min(r.width, r.height) * .45;
        if (r === y) arrow(v.dx*d, v.dy*d, '#fff', r);
      }
    }
    if (record) {
      const { l0, l1, ...rest } = record;
      group('PU', rest, describeInterRecord(frame.codec, record).join(' '));
      for (const [i, mv] of [l0, l1].entries()) if (mv) {
        const dx = mv.x/mv.denominator, dy = mv.y/mv.denominator;
        group('MV', {
          MV: '(' + mv.x + ', ' + mv.y + ') / ' + mv.denominator,
          Δ: '(' + dx + ', ' + dy + ') px', '|MV|': Math.hypot(dx, dy).toFixed(2) + ' px',
        }, 'L' + i + ' → AU ' + mv.au);
        arrow(dx, dy, i ? '#0066ff' : '#ff0000', record);
      }
    }
    if (!detail && !record && !y && !chroma) fields.append(complete ? t(msg('ctu.noPu', '当前块没有可用的预测明细')) :
      t(msg('ctu.loading', '正在读取预测明细…')));
    if (row && row[16].length > 1) {
      const list = document.createElement('details'), title = document.createElement('summary');
      title.textContent = 'MV · 4×4 · ' + row[16].length;
      list.append(title);
      let cell = 0;
      for (const run of row[16]) {
        const line = document.createElement('div');
        const refs = [1,5].filter(k => run[k] >= 0).map(k =>
          'L' + (k === 1 ? 0 : 1) + '[' + run[k] + '] POC ' + run[k+1] + ' (' + run[k+2]/16 + ', ' + run[k+3]/16 + ') px');
        line.textContent = '#' + cell + ' × ' + run[0] + ' · ' + refs.join(' / ');
        list.append(line);
        cell += run[0];
      }
      sections.get('MV')?.append(list);
    }
    const cell = ctu && trace?.cells[ctu.address];
    if (cell) {
      const sao: Record<string, string> = {};
      for (const [i, label] of ['Y', 'Cb', 'Cr'].entries()) {
        const k = 1 + i*6;
        if (!cell[k]) continue;
        sao[label] = types[component(cell, k)] + (cell[k] === 1 ? ' @' + cell[k+1] : '') +
          (cell[k] ? ' · Δ ' + cell.slice(k+2, k+6).join(', ') : '');
      }
      group('SAO', { Merge: ['—', '←', '↑'][cell[0]], ...sao });
    }
    if (ctu && trace?.schema === 'vvc-ctu-1') {
      const [Y, Cb, Cr, filter] = trace.alf[ctu.address];
      group('ALF', { Y, Cb, Cr, filter: Y ? filter : null });
    }
    for (const key of categories) {
      const section = sections.get(key);
      if (section) fields.append(section);
    }
    // TU outlines may coincide with the entire CU. Keep the selected pixel visible.
    ctx.beginPath();
    ctx.arc(point.x, point.y, 6 / scale, 0, Math.PI * 2);
    ctx.fillStyle = '#ffda52';
    ctx.fill();
    ctx.lineWidth = 2 / scale;
    ctx.strokeStyle = '#14191e';
    ctx.stroke();
    status.replaceChildren();
    const legend = plane === 7 ? depthColors.map((_, i) => 'MTT ' + i + (i === 5 ? '+' : '')) : types;
    if (plane === 4) status.textContent = t(msg('ctu.tuLegend', '黄色 亮度 CBF = 1 · 浅蓝 亮度 CBF = 0'));
    else if (plane === 5 || plane === 6) status.textContent = t(msg('ctu.mvTips', '箭头尖端表示实际位移，点击查看 4×4 运动信息。'));
    else if (plane === 8) status.textContent = t(msg('ctu.alfLegend', '青色 亮度 ALF 开启 · 蓝灰 关闭'));
    else if (plane) legend.forEach((label, index) => {
      const tag = document.createElement('span');
      tag.style.background = (plane === 7 ? depthColors : colors)[index];
      tag.textContent = label;
      status.append(tag);
    });
    else for (const [label, color] of Object.entries(predictionColors)) {
      if (label === 'ibc' && !vvc) continue;
      const dot = document.createElement('i');
      dot.style.background = color;
      status.append(dot, label === 'special' ? t(msg('bitstream.specialIntra','特殊帧内')) : label.toUpperCase());
    }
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
      if (!sidebar.isConnected) return;
      progress.textContent = '';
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
  return { sidebar, close: stop,
    loadingTrace() { progress.textContent = t(msg('ctu.vvLoading', 'VVdeC 正在分析当前帧…')); },
    setTrace(value?: SaoTrace) {
      if (trace || !sidebar.isConnected) return;
      if (!value) {
        progress.textContent = t(msg('ctu.vvFailed', 'VVdeC 分析不可用，可手动导入 JSON。'));
        return;
      }
      progress.textContent = '';
      trace = value;
      size = value.size;
      focus = true;
      syntax();
      draw();
    },
    select(next: typeof initial) { point = next; draw(); }, update(a?: IntraFrame, b?: InterFrame, done = false) {
    complete = done;
    intra = a;
    inter = b;
    if (sidebar.isConnected) draw();
  } };
}
