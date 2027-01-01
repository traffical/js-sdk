# @traffical/js-client

## 0.19.2

### Patch Changes

- 8046561: Fix decision events of a control group being dropped as duplicates.

  Decision events were deduplicated by unit and assigned values only. When an
  experiment started (or a unit became eligible for one) while a client was
  running, a control unit got the same values as before, so its new decision
  looked like a repeat and was not sent for up to `decisionDeduplicationTtlMs`.
  Decisions of the other allocations were sent, which skewed assignment counts.

  The key now depends on the outcome: the values, and the policy and allocation
  of each requested layer. For policies that decide with a probability, the
  probability, the model version and the logged context count too, so a
  contextual bandit reports each context it decided in. An unchanged outcome is
  still reported once per TTL.

  `@traffical/core` adds `DecisionDeduplicator.hashDecision(decision)` and the
  optional `metadata.outcomeContextFields`. If you use `DecisionDeduplicator`
  directly, pass it `hashDecision` instead of `hashAssignments`.

- Updated dependencies [8046561]
  - @traffical/core@0.12.3
  - @traffical/core-io@0.7.4

## 0.19.1

### Patch Changes

- b0fe87e: Publish through npm trusted publishing (OIDC) with provenance attestations. No code changes.
- Updated dependencies [b0fe87e]
  - @traffical/core@0.12.2
  - @traffical/core-io@0.7.3

## 0.19.0

### Minor Changes

- 5a7710b: Add `autoAttributesPlugin()` — opt-in auto-collected web attributes. Injects `$`-prefixed context keys on every decision via `onBeforeDecision`: `$browser`, `$os`, `$device_type` (small internal UA matcher, no dependency; device type falls back to `(pointer: coarse)` + width), `$url`, `$host`, `$path`, `$query`, `$referrer`, `$page_title`, `$utm_source` / `$utm_medium` / `$utm_campaign` / `$utm_term` / `$utm_content` (persisted in `sessionStorage` under `traffical:utm` and re-read when the current URL has none; `persistUtm: false` disables), `$locale`, `$timezone`. Caller-supplied context always wins; keys that cannot be derived are omitted; re-derived on every decision so SPA navigation is covered; SSR-safe passthrough without `window`. Options `include` / `exclude` narrow the key set. Exports `AUTO_ATTRIBUTE_KEYS`, `AutoAttributeKey`, and the `createAutoAttributesPlugin` alias; also available on the CDN global as `Traffical.autoAttributesPlugin`. The dashboard registers these keys as system attributes.

### Patch Changes

- Updated dependencies [5a7710b]
  - @traffical/core@0.12.1
  - @traffical/core-io@0.7.2

## 0.18.0

### Minor Changes

- 5091cf2: Debug plugin: context overrides, faithful re-decide, OpenFeature-aware re-render.

  Two DevTools controls were inert:

  - **Re-decide** called `decide({ context: {}, defaults: {} })`, which resolved
    no parameters and ignored whatever context the app had passed. It now replays
    the app's last real decision (same context, same parameter set), so the
    inspector shows what the app would resolve right now.
  - **Context Properties** had no SDK hook at all. The debug instance gains
    `setContextOverrides(ctx)` / `getContextOverrides()`; overrides are merged
    into every decision's context via `onBeforeDecision`, so a targeting condition
    the app never sets (e.g. `testMode exists` on a QA policy) can be satisfied
    from DevTools. `DebugState` exposes `contextOverrides` and `lastContext`.

  Apps that resolve through `@traffical/openfeature-web` never call `decide`
  themselves — the provider does, off its bound OpenFeature context — so a plain
  re-decide could not reach their UI. When the OpenFeature singleton is present,
  re-decide now re-sets its context, which makes the provider clear its memo,
  re-resolve through this client (picking up the overrides), and emit
  `PROVIDER_CONTEXT_CHANGED`, the event OpenFeature hooks re-render on.

### Patch Changes

