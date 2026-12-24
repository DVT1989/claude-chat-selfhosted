/**
 * Run cost recomputed from the four token kinds of usage_logs (input without cache, output, cache_read, cache_creation).
 *
 *   cost = ( input * P.in + output * P.out + cache_read * P.cacheRead + cache_creation * P.cacheWrite ) / 1_000_000
 *
 * Prices in USD per million tokens (list prices, cached 2026-11-03). cacheWrite = 5-minute cache write (1.25 x input);
 * a 1-hour write would be 2 x input, the CLI does not report which one was used. Haiku 5.5: price up to 100K prompt tokens.
 * The aliases (opus/sonnet/haiku) are mapped to the current generation: an ASSUMPTION about what the Claude CLI resolves;
 * check against cost_usd (the CLI's own figure) when a price changes. Unknown model (e.g. 'inherit'): null.
 */
interface Price { in: number; out: number; cacheRead: number; cacheWrite: number }
const P = (i: number, o: number, r: number, w = i * 1.25): Price => ({ in: i, out: o, cacheRead: r, cacheWrite: w });

const PRICES: Record<string, Price> = {
  'claude-fable-5-2': P(8, 40, 0.2, 10),
  'claude-fable-5-1': P(10, 50, 1),
  'claude-fable-5': P(10, 50, 1),
  'claude-opus-5-5': P(4, 20, 0.2, 5),
  'claude-opus-5': P(5, 25, 0.5),
  'claude-opus-4-8': P(5, 25, 0.5),
  'claude-opus-4-7': P(5, 25, 0.5),
  'claude-opus-4-6': P(5, 25, 0.5),
  'claude-sonnet-5-5': P(2, 10, 0.1, 2.5),
  'claude-sonnet-5': P(2, 10, 0.2, 2.5),
  'claude-sonnet-4-6': P(3, 15, 0.3),
  'claude-haiku-5-5': P(0.1, 0.5, 0.01, 0.125),
  'claude-haiku-4-5': P(1, 5, 0.1),
};
const ALIAS: Record<string, string> = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };

function priceFor(model: string | null | undefined): Price | null {
  if (!model) return null;
  const m = model.toLowerCase().replace(/\[.*\]$/, '').replace(/\./g, '-').replace(/-\d{8}$/, '');
  return PRICES[ALIAS[m] ?? m] ?? null;
}

/** USD, 6 decimals, or null when the model has no known price. */
export function recomputeCost(model: string | null | undefined, t: { input: number; output: number; cacheRead: number; cacheCreation: number }): number | null {
  const p = priceFor(model);
  if (!p) return null;
  const usd = (t.input * p.in + t.output * p.out + t.cacheRead * p.cacheRead + t.cacheCreation * p.cacheWrite) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}
