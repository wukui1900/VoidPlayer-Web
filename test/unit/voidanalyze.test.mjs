import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { aggregate, picture, motionAt, anomalies, gops } from '../../cli/products.mjs';
import { withLibrary } from '../../cli/library.mjs';

test('coded area, missing QP, zero bits and tool indexes stay distinct', () => {
  const result = aggregate([
    { width:8,height:8,qp:0,bits:0,prediction:'intra' },
    { width:4,height:4,qp:30,prediction:'inter' },
    { width:4,height:4,qp:null,prediction:'inter' },
  ]);
  assert.equal(result.qpMean,6);
  assert.equal(result.qpArea,80);
  assert.equal(result.bitArea,64);
  assert.equal(result.estimatedBits,0);
  assert.deepEqual(result.modePixels,{ intra:64,inter:32 });
});

test('motion runs preserve both lists, zero vectors, raster selection and reference index zero', () => {
  const runs = [[1,0,0,0,0,-1,0,0,0],[3,0,0,16,-4,1,2,-8,32]];
  const trace = { size:128,poc:1,cells:[Array(19).fill(0)],alf:[[1,0,0,0]],
    blocks:[[0,0,8,8,0,0,0,0,1,0,0,0,0,0,'',[],runs]] };
  const f = { width:8,height:8,blocks:[{ x:0,y:0,width:8,height:8 }] };
  const p = picture(f,{ au:5 },trace,1);
  assert.deepEqual(p.id,{ frame:1,au:5,poc:1 });
  const b = p.blocks[0];
  assert.equal(b.prediction,'bi');
  assert.equal(motionAt(b,0,0).l0.refIdx,0);
  assert.equal(motionAt(b,0,0).l1,null);
  assert.equal(motionAt(b,4,0).l0.dyPx,-0.25);
  assert.equal(motionAt(b,7,7).l1.dxPx,-0.5);
  assert.equal(p.row.zeroMvRatio,1/7);
  assert.equal(p.ctus[0].alf.filterIdx,0);
});

test('key groups use decode order and outliers compare peers', () => {
  const rows = [0,5,4,3,2,1].map(au => ({ au,frame:au,key:au===0 || au===4,bytes:au===4 ? 40 : 10 }));
  assert.deepEqual(gops(rows).map(r => r.count),[4,2]);
  assert.equal(anomalies(rows)[0].ratio,4);
  rows[2].temporalId = 1;
  assert.deepEqual(anomalies(rows),[]);
});

test('library download pins version and releases temporary file on consumer failure', async t => {
  const server = createServer((req,res) => {
    if (req.url === '/api/media/abc') res.end(JSON.stringify({ schema:'voidplayer-media',version:'1',name:'sample.266',size:3 }));
    else if (req.url === '/api/media/abc/content?v=1') res.end('abc');
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  let file;
  await assert.rejects(withLibrary('http://127.0.0.1:'+server.address().port,'abc',path => {
    file = path;
    assert.equal(readFileSync(path,'utf8'),'abc');
    throw Error('consumer failed');
  }),/consumer failed/);
  assert.equal(existsSync(file),false);
});

test('offline CLI filters before top-K and refuses incomplete exports', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(),'va-test-'));
  t.after(() => rmSync(dir,{ recursive:true,force:true }));
  const run = () => spawnSync(process.execPath,['cli/main.mjs','query',dir,'--where','qp >= 2','--sort','bytes:desc',
    '--limit','1','--fields','au'],{ encoding:'utf8' });
  const manifest = join(dir,'manifest.json');
  writeFileSync(manifest,'{"schema":1,"complete":false}');
  assert.notEqual(run().status,0);
  writeFileSync(manifest,'{"schema":1,"complete":true}');
  writeFileSync(join(dir,'frames.jsonl'),[0,5,4,6].map((au,i) => JSON.stringify({ au,qp:i,bytes:8-i })).join('\n'));
  assert.deepEqual(JSON.parse(run().stdout),[{ au:4 }]);
});