- e92089d: Docs: use real Traffical key formats in examples, and the right key kind per example.

  Every example showed a Stripe-shaped placeholder — `apiKey: 'pk_...'`,
  `api_key="sk_..."`, `'your_sdk_key'` — none of which is a Traffical key. That was
  always wrong, and it became actively misleading now that `traffical_pk_` is a real
  key class: `pk_...` reads like a truncated genuine key rather than a placeholder.

  Examples now show `traffical_pk_…` or `traffical_sk_…`, chosen per example by where
  the code runs. Browser packages (`js-client`, `react`, `react-native`, `svelte`,
  `openfeature-web`) show the publishable key; `node` shows the server key.

  Two specifics worth calling out:

  - **Server-Evaluated Mode needs a server key.** `/v1/resolve` rejects publishable
    keys, so `evaluationMode: 'server'` only works from a backend. The root README now
    says so explicitly instead of leaving it to a 403.
  - **Browser env vars are now named for the key they hold** — `PUBLIC_TRAFFICAL_PUBLISHABLE_KEY`
    (SvelteKit) and `NEXT_PUBLIC_TRAFFICAL_PUBLISHABLE_KEY` (Next.js), each with a note
    that the value is compiled into the client bundle and must be a `traffical_pk_…`
    key. Nothing in the SDKs reads these names — you pass `apiKey` yourself — so this
    is a documentation change, not a breaking one.

  Documentation only. No runtime behaviour changed in any package.

## 0.17.0

### Minor Changes

- e5808ae: Tiered error posture: contain failures where they happen, and never let a
  failing side effect change a resolution result.

  Implements `docs/design/sdk-error-posture.md`. Three tiers, and the rule that
  binds them — **a lower tier must never change a higher tier's answer**:

  | Tier             | Covers                                                     | Posture                             | Configurable |
  | ---------------- | ---------------------------------------------------------- | ----------------------------------- | ------------ |
  | 1 · side effects | `assignmentLogger`, `eventLogger`, `onError`, plugin hooks | always contained + counted          | no           |
  | 2 · resolution   | `decide` / `getParams` / `trackExposure` / `track`         | caller defaults + `metadata.reason` | yes          |
  | 3 · ingestion    | fetched bundle **and** `localConfig`                       | reject whole, keep last-good        | no           |

  **Fixed — a failing sink discarded the decision (`@traffical/js-client`).**
  `decide()` wrapped resolution _and_ assignment logging in one boundary with a
  defaults fallback, so a throwing `assignmentLogger` returned control for a unit
  that had been bucketed into treatment — while `getParams()`, which emits no
  assignment rows, still returned treatment for the same unit. Because a bounded
  queue throws when full, that biased assignment with traffic load. Assignment
  rows are now emitted outside the boundary and each callback invocation is
  guarded individually.

  **Fixed — a throwing `assignmentLogger` propagated into the host
  (`@traffical/node`).** The full-event `eventLogger` was already guarded; the
  assignment logger was not. Both are now Tier 1: contained, counted, and never
  rethrown — including under `onResolutionError: "throw"`, matching Eppo,
  GrowthBook, Statsig, and OpenFeature, none of which let a customer's logging
  sink become an exception in their request path.

  **Fixed — only top-level bundle structure was validated, and `localConfig` was
  not validated at all.** `layers[].policies` being absent threw
  `TypeError: undefined is not an object` out of `decide()`. Validation is now
  deep (layers → policies → allocations → conditions, including bucket-range
  bounds) and runs at **both** ingestion points — previously the bundle arriving
  over TLS from our own edge was checked and the one a customer hand-assembles
  was not. A rejected bundle is dropped whole; the client keeps last-good.

  **New — `onResolutionError: "default" | "throw"`, default `"default"`.**
  Resolution failures return the caller's defaults and stamp
  `metadata.reason: "error"`. `"throw"` rethrows, for CI and staging. Tier 1
  ignores it entirely.

  **New — `onError(tag, error)`** (deduplicated per `tag:name:message`) and
  **`client.getDiagnostics()`** returning contained-error counters
  (`resolutionErrors`, `droppedAssignmentLogs`, `droppedEventLogs`,
  `rejectedBundles`, `sideEffectErrors`, `lastError`). Degradation is now visible
  without catching anything — the js-client bug above stayed invisible precisely
  because nothing reported it.

  **New — `metadata.reason`** on every decision: `"resolved" | "default" |
"no-bundle" | "error"`, mirroring OpenFeature's `reason`.

  **Removed — `strictMode`.** It was declared and stored but never read. The name
  is now free; `onResolutionError` covers the behaviour it implied.

  **Deprecated — `@traffical/js-client`'s `ErrorBoundary`** and the
  `errorBoundary` client option, superseded by the shared `ErrorPolicy` in
  `@traffical/core`. `errorBoundary.onError` is still honored.

  Also adds a conformance test asserting the deep validator accepts every
  published `sdk-spec` bundle fixture. A validator that is too strict takes the
  SDK offline, which is worse than the crash it prevents — the test caught
  exactly that in the first draft, which required `conditions[].operator` where
  the spec says `op`.

