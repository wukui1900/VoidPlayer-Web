import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nativePictures, type VvcTarget } from './native-vvc.ts';
import { AnalysisFailure } from '../../../shared/analysis/bitstream/failure.ts';

const digest = (key: string) => createHash('sha256').update(key).digest('hex');
const memoryLimit = 32 * 1024 * 1024;
const diskLimit = 256 * 1024 * 1024;

export class VvcService {
  private directory: string;
  private binary: string;
  private memory = new Map<string, Buffer>();
  private bytes = 0;
  private diskBytes?: number;
  private queue = Promise.resolve();
  private waiting = 0;
  private timer?: NodeJS.Timeout;
  private idle?: NodeJS.Timeout;
  private closed = false;
  private session?: { key: string; cursor: number; controller: AbortController; frames: ReturnType<typeof nativePictures> };

  constructor(directory: string, binary = process.env.VOIDPLAYER_VVDEC || '.run/vvdec-server/inspect') {
    this.directory = path.join(directory, 'vvc-trace');
    this.binary = path.resolve(binary);
  }

  private remember(key: string, data: Buffer) {
    while (this.memory.size && this.bytes + data.length > memoryLimit) {
      const oldest = this.memory.keys().next().value!;
      this.bytes -= this.memory.get(oldest)!.length;
      this.memory.delete(oldest);
    }
    this.bytes += data.length;
    this.memory.set(key, data);
  }

  private async restored(key: string) {
    const file = await open(path.join(this.directory, key), 'r');
    try {
      const { size } = await file.stat();
      if (size < 24 || size > memoryLimit || size % 4) return;
      const data = Buffer.allocUnsafe(size);
      const { bytesRead } = await file.read(data);
      if (bytesRead === size && data.readInt32LE(4) === -100) return data;
    } finally { await file.close(); }
  }

  private async persist(key: string, data: Buffer) {
    if (this.diskBytes === undefined || this.diskBytes + data.length > diskLimit) {
      await mkdir(this.directory, { recursive: true });
      const files = [];
      let size = 0;
      for (const name of await readdir(this.directory)) {
        if (!/^[a-f0-9]{64}$/.test(name)) continue;
        const file = path.join(this.directory, name);
        const info = await stat(file);
        files.push({ file, info });
        size += info.size;
      }
      if (size + data.length > diskLimit) {
        for (const item of files.sort((a, b) => a.info.mtimeMs - b.info.mtimeMs)) {
          await unlink(item.file);
          size -= item.info.size;
          if (size < diskLimit * 0.75) break;
        }
      }
      this.diskBytes = size;
    }
    const tmp = path.join(this.directory, randomUUID());
    try {
      await writeFile(tmp, data, { flag: 'wx' });
      await rename(tmp, path.join(this.directory, key));
      this.diskBytes += data.length;
    } finally { await unlink(tmp).catch(() => {}); }
  }

  private reset() {
    const session = this.session;
    this.session = undefined;
    session?.controller.abort();
    void session?.frames.return(undefined).catch(() => {});
  }

  private async read(target: VvcTarget, signal: AbortSignal, prefetch: boolean) {
    signal.throwIfAborted();
    if (this.closed) throw Error('Closed');
    const binary = await stat(this.binary);
    const key = digest(JSON.stringify([1, this.binary, binary.size, binary.mtimeMs, binary.ctimeMs,
      target.path, target.version, target.fingerprint, target.annex, target.start]));
    const id = digest(key + target.au);
    const cached = this.memory.get(id);
    if (cached) {
      this.memory.delete(id);
      this.memory.set(id, cached);
      return { data: cached, source: 'memory' };
    }
    const stored = await this.restored(id).catch(() => undefined);
    if (stored) {
      this.remember(id, stored);
      return { data: stored, source: 'disk' };
    }
    signal.throwIfAborted();
    if (this.closed) throw Error('Closed');
    if (!this.session || this.session.key !== key || this.session.cursor >= target.au || target.au - this.session.cursor > 32) {
      if (prefetch) return;
      this.reset();
      const controller = new AbortController();
      this.session = { key, controller, cursor: target.start - 1, frames: nativePictures(this.binary, target, controller.signal) };
    }
    const session = this.session;
    const cancel = () => session.controller.abort();
    const timeout = setTimeout(cancel, 30000);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const next = await session.frames.next();
        session.controller.signal.throwIfAborted();
        if (next.done) throw Error('Missing VVC frame');
        const { au, result } = next.value;
        session.cursor = au;
        const frameId = digest(key + au);
        if (!this.memory.has(frameId)) {
          this.remember(frameId, result);
          await this.persist(frameId, result).catch(() => { this.diskBytes = undefined; });
        }
        if (au === target.au) return { data: result, source: 'native' };
      }
    } catch (error) {
      this.reset();
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
    }
  }

  async request(target: VvcTarget, signal: AbortSignal) {
    if (this.closed || this.waiting >= 8) throw new AnalysisFailure('resource-limit', 'VVdeC queue full');
    clearTimeout(this.timer);
    clearTimeout(this.idle);
    this.waiting++;
    const job = this.queue.then(() => this.read(target, signal, false));
    this.queue = job.then(() => {}, () => {});
    let success = false;
    try {
      const value = await job;
      if (!value) throw Error('VVdeC unavailable');
      success = true;
      return value;
    } finally {
      if (!--this.waiting && !this.closed) {
        this.idle = setTimeout(() => this.reset(), 10000).unref();
        if (success && !signal.aborted && this.session) this.prefetch(target, 4);
      }
    }
  }

  private prefetch(target: VvcTarget, remaining: number) {
    if (!remaining || this.closed || this.waiting || target.au - target.start >= 2048) return;
    this.timer = setTimeout(() => {
      const next = { ...target, au: target.au + 1 };
      this.queue = this.queue.then(async () => {
        if (await this.read(next, new AbortController().signal, true)) this.prefetch(next, remaining - 1);
      }).catch(() => {});
    }, 25).unref();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.idle);
    this.reset();
    await this.queue;
    this.memory.clear();
  }
}
