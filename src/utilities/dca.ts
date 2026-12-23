import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export interface DcaPurchase { asset: string; amount: number; price: number; quantity: number; timestamp: number; }
export interface DcaStrategyConfig { asset: string; totalAmount: number; installments: number; intervalMs: number; execute?: (purchase: DcaPurchase) => void | Promise<void>; now?: () => number; }
export interface DcaPerformance { invested: number; quantity: number; averageCost: number; currentValue: number; profit: number; returnPercent: number; lumpSumQuantity: number; lumpSumValue: number; dcaOutperformedLumpSum: boolean; }

function validPositive(value: number): boolean { return Number.isFinite(value) && value > 0; }
function validateConfig(config: DcaStrategyConfig): void {
  if (!config.asset.trim()) throw new Error("DcaStrategy: asset is required");
  if (!validPositive(config.totalAmount)) throw new Error("DcaStrategy: totalAmount must be positive");
  if (!Number.isInteger(config.installments) || config.installments <= 0) throw new Error("DcaStrategy: installments must be a positive integer");
  if (!validPositive(config.intervalMs)) throw new Error("DcaStrategy: intervalMs must be positive");
}

export function calculateDcaCostBasis(purchases: DcaPurchase[]): { invested: number; quantity: number; averageCost: number } {
  const invested = purchases.reduce((sum, purchase) => sum + purchase.amount, 0);
  const quantity = purchases.reduce((sum, purchase) => sum + purchase.quantity, 0);
  return { invested, quantity, averageCost: quantity > 0 ? invested / quantity : 0 };
}

export function compareDcaToLumpSum(totalAmount: number, purchases: DcaPurchase[], currentPrice: number): DcaPerformance {
  if (!validPositive(totalAmount) || !validPositive(currentPrice)) throw new RangeError("totalAmount and currentPrice must be positive");
  const basis = calculateDcaCostBasis(purchases);
  const currentValue = basis.quantity * currentPrice;
  const lumpSumPrice = purchases[0]?.price ?? currentPrice;
  const lumpSumQuantity = totalAmount / lumpSumPrice;
  const lumpSumValue = lumpSumQuantity * currentPrice;
  return { invested: basis.invested, quantity: basis.quantity, averageCost: basis.averageCost, currentValue, profit: currentValue - basis.invested, returnPercent: basis.invested > 0 ? ((currentValue - basis.invested) / basis.invested) * 100 : 0, lumpSumQuantity, lumpSumValue, dcaOutperformedLumpSum: currentValue >= lumpSumValue };
}

export class DcaStrategy {
  private readonly config: DcaStrategyConfig;
  private readonly nowFn: () => number;
  private readonly purchaseAmount: number;
  private purchases: DcaPurchase[] = [];
  private nextIndex = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(config: DcaStrategyConfig) { validateConfig(config); this.config = config; this.nowFn = config.now ?? (() => Date.now()); this.purchaseAmount = config.totalAmount / config.installments; }
  get isRunning(): boolean { return this.timer !== null; }
  getPurchaseHistory(): DcaPurchase[] { return this.purchases.map((purchase) => ({ ...purchase })); }
  get remainingInstallments(): number { return this.config.installments - this.nextIndex; }
  get nextPurchaseAt(): number | undefined { return this.nextIndex < this.config.installments ? this.nextIndex * this.config.intervalMs : undefined; }
  stop(): void { if (this.timer !== null) { clearInterval(this.timer); this.timer = null; } }
  dispose(): void { this.stop(); }
  start(priceProvider: () => number | Promise<number>): void { if (this.timer !== null || this.nextIndex >= this.config.installments) return; void this.executeDue(this.nowFn(), priceProvider); this.timer = setInterval(() => void this.executeDue(this.nowFn(), priceProvider), this.config.intervalMs); }
  async executeDue(timestamp: number, priceProvider: () => number | Promise<number>): Promise<SorokitResult<DcaPurchase | null>> {
    if (this.nextIndex >= this.config.installments) { this.stop(); return ok(null); }
    if (this.nextIndex > 0 && timestamp < this.nextIndex * this.config.intervalMs) return ok(null);
    const price = await priceProvider();
    if (!validPositive(price)) return err(SorokitErrorCode.VALIDATION, "DCA price must be positive");
    const purchase: DcaPurchase = { asset: this.config.asset, amount: this.purchaseAmount, price, quantity: this.purchaseAmount / price, timestamp };
    try { await this.config.execute?.(purchase); } catch (cause) { return err(SorokitErrorCode.TX_SUBMIT_FAILED, "DCA purchase execution failed", cause); }
    this.purchases.push(purchase); this.nextIndex += 1; if (this.nextIndex >= this.config.installments) this.stop(); return ok({ ...purchase });
  }
  getCostBasis() { return calculateDcaCostBasis(this.purchases); }
  getPerformance(currentPrice: number): SorokitResult<DcaPerformance> { if (!validPositive(currentPrice)) return err(SorokitErrorCode.VALIDATION, "currentPrice must be positive"); return ok(compareDcaToLumpSum(this.config.totalAmount, this.purchases, currentPrice)); }
}
export function createDcaStrategy(config: DcaStrategyConfig): DcaStrategy { return new DcaStrategy(config); }
