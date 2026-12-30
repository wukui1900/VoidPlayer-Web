import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export async function query(dir, o, matches, out, limit) {
  const table = o.table ?? 'frames';
  if (!['frames','ctus','blocks','headers','references'].includes(table)) throw Error('Invalid table');
  const manifest = JSON.parse(readFileSync(join(dir,'manifest.json'),'utf8'));
  if (!manifest.complete || manifest.schema !== 1) throw Error('Incomplete or incompatible export');
  const where = o.where?.match(/^([A-Za-z]\w*)\s*(>=|<=|=|>|<)\s*(-?\d+(?:\.\d+)?)$/);
  if (o.where !== undefined && !where) throw Error('Expected a numeric condition such as qpMean >= 35');
  const sort = o.sort?.match(/^([A-Za-z]\w*):(asc|desc)$/);
  if (o.sort !== undefined && (!sort || limit > 10000)) throw Error('Sorting needs field:asc or field:desc and --limit 1..10000');
  const top = [];
  const order = sort?.[2] === 'desc' ? -1 : 1;
  const compare = (a,b) => order*(a[sort[1]]-b[sort[1]]);
  const input = createReadStream(join(dir,table+'.jsonl'));
  try {
    for await (const line of createInterface({ input,crlfDelay:Infinity })) {
      const r = JSON.parse(line);
      if (!matches(r)) continue;
      if (where) {
        const [,key,op,s] = where, v = r[key], n = Number(s);
        if (!Object.hasOwn(r,key)) throw Error('Unknown field '+key);
        if (!Number.isFinite(v) || !({ '>':v>n,'<':v<n,'=':v===n,'>=':v>=n,'<=':v<=n })[op]) continue;
      }
      if (!sort) {
        out.write(r);
        if (out.full()) break;
      } else {
        if (!Object.hasOwn(r,sort[1])) throw Error('Unknown field '+sort[1]);
        if (!Number.isFinite(r[sort[1]])) continue;
        top.push(r);
        if (top.length >= 2*limit) top.sort(compare).length = limit;
      }
    }
  } finally { input.destroy(); }
  if (sort) top.sort(compare).slice(0,limit).forEach(out.write);
  out.finish();
}
