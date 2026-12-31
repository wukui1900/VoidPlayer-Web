import type { ReviewSession } from '../../session.ts';
import type { Slot } from '../../../shared/review/model.ts';

export function frameLabel(au: number | null, display?: number | null) {
  return '#' + (au ?? '—') + '/' + (display ?? '—');
}

// Resolve display order from the presentation index. POC may reset at a GOP boundary.
export function resolveFrameLabel(session: ReviewSession, slot: Slot, au: number, sourcePtsUs: number | undefined,
  update: (label: string) => void) {
  const time = session.bitstreamFrameTime(slot, au, sourcePtsUs);
  if (time == null) return;
  void session.rankAnalysisFrame(slot, time, 'pts', { cachedOnly: true })
    .then(rank => {
      if ('rank' in rank && rank.complete && rank.ordinal === au) update(frameLabel(au, rank.rank));
    });
}
