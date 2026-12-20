import { describe, it, expect, vi } from "vitest";
import {
  InvalidationHookRegistry,
  createInvalidationHookRegistry,
  matchesInvalidationPattern,
  type InvalidationHookEvent,
} from "../shared/cacheInvalidation";

function event(
  type: string,
  overrides: Partial<InvalidationHookEvent> = {},
): InvalidationHookEvent {
  return { type, timestamp: Date.now(), ...overrides };
}

describe("matchesInvalidationPattern", () => {
  it("matches exact event types", () => {
    expect(matchesInvalidationPattern("account_change", "account_change")).toBe(true);
    expect(matchesInvalidationPattern("account_change", "balance_change")).toBe(false);
  });

  it("matches a trailing wildcard", () => {
    expect(matchesInvalidationPattern("contract_*", "contract_upgrade")).toBe(true);
    expect(matchesInvalidationPattern("contract_*", "contract_state_change")).toBe(true);
    expect(matchesInvalidationPattern("contract_*", "account_change")).toBe(false);
  });

  it("matches a leading wildcard", () => {
    expect(matchesInvalidationPattern("*_change", "account_change")).toBe(true);
    expect(matchesInvalidationPattern("*_change", "contract_upgrade")).toBe(false);
  });

  it("matches the bare '*' pattern against anything", () => {
    expect(matchesInvalidationPattern("*", "anything_at_all")).toBe(true);
  });
});

describe("InvalidationHookRegistry", () => {
  it("invokes a handler registered for an exact event type", async () => {
    const registry = createInvalidationHookRegistry();
    const handler = vi.fn();
    registry.register("account_change", handler);

    await registry.emit(event("account_change", { affectedAccount: "GABC" }));

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ type: "account_change", affectedAccount: "GABC" }),
    );
  });

  it("invokes handlers registered with a wildcard pattern", async () => {
    const registry = new InvalidationHookRegistry();
    const handler = vi.fn();
    registry.register("contract_*", handler);

    await registry.emit(event("contract_upgrade"));
    await registry.emit(event("contract_state_change"));
    await registry.emit(event("account_change"));

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("invokes every matching handler across multiple patterns", async () => {
    const registry = new InvalidationHookRegistry();
    const specific = vi.fn();
    const wildcard = vi.fn();
    registry.register("account_change", specific);
    registry.register("*", wildcard);

    await registry.emit(event("account_change"));

    expect(specific).toHaveBeenCalledTimes(1);
    expect(wildcard).toHaveBeenCalledTimes(1);
  });

  it("does not invoke handlers for non-matching event types", async () => {
    const registry = new InvalidationHookRegistry();
    const handler = vi.fn();
    registry.register("trustline_change", handler);

    await registry.emit(event("account_change"));

    expect(handler).not.toHaveBeenCalled();
  });

  it("awaits async handlers, so cleanup is complete when emit resolves", async () => {
    const registry = new InvalidationHookRegistry();
    let cleanedUp = false;
    registry.register("account_change", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      cleanedUp = true;
    });

    await registry.emit(event("account_change"));

    expect(cleanedUp).toBe(true);
  });

  it("isolates a throwing/rejecting handler from the rest", async () => {
    const registry = new InvalidationHookRegistry();
    const good = vi.fn();
    registry.register("account_change", () => {
      throw new Error("boom");
    });
    registry.register("account_change", good);

    await expect(registry.emit(event("account_change"))).resolves.toBeUndefined();
    expect(good).toHaveBeenCalledTimes(1);
  });

  it("logs (does not throw) when a handler fails and a logger is supplied", async () => {
    const warn = vi.fn();
    const registry = new InvalidationHookRegistry({
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error: vi.fn(),
    } as never);
    registry.register("account_change", async () => {
      throw new Error("async boom");
    });

    await registry.emit(event("account_change"));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/account_change/);
  });

  it("supports unregistering a single handler via the returned function", async () => {
    const registry = new InvalidationHookRegistry();
    const handler = vi.fn();
    const unregister = registry.register("account_change", handler);

    unregister();
    await registry.emit(event("account_change"));

    expect(handler).not.toHaveBeenCalled();
  });

  it("supports unregistering an entire pattern, and clearing everything", async () => {
    const registry = new InvalidationHookRegistry();
    const a = vi.fn();
    const b = vi.fn();
    registry.register("account_change", a);
    registry.register("balance_change", b);

    registry.unregister("account_change");
    expect(registry.size).toBe(1);

    registry.unregister();
    expect(registry.size).toBe(0);

    await registry.emit(event("balance_change"));
    expect(b).not.toHaveBeenCalled();
  });

  it("tracks the number of registered handlers via size", () => {
    const registry = new InvalidationHookRegistry();
    expect(registry.size).toBe(0);
    registry.register("account_change", vi.fn());
    registry.register("account_change", vi.fn());
    registry.register("balance_change", vi.fn());
    expect(registry.size).toBe(3);
  });
});