### Patch Changes

- Updated dependencies [e5808ae]
  - @traffical/core@0.12.0
  - @traffical/core-io@0.7.1

## 0.16.2

### Patch Changes

- 020ef5d: Make the warehouse-native logger available to server-side SDKs, and emit the
  stable warehouse-join keys in its rows.

  Two related defects in the bring-your-own-warehouse path:

  **The factory was browser-only.** `createWarehouseNativeLogger` — with its
  built-in Jitsu, Segment, and RudderStack destinations — lived in
  `@traffical/js-client`. `@traffical/node` never exported it, so the server-side
  BYO-warehouse integration, which is the one that actually needs a server-held
  Jitsu write key, had no built-in destination and had to hand-roll the sink.

  The implementation now lives in `@traffical/core-io` (the I/O package — the
  Jitsu destination performs `fetch`, so it does not belong in the I/O-free
  `@traffical/core`). `@traffical/node` re-exports `core-io`, so it picks the
  factory up automatically. `@traffical/js-client` re-exports it from its existing
  paths, so `import { createWarehouseNativeLogger } from "@traffical/js-client"`
  and the `plugins` index are unchanged — as are the `@traffical/svelte` and
  `@traffical/react-native` re-exports.

  **The row mapping dropped `policy_key` and `allocation_key`.** The emitted
  snake_case row carried `policy_id` and `allocation_name` but neither stable key,
  even when the entry had them. Those keys are exactly what a warehouse assignment
  definition joins on — the `*_id` columns are opaque and match nothing — so rows
  produced by this factory joined to zero policies and metrics came back empty
  rather than erroring. The PHP SDK's `WarehouseNativeLogger` already carried a
  comment noting the JS plugin's omission; the JS row now matches the PHP and
  Python row shape.

  Both keys pass through as `undefined` when the entry does not carry them, rather
  than falling back to the ids — a wrong join key is worse than a missing one.

- Updated dependencies [020ef5d]
  - @traffical/core-io@0.7.0

## 0.16.1

### Patch Changes

- Updated dependencies [ca58edf]
  - @traffical/core@0.11.1
  - @traffical/core-io@0.6.2

## 0.16.0

### Minor Changes

