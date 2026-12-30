import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export async function withLibrary(server, id, run) {
  const base = new URL(server);
  if (!['http:','https:'].includes(base.protocol) || !/^[\w-]+$/.test(id)) throw Error('Invalid library source');
  const url = new URL('/api/media/'+id,base);
  async function get() {
    const response = await fetch(url,{ redirect:'error' });
    if (response.status !== 200) throw Error('Library HTTP '+response.status);
    return response;
  }
  const meta = await (await get()).json();
  if (!meta.version || !meta.name || meta.schema !== 'voidplayer-media') throw Error('Invalid media descriptor');
  url.pathname += '/content';
  url.searchParams.set('v',meta.version);
  const dir = await mkdtemp(join(tmpdir(),'voidanalyze-'));
  try {
    const path = join(dir,basename(meta.name));
    await pipeline((await get()).body,createWriteStream(path,{ flags:'wx' }));
    if ((await stat(path)).size !== meta.size) throw Error('Incomplete media download');
    return await run(path,meta.version);
  } finally { await rm(dir,{ recursive:true,force:true }); }
}
