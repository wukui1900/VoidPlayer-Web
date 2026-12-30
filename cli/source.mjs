import { nativePictures } from '../server/analysis/bitstream/native-vvc.ts';
import { unpackVvcTrace } from '../shared/analysis/bitstream/ctu.ts';
import { fileURLToPath } from 'node:url';
import { accessSync, constants } from 'node:fs';
import { openAsBlob, statSync } from 'node:fs';
import { RangeReader } from '../shared/media/io/range-reader.ts';
import { JS_ANNEX_B_MEDIA_INDEX_IDENTITY } from '../shared/media/indexing/media-index-identity.ts';
import { openAnalysisInput } from '../shared/analysis/bitstream/input.ts';
import { analyzeStream } from '../shared/analysis/bitstream/runner.ts';
import { fileVersion } from '../server/file-stat.ts';

export async function scan(path, onFrame, { deep = true, endFrame = Infinity } = {}) {
  const file = await openAsBlob(path);
  const sourceVersion = fileVersion(statSync(path));
  const annex = /\.(266|vvc|h266|hevc|265|h265|264|h264)$/i.test(path);
  const indexIdentity = annex ? JS_ANNEX_B_MEDIA_INDEX_IDENTITY : undefined;
  const signal = new AbortController().signal;
  const reader = () => new RangeReader({ file });
  const input = await openAnalysisInput(reader(), signal, true, { sourceVersion, indexIdentity });
  const pending = new Map();
  let native, buffered = 0, display = 0;
  const done = new Error('Selection complete');
  try {
    if (deep && input.codec === 'vvc') {
      const binary = process.env.VOIDPLAYER_VVDEC || fileURLToPath(new URL('../.run/vvdec-server/inspect', import.meta.url));
      accessSync(binary, constants.X_OK);
      native = nativePictures(binary, { path, version: sourceVersion, annex, start: 0, au: 0 }, signal, Number.MAX_SAFE_INTEGER);
    }
    const { default: create } = await import('../public/vendor/voidplayer-analysis/voidplayer-analysis.js');
    const { default: manifest } = await import('../public/vendor/voidplayer-analysis/manifest.json', { with: { type: 'json' } });
    const target = { mode: 'stream', sourceVersion, indexIdentity, firstPtsUs: input.packets[0].pts, durationUs: 1 };
    await analyzeStream(reader(), target, await create(), manifest.buildId, signal, async frame => {
      const au = frame.picture.au;
      await input.ensure?.(au);
      let trace;
      if (native) {
        // VVdeC emits decode order. Retain compressed records until presentation.
        while (!pending.has(au)) {
          const { value } = await native.next();
          if (!value) throw Error('Missing VVdeC picture for AU ' + au);
          pending.set(value.au, value.result);
          buffered += value.result.length;
          if (buffered > 256 * 1024 * 1024) throw Error('VVdeC reorder buffer exceeded 256 MiB');
        }
        const data = pending.get(au);
        pending.delete(au);
        buffered -= data.length;
        trace = unpackVvcTrace(new Int32Array(data.buffer, data.byteOffset + 4, data.length / 4 - 1), data.readUInt32LE(), frame);
        trace.source = 'VVdeC native';
      }
      if (await onFrame(frame, input.packets[au], trace, display) === true) throw done;
      if (display++ === endFrame) throw done;
    }, async () => {});
  } catch (error) {
    if (error !== done) throw error;
  } finally {
    input.close();
    await native?.return();
  }
}
