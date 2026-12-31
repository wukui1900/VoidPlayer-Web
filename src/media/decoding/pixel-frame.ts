import type { DecodedFrame } from '../contract.ts';

/** All readers share immutable pixels. Recycle the buffer only after the last
 * independently closable handle, including a presentation hold, is released. */
export function sharePixelFrame<T extends DecodedFrame>(frame: T): T {
  if (!frame.pixels) return frame;
  let references = 0;
  const handle = (snapshot:T): T => {
    references++;
    let closed = false;
    const result:T = {...snapshot,
      retain(this:T) {
        if (closed) throw Error('Cannot retain a closed pixel frame');
        return handle(this);
      },
      close() {
        if (closed) return;
        closed = true;
        if (--references === 0) frame.close();
      },
    };
    return result;
  };
  return handle(frame);
}

/** Retain actual outputs, never assume a constant frame duration. Only a
 * successful next() proves that two presentation timestamps are adjacent. */
export function createFrameHistory(limit = 64 * 1024 * 1024) {
  const frames = new Map<number, { frame: DecodedFrame; previous?: number }>();
  let bytes = 0;
  const remove = (pts: number) => {
    const entry = frames.get(pts);
    if (!entry) return;
    frames.delete(pts);
    bytes -= entry.frame.byteSize;
    entry.frame.close();
  };
  return {
    remember(frame: DecodedFrame, previous?: number) {
      if (!frame.retain || frame.kind !== 'yuv' || frame.sample || frame.byteSize > limit) return;
      const pts = frame.ptsUs;
      const before = previous ?? frames.get(pts)?.previous;
      remove(pts);
      while (frames.size && (bytes + frame.byteSize > limit || frames.size >= 8)) {
        remove(frames.keys().next().value!);
      }
      frames.set(pts, { frame: frame.retain(), previous: before });
      bytes += frame.byteSize;
    },
    get(pts: number, next: boolean) {
      if (next) {
        for (const entry of frames.values()) if (entry.previous === pts) return entry.frame.retain!();
      } else {
        const hit = frames.get(pts);
        if (hit) return hit.frame.retain!();
        const previous = frames.get(pts + 1)?.previous;
        if (previous !== undefined) return frames.get(previous)?.frame.retain!();
      }
    },
    clear() { for (const pts of frames.keys()) remove(pts); },
  };
}
