import { computeGreekSeries, type GreekInput } from '../lib/focus';

self.onmessage = (e: MessageEvent<{ id: number; input: GreekInput }>) => {
  const { id, input } = e.data;
  try {
    (self as unknown as Worker).postMessage({ id, out: computeGreekSeries(input) });
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: String(err) });
  }
};
