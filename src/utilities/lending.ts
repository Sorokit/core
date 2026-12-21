/** Small, deterministic helpers for lending integrations.
 *
 * Network-specific deposit/borrow transactions remain the responsibility of
 * the caller; these functions keep collateral and interest calculations
 * consistent and free of floating-point rounding.
 */

export interface LendingPosition {
  collateral: bigint;
  debt: bigint;
  liquidationRatioBps: bigint;
}

/** Return the collateral ratio in basis points (10_000 = 100%). */
export function collateralRatioBps(position: LendingPosition): bigint {
  if (position.collateral < 0n || position.debt < 0n) {
    throw new RangeError('collateral and debt must be non-negative');
  }
  if (position.debt === 0n) return BigInt(Number.MAX_SAFE_INTEGER);
  return (position.collateral * 10_000n) / position.debt;
}

/** True when the position is at or below its configured liquidation ratio. */
export function isLiquidatable(position: LendingPosition): boolean {
  return collateralRatioBps(position) <= position.liquidationRatioBps;
}

/** Accrue simple interest using an integer rate in basis points. */
export function accrueInterest(principal: bigint, rateBps: bigint): bigint {
  if (principal < 0n || rateBps < 0n) {
    throw new RangeError('principal and rate must be non-negative');
  }
  return principal + (principal * rateBps) / 10_000n;
}
