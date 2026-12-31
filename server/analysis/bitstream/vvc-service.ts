import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nativePictures, type VvcTarget } from './native-vvc.ts';
import { AnalysisFailure } from '../../../shared/analysis/bitstream/failure.ts';

const digest = (key: string) => createHash('sha256').update(key).digest('hex');
const memoryLimit = 32 * 1024 * 1024;
const diskLimit = 256 * 1024 * 1024;

class Lane {
  private directory: string;
  private binary: string;
  private plans = new Map<string, number[]>();
  active = 0;
  owner = '';
  used = 0;
  private store: Store;
  private queue = Promise.resolve();
  private waiting = 0;
  private timer?: NodeJS.Timeout;
  private idle?: NodeJS.Timeout;
  private closed = false;
  private session?: { key: string; cursor: number; controller: AbortController; frames: ReturnType<typeof nativePictures> };

  constructor(store: Store, directory: string, binary = process.env.VOIDPLAYER_VVDEC || '.run/vvdec-server/inspect') {
    this.store = store;
    this.directory = path.join(directory, 'vvc-trace');
    this.binary = path.resolve(binary);
  }

  private remember(key: string, data: Buffer) {
    while (this.store.memory.size && this.store.bytes + data.length > memoryLimit) {
      const oldest = this.store.memory.keys().next().value!;
      this.store.bytes -= this.store.memory.get(oldest)!.length;
      this.store.memory.delete(oldest);
    }
    this.store.bytes += data.length;
    this.store.memory.set(key, data);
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
    if (this.store.diskBytes === undefined || this.store.diskBytes + data.length > diskLimit) {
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
      this.store.diskBytes = size;
    }
    const tmp = path.join(this.directory, randomUUID());
    try {
      await writeFile(tmp, data, { flag: 'wx' });
      await rename(tmp, path.join(this.directory, key));
      this.store.diskBytes += data.length;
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
    const cached = this.store.memory.get(id);
    if (cached) {
      this.store.memory.delete(id);
      this.store.memory.set(id, cached);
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
        const { au, result, upcoming } = next.value;
        this.plans.set(digest(key + au), upcoming);
        if (this.plans.size > 128) this.plans.delete(this.plans.keys().next().value!);
        session.cursor = au;
        const frameId = digest(key + au);
        if (!this.store.memory.has(frameId)) {
          this.remember(frameId, result);
          this.store.writes = this.store.writes.then(() => this.persist(frameId, result))
            .catch(() => { this.store.diskBytes = undefined; });
          await this.store.writes;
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
        if (success && !signal.aborted && this.session) {
          const plan = this.plans.get(digest(this.session.key + target.au)) ?? [];
          const end = Math.min(target.au + 12, Math.max(target.au + 4, ...plan), target.start + 2048);
          if (this.session.cursor >= target.au && this.session.cursor < end) {
            this.prefetch({ ...target, au: this.session.cursor }, end - this.session.cursor);
          }
        }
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
    this.plans.clear();
  }
}

interface Store {
  memory: Map<string, Buffer>;
  bytes: number;
  diskBytes?: number;
  writes: Promise<void>;
}

// Keep per-decoder ordering, but never serialize two independent sources behind one decoder.
export class VvcService {
  private lanes: Lane[];
  private tick = 0;
  private store: Store = { memory: new Map(), bytes: 0, writes: Promise.resolve() };
  constructor(directory: string, binary?: string) {
    this.lanes = Array.from({ length: 2 }, () => new Lane(this.store, directory, binary));
  }

  async request(target: VvcTarget, signal: AbortSignal) {
    if (this.lanes.reduce((sum, lane) => sum + lane.active, 0) >= 8) {
      throw new AnalysisFailure('resource-limit', 'VVdeC queue full');
    }
    const owner = JSON.stringify([target.path, target.version, target.annex, target.fingerprint]);
    const lane = this.lanes.find(item => item.owner === owner)
      ?? [...this.lanes].sort((a,b) => a.active - b.active || a.used - b.used)[0];
    lane.owner = owner;
    lane.used = ++this.tick;
    lane.active++;
    try { return await lane.request(target, signal); }
    finally { lane.active--; }
  }

  async close() {
    await Promise.all(this.lanes.map(lane => lane.close()));
    this.store.memory.clear();
  }
}
