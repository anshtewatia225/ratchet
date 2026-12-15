import type { PricingFn } from '@ratchet/core';

/**
 * USD per million tokens. Mock models carry illustrative prices so the dashboard has cost to show.
 * Real model prices are added with the real provider adapters (Phase 2) from the providers'
 * published pricing pages.
 */
export const PRICES: Record<string, { input: number; output: number }> = {
  'mock-small': { input: 0.25, output: 1.25 },
  'mock-large': { input: 3, output: 15 },
};

export const pricing: PricingFn = (_provider, model, usage) => {
  if (usage.costUsd !== undefined) return usage.costUsd; // provider-reported cost wins
  const p = PRICES[model];
  if (!p) return 0;
  return (usage.inputTokens * p.input + usage.outputTokens * p.output) / 1_000_000;
};
