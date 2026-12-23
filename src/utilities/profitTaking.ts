import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export interface ProfitTarget { id?: string; asset: string; quantity: number; targetPrice: number; entryPrice: number; }
export interface ProfitTakingExecution { targetId: string; asset: string; quantity: number; price: number; realizedGain: number; timestamp: number; }
export type ProfitTakingExecutor = (execution: ProfitTakingExecution) => void | Promise<void>;
export interface ProfitTakingConfig { targets: ProfitTarget[]; executor: ProfitTakingExecutor; pollIntervalMs?: number; now?: () => number; }

function positive(value: number): boolean { return Number.isFinite(value) && value > 0; }
function validateTarget(target: ProfitTarget): void { if (!target.asset.trim() || !positive(target.quantity) || !positive(target.targetPrice) || !positive(target.entryPrice)) throw new Error("ProfitTaking: target values must be positive and asset is required"); }

export class ProfitTakingStrategy {
  private readonly executor: ProfitTakingExecutor; private readonly nowFn: () => number; private readonly intervalMs: number; private readonly targets = new Map<string, ProfitTarget>(); private readonly executions: ProfitTakingExecution[] = []; private seq = 0; private timer: ReturnType<typeof setInterval> | null = null;
  constructor(config: ProfitTakingConfig) { if (typeof config.executor !== "function") throw new Error("ProfitTaking: executor is required"); this.executor = config.executor; this.nowFn = config.now ?? (() => Date.now()); this.intervalMs = config.pollIntervalMs ?? 5000; if (!positive(this.intervalMs)) throw new Error("ProfitTaking: pollIntervalMs must be positive"); for (const target of config.targets) this.addTarget(target); }
  get isRunning(): boolean { return this.timer !== null; }
  addTarget(target: ProfitTarget): SorokitResult<ProfitTarget> { try { validateTarget(target); } catch (cause) { return err(SorokitErrorCode.VALIDATION, cause instanceof Error ? cause.message : String(cause)); } const id = target.id?.trim() || `profit_target_${++this.seq}`; const saved = { ...target, id }; this.targets.set(id, saved); return ok({ ...saved }); }
  removeTarget(id: string): boolean { return this.targets.delete(id); }
  getTargets(): ProfitTarget[] { return Array.from(this.targets.values()).map((target) => ({ ...target })); }
  getExecutions(): ProfitTakingExecution[] { return this.executions.map((execution) => ({ ...execution })); }
  getRealizedGain(targetId?: string): number { return this.executions.filter((execution) => targetId === undefined || execution.targetId === targetId).reduce((sum, execution) => sum + execution.realizedGain, 0); }
  start(priceProvider: (asset: string) => number | Promise<number>): void { if (this.timer !== null) return; void this.checkPrices(priceProvider); this.timer = setInterval(() => void this.checkPrices(priceProvider), this.intervalMs); }
  stop(): void { if (this.timer !== null) { clearInterval(this.timer); this.timer = null; } }
  dispose(): void { this.stop(); }
  async checkPrices(priceProvider: (asset: string) => number | Promise<number>): Promise<SorokitResult<ProfitTakingExecution[]>> { const completed: ProfitTakingExecution[] = []; for (const target of this.targets.values()) { const price = await priceProvider(target.asset); if (!positive(price) || price < target.targetPrice) continue; const execution: ProfitTakingExecution = { targetId: target.id!, asset: target.asset, quantity: target.quantity, price, realizedGain: (price - target.entryPrice) * target.quantity, timestamp: this.nowFn() }; try { await this.executor(execution); } catch (cause) { return err(SorokitErrorCode.TX_SUBMIT_FAILED, "Take-profit execution failed", cause); } this.executions.push(execution); this.targets.delete(target.id!); completed.push({ ...execution }); } if (this.targets.size === 0) this.stop(); return ok(completed); }
}
export function createProfitTakingStrategy(config: ProfitTakingConfig): ProfitTakingStrategy { return new ProfitTakingStrategy(config); }
export function calculateRealizedGain(entryPrice: number, exitPrice: number, quantity: number): number { if (![entryPrice, exitPrice, quantity].every(positive)) throw new RangeError("prices and quantity must be positive"); return (exitPrice - entryPrice) * quantity; }
