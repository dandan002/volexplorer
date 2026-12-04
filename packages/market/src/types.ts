/** A spot quote (prices in quote ccy per 1 base). ts in epoch milliseconds. */
export interface SpotTick {
  pair: string; // EURUSD
  ts: number;
  bid: number;
  ask: number;
  src: string;
}

/** A one-minute bar of mid prices. ts = bar open, epoch seconds. */
export interface SpotBar {
  pair: string;
  ts: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Typical bid/ask spread in price units, when known. */
  spread?: number;
  src: string;
}

export interface RateObs {
  ccy: string;
  date: string; // YYYY-MM-DD
  /** Overnight rate as published, decimal (0.0402 = 4.02%). */
  rate: number;
  src: string;
}
