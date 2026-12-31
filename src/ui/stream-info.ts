import { frameLabel, resolveFrameLabel } from './analysis/frame-label.ts';
import { naluName } from '../../shared/analysis/bitstream/diagrams.ts';
import { regionStats } from '../../shared/analysis/bitstream/visualization.ts';
import type { ReviewSession } from '../session.ts';
import type { Slot } from '../../shared/review/model.ts';
import type { ReadonlyAnalysisResult } from '../../shared/analysis/bitstream/contract.ts';
import { msg, t } from '../i18n.ts';
import { predictionColors, qpGradient, qualityGradient, bitBandColors } from './analysis/picture-overlay/block-display.ts';
import { predictionLabel } from './analysis/picture-overlay/frame-inspector.ts';

export function installStreamInfo(session: ReviewSession, refresh: () => void, signal: AbortSignal) {
  const properties = document.getElementById('track-properties')!;
  const nav = document.createElement('div'), panel = document.createElement('div');
  nav.className = 'stream-tabs';
  panel.className = 'track-properties stream-details';
  properties.before(nav, panel);
  let tab = 0, previous: ReadonlyAnalysisResult | null = null, signature = '';
  const labels = () => [t(msg('stream.info','码流信息')), t(msg('stream.picture','图像信息')),
    t(msg('stream.headers','头信息')), t(msg('analysis.refs','参考列表')), t(msg('stream.legend','图例')), t(msg('analysis.stats','全片统计'))];
  const buttons = labels().map((_, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.onclick = () => { signature = ''; tab = index; panel.scrollTop = 0; refresh(); };
    nav.append(button);
    return button;
  });
  signal.addEventListener('abort', () => { properties.hidden = false; nav.remove(); panel.remove(); });
  function render(slot: Slot, frame: ReadonlyAnalysisResult | null, available: boolean, busy: boolean, sourceId?: string) {
    const progress = tab === 5 ? session.getBitstreamAnalysisState(slot).stream : null;
    const titles = labels(), key = [slot,sourceId,tab,available,busy,titles[0],progress?.pictures,progress?.totalPictures].join('/');
    if (key === signature && (tab === 0 || tab === 4 || previous === frame)) return;
    previous = frame;
    signature = key;
    buttons.forEach((b,i) => { b.textContent = titles[i]; b.setAttribute('aria-pressed', String(tab === i)); });
    properties.hidden = tab !== 0;
    panel.hidden = tab === 0;
    panel.replaceChildren();
    if (!tab) return;
    let dl = document.createElement('dl');
    function section(title: string) {
      const heading = document.createElement('h3');
      heading.textContent = title;
      dl = document.createElement('dl');
      panel.append(heading, dl);
    }
    function row(name: string, value: unknown, color?: string) {
      const line = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = name;
      dd.textContent = String(value ?? '—');
      if (color) {
        const dot = document.createElement('i');
        dot.style.background = color;
        dt.prepend(dot);
      }
      line.append(dt,dd); dl.append(line);
      return dd;
    }
    section(titles[tab]);
    if (tab === 5 && available) {
      const chart = session.queryBitstreamChart(slot);
      if (!chart) return;
      const types = { I:0,P:0,B:0 };
      let bytes = 0, count = 0, qp = 0, known = 0, peak = 0;
      for (const b of chart.buckets) {
        for (const k of ['I','P','B'] as const) types[k] += b.frames[k];
        count += b.pictures;
        bytes += b.naluBytes.reduce((a,b) => a+b,0);
        peak = Math.max(peak,b.maxPictureBytes);
        qp += b.qpSum ?? 0;
        known += b.qpCount ?? 0;
      }
      for (const p of chart.pictures) {
        if (p.references?.state === 'ready') types[p.references.frameType]++;
        const n = p.nalus.reduce((total,n) => total+n.size,0);
        bytes += n;
        count++;
        peak = Math.max(peak,n);
        if (p.qpMean != null) { qp += p.qpMean; known++; }
      }
      row(t(msg('analysis.coverage','已分析帧')),count + ' / ' + (progress?.totalPictures ?? '—'));
      for (const [k,v] of Object.entries(types)) row(k,v);
      row('NAL (B)',bytes);
      row('max Σ NAL / AU (B)',peak);
      row('QP (Σ / N)',known ? (qp/known).toFixed(2) : '—');
      row('N (QP)',known);
      return;
    }
    if (tab === 4) {
      for (const k of Object.keys(predictionColors) as (keyof typeof predictionColors)[])
        row(predictionLabel(k), k === 'inter' ? t(msg('stream.unknown','方向未知')) : k.toUpperCase(), predictionColors[k]);
      section(t(msg('stream.motion','运动矢量')));
      row('L0','Δx, Δy (px)','#ff0000');
      row('L1','Δx, Δy (px)','#00ff00');
      for (const [title, gradient, low, high] of [
        ['QP', qpGradient, t(msg('bitstream.lowQp', '低 QP')), t(msg('bitstream.highQp', '高 QP'))],
        [t(msg('bitstream.codedSize', '编码大小')), 'linear-gradient(to right,' + bitBandColors.join(',') + ')','0 bit','≥ 4 KiB'],
        [t(msg('bitstream.qualityDegradation', '质量劣化')), qualityGradient, t(msg('bitstream.qualityGood','良好')), t(msg('bitstream.qualitySevere','严重劣化'))],
      ]) {
        section(title);
        const bar = document.createElement('div');
        bar.style.background = gradient;
        bar.style.height = '8px';
        panel.insertBefore(bar, dl);
        row(low,high);
      }
      section('TU · ALF');
      row(t(msg('ctu.tuLegend', '黄色 亮度 CBF = 1 · 浅蓝 亮度 CBF = 0')), 'TU');
      row(t(msg('ctu.alfLegend', '青色 亮度 ALF 开启 · 蓝灰 关闭')), 'ALF');
      return;
    }
    if (!frame) {
      const button = document.createElement('button');
      button.textContent = busy ? t(msg('stream.pause','请暂停后查看')) : t(msg('stream.read','分析当前帧'));
      button.disabled = busy || !available;
      button.onclick = async () => {
        button.disabled = true;
        try { await session.requestBitstreamAnalysis(slot, signal); }
        catch { button.textContent = t(msg('stream.retry','暂无数据，重试')); }
        finally { button.disabled = false; refresh(); }
      };
      panel.append(button);
      return;
    }
    const refs = frame.references;
    const current = row('Stream/Display', frameLabel(frame.picture.au));
    resolveFrameLabel(session, slot, frame.picture.au, frame.sourcePtsUs, label => current.textContent = label);
    row(t(msg('stream.type','帧类型')),refs?.frameType);
    if (tab === 1) {
      row('PTS (µs)',frame.sourcePtsUs);
      row('DTS (µs)',frame.sourceDtsUs);
      row('NAL (B)',frame.nalus?.reduce((sum,n)=>sum+n.size,0));
      row('Y (bit)',frame.qp.bitDepth);
      row(t(msg('stream.mean','平均 QP')),frame.qp.mean?.toFixed(2));
      if (frame.blocks.length) {
        section((frame.codec === 'h264' ? 'MB' : 'CU') + ' · ' + frame.blocks.length);
        const counts = { intra:0, inter:0, skip:0 };
        for (const b of frame.blocks) counts[b.mode]++;
        const stats = regionStats(frame.blocks,0,0,frame.width,frame.height);
        for (const k of Object.keys(counts) as (keyof typeof counts)[]) {
          row(predictionLabel(k), counts[k] + ' · ' + (100*(stats.modes[k] ?? 0)/stats.pixels).toFixed(1) + '%');
        }
      }
    } else if (tab === 2) {
      function branch(title: string, values: Record<string, unknown>) {
        const details = document.createElement('details'), heading = document.createElement('summary');
        heading.textContent = title;
        details.append(heading);
        details.ontoggle = () => {
          if (!details.open || details.childElementCount > 1) return;
          dl = document.createElement('dl');
          for (const [k,v] of Object.entries(values)) {
            if (v !== undefined) row(k,v && typeof v === 'object' ? JSON.stringify(v) : v);
          }
          details.append(dl);
        };
        panel.append(details);
      }
      const config = frame.containerHeader;
      if (config) {
        section(config.box);
        row('B',config.byteLength);
        for (const set of config.parameterSets ?? []) {
          branch(set.kind + ' #' + set.id, { ...set });
        }
      }
      for (const [source, units] of [[config?.box,config?.nalus],['AU',frame.nalus]] as const) {
        units?.forEach((n,i) => {
          branch(source + ' #' + i + ' · ' + naluName(frame.codec,n.type) + ' · ' + n.size + ' B', {
            type:n.type, 'offset (B)':n.offset, 'size (B)':n.size, TemporalId:n.temporalId, LayerId:n.layer, ...n.slice,
          });
        });
      }
    } else {
      section(t(msg('stream.active','仅显示活动参考列表，不含完整 DPB 驻留状态')));
      for (const list of [0,1]) {
        const edges = refs?.edges.filter(e=>e.list === list);
        row('L'+list, refs?.state === 'ready' ? edges?.length : undefined);
        if (refs?.state !== 'ready') continue;
        for (const edge of edges ?? []) {
          const ref = session.queryBitstreamDiagrams(slot,edge.au,1)?.pictures.find(p=>p.picture.au===edge.au);
          const cell = row(frameLabel(edge.au), ref?.references?.frameType);
          const name = cell.previousElementSibling!;
          if (ref) resolveFrameLabel(session, slot, edge.au, ref.sourcePtsUs, label => name.textContent = label);
          if (!ref || busy) continue;
          const jump = document.createElement('button');
          jump.type = 'button';
          jump.textContent = cell.textContent + ' ↗';
          jump.onclick = async () => {
            if (!cell.isConnected) return;
            const chart = session.queryBitstreamChart(slot);
            if (!chart || chart.sourceVersion !== ref.picture.sourceVersion) return;
            jump.disabled = true;
            try { await session.seek(Math.max(0,ref.sourcePtsUs - chart.firstPtsUs + chart.offsetUs)); }
            catch { jump.textContent = t(msg('stream.retry','暂无数据，重试')); }
            finally { jump.disabled = false; }
          };
          cell.replaceChildren(jump);
        }
      }
    }
  }
  return render;
}
