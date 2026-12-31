/**
 * What counts as the same decision.
 *
 * Decisions come from the real engine, so these tests also cover what it tells
 * the deduplicator.
 */

import { describe, test, expect } from "bun:test";
import { decide, type ResolveOptions } from "../resolution/engine.js";
import { DecisionDeduplicator } from "./decision-dedup.js";
import type { BundleLayer, BundlePolicy, ConfigBundle, Context } from "../types/index.js";

function policy(id: string, changes: Partial<BundlePolicy> = {}): BundlePolicy {
  return {
    id,
    state: "running",
    kind: "static",
    conditions: [],
    allocations: [{ id: `${id}_a`, name: "Control", key: "control", bucketRange: [0, 999], overrides: {} }],
    ...changes,
  };
}

/** Every layer `x` has one parameter, `x.value`, with the default 0. */
function bundle(...layers: BundleLayer[]): ConfigBundle {
  return {
    version: "v1",
    orgId: "org",
    projectId: "proj",
    env: "test",
    hashing: { unitKey: "userId", bucketCount: 1000 },
    parameters: layers.map(({ id }) => ({
      key: `${id}.value`,
      type: "number",
      default: 0,
      layerId: id,
      namespace: id,
    })),
    layers,
  };
}

/** Decides for the parameter of layer `a`. */
function hash(config: ConfigBundle, context: Context = {}, options?: ResolveOptions): string {
  return DecisionDeduplicator.hashDecision(
    decide(config, { userId: "user-1", ...context }, { "a.value": 0 }, options)
  );
}

/** Learns from `country`. `price` changes the probabilities, but is not logged. */
const contextual = policy("pol_ctx", {
  kind: "adaptive",
  contextLogging: { allowedFields: ["country"] },
  contextualModel: {
    gamma: 1,
    actionProbabilityFloor: 0.05,
    defaultAllocationScore: 0,
    generatedAt: "m1",
    coefficients: {
      control: { intercept: 1, numeric: [{ key: "price", coef: 0.001, missing: 0 }], categorical: [] },
    },
  },
  allocations: [
    { id: "c0", name: "Control", key: "control", bucketRange: [0, 499], overrides: {} },
    { id: "c1", name: "Treatment", key: "treatment", bucketRange: [500, 999], overrides: {} },
  ],
});

const perProduct = (resolutionMode: "bundle" | "edge") =>
  policy("pol_entity", {
    kind: "adaptive",
    contextLogging: { allowedFields: ["productId", "position"] },
    entityConfig: { entityKeys: ["productId"], resolutionMode },
  });

