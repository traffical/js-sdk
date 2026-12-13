/**
 * Conditional config fetch (304 Not Modified).
 *
 * The edge answers a matching `If-None-Match` with a bodyless 304, and the
 * validator clients hold is usually the weak form `W/"<version>"`: the CDN
 * weakens the edge's strong ETag whenever it compresses the response. These
 * tests pin what the client does with that: echo the tag back verbatim, keep
 * the bundle it already holds on a 304, and survive a 304 it has no bundle for.
 */

import { describe, test, expect, afterEach, mock } from "bun:test";
import { TrafficalClient } from "./client.js";

const originalFetch = globalThis.fetch;
const originalWarn = console.warn;

function bundle(version: string, color: string) {
  return {
    version,
    orgId: "org_test",
    projectId: "proj_test",
    env: "production",
    hashing: { unitKey: "userId", bucketCount: 1000 },
    parameters: [
      { key: "ui.color", type: "string", default: color, layerId: "layer_1", namespace: "ui" },
    ],
    layers: [],
  };
}

const V1 = "2024-01-01T00:00:00.000Z";
const V2 = "2024-02-01T00:00:00.000Z";

const clientOpts = {
  orgId: "org_test",
  projectId: "proj_test",
  env: "production",
  apiKey: "traffical_sk_test",
  refreshIntervalMs: -1, // Disable background refresh; drive refetch manually.
  trackDecisions: false,
};

type Reply = { status: 200; body: unknown; etag: string } | { status: 304 };

/** Fetch mock that plays `replies` in order (last one sticks) and records the If-None-Match of each call. */
function scriptedFetch(replies: Reply[]) {
  const sentIfNoneMatch: (string | null)[] = [];
  let call = 0;
  const fetchMock = mock(async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sentIfNoneMatch.push(headers.get("If-None-Match"));
    const reply = replies[Math.min(call, replies.length - 1)]!;
    call++;
    if (reply.status === 304) {
      return {
        ok: false, // 304 is not in the 2xx range; the client must branch on status first.
        status: 304,
        statusText: "Not Modified",
        json: async () => {
          throw new Error("a 304 has no body");
        },
        headers: new Headers(),
      } as unknown as Response;
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => reply.body,
      headers: new Headers({ ETag: reply.etag }),
    } as unknown as Response;
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return { fetchMock, sentIfNoneMatch };
}

function captureWarnings(): string[] {
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  return warnings;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.warn = originalWarn;
});

describe("js-client conditional config fetch", () => {
  test("echoes a weak ETag verbatim and keeps its bundle on 304", async () => {
    const warnings = captureWarnings();
    const { sentIfNoneMatch } = scriptedFetch([
      { status: 200, body: bundle(V1, "#AAA"), etag: `W/"${V1}"` },
      { status: 304 },
    ]);

    const client = new TrafficalClient(clientOpts);
    await client.initialize();
    await client.refreshConfig();

    expect(sentIfNoneMatch).toEqual([null, `W/"${V1}"`]);
    expect(client.getConfigVersion()).toBe(V1);
    const params = client.getParams({ context: { userId: "user-1" }, defaults: { "ui.color": "#000" } });
    expect(params["ui.color"]).toBe("#AAA");
    expect(warnings).toEqual([]);

    client.destroy();
  });

  test("a 304 does not re-run plugin onConfigUpdate hooks", async () => {
    scriptedFetch([
      { status: 200, body: bundle(V1, "#AAA"), etag: `W/"${V1}"` },
      { status: 304 },
    ]);
    const seen: (string | undefined)[] = [];

    const client = new TrafficalClient(clientOpts);
    client.use({ name: "spy", onConfigUpdate: (b) => seen.push(b.version) });
    await client.initialize();
    await client.refreshConfig();

    expect(seen).toEqual([V1]);

    client.destroy();
  });

  test("repeated 304s keep serving the same bundle", async () => {
    const { sentIfNoneMatch } = scriptedFetch([
      { status: 200, body: bundle(V1, "#AAA"), etag: `W/"${V1}"` },
      { status: 304 },
    ]);

    const client = new TrafficalClient(clientOpts);
    await client.initialize();
    await client.refreshConfig();
    await client.refreshConfig();
    await client.refreshConfig();

    expect(sentIfNoneMatch.slice(1)).toEqual([`W/"${V1}"`, `W/"${V1}"`, `W/"${V1}"`]);
    expect(client.getConfigVersion()).toBe(V1);

    client.destroy();
  });

  test("a 200 after a 304 replaces the bundle and the tag it sends next", async () => {
    const { sentIfNoneMatch } = scriptedFetch([
      { status: 200, body: bundle(V1, "#AAA"), etag: `W/"${V1}"` },
      { status: 304 },
      { status: 200, body: bundle(V2, "#BBB"), etag: `"${V2}"` },
      { status: 304 },
    ]);

    const client = new TrafficalClient(clientOpts);
    await client.initialize();
    await client.refreshConfig(); // 304
    await client.refreshConfig(); // 200, new version
    await client.refreshConfig(); // 304 against the new tag

    expect(sentIfNoneMatch).toEqual([null, `W/"${V1}"`, `W/"${V1}"`, `"${V2}"`]);
    expect(client.getConfigVersion()).toBe(V2);
    const params = client.getParams({ context: { userId: "user-1" }, defaults: { "ui.color": "#000" } });
    expect(params["ui.color"]).toBe("#BBB");

    client.destroy();
  });

  test("a 304 with no bundle held does not crash and serves defaults", async () => {
    captureWarnings();
    scriptedFetch([{ status: 304 }]);

    const client = new TrafficalClient(clientOpts);
    await client.initialize();

    expect(client.getConfigVersion()).toBeNull();
    const params = client.getParams({ context: { userId: "user-1" }, defaults: { "ui.color": "#000" } });
    expect(params["ui.color"]).toBe("#000");

    client.destroy();
  });
});
