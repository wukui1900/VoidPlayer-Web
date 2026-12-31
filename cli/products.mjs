import { nativePrediction } from '../shared/analysis/bitstream/visualization.ts';
export function intersects(b, roi) {
  if (!roi) return true;
  const [x,y,w,h] = roi;
  return x < b.x+b.width && y < b.y+b.height && x+w > b.x && y+h > b.y;
}

function vector(run, k) {
  if (run[k] < 0) return null;
  const [refIdx,refPoc,mvX,mvY] = run.slice(k,k+4);
  return { refIdx,refPoc,mvX,mvY,dxPx:mvX/16,dyPx:mvY/16 };
}

export function motionAt(b, x, y) {
  const index = Math.floor((y-b.y)/4)*(b.width/4)+Math.floor((x-b.x)/4);
  return b.mv?.find(r => r.start+r.count > index) ?? null;
}

function expand(base, row, addr) {
  if (!row) return { ...base, prediction:base.mode };
  const [x,y,width,height,qp,qtDepth,pred,skip,merge,affine,gpm,ciip,dmvrCondition,mip,path,tus,runs,lfnstIdx=0] = row;
  let start = 0;
  const mv = runs.map(run => {
    const record = { start,count:run[0],l0:vector(run,1),l1:vector(run,5) };
    start += run[0];
    return record;
  });
  const tu = tus.map(([x,y,width,height,cbf,mtsIdx]) => ({ x,y,width,height,cbf,mtsIdx }));
  const b = { ...base,ctuAddr:addr,qp,qtDepth,skip,merge,affine,gpm,ciip,dmvrCondition,mip,lfnstIdx,tu,mv,
    splitPath:[...path].map(d => ['', 'QT','BT_H','BT_V','TT_H','TT_V'][d]) };
  const prediction = nativePrediction(row,x+width/2,y+height/2);
  b.specialIntra = prediction === 'special';
  b.prediction = b.specialIntra ? 'intra' : prediction;
  return b;
}

export function aggregate(blocks) {
  let area = 0, qpArea = 0, sum = 0, min = Infinity, max = -Infinity, bits = 0, bitArea = 0;
  let motionSum = 0, samples = 0, zero = 0;
  const modes = {}, tools = {}, sizes = {};
  for (const b of blocks) {
    const a = b.width*b.height;
    area += a;
    modes[b.prediction] = (modes[b.prediction] ?? 0)+a;
    const size = b.width+'x'+b.height;
    sizes[size] = (sizes[size] ?? 0)+1;
    if (b.qp != null) {
      sum += b.qp*a;
      qpArea += a;
      min = Math.min(min,b.qp);
      max = Math.max(max,b.qp);
    }
    if (b.bits != null) { bits += b.bits; bitArea += a; }
    if (!b.mv) continue;
    for (const key of ['skip','merge','affine','gpm','ciip','dmvrCondition','mip','lfnstIdx']) {
      const t = tools[key] ??= { count:0,area:0 };
      if (key === 'gpm' ? b.gpm >= 0 : b[key]) { t.count++; t.area += a; }
    }
    for (const r of b.mv) for (const v of [r.l0,r.l1]) if (v) {
      motionSum += Math.hypot(v.dxPx,v.dyPx)*r.count;
      samples += r.count;
      if (!v.mvX && !v.mvY) zero += r.count;
    }
  }
  return { cuCount:blocks.length,area,qpMean:qpArea ? sum/qpArea : null,qpMin:qpArea ? min : null,qpMax:qpArea ? max : null,
    qpArea,estimatedBits:bitArea ? bits : null,bitArea,modePixels:modes,cuSizes:sizes,tools,
    mvMeanPx:samples ? motionSum/samples : null,zeroMvRatio:samples ? zero/samples : null };
}

function filters(trace, i) {
  const cell = trace.cells[i];
  const plane = k => ({ type:['off','BO','EO'][cell[k]],index:cell[k+1],offsets:cell.slice(k+2,k+6) });
  const [y,cb,cr,filterIdx] = trace.alf[i];
  return { sao:{ merge:cell[0],y:plane(1),cb:plane(7),cr:plane(13) },alf:{ y,cb,cr,filterIdx } };
}

