import { spawn } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import { RangeReader } from '../../../shared/media/io/range-reader.ts';
import { readContainerHeader, readNalus } from '../../../shared/media/codecs/configuration-nalus.ts';
import { openAnalysisInput } from '../../../shared/analysis/bitstream/input.ts';
import { openJsPacketAnalysisInput } from '../../../shared/analysis/bitstream/js-ts-input.ts';
import { sliceInfo } from '../../../shared/analysis/bitstream/ctu.ts';
import { fileVersion } from '../../file-stat.ts';

export interface VvcTarget {
  path: string;
  version: string;
  fingerprint?: string;
  annex: boolean;
  start: number;
  au: number;
}

function uint(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

// The child has no media lookup API. Each command contains exactly one AU.
// Suspend at picture boundaries so adjacent requests retain reference state.
export async function* nativePictures(binary: string, target: VvcTarget, signal: AbortSignal, maxAdvance = 2048) {
  const { path, version, annex, start, au } = target;
  const reader = new RangeReader({ file: await openAsBlob(path) });
  if (fileVersion(await stat(path)) !== (target.fingerprint ?? version)) throw Error('Media changed');
  const input = annex ? await openJsPacketAnalysisInput('annexb', reader, version, signal) : await openAnalysisInput(reader, signal);
  try {
    await input.ensure?.(au);
    if (input.codec !== 'vvc' || !input.packets[au] || !input.packets[start]?.key) throw Error('Invalid VVC range');
    const description = input.configurations[input.packets[start].configuration];
    signal.throwIfAborted();
    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'], env: {} });
    child.on('error', () => child.stdout.destroy());
    child.stdin.on('error', () => child.stdout.destroy());
    const stop = () => { child.kill('SIGKILL'); };
    signal.addEventListener('abort', stop, { once: true });
    const stream = child.stdout[Symbol.asyncIterator]();
    let pending: Buffer = Buffer.alloc(0);
    async function take(length: number) {
      const result = Buffer.allocUnsafe(length);
      for (let offset = 0; offset < length;) {
        if (!pending.length) {
          const part = await stream.next();
          if (part.done) throw Error('VVdeC closed');
          pending = part.value;
        }
        const n = pending.copy(result, offset);
        offset += n;
        pending = pending.subarray(n);
      }
      return result;
    }
    try {
      signal.throwIfAborted();
      const first = Math.max(start, au - 4);
      child.stdin.write(uint(first - start));
      const hashes = new Map<number, number>();
      let expected = first;
      for (let i = start; i <= start + maxAdvance && expected <= start + maxAdvance; i++) {
        signal.throwIfAborted();
        if (!input.packets[i] && !input.indexComplete) await input.ensure?.(i);
        const packet = input.packets[i];
        const parts: Uint8Array[] = [];
        if (packet && input.configurations[packet.configuration] === description) {
          if (packet.discontinuity || packet.size > 32 * 1024 * 1024) throw Error('Oversized AU');
          if (i === start) for (const n of readContainerHeader('vvc', description).nalus) {
            if (n.type >= 12 && n.type <= 18) parts.push(description.subarray(n.offset, n.offset + n.size));
          }
          const bytes = await input.readUnit(packet);
          for (const n of readNalus('vvc', description, bytes)) {
            if (i >= first && n.type <= 11 && !hashes.has(i)) {
              const hash = sliceInfo('vvc', n, bytes)?.prefixHash;
              if (hash === undefined) throw Error('Missing slice');
              hashes.set(i, hash);
            }
            parts.push(bytes.subarray(n.offset, n.offset + n.size));
          }
          input.acknowledge?.();
        }
        if (!parts.length && !hashes.size) return;
        if (parts.length > 65536) throw Error('Too many NALs');
        child.stdin.write(uint(parts.length));
        for (const part of parts) {
          child.stdin.write(uint(part.length));
          child.stdin.write(part);
        }
        const count = (await take(4)).readUInt32LE();
        if (!count) continue;
        if (count < 6 || count > 8388608) throw Error('Invalid VVdeC output');
        const result = await take(count * 4);
        const index = start + result.readUInt32LE();
        const hash = hashes.get(index);
        if (index !== expected || hash === undefined || result.readInt32LE(4) !== -100) throw Error('Unexpected picture');
        hashes.delete(index);
        result.writeUInt32LE(hash);
        expected++;
        yield { au: index, result };
        if (!parts.length) return;
      }
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
  } finally { input.close(); }
}
