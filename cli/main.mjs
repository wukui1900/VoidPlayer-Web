#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { basename, join } from 'node:path';
import { mkdirSync, writeFileSync, appendFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { query } from './query.mjs';
import { scan } from './source.mjs';
import { withLibrary } from './library.mjs';
import { gops, picture, summary, anomalies, intersects, motionAt } from './products.mjs';

const commands = 'probe summary frames gop quality bits refs headers ctu blocks inspect motion tools anomalies export render compare query capabilities'.split(' ');
const usage = `voidanalyze <command> <file> [second-file]
${commands.join(' ')}
--frame N[:M] --poc N[:M] --au N[:M] --type I|P|B --roi x,y,w,h
--x N --y N (inspect) --fields a,b --limit N --format json|jsonl|csv --json
--preset quick|agent|deep --output NEW_DIRECTORY (export)
--layers original,prediction,partition,qp,mv,bits --scale 1..8 (render)
query DIRECTORY --table frames|ctus|blocks|headers|references --where "qpMean >= 35" --sort bytes:desc --limit 10
--server URL --media-id ID replaces local file (downloads versioned media)
--basic skips native VVdeC. All indexes are zero based. Ranges are inclusive.`;
const strings = 'frame poc au type roi x y fields limit format preset output layers scale server media-id table sort where'.split(' ');
function check(ok, message) { if (!ok) throw Error(message); }
function integer(s) {
  check(/^-?\d+$/.test(s) && Number.isSafeInteger(+s),'Expected integer, got '+s);
  return +s;
}
function range(s, signed = false) {
  if (s === undefined) return [-Infinity,Infinity];
  const parts = s.split(':').map(integer);
  const [lo,hi=lo] = parts;
  check(parts.length <= 2 && hi >= lo && (signed || lo >= 0),'Invalid range '+s);
  return [lo,hi];
}
function inside(n,[lo,hi]) { return n == null ? lo === -Infinity : n >= lo && n <= hi; }
function csv(v) {
  return '"'+(v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replaceAll('"','""')+'"';
}
function writer(format,fields,limit) {
  let count = 0, keys;
  function write(row) {
    if (count >= limit) return;
    keys ??= fields ?? Object.keys(row);
    if (fields) {
      for (const k of fields) check(Object.hasOwn(row,k),'Unknown field '+k);
      row = Object.fromEntries(fields.map(k => [k,row[k]]));
    }
    if (format === 'csv') {
      if (!count) writeFileSync(1,keys.map(csv).join(',')+'\n');
      writeFileSync(1,keys.map(k => csv(row[k])).join(',')+'\n');
    } else if (format === 'jsonl') writeFileSync(1,JSON.stringify(row)+'\n');
    else writeFileSync(1,(count ? ',\n' : '[')+JSON.stringify(row));
    count++;
  }
  return { write,full:() => count >= limit,finish() { if (format === 'json') writeFileSync(1,count ? ']\n' : '[]\n'); } };
}
function render(path,dir,pic,o,roi) {
  const layers = (o.layers ?? 'original,prediction,partition,qp,mv,bits').split(',');
  const scale = integer(o.scale ?? '1');
  check(scale >= 1 && scale <= 8 && layers.every(k => ['original','prediction','partition','qp','mv','bits'].includes(k)), 'Invalid render options');
  const script = fileURLToPath(new URL('./render.py',import.meta.url));
  const result = spawnSync('python3',[script,path,dir],{ input:JSON.stringify({ row:pic.row,blocks:pic.blocks,roi,layers,scale }),
    stdio:['pipe','inherit','inherit'] });
  check(!result.error && result.status === 0,'Rendering failed. Check ffmpeg and Pillow');
}

async function main() {
  const options = Object.fromEntries(strings.map(k => [k,{ type:'string' }]));
  for (const k of ['basic','json','help']) options[k] = { type:'boolean' };
  const { values:o,positionals:[cmd,path,second,...extra] } = parseArgs({ options,allowPositionals:true });
  if (!cmd || o.help) return console.log(usage);
  check(commands.includes(cmd),'Unknown command '+cmd);
  if (cmd === 'capabilities') return console.log(JSON.stringify({ schema:1,commands,formats:['json','jsonl','csv'],
    nativeRequiredFor:['vvc-ctu','motion','tools'],codecs:['h264','hevc','vvc'],renderRequires:['ffmpeg','python3','Pillow'] }));
  if (o.server || o['media-id']) {
    check(o.server && o['media-id'] && !path && !['compare','query'].includes(cmd),'Expected --server URL --media-id ID without a file');
    return withLibrary(o.server,o['media-id'],(file,version) => execute(cmd,file,null,o,version));
  }
  check(path && !extra.length && (!!second === (cmd === 'compare')),usage);
  return execute(cmd,path,second,o);
}

async function execute(cmd,path,second,o,version) {
  const fr = range(o.frame), au = range(o.au), poc = range(o.poc,true);
  const roi = o.roi?.split(',').map(integer);
  check(!roi || (roi.length === 4 && roi.every(v => v >= 0) && roi[2]*roi[3] > 0 &&
    ['render','blocks','motion','ctu'].includes(cmd)),'ROI requires x,y,w,h and render/blocks/motion/ctu');
  const point = cmd === 'inspect' && [integer(o.x),integer(o.y),1,1];
  const preset = o.preset ?? 'agent';
  check(['quick','agent','deep'].includes(preset) && (!o.preset || cmd === 'export'),'Invalid export preset');
  const deep = !o.basic && preset !== 'quick' && !['probe','headers','refs','quality','bits'].includes(cmd);
  const format = o.format ?? 'json';
  check(['json','jsonl','csv'].includes(format),'Invalid format');
  const limit = o.limit === undefined ? Infinity : integer(o.limit);
  check(limit > 0,'Invalid limit');
  const out = writer(format,o.fields?.split(','),limit);
  const exporting = cmd === 'export', dir = o.output;
  check(!!dir === (exporting || cmd === 'render'),'Specify --output NEW_DIRECTORY only for render/export');
  if (cmd === 'query') return query(path,o,r => inside(r.frame,fr) && inside(r.au,au) && inside(r.poc,poc) &&
    (!o.type || r.type === o.type),out,limit);
  check(!o.table && !o.where && !o.sort,'Use query with --table, --where or --sort');
  if (cmd === 'render') check([fr,poc,au].some(([a,b]) => a === b),'Select one --frame, --au or --poc');
  if (dir) mkdirSync(dir);
  const save = (name,obj) => writeFileSync(join(dir,name+'.json'),JSON.stringify(obj,null,2)+'\n',{ flag:'wx' });
  const append = (name,records) => {
    let chunk = '';
    for (const r of records) {
      chunk += JSON.stringify(r)+'\n';
      if (chunk.length > 524288) { appendFileSync(join(dir,name+'.jsonl'),chunk); chunk = ''; }
    }
    if (chunk) appendFileSync(join(dir,name+'.jsonl'),chunk);
  };
  async function collect(file,compareOnly=false) {
    const rows = [];
    let stream;
    await scan(file,(f,p,t,i) => {
      const number = t?.poc ?? f.references?.poc;
      if (!inside(i,fr) || !inside(p.au,au) || !inside(number,poc) || (o.type && o.type !== f.references?.frameType)) return;
      if (['motion','tools','ctu'].includes(cmd) || preset === 'deep') check(t,'Requires native VVC data');
      if (cmd === 'render' && !t && !o.layers) o.layers = 'original,prediction,partition,qp,bits';
      const pic = picture(f,p,t,i);
      const { id,row,blocks,ctus,headers,refs } = pic;
      stream ??= { schema:1,file:basename(file),version,fileBytes:statSync(file).size,codec:f.codec,width:f.width,height:f.height,
        buildId:f.buildId,native:t?.source ?? null,ctuSize:t?.size ?? null,area:'coded luma pixels',bits:'estimated block bits',
        motion:'raster 4x4 runs in CU, signed 1/16 luma pixels, both active lists counted',frameOrder:'display',auOrder:'decode' };
      if (exporting || ['summary','tools','compare','anomalies','gop'].includes(cmd) || !rows.length) rows.push(row);
      if (compareOnly) return;
      if (exporting) {
        append('frames',[row]);
        append('references',[refs]);
        append('headers',[headers]);
        if (preset === 'deep') {
          append('ctus',ctus.map(b => ({ ...id,...b })));
          append('blocks',blocks.map(b => ({ ...id,...b })));
        }
      } else if (cmd === 'render') {
        render(file,dir,pic,o,roi);
        out.write({ ...id,dir });
      } else if (cmd === 'frames') out.write(row);
      else if (cmd === 'headers') out.write(headers);
      else if (cmd === 'refs') out.write(refs);
      else if (cmd === 'quality') out.write({ ...id,quality:f.quality });
      else if (cmd === 'bits') out.write({ ...id,bytes:p.size,estimatedBits:row.estimatedBits,bitArea:row.bitArea,area:row.area });
      else if (cmd === 'ctu') {
        for (const c of ctus) if (intersects(c,roi)) out.write({ ...id,...c });
      } else if (point) {
        const b = blocks.find(b => intersects(b,point));
        check(b,'Coordinate outside coded picture');
        const c = ctus?.[b.ctuAddr];
        out.write({ ...id,block:b,motion:motionAt(b,...point),sao:c?.sao ?? null,alf:c?.alf ?? null });
      } else if (cmd === 'blocks' || cmd === 'motion') {
        for (const b of blocks) if (intersects(b,roi)) {
          if (cmd === 'blocks') out.write({ ...id,...b });
          else for (const r of b.mv) out.write({ ...id,x:b.x,y:b.y,width:b.width,height:b.height,...r });
        }
      }
      return !exporting && out.full();
    },{ deep,endFrame:cmd === 'probe' ? 0 : fr[1] });
    check(rows.length,'No matching pictures');
    return { stream,rows };
  }
  const { stream,rows } = await collect(path);
  const stats = summary(rows);
  if (cmd === 'probe') out.write(stream);
  if (cmd === 'summary') out.write({ ...stream,...stats });
  if (cmd === 'tools') out.write(stats.tools);
  if (cmd === 'gop') gops(rows).forEach(out.write);
  if (cmd === 'anomalies') anomalies(rows).forEach(out.write);
  if (exporting) {
    save('summary',stats);
    save('gops',gops(rows));
    save('stream',stream);
    save('tools',stats.tools);
    save('anomalies',anomalies(rows));
    save('manifest',{ schema:1,preset,stream,selection:{ ...o,server:undefined },frameCount:rows.length,complete:true });
    out.write({ dir,frameCount:rows.length });
  }
  if (cmd === 'compare') {
    const other = await collect(second,true);
    check(rows.length === other.rows.length,'Unequal selection lengths');
    rows.forEach((a,i) => {
      const b = other.rows[i];
      check(a.frame === b.frame && a.width === b.width && a.height === b.height,'Display order or dimensions differ');
      const delta = k => a[k] == null || b[k] == null ? null : b[k]-a[k];
      out.write({ frame:a.frame,auA:a.au,auB:b.au,pocA:a.poc,pocB:b.poc,bytesA:a.bytes,bytesB:b.bytes,
        bytesDelta:delta('bytes'),qpDelta:delta('qpMean'),scoreDelta:delta('score'),cuCountDelta:delta('cuCount') });
    });
  }
  out.finish();
}

main().catch(e => { console.error(e.message); process.exitCode = 1; });