export function picture(f,p,trace,frame) {
  const refs = f.references;
  const id = { frame,au:p.au,poc:trace?.poc ?? refs?.poc ?? null };
  const size = trace?.size, cols = Math.ceil(f.width/size);
  const groups = trace?.cells.map(() => []);
  const native = new Map(trace?.blocks.map(b => [b[1]*f.width+b[0],b]));
  const blocks = f.blocks.map(b => {
    const addr = Math.floor(b.y/size)*cols+Math.floor(b.x/size);
    const block = expand(b,native.get(b.y*f.width+b.x),addr);
    groups?.[addr].push(block);
    return block;
  });
  const ctus = groups?.map((group,ctuAddr) => {
    const x = ctuAddr%cols*size, y = Math.floor(ctuAddr/cols)*size;
    return { ctuAddr,x,y,width:Math.min(size,f.width-x),height:Math.min(size,f.height-y),
      ...aggregate(group),...filters(trace,ctuAddr) };
  });
  const vcl = f.nalus?.find(n => f.codec === 'vvc' ? n.type <= 11 : f.codec === 'hevc' ? n.type <= 31 : n.type >= 1 && n.type <= 5);
  const row = { ...id,type:refs?.frameType ?? null,key:p.key,configuration:p.configuration,bytes:p.size,
    timing:p.timing,ptsUs:p.pts,dtsUs:p.dts,width:f.width,height:f.height,ctuSize:size ?? null,
    temporalId:vcl?.temporalId ?? null,nalType:vcl?.type ?? null,score:f.quality?.score ?? null,
    degradedAreaRatio:f.quality?.degradedAreaRatio ?? null,...aggregate(blocks) };
  return { id,row,blocks,ctus,refs:{ ...id,references:refs },headers:{ ...id,nalus:f.nalus,containerHeader:f.containerHeader } };
}

export function summary(rows) {
  let bytes = 0, area = 0, sum = 0, qpArea = 0;
  const modes = {}, tools = {}, types = {};
  for (const r of rows) {
    bytes += r.bytes;
    area += r.area;
    qpArea += r.qpArea;
    sum += r.qpMean*r.qpArea;
    types[r.type ?? 'unknown'] = (types[r.type ?? 'unknown'] ?? 0)+1;
    for (const [k,v] of Object.entries(r.modePixels)) modes[k] = (modes[k] ?? 0)+v;
    for (const [k,v] of Object.entries(r.tools)) {
      const t = tools[k] ??= { count:0,area:0 };
      t.count += v.count;
      t.area += v.area;
    }
  }
  for (const t of Object.values(tools)) t.areaRatio = t.area/area;
  return { frameCount:rows.length,bytes,types,area,qpArea,qpMean:qpArea ? sum/qpArea : null,modePixels:modes,tools };
}

export function anomalies(rows) {
  const groups = new Map(), result = [];
  for (const r of rows) {
    const key = [r.type,r.temporalId,r.configuration].join('/');
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(r);
  }
  for (const group of groups.values()) {
    if (group.length < 5) continue;
    const sorted = group.map(r => r.bytes).sort((a,b) => a-b);
    const median = (sorted[Math.floor(sorted.length/2)]+sorted[Math.floor((sorted.length-1)/2)])/2;
    for (const { frame,au,poc,bytes } of group) if (bytes > 3*median) {
      result.push({ frame,au,poc,type:'size_spike',bytes,median,ratio:bytes/median,sampleCount:group.length });
    }
  }
  return result;
}

// Packet key markers partition decode order, without asserting a closed GOP.
export function gops(rows) {
  const result = [];
  for (const r of rows.toSorted((a,b) => a.au-b.au)) {
    let g = result.at(-1);
    if (!g || r.key || r.au !== g.endAu+1 || r.configuration !== g.configuration) {
      g = { startAu:r.au,key:r.key,configuration:r.configuration,count:0,bytes:0 };
      result.push(g);
    }
    g.endAu = r.au;
    g.count++;
    g.bytes += r.bytes;
  }
  return result;
}
