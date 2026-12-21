export type PositionSide = 'long' | 'short';

export function stopLossTriggered(side: PositionSide, currentPrice: number, stopPrice: number): boolean {
  if (![currentPrice, stopPrice].every(Number.isFinite) || currentPrice < 0 || stopPrice < 0) {
    throw new RangeError('prices must be finite and non-negative');
  }
  return side === 'long' ? currentPrice <= stopPrice : currentPrice >= stopPrice;
}

export function realizedLoss(side: PositionSide, entryPrice: number, exitPrice: number, quantity: number): number {
  if (![entryPrice, exitPrice, quantity].every(Number.isFinite) || entryPrice < 0 || exitPrice < 0 || quantity < 0) {
    throw new RangeError('position values must be finite and non-negative');
  }
  const pnl = (exitPrice - entryPrice) * quantity * (side === 'long' ? 1 : -1);
  return Math.max(0, -pnl);
}
