/**
 * Lifecycle folding (research 01 §4). Chains are flat in practice: every follow-up's Original
 * Dissemination Identifier points at the root NEWT. Resolve recursively when it doesn't.
 */
export type Lifecycle = 'LIVE' | 'CANCELLED' | 'TERMINATED' | 'EXERCISED' | 'NOVATED';

export interface LifecycleEvent {
  disseminationId: string;
  originalId: string | null;
  action: string;
  eventType: string | null;
  /** Ordering keys: dissemination time when known, else event time. */
  dissemTs: number | null;
  eventTs: number | null;
  fileRow: number;
}

export function nextLifecycle(cur: Lifecycle, action: string, eventType: string | null): Lifecycle {
  switch (action) {
    case 'NEWT':
      return 'LIVE';
    case 'EROR':
      return 'CANCELLED';
    case 'REVI':
      return 'LIVE';
    case 'TERM':
      if (eventType === 'EXER') return 'EXERCISED';
      if (eventType === 'NOVA' || eventType === 'CLRG') return 'NOVATED';
      return 'TERMINATED';
    default:
      return cur; // CORR and MODI carry new terms but do not change status
  }
}

/** A NEWT that represents a priced trade at its execution time (the IV print series). */
export function isTradePrint(action: string, eventType: string | null): boolean {
  return action === 'NEWT' && (eventType === null || eventType === 'TRAD');
}

/** Numeric ordering key from the first 10 digits of the dissemination id (rises with dissemination time). */
export function idPrefix(id: string): number {
  const d = id.replace(/\D/g, '').slice(0, 10);
  return d ? Number(d) : 0;
}

export function compareEvents(a: LifecycleEvent, b: LifecycleEvent): number {
  const ta = a.dissemTs ?? a.eventTs ?? 0;
  const tb = b.dissemTs ?? b.eventTs ?? 0;
  if (ta !== tb) return ta - tb;
  const pa = idPrefix(a.disseminationId);
  const pb = idPrefix(b.disseminationId);
  if (pa !== pb) return pa - pb;
  return a.fileRow - b.fileRow;
}

/** Resolve each event's root id: coalesce(original, id), following chains through known non-root events. */
export function resolveRoots(events: { disseminationId: string; originalId: string | null }[], known?: Map<string, string>): Map<string, string> {
  const parent = new Map<string, string | null>();
  for (const e of events) parent.set(e.disseminationId, e.originalId);
  const out = new Map<string, string>();
  const find = (id: string, depth = 0): string => {
    if (out.has(id)) return out.get(id)!;
    if (known?.has(id)) return known.get(id)!;
    const p = parent.get(id);
    if (!p || p === id || depth > 20) return id;
    return find(p, depth + 1);
  };
  for (const e of events) out.set(e.disseminationId, find(e.disseminationId));
  return out;
}

export interface FoldedTrade {
  rootId: string;
  status: Lifecycle;
  /** Id of the event whose terms are current (the NEWT or its latest CORR/MODI). */
  termsId: string;
  /** Id of the latest CORR, if any (its terms replace the NEWT's for the print). */
  correctionId: string | null;
  lastEventId: string;
}

/** Fold a batch of events (any order) into per-root state. */
export function foldEvents(events: LifecycleEvent[], initial?: Map<string, FoldedTrade>, knownRoots?: Map<string, string>): Map<string, FoldedTrade> {
  const roots = resolveRoots(events, knownRoots);
  const sorted = events.slice().sort(compareEvents);
  const out = new Map<string, FoldedTrade>(initial ?? []);
  for (const e of sorted) {
    const root = roots.get(e.disseminationId)!;
    let t = out.get(root);
    if (!t) {
      t = { rootId: root, status: 'LIVE', termsId: root, correctionId: null, lastEventId: e.disseminationId };
      out.set(root, t);
    }
    t.status = nextLifecycle(t.status, e.action, e.eventType);
    if (e.action === 'CORR') {
      t.correctionId = e.disseminationId;
      t.termsId = e.disseminationId;
    } else if (e.action === 'MODI') t.termsId = e.disseminationId;
    t.lastEventId = e.disseminationId;
  }
  return out;
}