describe("DecisionDeduplicator.hashDecision", () => {
  test("changes when an experiment starts or ends, even if the values do not", () => {
    const before = hash(bundle({ id: "a", policies: [] }));
    const during = hash(bundle({ id: "a", policies: [policy("p1")] }));
    const next = hash(bundle({ id: "a", policies: [policy("p2")] }));
    expect(new Set([before, during, next]).size).toBe(3);
    expect(hash(bundle({ id: "a", policies: [policy("p1", { state: "completed" })] }))).toBe(before);
  });

  test("changes when the unit becomes eligible, even if the values do not", () => {
    const conditions = [{ field: "page", op: "eq" as const, value: "checkout" }];
    const config = bundle({ id: "a", policies: [policy("p1", { conditions })] });
    expect(hash(config, { page: "checkout" })).not.toBe(hash(config, { page: "home" }));
  });

  test("changes when the unit moves to another allocation with the same values", () => {
    const [control] = policy("p1").allocations;
    const other = { ...control, id: "p1_b", name: "Other", key: "other" };
    expect(hash(bundle({ id: "a", policies: [policy("p1", { allocations: [other] })] }))).not.toBe(
      hash(bundle({ id: "a", policies: [policy("p1")] }))
    );
  });

  test("changes with the values", () => {
    const [control] = policy("p1").allocations;
    const edited = { ...control, overrides: { "a.value": 1 } };
    expect(hash(bundle({ id: "a", policies: [policy("p1", { allocations: [edited] })] }))).not.toBe(
      hash(bundle({ id: "a", policies: [policy("p1")] }))
    );
  });

  test("changes with the unit of a layer that has its own", () => {
    const config = bundle({ id: "a", unitKey: "storeId", policies: [policy("p1")] });
    expect(hash(config, { storeId: "s1" })).toBe(hash(config, { storeId: "s1" }));
    expect(hash(config, { storeId: "s1" })).not.toBe(hash(config, { storeId: "s2" }));
  });

  test("stays the same for a new config version and another order of the layers", () => {
    const layers = [
      { id: "a", policies: [policy("p1")] },
      { id: "b", policies: [policy("p2")] },
    ];
    const hashBoth = (config: ConfigBundle) =>
      DecisionDeduplicator.hashDecision(decide(config, { userId: "user-1" }, { "a.value": 0, "b.value": 0 }));
    const refreshed = { ...bundle(...[...layers].reverse()), version: "v2" };
    expect(hashBoth(refreshed)).toBe(hashBoth(bundle(...layers)));
  });

  test("ignores layers that were not requested", () => {
    const a = { id: "a", policies: [policy("p1")] };
    const alone = hash(bundle(a));
    expect(hash(bundle(a, { id: "b", policies: [policy("p2")] }))).toBe(alone);
    expect(hash(bundle(a, { id: "b", policies: [contextual] }), { country: "DE" })).toBe(alone);
  });

  test("ignores the context of a policy without probabilities", () => {
    const config = bundle({
      id: "a",
      policies: [policy("p1", { contextLogging: { allowedFields: ["country"] } })],
    });
    expect(hash(config, { country: "DE" })).toBe(hash(config, { country: "FR" }));
  });

  test("of a contextual policy changes with the logged context and the probability", () => {
    const config = bundle({ id: "a", policies: [contextual] });
    const base = { country: "DE", price: 1 };
    const allocations = [base, { ...base, country: "FR" }, { ...base, price: 2 }].map(
      (context) => decide(config, { userId: "user-1", ...context }, { "a.value": 0 }).metadata.layers[0].allocationKey
    );
    expect(new Set(allocations).size).toBe(1); // Always the same allocation.

    expect(hash(config, base)).toBe(hash(config, base));
    expect(hash(config, { ...base, country: "FR" })).not.toBe(hash(config, base));
    expect(hash(config, { ...base, price: 2 })).not.toBe(hash(config, base));
    // Neither logged nor used.
    expect(hash(config, { ...base, scrollY: 300 })).toBe(hash(config, base));
  });

  test("of a contextual policy ignores what policies in other layers log", () => {
    const config = bundle({ id: "a", policies: [contextual] }, { id: "b", policies: [perProduct("bundle")] });
    const decision = decide(config, { userId: "user-1", country: "DE", productId: "p1" }, { "a.value": 0 });
    expect(decision.metadata.filteredContext).toEqual({ country: "DE", productId: "p1" });
    expect(hash(config, { country: "DE", productId: "p1" })).toBe(hash(config, { country: "DE", productId: "p2" }));
  });

  test("of a per-entity policy changes with the entity", () => {
    const inBundle = bundle({ id: "a", policies: [perProduct("bundle")] });
    expect(hash(inBundle, { productId: "p1" })).not.toBe(hash(inBundle, { productId: "p2" }));

    // Resolved by the edge, so without a probability: only the entity counts.
    const byEdge = bundle({ id: "a", policies: [perProduct("edge")] });
    const edge = (entityId: string, position: number) =>
      hash(byEdge, { productId: entityId, position }, {
        edgeResults: new Map([["pol_entity", { allocationIndex: 0, entityId }]]),
      });
    expect(edge("p1", 1)).not.toBe(edge("p2", 1));
    expect(edge("p1", 1)).toBe(edge("p1", 2));
  });

  test("uses all of the logged context if the decision does not say which fields count", () => {
    const config = bundle({ id: "a", policies: [contextual] });
    const fromServer = (country: string) => {
      const decision = decide(config, { userId: "user-1", country }, { "a.value": 0 });
      delete decision.metadata.outcomeContextFields;
      return DecisionDeduplicator.hashDecision(decision);
    };
    expect(fromServer("DE")).toBe(fromServer("DE"));
    expect(fromServer("DE")).not.toBe(fromServer("FR"));
  });

  test("accepts a context that cannot be serialized", () => {
    const config = bundle({ id: "a", policies: [contextual] });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const country of [circular, 1n, Symbol("s"), () => 1, Number.NaN, null]) {
      expect(() => hash(config, { country })).not.toThrow();
    }
    expect(hash(config, { country: "1" })).not.toBe(hash(config, { country: 1 }));
  });
});

describe("DecisionDeduplicator", () => {
  test("lets a decision through once per unit and TTL", async () => {
    const config = bundle({ id: "a", policies: [policy("p1")] });
    const dedup = new DecisionDeduplicator({ ttlMs: 20 });
    expect(dedup.checkAndMark("user-1", hash(config))).toBe(true);
    expect(dedup.checkAndMark("user-1", hash(config))).toBe(false);
    expect(dedup.checkAndMark("user-2", hash(config))).toBe(true);
    await Bun.sleep(30);
    expect(dedup.checkAndMark("user-1", hash(config))).toBe(true);
  });
});
