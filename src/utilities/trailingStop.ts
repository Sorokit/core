import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export interface TrailingStopPosition { id?: string; asset: string; quantity: number; entryPrice: number; trailDistance: number; }
export interface TrailingStopExecution { positionId: string; asset: string; quantity: number; price: number; stopPrice: number; realizedGain: number; timestamp: number; }
export type TrailingStopExecutor = (execution: TrailingStopExecution) => void | Promise<void>;
export interface TrailingStopConfig { positions: TrailingStopPosition[]; executor: TrailingStopExecutor; pollIntervalMs?: number; now?: () => number; }
function positive(value: number): boolean { return Number.isFinite(value) && value > 0; }
function validate(position: TrailingStopPosition): void { if (!position.asset.trim() || !positive(position.quantity) || !positive(position.entryPrice) || !positive(position.trailDistance)) throw new Error("TrailingStop: position values must be positive and asset is required"); }

export class TrailingStopStrategy {
  private readonly executor: TrailingStopExecutor; private readonly nowFn: () => number; private readonly intervalMs: number; private readonly positions = new Map<string, TrailingStopPosition & { highestPrice: number; stopPrice: number }>(); private readonly executions: TrailingStopExecution[] = []; private seq = 0; private timer: ReturnType<typeof setInterval> | null = null;
  constructor(config: TrailingStopConfig) { if (typeof config.executor !== "function") throw new Error("TrailingStop: executor is required"); this.executor = config.executor; this.nowFn = config.now ?? (() => Date.now()); this.intervalMs = config.pollIntervalMs ?? 5000; if (!positive(this.intervalMs)) throw new Error("TrailingStop: pollIntervalMs must be positive"); for (const position of config.positions) this.addPosition(position); }
  get isRunning(): boolean { return this.timer !== null; }
  addPosition(position: TrailingStopPosition): SorokitResult<TrailingStopPosition & { highestPrice: number; stopPrice: number }> { try { validate(position); } catch (cause) { return err(SorokitErrorCode.VALIDATION, cause instanceof Error ? cause.message : String(cause)); } const id = position.id?.trim() || `trailing_stop_${++this.seq}`; const tracked = { ...position, id, highestPrice: position.entryPrice, stopPrice: position.entryPrice - position.trailDistance }; this.positions.set(id, tracked); return ok({ ...tracked }); }
  removePosition(id: string): boolean { return this.positions.delete(id); }
  getPositions() { return Array.from(this.positions.values()).map((position) => ({ ...position })); }
  getExecutions(): TrailingStopExecution[] { return this.executions.map((execution) => ({ ...execution })); }
  start(priceProvider: (asset: string) => number | Promise<number>): void { if (this.timer !== null) return; void this.checkPrices(priceProvider); this.timer = setInterval(() => void this.checkPrices(priceProvider), this.intervalMs); }
  stop(): void { if (this.timer !== null) { clearInterval(this.timer); this.timer = null; } }
  dispose(): void { this.stop(); }
  async checkPrices(priceProvider: (asset: string) => number | Promise<number>): Promise<SorokitResult<TrailingStopExecution[]>> { const completed: TrailingStopExecution[] = []; for (const position of this.positions.values()) { const price = await priceProvider(position.asset); if (!positive(price)) continue; if (price > position.highestPrice) { position.highestPrice = price; position.stopPrice = price - position.trailDistance; } if (price > position.stopPrice) continue; const execution: TrailingStopExecution = { positionId: position.id!, asset: position.asset, quantity: position.quantity, price, stopPrice: position.stopPrice, realizedGain: (price - position.entryPrice) * position.quantity, timestamp: this.nowFn() }; try { await this.executor(execution); } catch (cause) { return err(SorokitErrorCode.TX_SUBMIT_FAILED, "Trailing stop execution failed", cause); } this.executions.push(execution); this.positions.delete(position.id!); completed.push({ ...execution }); } if (this.positions.size === 0) this.stop(); return ok(completed); }
}
export function createTrailingStopStrategy(config: TrailingStopConfig): TrailingStopStrategy { return new TrailingStopStrategy(config); }
export function calculateTrailingStop(highestPrice: number, trailDistance: number): number { if (!positive(highestPrice) || !positive(trailDistance)) throw new RangeError("highestPrice and trailDistance must be positive"); return highestPrice - trailDistance; }