- 11f489e: Align the JS SDKs to the spec 0.7.0 drift-remediation contract.

  **Contract behavior (`@traffical/core`)**

  - **S1 — empty/whitespace layer `unitKey` override skips the layer.** An empty
    or whitespace-only layer `unitKey` override is now treated as invalid: the
    layer resolves to `bucket -1` with its parameters at defaults and no
    exposure, and carries no `unitKey`/`unitKeyValue` metadata. The engine no
    longer falls back to the project unit key (the previous 1-of-4 outlier
    behavior).
  - **S7 — no `stateVersion` fallback for contextual `modelVersion`.** It is now
    `contextualModel.generatedAt ?? contextualModel.modelVersion`, and omitted
    entirely when both are absent, rather than falling back to
    `policy.stateVersion`.
  - Verified S2 (canonical numeric unit-key stringify), S3 (strict-typed
    conditions), S5 (omitted relational value never matches), and S6
    (`safeGamma`/`effectiveFloor` guards) against the 0.7.0 conformance vectors.
  - Added the canonical `TrackEventOptions` type.

  **Event delivery (S8) — `@traffical/node`, `@traffical/js-client`**

  - Bounded in-memory event queue with drop-oldest and a dropped-event counter
    (`eventMaxQueueSize`, default 1000); no more unbounded requeue-on-failure.
  - Node: per-batch exponential-backoff retry on transient failures; browser:
    transient failures persisted for retry.
  - HTTP 401 auth kill-switch permanently disables event delivery and clears the
    queue for the process/session lifetime.

  **Exposure shape (S4) — `@traffical/js-client`**

  - `trackExposure()` emits ONE event per call carrying only newly-exposed,
    non-`attributionOnly` layers (session dedup on by default), matching the Node
    SDK — replacing the previous one-event-per-layer shape that carried the full
    unfiltered layers array.

  **Server mode (S8) — `@traffical/node`, `@traffical/js-client`**

  - `decide()`/`getParams()` thread the per-call context into a throttled
    `/v1/resolve` and mint a fresh `decisionId` per `decide()` instead of reusing
    the resolve snapshot's `decisionId`.

  **Public API (A1, additive / non-breaking)**

  - `waitForReady()` and a single teardown verb `close()` (awaits the final
    flush; `destroy()`/`destroySync()` deprecated via JSDoc).
  - Positional `decide(context, defaults)` / `getParams(context, defaults)`
    overloads that still accept the legacy `({ context, defaults })` bag
    (soft-deprecated).
  - `track()` options bag extended with `value` / `values` / `eventTimestamp`;
    Node `trackReward()` now forwards `value` + `decisionId` (previously dropped).

  **Other**

  - URL-encode `env`/`projectId` in the config-fetch URL.
  - `@traffical/core-io`: no API change (patch bump for the pinned spec).

- 2a7e3b5: Add adapter-facing SDK primitives for wrapping the client behind an OpenFeature provider (and other adapters), plus Node/browser exposure parity:

  - **`getUnitKeyField()`** — core `getUnitKeyField(bundle)`; method on the node and js-client clients. Returns the context field the bundle buckets on (`hashing.unitKey`), so an adapter can map an external targeting key onto the correct field instead of guessing (e.g. writing `targetingKey` when the project buckets on `userId`).
  - **`getParameterLayerId(key)`** — core `getParameterLayerId(bundle, key)`; method on the node and js-client clients. Returns the layer a parameter belongs to, so an adapter resolving a single flag can select that flag's owning `LayerResolution`. (A single-key `decide()` returns a resolution for every matched layer — siblings flagged `attributionOnly` — so positional selection is unsafe.)
  - **Node `trackExposure()` now matches the browser SDK**: it skips `attributionOnly` layers and deduplicates per `(unit, policy, allocation)` within a session (new `deduplicateExposures` / `exposureSessionTtlMs` options; default on / 30 min). Previously the Node SDK emitted a single exposure event carrying every matched layer with no session dedup, over-counting exposures for experiments a unit was only assigned to (for attribution) but not actually shown. **Behavior change for existing Node users:** server-side exposure events now reflect only the layers actually exposed.

  All additions are backward-compatible at the API level.

