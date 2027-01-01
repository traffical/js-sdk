/**
 * Decision events across config refreshes (browser client).
 *
 * A client that is already running when an experiment starts has to report the
 * decisions of every allocation. A control group usually gets the values it had
 * before, so the values alone do not tell its new decision from the old one.
 */

import { describe, test, expect, afterEach } from "bun:test";
import type { ConfigBundle, BundlePolicy, DecisionEvent, TrackableEvent } from "@traffical/core";
import { TrafficalClient } from "./client.js";

const originalFetch = globalThis.fetch;

const experiment: BundlePolicy = {
  id: "pol_color",
  key: "color-test",
  state: "running",
  kind: "static",
  conditions: [],
  allocations: [
    // The same value as the parameter default.
    { id: "a0", name: "Control", key: "control", bucketRange: [0, 499], overrides: { "ui.color": "blue" } },
    { id: "a1", name: "Treatment", key: "treatment", bucketRange: [500, 999], overrides: { "ui.color": "green" } },
  ],
};

function bundle(version: string, policies: BundlePolicy[]): ConfigBundle {
  return {
    version,
    orgId: "org_test",
    projectId: "proj_test",
    env: "production",
    hashing: { unitKey: "userId", bucketCount: 1000 },
    parameters: [
      { key: "ui.color", type: "string", default: "blue", layerId: "layer_ui", namespace: "ui" },
    ],
    layers: [{ id: "layer_ui", policies }],
  };
}

/** Serves one config after the other. The last one stays. */
function serveConfigs(configs: ConfigBundle[]) {
  let call = 0;
  globalThis.fetch = (async () => {
    const body = configs[Math.min(call, configs.length - 1)];
    call++;
    return new Response(JSON.stringify(body), { headers: { ETag: `"v${call}"` } });
  }) as unknown as typeof fetch;
}

async function startClient() {
  const events: DecisionEvent[] = [];
  const client = new TrafficalClient({
    orgId: "org_test",
    projectId: "proj_test",
    env: "production",
    apiKey: "traffical_sk_test",
    refreshIntervalMs: -1, // Refreshes are triggered by hand.
    disableCloudEvents: true,
    eventLogger: (event: TrackableEvent) => {
      if (event.type === "decision") events.push(event);
    },
  });
  await client.initialize();
  return { client, events };
}

const users = Array.from({ length: 1000 }, (_, i) => `user-${i}`);

/** Decides for every user, and counts the users per allocation. */
function decideForAll(client: TrafficalClient) {
  return countBy(
    users.map((userId) => client.decide({ userId }, { "ui.color": "red" }).metadata.layers[0].allocationName)
  );
}

function countBy(names: (string | undefined)[]) {
  const counts: Record<string, number> = {};
  for (const name of names) counts[name ?? "none"] = (counts[name ?? "none"] ?? 0) + 1;
  return counts;
}

const allocationsOf = (events: DecisionEvent[]) => countBy(events.map((e) => e.layers[0].allocationName));

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("decision events when the config changes under a running client", () => {
  test("an experiment that starts reports its control group too", async () => {
    serveConfigs([bundle("v1", []), bundle("v2", [experiment])]);
    const { client, events } = await startClient();

    decideForAll(client);
    expect(allocationsOf(events)).toEqual({ none: 1000 });
    events.length = 0;

    await client.refreshConfig();
    const assigned = decideForAll(client);
    expect(assigned.Control).toBeGreaterThan(400);
    expect(assigned.Treatment).toBeGreaterThan(400);
    expect(allocationsOf(events)).toEqual(assigned);

    await client.destroy();
  });

  test("a decision with an unchanged outcome is reported once, across refreshes", async () => {
    serveConfigs([bundle("v1", [experiment]), bundle("v2", [experiment])]);
    const { client, events } = await startClient();

    decideForAll(client);
    decideForAll(client);
    await client.refreshConfig();
    expect(client.getConfigVersion()).toBe("v2");
    decideForAll(client);
    expect(events).toHaveLength(1000);

    await client.destroy();
  });
});