- 3484466: Propensity logging for off-policy training. Layer resolution entries gain optional `probability` (the chosen allocation's selection probability at decision time: floored-softmax probability for linear_contextual policies, bucket-range share for other adaptive policies, the entity weight actually used for per-entity bundle-mode policies; omitted for static policies, edge-resolved selections, and any value outside (0, 1]) and `modelVersion` (linear_contextual only: the bundle model's `generatedAt`, falling back to its `modelVersion` alias, then the policy `stateVersion`). Decision and exposure events gain optional top-level `configVersion` — the config bundle version the SDK evaluated against, snapshotted into the decision metadata at decide() time (server mode: the resolve response's `stateVersion`) and stamped onto events from that snapshot. `AssignmentLogEntry` gains optional `bucket`, `probability`, `modelVersion`, and `configVersion`, and the warehouse-native logger maps them to the `bucket`, `propensity`, `model_version`, and `config_version` row keys (matching the PHP SDK). New `resolveContextualPolicyDetailed` export returns the chosen allocation with its probability; `resolveContextualPolicy` is unchanged. All fields are additive and optional.

### Patch Changes

- Updated dependencies [11f489e]
- Updated dependencies [2a7e3b5]
- Updated dependencies [3484466]
  - @traffical/core@0.11.0
  - @traffical/core-io@0.6.1

## 0.15.0

### Minor Changes

- a1760ff: New requestTimeoutMs option (default 10s, matching the repo's \*Ms idiom; core-io's AbortController pattern) on the browser config fetch + event POST, and — discovered during the work — the node package's config fetch and event batcher had the identical bug, fixed the same way. Aborts flow down the existing offline-warning / persist-for-retry paths; timers cleared in finally. The unload keepalive beacon path was deliberately left timeout-free (documented).

## 0.14.0

### Minor Changes

- 24ffc0a: Switch deterministic assignment from FNV-1a to the SHA-256 v2 hash.

### Patch Changes

- cc6f894: Change defaultEventName to traffical_exposure, traffical_decision.
- Updated dependencies [24ffc0a]
  - @traffical/core@0.10.0
  - @traffical/core-io@0.6.0

## 0.13.0

### Minor Changes

- 0181040: Add BYO `eventLogger` for full exposure/track/decision events, expose warehouse-native options in Svelte/React/RN wrappers, and add `createWarehouseNativeLogger` with Jitsu destination support.
- 0181040: Add eventLogger for full exposure/track/decision events, expose BYO

### Patch Changes

- Updated dependencies [0181040]
- Updated dependencies [0181040]
  - @traffical/core@0.9.0
  - @traffical/core-io@0.5.3

## 0.12.0

### Minor Changes

- 0a58b77: Add warehouse-native assignment fields to the BYO assignmentLogger.
- 87b30d6: feat(sdk): add type, decisionId, anonymousId, id to assignmentLogger entries

### Patch Changes

- Updated dependencies [0a58b77]
- Updated dependencies [96eb276]
- Updated dependencies [87b30d6]
  - @traffical/core@0.8.0
  - @traffical/core-io@0.5.2

## 0.11.1

### Patch Changes

- Updated dependencies [d71ae22]
  - @traffical/core@0.7.0
  - @traffical/core-io@0.5.1

## 0.11.0

### Minor Changes

- f0f31bc: Add type-safe event tracking and dev-mode schema warnings
- aebc425: Add typed event tracking with schema-aware clients. All SDK clients now accept an optional `TrafficalEvents` type parameter for compile-time validation of event names and properties in `track()` calls. Event loggers and batchers surface schema validation warnings from the edge API via a new `onSchemaWarnings` callback, enabling dev-mode visibility into tracking plan violations.

### Patch Changes

- Updated dependencies [f0f31bc]
- Updated dependencies [aebc425]
  - @traffical/core@0.6.0
  - @traffical/core-io@0.5.0

## 0.10.1

### Patch Changes

- 5e44fed: Make params a deep $state proxy so destructuring is safe. const { params } = useTraffical(...) now stays reactive. Fix useTrafficalPlugin to remove $derived.by warning.

## 0.10.0

### Minor Changes

- 5ddb821: Add onOverridesChange() listener to TrafficalClient for reactive parameter overrides. Framework providers (React, Svelte, React Native) now automatically re-evaluate params/decisions when overrides change via DevTools debug plugin.

## 0.9.2

### Patch Changes

- fcc170e: Add parameter override API for debug tooling. Client maintains an internal override map applied post-resolution in decide() and getParams(). Exposed via PluginClientAPI (applyOverrides, clearOverrides, getOverrides) for plugin-only access — not a public user-facing API. Debug plugin delegates override operations to the client instead of mutating hook arguments.

## 0.9.1

### Patch Changes

- 2645cbc: Add effectiveUnitKey to debug plugin state, capturing the actual unit key used for hashing from decision metadata

## 0.9.0

### Minor Changes

- 9d1868d: Add identify() API for mid-session identity changes. client.identify(unitKey) updates the stable ID and notifies all framework providers (React, Svelte, React Native), causing automatic re-evaluation and UI updates. Useful for login/logout flows and Traffical DevTools. Debug plugin now uses identify() instead of setStableId().

## 0.8.0

### Minor Changes

- dc1ca31: Add global instance discovery (window.**TRAFFICAL_INSTANCES**) and late plugin initialization support. client.use() now fires onInitialize/onConfigUpdate immediately for already-initialized clients, enabling DevTools to attach debug plugins to running SDK instances. Auto-generate SDK_VERSION from package.json.

## 0.7.0

### Minor Changes

- 6cf30cd: Add createDebugPlugin() for exposing SDK state to Traffical DevTools via window.**TRAFFICAL_DEBUG** global registry. Supports multi-instance debugging, event streaming, and external control (unit key, re-decide, refresh).

## 0.6.0

### Minor Changes

- 23925fe: Add warehouse-native assignment logging and sync support with AssignmentLogger callback, batched warehouse-native-logger plugin, and managed server-side sync

### Patch Changes

- Updated dependencies [23925fe]
  - @traffical/core-io@0.4.0
  - @traffical/core@0.5.0

## 0.5.1

### Patch Changes

- Updated dependencies [7c95577]
  - @traffical/core@0.4.0
  - @traffical/core-io@0.3.1

## 0.5.0

### Minor Changes

- e0a2791: new feature: add redirect experiment plugins

## 0.4.0

### Minor Changes

- 119eacb: Add @traffical/react-native SDK with server-evaluated resolution, AsyncStorage caching, and AppState lifecycle. Export LifecycleProvider abstraction from js-client.

## 0.3.0

### Minor Changes

- e90a26c: Add server-evaluated mode with unified /v1/resolve endpoint, DecisionClient, and evaluationMode option.

### Patch Changes

- Updated dependencies [e90a26c]
  - @traffical/core@0.3.0
  - @traffical/core-io@0.3.0

## 0.2.7

### Patch Changes

- 637e1d4: Fix incomplete layer resolution when no parameters match a layer. The resolution engine now processes all layers for bucket/policy/allocation matching regardless of requested parameters, populating `decision.metadata.layers` exhaustively for attribution and assignment tracking. Layers without matching parameters are marked `attributionOnly: true`. Exposure tracking in js-client skips attribution-only layers to prevent exposure inflation.
- Updated dependencies [637e1d4]
  - @traffical/core@0.2.4

## 0.2.6

### Patch Changes

- Updated dependencies [8cea5c1]
  - @traffical/core@0.2.3

## 0.2.5

### Patch Changes

- 1d5befe: implement cumulative attribution map to prevent loss during decision cache eviction

## 0.2.4

### Patch Changes

- 815f3ff: Updated the attribution logic in the TrafficalClient to deduplicate entries by layerId and policyId, implementing a last-write-wins approach. This change ensures that only the most recent allocation is credited for per-entity dynamic allocation policies, enhancing the accuracy of event tracking across different product contexts.

## 0.2.3

### Patch Changes

- c71c3ad: feat(js-client): add attributionMode option for track events

## 0.2.2

### Patch Changes

- 3e14c53: Testing, back to using changesets.
- Updated dependencies [3e14c53]
  - @traffical/core@0.2.2

## 0.2.1

### Patch Changes

- f4d7b71: Fix broken workspace dependencies from 0.2.0 release. Now using custom publish workflow that properly resolves workspace:^ to actual versions during bun publish.
- Updated dependencies [f4d7b71]
  - @traffical/core@0.2.1

## 0.2.0

### Minor Changes

- f4c9288: Harmonize all package versions to 0.2.0. This release includes:
  - Fixed package exports pointing to compiled JavaScript (not TypeScript source)
  - Workspace dependencies for better monorepo release coordination
  - Full SvelteKit SSR support via @traffical/svelte/server

### Patch Changes

- Updated dependencies [f4c9288]
  - @traffical/core@0.2.0

## 0.1.5

### Patch Changes

- 00bcac0: Update @traffical/core dependency to ^0.1.4 which has fixed JavaScript exports.

## 0.1.4

### Patch Changes

- 362cf8d: fix: use npm version ranges instead of workspace protocol for dependencies

## 0.1.3

### Patch Changes

- 7ec6faf: fix: replace workspace:^ with actual version numbers for npm publishing
- 6dc6740: Test changeset bump again
- Updated dependencies [6dc6740]
  - @traffical/core@0.1.3

## 0.1.3

### Patch Changes

- ec74054: Test npm changeset bump again
- f525104: Testing npm publishing
- Updated dependencies [ec74054]
- Updated dependencies [f525104]
  - @traffical/core@0.1.3
