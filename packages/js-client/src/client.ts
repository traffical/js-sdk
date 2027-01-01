/**
 * TrafficalClient - JavaScript SDK for browser environments.
 *
 * Features:
 * - Same API as Node SDK: getParams(), decide(), trackExposure(), track()
 * - Error boundary wrapping (P0)
 * - Exposure deduplication (P0)
 * - Smart event batching with beacon on unload (P1)
 * - Plugin system (P2)
 * - Auto stable ID for anonymous users
 */

import {
  type ConfigBundle,
  type Context,
  type DecisionResult,
  type LayerResolution,
  type ParameterValue,
  type ExposureEvent,
  type TrackEvent,
  type TrackAttribution,
  type DecisionEvent,
  type DecideOptions,
  type GetParamsOptions,
  type TrackEventOptions,
  type BundlePolicy,
  type ServerResolveResponse,
  type ResolveOptions,
  type AssignmentLogger,
  type AssignmentType,
  type TrackableEvent,
  type TrackableEventLogger,
  type TrackEventMap,
  type OnSchemaWarnings,
  type OnResolutionError,
  type SdkDiagnostics,
  ErrorPolicy,
  validateConfigBundle,
  resolveParameters,
  decide as coreDecide,
  getUnitKeyValue,
  getUnitKeyField as coreGetUnitKeyField,
  getParameterLayerId as coreGetParameterLayerId,
  generateExposureId,
  generateTrackEventId,
  generateDecisionId,
  generateAssignmentId,
} from "@traffical/core";

import {
  DecisionClient,
  createEdgeDecideRequest,
  type DecisionClientConfig,
} from "@traffical/core-io";

import { type ErrorBoundaryOptions } from "./error-boundary.js";
import { EventLogger } from "./event-logger.js";
import { ExposureDeduplicator } from "./exposure-dedup.js";
import { StableIdProvider } from "./stable-id.js";
import { createStorageProvider, type StorageProvider } from "./storage.js";
import { PluginManager, type TrafficalPlugin, createDecisionTrackingPlugin } from "./plugins/index.js";
import { createBrowserLifecycleProvider, type LifecycleProvider } from "./lifecycle.js";
import { SDK_VERSION } from "./version.js";

// =============================================================================
// Constants
// =============================================================================

const SDK_NAME = "js-client";

/**
 * Normalizes evaluation-method arguments so both the canonical positional form
 * `decide(context, defaults)` and the legacy object-bag form
 * `decide({ context, defaults })` work. Positional is detected by the presence
 * of the second (`defaults`) argument; the bag form is soft-deprecated.
 */
function normalizeEvalArgs<T extends Record<string, ParameterValue>>(
  contextOrOptions: Context | { context: Context; defaults: T },
  maybeDefaults?: T
): { context: Context; defaults: T } {
  if (maybeDefaults !== undefined) {
    return { context: contextOrOptions as Context, defaults: maybeDefaults };
  }
  const bag = contextOrOptions as { context: Context; defaults: T };
  return { context: bag.context, defaults: bag.defaults };
}

const DEFAULT_BASE_URL = "https://sdk.traffical.io";
const DEFAULT_REFRESH_INTERVAL_MS = 60_000; // 1 minute
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000; // 10 seconds
const OFFLINE_WARNING_INTERVAL_MS = 300_000; // 5 minutes
const MALFORMED_BUNDLE_WARNING_INTERVAL_MS = 300_000; // 5 minutes
const DECISION_CACHE_MAX_SIZE = 100; // Max decisions to cache for attribution lookup
/** +/-10% jitter on the background refresh interval to avoid thundering-herd sync. */
const REFRESH_JITTER_RATIO = 0.1;

/** Returns `intervalMs` perturbed by uniform +/-REFRESH_JITTER_RATIO jitter. */
function jitteredInterval(intervalMs: number): number {
  const delta = intervalMs * REFRESH_JITTER_RATIO;
  return intervalMs + (Math.random() * 2 - 1) * delta;
}


// =============================================================================
// Types
// =============================================================================

export interface TrafficalClientOptions {
  /**
   * What a resolution failure does (default: `"default"` — return the caller's
   * defaults and stamp `metadata.reason: "error"`). `"throw"` rethrows, which
   * is useful in CI and staging.
   *
   * Governs **resolution only**: `assignmentLogger`, `eventLogger`, and
   * `onError` are always contained in either mode.
   */
  onResolutionError?: OnResolutionError;
  /**
   * Called for every contained error, deduplicated per `tag:name:message`.
   * Errors it throws are swallowed.
   */
  onError?: (tag: string, error: Error) => void;
  /** Organization ID */
  orgId: string;
  /** Project ID */
  projectId: string;
  /** Environment (e.g., "production", "staging") */
  env: string;
  /** API key for authentication */
  apiKey: string;
  /** Base URL for the SDK API (edge worker) */
  baseUrl?: string;
  /** Local config bundle for offline fallback */
  localConfig?: ConfigBundle;
  /** Refresh interval in milliseconds (default: 60000) */
  refreshIntervalMs?: number;
  /**
   * Timeout in milliseconds for SDK network requests — the config bundle
   * fetch and event batch POSTs (default: 10000).
   *
   * On timeout the request is aborted and treated exactly like a network
   * failure: config fetches fall back to the cached/local config, and event
   * batches are persisted for retry.
   *
   * @deprecated Use the per-path options `configTimeoutMs`, `eventsTimeoutMs`,
   * and `resolveTimeoutMs` instead. `requestTimeoutMs` is still honored as the
   * legacy fallback for all three when the specific option is not provided.
   */
  requestTimeoutMs?: number;
  /**
   * Timeout in milliseconds for the config-bundle fetch (default: 10000).
   * Falls back to `requestTimeoutMs` when not set.
   */
  configTimeoutMs?: number;
  /**
   * Timeout in milliseconds for event-delivery POSTs (default: 10000).
   * Falls back to `requestTimeoutMs` when not set.
   */
  eventsTimeoutMs?: number;
  /**
   * Timeout in milliseconds for server-resolve requests (POST /v1/resolve,
   * default: 5000). Falls back to `requestTimeoutMs` when not set.
   */
  resolveTimeoutMs?: number;
  /** Error boundary options */
  /**
   * @deprecated Use the top-level `onError` (and `onResolutionError`) instead.
   * `errorBoundary.onError` is still honored.
   */
  errorBoundary?: ErrorBoundaryOptions;
  /** Event batching options */
  /**
   * Events per delivery batch (default: 10).
   * @deprecated Use the canonical `batchSize` instead. `eventBatchSize` still works.
   */
  eventBatchSize?: number;
  /**
   * Event flush cadence in milliseconds (default: 30000).
   * @deprecated Use the canonical `flushIntervalMs` instead. `eventFlushIntervalMs` still works.
   */
  eventFlushIntervalMs?: number;
  /** Events per delivery batch (default: 10). Canonical alias of `eventBatchSize`. */
  batchSize?: number;
  /** Event flush cadence in milliseconds (default: 30000). Canonical alias of `eventFlushIntervalMs`. */
  flushIntervalMs?: number;
  /**
   * Maximum number of events buffered in memory before the oldest is dropped
   * (default: 1000). Bounds memory so the queue never grows without limit.
   */
  eventMaxQueueSize?: number;
  /** Exposure deduplication session TTL */
  exposureSessionTtlMs?: number;
  /**
   * Whether to automatically track decision events (default: true).
   * When enabled, every call to decide() automatically sends a DecisionEvent
   * to the backend, enabling intent-to-treat analysis.
   */
  trackDecisions?: boolean;
  /**
   * Decision deduplication TTL in milliseconds (default: 1 hour).
   * The same outcome for the same user won't be tracked again within this window.
   */
  decisionDeduplicationTtlMs?: number;
  /** Plugins to register on init */
  plugins?: TrafficalPlugin[];
  /** Custom storage provider (default: localStorage) */
  storage?: StorageProvider;
  /** Disable automatic stable ID generation */
  disableAutoStableId?: boolean;
  /**
   * Attribution mode for track events (default: "cumulative").
   * - "cumulative": Attributes to ALL layers the user was exposed to in this session.
   *   Best for cross-page funnels (catalog -> PDP -> checkout).
   * - "decision": Attributes only to the layers from the specific decision.
   *   Use when strict single-decision attribution is required.
   */
  attributionMode?: "cumulative" | "decision";
  /**
   * Evaluation mode (default: "bundle").
   * - "bundle": SDK fetches config bundle, resolves parameters locally.
   * - "server": SDK delegates resolution to the edge worker via POST /v1/resolve.
   */
  evaluationMode?: "bundle" | "server";
  /** Lifecycle provider for visibility/unload events (default: browser lifecycle) */
  lifecycleProvider?: LifecycleProvider;

  /**
   * Optional callback for routing assignment events to a customer-managed
   * pipeline (e.g., Segment, Rudderstack, direct DB writes).
   *
   * When provided, called on every decide()/trackExposure() with a structured
   * AssignmentLogEntry. Enables the "BYO assignment pipeline" pattern for
   * warehouse-native analytics.
   */
  assignmentLogger?: AssignmentLogger;

  /**
   * When true, the SDK will NOT send events (decisions, exposures, tracks)
   * to the Traffical control plane. The SDK still fetches config from
   * Traffical CDN/edge for flag evaluation.
   *
   * Default: false
   */
  disableCloudEvents?: boolean;

  /**
   * When true, assignment logger calls are deduplicated per session
   * (same unit+policy+allocation won't fire again). Default: true.
   */
  deduplicateAssignmentLogger?: boolean;

  /**
   * Optional callback for routing full events (exposure, track, decision)
   * to a customer-managed pipeline (e.g. Jitsu, Segment). Fires regardless
   * of disableCloudEvents, so you can send to your own sink instead of (or
   * in addition to) the Traffical edge.
   */
  eventLogger?: TrackableEventLogger;

  /**
   * Callback for schema validation warnings from the edge.
   * Only fires when event schemas are defined and enforcement is "warn".
   * Recommended for development builds to surface schema violations.
   *
   * @example
   * onSchemaWarnings: (warnings) => {
   *   for (const w of warnings) {
   *     console.warn(`[Traffical] Schema warning for "${w.event}":`, w.violations);
   *   }
   * }
   */
  onSchemaWarnings?: OnSchemaWarnings;
}

interface ClientState {
  bundle: ConfigBundle | null;
  etag: string | null;
  lastFetchTime: number;
  lastOfflineWarning: number;
  lastMalformedWarning: number;
  refreshTimer: ReturnType<typeof setInterval> | null;
  isInitialized: boolean;
  /** Cached server resolve response (server mode only) */
  serverResponse: ServerResolveResponse | null;
  /** Cached edge results for bundle mode with edge policies */
  cachedEdgeResults: ResolveOptions | null;
}

// =============================================================================
// TrafficalClient Class
// =============================================================================

export class TrafficalClient<TEvents extends TrackEventMap = TrackEventMap> {
  private readonly _options: Required<
    Pick<TrafficalClientOptions, "orgId" | "projectId" | "env" | "apiKey" | "baseUrl" | "refreshIntervalMs">
  > & {
    localConfig?: ConfigBundle;
    attributionMode: "cumulative" | "decision";
    evaluationMode: "bundle" | "server";
  };

  private _state: ClientState = {
    bundle: null,
    etag: null,
    lastFetchTime: 0,
    lastOfflineWarning: 0,
    lastMalformedWarning: 0,
    refreshTimer: null,
    isInitialized: false,
    serverResponse: null,
    cachedEdgeResults: null,
  };

  private readonly _errorPolicy: ErrorPolicy;
  private readonly _storage: StorageProvider;
  private readonly _eventLogger: EventLogger;
  private readonly _exposureDedup: ExposureDeduplicator;
  private readonly _stableId: StableIdProvider;
  private readonly _plugins: PluginManager;
  private readonly _lifecycleProvider: LifecycleProvider;
  private readonly _decisionClient: DecisionClient | null;
  private readonly _requestTimeoutMs: number;
  private readonly _assignmentLogger?: AssignmentLogger;
  private readonly _byoEventLogger?: TrackableEventLogger;
  private readonly _disableCloudEvents: boolean;
  private readonly _assignmentLoggerDedup: ExposureDeduplicator | null;
  /** Cache of recent decisions for attribution lookup when track() is called */
  private readonly _decisionCache: Map<string, DecisionResult> = new Map();
  /**
   * Cumulative attribution map, keyed by unitKey → layerId:policyId → TrackAttribution.
   * Unlike _decisionCache (bounded to DECISION_CACHE_MAX_SIZE), this map accumulates
   * every attribution entry from every decide() call during the session. This prevents
   * attribution loss when per-entity policies (e.g. per-product OptimizedProductCards)
   * flood the decision cache and evict earlier page-level decisions.
   */
  private readonly _cumulativeAttribution: Map<string, Map<string, TrackAttribution>> = new Map();
  private _identityListeners: Array<(unitKey: string) => void> = [];
  private _overrideListeners: Array<(overrides: Record<string, ParameterValue>) => void> = [];
  private _overrides: Record<string, ParameterValue> = {};
  /** Serialized context of the last server-mode resolve (per-call throttle). */
  private _lastResolveContextKey: string | null = null;
  /** Resolves once the first config load attempt completes (fail-open). */
  private _readyResolve!: () => void;
  private readonly _readyPromise: Promise<void> = new Promise((resolve) => {
    this._readyResolve = resolve;
  });

  constructor(options: TrafficalClientOptions) {
    const evaluationMode = options.evaluationMode ?? "bundle";
    this._options = {
      orgId: options.orgId,
      projectId: options.projectId,
      env: options.env,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
      localConfig: options.localConfig,
      refreshIntervalMs: options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS,
      attributionMode: options.attributionMode ?? "cumulative",
      evaluationMode,
    };
    // Config-fetch timeout: canonical configTimeoutMs wins, else legacy requestTimeoutMs.
    this._requestTimeoutMs =
      options.configTimeoutMs ?? options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    // Create DecisionClient when needed (server mode, or bundle mode may use for edge policies)
    const decisionClientConfig: DecisionClientConfig = {
      baseUrl: this._options.baseUrl,
      orgId: this._options.orgId,
      projectId: this._options.projectId,
      env: this._options.env,
      apiKey: this._options.apiKey,
      // Server-resolve timeout: canonical resolveTimeoutMs wins, else legacy
      // requestTimeoutMs; undefined lets DecisionClient apply its own 5s default.
      defaultTimeoutMs: options.resolveTimeoutMs ?? options.requestTimeoutMs,
    };
    this._decisionClient = new DecisionClient(decisionClientConfig);

    // Initialize components
    this._errorPolicy = new ErrorPolicy({
      onResolutionError: options.onResolutionError,
      // `errorBoundary.onError` remains supported as the legacy spelling.
      onError: options.onError ?? options.errorBoundary?.onError,
    });
    this._storage = options.storage ?? createStorageProvider();
    this._lifecycleProvider = options.lifecycleProvider ?? createBrowserLifecycleProvider();

    // Default dev-mode schema warnings handler
    if (!options.onSchemaWarnings) {
      try {
        const isDev = typeof globalThis !== "undefined"
          && (globalThis as any).process?.env?.NODE_ENV === "development";
        if (isDev) {
          options.onSchemaWarnings = (warnings) => {
            for (const w of warnings) {
              console.warn(
                `[Traffical] Schema warning for "${w.event}":`,
                w.violations.map((v: { path: string; message: string }) => `${v.path}: ${v.message}`).join(", ")
              );
            }
          };
        }
      } catch {
        // process may not be available in browser environments
      }
    }

    this._eventLogger = new EventLogger({
      endpoint: `${this._options.baseUrl}/v1/events/batch`,
      apiKey: options.apiKey,
      storage: this._storage,
      lifecycleProvider: this._lifecycleProvider,
      // Canonical batchSize/flushIntervalMs win over legacy event* names.
      batchSize: options.batchSize ?? options.eventBatchSize,
      flushIntervalMs: options.flushIntervalMs ?? options.eventFlushIntervalMs,
      maxQueueSize: options.eventMaxQueueSize,
      // Event-delivery timeout: canonical eventsTimeoutMs wins, else legacy requestTimeoutMs.
      requestTimeoutMs: options.eventsTimeoutMs ?? options.requestTimeoutMs,
      onError: (error) => {
        console.warn("[Traffical] Event logging error:", error.message);
      },
      onSchemaWarnings: options.onSchemaWarnings,
    });

    this._exposureDedup = new ExposureDeduplicator({
      storage: this._storage,
      sessionTtlMs: options.exposureSessionTtlMs,
    });

    this._stableId = new StableIdProvider({
      storage: this._storage,
    });

    this._plugins = new PluginManager();

    // Warehouse-native options
    this._assignmentLogger = options.assignmentLogger;
    this._byoEventLogger = options.eventLogger;
    this._disableCloudEvents = options.disableCloudEvents ?? false;
    this._assignmentLoggerDedup = (options.deduplicateAssignmentLogger !== false && options.assignmentLogger)
      ? new ExposureDeduplicator({ storage: this._storage, sessionTtlMs: options.exposureSessionTtlMs })
      : null;

    // Register decision tracking plugin (enabled by default). Skipped only when
    // cloud events are disabled AND there is no BYO event logger to receive them.
    if (options.trackDecisions !== false && (!this._disableCloudEvents || this._byoEventLogger)) {
      this._plugins.register({
        plugin: createDecisionTrackingPlugin(
          { deduplicationTtlMs: options.decisionDeduplicationTtlMs },
          {
            orgId: this._options.orgId,
            projectId: this._options.projectId,
            env: this._options.env,
            log: (event: DecisionEvent) => this._dispatchEvent(event),
            getConfigVersion: () => this.getConfigVersion(),
          }
        ),
        priority: 100, // High priority so it runs before user plugins
      });
    }

    // Register user-provided plugins
    if (options.plugins) {
      for (const plugin of options.plugins) {
        this._plugins.register(plugin);
      }
    }

    // Initialize with local config if provided.
    // Validated on exactly the same terms as a fetched bundle: a hand-edited
    // local bundle is no more trustworthy than one off the wire.
    if (this._options.localConfig) {
      const validation = validateConfigBundle(this._options.localConfig);
      if (validation.ok) {
        this._state.bundle = this._options.localConfig;
        // Notify plugins about the local config
        this._plugins.runConfigUpdate(this._options.localConfig);
      } else {
        this._errorPolicy.recordRejectedBundle("localConfig", validation.path, validation.reason);
        this._options.localConfig = undefined;
      }
    }

    // Register on global instance list so DevTools can discover ES-module SDKs
    if (typeof window !== "undefined") {
      const w = window as unknown as Record<string, unknown>;
      (w.__TRAFFICAL_INSTANCES__ ??= [] as TrafficalClient[]) as TrafficalClient[];
      (w.__TRAFFICAL_INSTANCES__ as TrafficalClient[]).push(this);
    }
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  /**
   * Initializes the client by fetching the config bundle.
   */
  async initialize(): Promise<void> {
    // Initialization is contained unconditionally, NOT under
    // onResolutionError. `_readyResolve()` below must always run: rethrowing
    // here would leave `waitForReady()` pending forever, and it would do so
    // only in strict mode — the mode people enable in CI. Initialization
    // strictness is a separate phase decision (cf. Eppo's
    // `throwOnFailedInitialization`, also defaulting to false); resolution
    // strictness still applies to decide()/getParams().
    await this._errorPolicy.sideEffectAsync(
      "initialize",
      "other",
      async () => {
        if (this._options.evaluationMode === "server") {
          await this._fetchServerResolve();
        } else {
          await this._fetchConfig();
        }
        this._startBackgroundRefresh();
        this._state.isInitialized = true;

        // Run plugin onInitialize hooks (pass client reference for autonomous plugins)
        await this._plugins.runInitialize(this);
      }
    );
    // Fail-open: resolve readiness even if the config load errored/degraded.
    this._readyResolve();
  }

  /**
   * Check if the client is initialized.
   */
  get isInitialized(): boolean {
    return this._state.isInitialized;
  }

  /**
   * Resolves once the first usable config has loaded (or the SDK has failed
   * open on an unavailable/malformed bundle). Never rejects.
   */
  async waitForReady(): Promise<void> {
    return this._readyPromise;
  }

  /**
   * Single teardown verb (spec 0.7.0 design contract). Awaits a final event
   * flush before returning; on page unload it falls back to sendBeacon so the
   * final batch still ships. Prefer this over destroy()/destroySync().
   */
  async close(): Promise<void> {
    if (this._state.refreshTimer) {
      clearInterval(this._state.refreshTimer);
      this._state.refreshTimer = null;
    }

    // Await the final flush in the normal path; fall back to a beacon on unload
    // (a normal async flush can't complete as the page tears down).
    if (this._lifecycleProvider.isUnloading()) {
      this._eventLogger.flushBeacon();
    } else {
      await this._eventLogger.flush().catch(() => {});
    }
    this._eventLogger.destroy();

    this._plugins.runDestroy();
    this._identityListeners = [];
    this._overrideListeners = [];
    this._overrides = {};

    if (typeof window !== "undefined") {
      const w = window as unknown as Record<string, unknown>;
      const instances = w.__TRAFFICAL_INSTANCES__ as TrafficalClient[] | undefined;
      if (instances) {
        const idx = instances.indexOf(this);
        if (idx !== -1) instances.splice(idx, 1);
      }
    }
  }

  /**
   * Stops background refresh and cleans up resources.
   *
   * @deprecated Use {@link close} instead — the canonical single teardown verb
   * that awaits the final flush.
   */
  destroy(): void {
    if (this._state.refreshTimer) {
      clearInterval(this._state.refreshTimer);
      this._state.refreshTimer = null;
    }

    if (this._lifecycleProvider.isUnloading()) {
      this._eventLogger.flushBeacon();
    } else {
      this._eventLogger.flush().catch(() => {});
    }
    this._eventLogger.destroy();

    // Run plugin onDestroy hooks
    this._plugins.runDestroy();

    // Clear listeners and overrides
    this._identityListeners = [];
    this._overrideListeners = [];
    this._overrides = {};

    // Remove from global instance list
    if (typeof window !== "undefined") {
      const w = window as unknown as Record<string, unknown>;
      const instances = w.__TRAFFICAL_INSTANCES__ as TrafficalClient[] | undefined;
      if (instances) {
        const idx = instances.indexOf(this);
        if (idx !== -1) instances.splice(idx, 1);
      }
    }
  }

  // ===========================================================================
  // Config Management
  // ===========================================================================

  /**
   * Manually refreshes the config bundle.
   */
  async refreshConfig(): Promise<void> {
    await this._errorPolicy.sideEffectAsync("refreshConfig", "other", async () => {
      if (this._options.evaluationMode === "server") {
        await this._fetchServerResolve();
      } else {
        await this._fetchConfig();
      }
    });
  }

  /**
   * Gets the current config bundle version.
   */
  getConfigVersion(): string | null {
    return this._state.serverResponse?.stateVersion ?? this._state.bundle?.version ?? null;
  }

  /**
   * Returns the context field the bundle buckets on (the project's unit key),
   * or null before the bundle has loaded. Adapters (e.g. an OpenFeature
   * provider) map their targeting key onto this field.
   */
  getUnitKeyField(): string | null {
    return coreGetUnitKeyField(this._getEffectiveBundle());
  }

  /**
   * Returns the id of the layer a parameter belongs to, or null if the
   * parameter is unknown / the bundle is not yet loaded.
   */
  getParameterLayerId(key: string): string | null {
    return coreGetParameterLayerId(this._getEffectiveBundle(), key);
  }

  // ===========================================================================
  // Parameter Resolution
  // ===========================================================================

  /**
   * Counters for degradation that is otherwise invisible: contained resolution
   * errors, dropped assignment/event log rows, rejected bundles, and the most
   * recent contained error. Monotonic for the life of the client.
   */
  getDiagnostics(): SdkDiagnostics {
    return this._errorPolicy.getDiagnostics();
  }

  /**
   * Resolves parameters with defaults as fallback.
   */
  getParams<T extends Record<string, ParameterValue>>(context: Context, defaults: T): T;
  /** @deprecated Pass `(context, defaults)` positionally (spec 0.7.0 contract). */
  getParams<T extends Record<string, ParameterValue>>(options: GetParamsOptions<T>): T;
  getParams<T extends Record<string, ParameterValue>>(
    contextOrOptions: Context | GetParamsOptions<T>,
    maybeDefaults?: T
  ): T {
    const { context: rawContext, defaults } = normalizeEvalArgs<T>(contextOrOptions, maybeDefaults);
    return this._errorPolicy.resolve(
      "getParams",
      () => {
        // Server mode: return from cached server response
        if (this._options.evaluationMode === "server" && this._state.serverResponse) {
          this._maybeResolveForContext(rawContext);
          const result = { ...defaults } as Record<string, ParameterValue>;
          for (const [key, value] of Object.entries(this._state.serverResponse.assignments)) {
            if (key in result) {
              result[key] = value;
            }
          }
          this._plugins.runResolve(result as T);
          this._applyOverridesToResult(result);
          return result as T;
        }

        const bundle = this._getEffectiveBundle();
        const context = this._enrichContext(rawContext);
        const params = resolveParameters<T>(bundle, context, defaults);

        // Run plugin onResolve hooks (e.g., DOM binding plugin)
        this._plugins.runResolve(params);

        // Apply parameter overrides (post-resolution, post-plugin)
        this._applyOverridesToResult(params);

        return params;
      },
      () => ({ ...defaults })
    );
  }

  /**
   * Makes a decision with full metadata for tracking.
   */
  decide<T extends Record<string, ParameterValue>>(context: Context, defaults: T): DecisionResult;
  /** @deprecated Pass `(context, defaults)` positionally (spec 0.7.0 contract). */
  decide<T extends Record<string, ParameterValue>>(options: DecideOptions<T>): DecisionResult;
  decide<T extends Record<string, ParameterValue>>(
    contextOrOptions: Context | DecideOptions<T>,
    maybeDefaults?: T
  ): DecisionResult {
    const { context: rawContext, defaults } = normalizeEvalArgs<T>(contextOrOptions, maybeDefaults);
    const decision = this._errorPolicy.resolve(
      "decide",
      () => {
        // Server mode: return from cached server response
        if (this._options.evaluationMode === "server" && this._state.serverResponse) {
          this._maybeResolveForContext(rawContext);
          const resp = this._state.serverResponse;
          const assignments = { ...defaults } as Record<string, ParameterValue>;
          for (const [key, value] of Object.entries(resp.assignments)) {
            if (key in assignments) {
              assignments[key] = value;
            }
          }
          const decision: DecisionResult = {
            // Fresh decisionId per call — never reuse the resolve response's
            // decisionId across decisions (spec 0.7.0 S8).
            decisionId: generateDecisionId(),
            assignments,
            // Snapshot the resolve stateVersion at decision time so events
            // built later stamp the version this decision was evaluated
            // against (not whatever response is cached at event-build time).
            metadata: { ...resp.metadata, configVersion: resp.stateVersion },
          };
          this._cacheDecision(decision);
          this._updateCumulativeAttribution(decision);
          this._plugins.runDecision(decision);
          this._applyOverridesToResult(decision.assignments);
          decision.metadata.reason = resp.metadata.layers?.some((l) => l.policyId)
            ? "resolved"
            : "default";
          return decision;
        }

        const bundle = this._getEffectiveBundle();

        // Run plugin onBeforeDecision hooks
        let context = this._enrichContext(rawContext);
        context = this._plugins.runBeforeDecision(context);

        // Pass cached edge results (from bundle mode pre-fetch) if available
        const edgeOpts = this._state.cachedEdgeResults ?? undefined;
        const decision = coreDecide<T>(bundle, context, defaults, edgeOpts);

        // Cache decision for attribution lookup when track() is called
        this._cacheDecision(decision);
        // Accumulate attribution entries (survives decision cache eviction)
        this._updateCumulativeAttribution(decision);

        // Run plugin onDecision hooks (e.g., DOM binding plugin)
        this._plugins.runDecision(decision);

        // Apply parameter overrides (post-resolution, post-plugin)
        this._applyOverridesToResult(decision.assignments);

        decision.metadata.reason = !bundle
          ? "no-bundle"
          : decision.metadata.layers.some((l) => l.policyId)
            ? "resolved"
            : "default";

        return decision;
      },
      (): DecisionResult => ({
        decisionId: generateDecisionId(),
        assignments: { ...defaults },
        metadata: {
          timestamp: new Date().toISOString(),
          unitKeyValue: "",
          layers: [],
          reason: "error",
        },
      })
    );

    // Assignment rows are emitted OUTSIDE the boundary. A throwing sink must
    // cost a log row, never the decision the caller just received.
    this._emitAssignmentLogEntries(decision, "decision");

    return decision;
  }

  // ===========================================================================
  // Event Tracking
  // ===========================================================================

  /**
   * Tracks an exposure event.
   * Automatically deduplicates exposure events for the same user/allocation.
   *
   * Skips layers marked `attributionOnly` — those were resolved for
   * attribution/assignment purposes only (no parameters were requested
   * from that layer) and should not count as exposures.
   */
  trackExposure(decision: DecisionResult): void {
    // Outside the boundary, for the same reason as decide().
    this._emitAssignmentLogEntries(decision, "exposure");

    this._errorPolicy.resolve(
      "trackExposure",
      () => {
        const unitKey = decision.metadata.unitKeyValue;
        if (!unitKey) return;

        // Config bundle version the SDK evaluated against — from the
        // decision-time snapshot. The current version is only a fallback for
        // decisions that predate the snapshot field.
        const configVersion =
          decision.metadata.configVersion ?? this.getConfigVersion() ?? undefined;

        // S4 canonical shape: ONE exposure event per trackExposure() carrying
        // only newly-exposed, non-attributionOnly layers. Skip layers without
        // a policy/allocation, skip attribution-only layers (parameters not
        // requested by this decision), and dedup per (unit, policy, allocation)
        // for the session (dedup on by default). Mirrors the Node SDK — no
        // longer one event per layer with the full unfiltered layers array.
        const exposedLayers: LayerResolution[] = [];
        for (const layer of decision.metadata.layers) {
          if (!layer.policyId || !layer.allocationName) continue;
          if (layer.attributionOnly) continue;
          const isNew = this._exposureDedup.checkAndMark(
            unitKey,
            layer.policyId,
            layer.allocationName
          );
          if (!isNew) continue;
          exposedLayers.push(layer);
        }

        // Nothing new to expose (all attribution-only or already seen this
        // session) — emit NO event (never an empty-layers event).
        if (exposedLayers.length === 0) return;

        const event: ExposureEvent = {
          type: "exposure",
          id: generateExposureId(), // Unique exposure ID (not same as decision)
          decisionId: decision.decisionId,
          orgId: this._options.orgId,
          projectId: this._options.projectId,
          env: this._options.env,
          unitKey,
          timestamp: new Date().toISOString(),
          assignments: decision.assignments,
          layers: exposedLayers,
          context: decision.metadata.filteredContext,
          configVersion,
          sdkName: SDK_NAME,
          sdkVersion: SDK_VERSION,
        };

        // Run plugin onExposure hooks
        if (!this._plugins.runExposure(event)) return;

        this._dispatchEvent(event);
      },
      () => undefined
    );
  }

  /**
   * Tracks a user event.
   * 
   * @param eventName - The event name (e.g., 'purchase', 'add_to_cart')
   * @param properties - Optional event properties (including value for optimization)
   * @param options - Optional tracking options (decisionId, unitKey)
   * 
   * @example
   * // Track a purchase with revenue
   * client.track('purchase', { value: 99.99, orderId: 'ord_123' });
   * 
   * // Track a simple event
   * client.track('add_to_cart', { itemId: 'sku_456' });
   * 
   * // Track with explicit decision attribution
   * client.track('checkout_complete', { value: 1 }, { decisionId: decision.decisionId });
   */
  track<E extends Extract<keyof TEvents, string>>(
    eventName: E,
    properties?: TEvents[E],
    options?: TrackEventOptions
  ): void {
    this._errorPolicy.resolve(
      "track",
      () => {
        const unitKey = options?.unitKey ?? this._stableId.getId();
        // Single numeric value: explicit options.value wins, else properties.value.
        const value =
          typeof options?.value === "number"
            ? options.value
            : typeof properties?.value === "number"
              ? properties.value
              : undefined;

        // Auto-populate attribution from cached decisions
        const attribution = this._buildAttribution(unitKey, options?.decisionId);
        const decisionId = options?.decisionId;

        const event: TrackEvent = {
          type: "track",
          id: generateTrackEventId(),
          orgId: this._options.orgId,
          projectId: this._options.projectId,
          env: this._options.env,
          unitKey,
          timestamp: new Date().toISOString(),
          event: eventName,
          value,
          values: options?.values,
          properties,
          decisionId,
          attribution,
          eventTimestamp: options?.eventTimestamp,
          sdkName: SDK_NAME,
          sdkVersion: SDK_VERSION,
        };

        // Run plugin onTrack hooks
        if (!this._plugins.runTrack(event)) {
          return;
        }

        this._dispatchEvent(event);
      },
      () => undefined
    );
  }

  /**
   * Flush pending events immediately.
   */
  async flushEvents(): Promise<void> {
    await this._errorPolicy.sideEffectAsync("flushEvents", "other", async () => {
      await this._eventLogger.flush();
    });
  }

  // ===========================================================================
  // Plugin Management
  // ===========================================================================

  /**
   * Register a plugin.
   * If the client is already initialized, fires onInitialize and onConfigUpdate
   * immediately so late-registered plugins (e.g. debug plugin) work correctly.
   */
  use(plugin: TrafficalPlugin): this {
    const added = this._plugins.register(plugin);
    if (!added) return this;

    if (this._state.isInitialized) {
      try {
        plugin.onInitialize?.(this);
      } catch (error) {
        console.warn(`[Traffical] Plugin "${plugin.name}" late onInitialize error:`, error);
      }
      if (this._state.bundle) {
        try {
          plugin.onConfigUpdate?.(this._state.bundle);
        } catch (error) {
          console.warn(`[Traffical] Plugin "${plugin.name}" late onConfigUpdate error:`, error);
        }
      }
    }

    return this;
  }

  /**
   * Get a registered plugin by name.
   */
  getPlugin(name: string): TrafficalPlugin | undefined {
    return this._plugins.get(name);
  }

  // ===========================================================================
  // Stable ID
  // ===========================================================================

  /**
   * Get the stable ID for the current user.
   */
  getStableId(): string {
    return this._stableId.getId();
  }

  /**
   * Set a custom stable ID (e.g., when user logs in).
   * Low-level — does NOT notify framework providers. Use `identify()` instead
   * when you want the UI to update.
   */
  setStableId(id: string): void {
    this._stableId.setId(id);
  }

  /**
   * Change the user identity and notify all listeners (framework providers,
   * plugins, DevTools). This causes React/Svelte/RN providers to re-evaluate
   * decisions with the new identity, updating the UI.
   *
   * @example
   * // After user logs in
   * client.identify('user_logged_in_123');
   */
  identify(unitKey: string): void {
    this._stableId.setId(unitKey);
    for (const cb of this._identityListeners) {
      try {
        cb(unitKey);
      } catch {
        // Ignore listener errors
      }
    }
  }

  /**
   * Subscribe to identity changes triggered by `identify()`.
   * Returns an unsubscribe function.
   */
  onIdentityChange(cb: (unitKey: string) => void): () => void {
    this._identityListeners.push(cb);
    return () => {
      this._identityListeners = this._identityListeners.filter(l => l !== cb);
    };
  }

  /**
   * Subscribe to override changes triggered by `applyOverrides()` / `clearOverrides()`.
   * Framework providers use this to re-evaluate decisions when overrides change.
   * Returns an unsubscribe function.
   */
  onOverridesChange(cb: (overrides: Record<string, ParameterValue>) => void): () => void {
    this._overrideListeners.push(cb);
    return () => {
      this._overrideListeners = this._overrideListeners.filter(l => l !== cb);
    };
  }

  // ===========================================================================
  // Parameter Overrides (Plugin API — not intended for direct public use)
  // ===========================================================================

  /**
   * Set parameter overrides. Only keys present in a decision's assignments
   * or getParams defaults will be overridden. Merges with existing overrides.
   *
   * Exposed via `PluginClientAPI` for debug tooling — not a public API.
   */
  applyOverrides(overrides: Record<string, ParameterValue>): void {
    Object.assign(this._overrides, overrides);
    this._notifyOverrideListeners();
  }

  /**
   * Clear all parameter overrides.
   */
  clearOverrides(): void {
    this._overrides = {};
    this._notifyOverrideListeners();
  }

  /**
   * Get a copy of the current overrides map.
   */
  getOverrides(): Record<string, ParameterValue> {
    return { ...this._overrides };
  }

  // ===========================================================================
  // Private Methods
  // ===========================================================================

  private _notifyOverrideListeners(): void {
    const snapshot = { ...this._overrides };
    for (const cb of this._overrideListeners) {
      try {
        cb(snapshot);
      } catch {
        // Ignore listener errors
      }
    }
  }

  /**
   * Routes a built event to the BYO event logger (if configured) and to the
   * Traffical edge batcher (unless cloud events are disabled).
   */
  private _dispatchEvent(event: TrackableEvent): void {
    if (this._byoEventLogger) {
      try {
        this._byoEventLogger(event);
      } catch {
        // Swallow BYO logger errors — they must not break SDK event handling.
      }
    }
    if (!this._disableCloudEvents) {
      this._eventLogger.log(event);
    }
  }

  /**
   * Emits assignment rows to the customer's sink.
   *
   * MUST be called OUTSIDE the resolution boundary, and each invocation of the
   * customer callback is guarded individually. Calling it inside `resolve()`
   * made a throwing sink discard the *decision*: the unit was bucketed into
   * treatment and the caller received control, with `getParams()` — which
   * emits nothing — still returning treatment for the same unit. Because a
   * bounded queue throws when full, that biased assignment with traffic load.
   */
  private _emitAssignmentLogEntries(decision: DecisionResult, type: AssignmentType): void {
    if (!this._assignmentLogger) return;
    const unitKey = decision.metadata.unitKeyValue;
    if (!unitKey) return;

    // Config bundle version the SDK evaluated against — from the
    // decision-time snapshot, falling back to the current version.
    const configVersion =
      decision.metadata.configVersion ?? this.getConfigVersion() ?? undefined;

    for (const layer of decision.metadata.layers) {
      if (!layer.policyId || !layer.allocationName) continue;

      // Dedup: skip if we've already logged this unit+policy+allocation+type in this session
      if (this._assignmentLoggerDedup) {
        const isNew = this._assignmentLoggerDedup.checkAndMark(
          unitKey,
          layer.policyId,
          `${layer.allocationName}:${type}`,
        );
        if (!isNew) continue;
      }

      // Tier 1: the customer's sink must never change a caller's answer.
      // Guarded HERE, narrowly, rather than relying on the surrounding
      // resolution boundary — see the note on _emitAssignmentLogEntries.
      const policyId = layer.policyId;
      const allocationName = layer.allocationName;
      this._errorPolicy.sideEffect("assignmentLogger", "assignmentLog", () =>
        this._assignmentLogger!({
        unitKey,
        policyId,
        policyKey: layer.policyKey,
        allocationName,
        allocationKey: layer.allocationKey,
        timestamp: decision.metadata.timestamp,
        layerId: layer.layerId,
        allocationId: layer.allocationId,
        orgId: this._options.orgId,
        projectId: this._options.projectId,
        env: this._options.env,
        sdkName: SDK_NAME,
        sdkVersion: SDK_VERSION,
        properties: decision.metadata.filteredContext,
        type,
        decisionId: decision.decisionId,
        anonymousId: this._stableId.getId(),
        id: generateAssignmentId(),
        bucket: layer.bucket >= 0 ? layer.bucket : undefined,
        probability: layer.probability,
        modelVersion: layer.modelVersion,
        configVersion,
        })
      );
    }
  }

  private _applyOverridesToResult(target: Record<string, ParameterValue>): void {
    const keys = Object.keys(this._overrides);
    if (keys.length === 0) return;
    for (const k of keys) {
      if (k in target) {
        target[k] = this._overrides[k];
      }
    }
  }

  private _getEffectiveBundle(): ConfigBundle | null {
    return this._state.bundle ?? this._options.localConfig ?? null;
  }

  private _enrichContext(context: Context): Context {
    // Add stable ID if not already present
    const bundle = this._getEffectiveBundle();
    const unitKey = bundle?.hashing?.unitKey ?? "userId";

    if (!context[unitKey]) {
      return {
        ...context,
        [unitKey]: this._stableId.getId(),
      };
    }

    return context;
  }

  private async _fetchConfig(): Promise<void> {
    // URL-encode path/query components so an env or projectId containing
    // reserved characters (spaces, &, ?, /) can't corrupt the request URL.
    const url = `${this._options.baseUrl}/v1/config/${encodeURIComponent(
      this._options.projectId
    )}?env=${encodeURIComponent(this._options.env)}`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this._options.apiKey}`,
    };

    if (this._state.etag) {
      headers["If-None-Match"] = this._state.etag;
    }

    // Abort the request if the edge hangs (slow TCP, not a 5xx) so the
    // promise settles and we fall back to cached/local config.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this._requestTimeoutMs);

    try {
      const response = await fetch(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (response.status === 304) {
        this._state.lastFetchTime = Date.now();
        return;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const bundle = (await response.json()) as ConfigBundle;
      const etag = response.headers.get("ETag");

      // A 200 can still carry a malformed body. Discard it and keep the
      // previous last-good bundle rather than corrupting bucket assignments or
      // falling through to defaults when we already have a valid config.
      const validation = validateConfigBundle(bundle);
      if (!validation.ok) {
        this._errorPolicy.recordRejectedBundle("fetchConfig", validation.path, validation.reason);
        this._logMalformedBundleWarning();
        return;
      }

      this._state.bundle = bundle;
      this._state.etag = etag;
      this._state.lastFetchTime = Date.now();

      // Pre-fetch edge results if bundle has edge-mode policies
      if (this._findEdgePolicies(bundle).length > 0) {
        const edgeResults = await this._prefetchEdgeResults(bundle, this._enrichContext({}));
        this._state.cachedEdgeResults = edgeResults;
      } else {
        this._state.cachedEdgeResults = null;
      }

      // Run plugin onConfigUpdate hooks (e.g., DOM binding plugin)
      this._plugins.runConfigUpdate(bundle);
    } catch (error) {
      this._logOfflineWarning(error);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private _startBackgroundRefresh(): void {
    const interval = this._options.evaluationMode === "server"
      ? (this._state.serverResponse?.suggestedRefreshMs ?? this._options.refreshIntervalMs)
      : this._options.refreshIntervalMs;

    if (interval <= 0) return;

    // Reschedule via setTimeout with fresh +/-10% jitter each tick (instead of a
    // fixed setInterval) so fleets of clients don't converge on the same refresh
    // instant and stampede the edge.
    const scheduleNext = () => {
      this._state.refreshTimer = setTimeout(() => {
        // Schedule the next tick before firing so cadence stays independent of
        // fetch latency (matching the previous fire-and-forget setInterval).
        scheduleNext();
        if (this._options.evaluationMode === "server") {
          this._fetchServerResolve().catch(() => {});
        } else {
          this._fetchConfig().catch(() => {});
        }
      }, jitteredInterval(interval));
    };
    scheduleNext();
  }

  /**
   * Server mode: threads the per-call context into a background /v1/resolve so
   * the cached snapshot converges to the contexts actually being evaluated.
   * Throttled by serialized context so repeated identical contexts don't hammer
   * the edge. decide()/getParams() are synchronous and cannot await this; the
   * current call degrades to the last-good snapshot.
   */
  private _maybeResolveForContext(context: Context): void {
    const enriched = this._enrichContext(context);
    let key: string;
    try {
      key = JSON.stringify(enriched);
    } catch {
      key = "";
    }
    if (key === this._lastResolveContextKey) return;
    this._lastResolveContextKey = key;
    void this._fetchServerResolve(enriched);
  }

  private async _fetchServerResolve(contextOverride?: Context): Promise<void> {
    if (!this._decisionClient) return;

    try {
      const context = contextOverride ?? this._enrichContext({});
      const response = await this._decisionClient.resolve({ context });
      if (response) {
        this._state.serverResponse = response;
        this._state.lastFetchTime = Date.now();
      }
    } catch (error) {
      this._logOfflineWarning(error);
    }
  }

  /**
   * Finds edge-mode policies in the current bundle.
   */
  private _findEdgePolicies(bundle: ConfigBundle): BundlePolicy[] {
    const policies: BundlePolicy[] = [];
    for (const layer of bundle.layers) {
      for (const policy of layer.policies) {
        if (
          policy.state === "running" &&
          policy.entityConfig?.resolutionMode === "edge"
        ) {
          policies.push(policy);
        }
      }
    }
    return policies;
  }

  /**
   * Pre-fetches edge results for edge-mode policies in bundle mode.
   * Returns ResolveOptions with edgeResults populated.
   */
  private async _prefetchEdgeResults(
    bundle: ConfigBundle,
    context: Context
  ): Promise<ResolveOptions> {
    if (!this._decisionClient) return {};

    const edgePolicies = this._findEdgePolicies(bundle);
    if (edgePolicies.length === 0) return {};

    const unitKeyValue = getUnitKeyValue(bundle, context);
    if (!unitKeyValue) return {};

    const requests = edgePolicies
      .map((policy) => {
        if (!policy.entityConfig) return null;
        const allocationCount = policy.entityConfig.dynamicAllocations
          ? (typeof context[policy.entityConfig.dynamicAllocations.countKey] === "number"
            ? Math.floor(context[policy.entityConfig.dynamicAllocations.countKey] as number)
            : 0)
          : policy.allocations.length;

        return createEdgeDecideRequest(
          policy.id,
          policy.entityConfig.entityKeys,
          context,
          unitKeyValue,
          allocationCount || undefined
        );
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);

    if (requests.length === 0) return {};

    try {
      const responses = await this._decisionClient.decideEntityBatch(requests);
      const edgeResults = new Map<string, { allocationIndex: number; entityId: string }>();

      for (let i = 0; i < requests.length; i++) {
        const resp = responses[i];
        if (resp) {
          edgeResults.set(requests[i].policyId, {
            allocationIndex: resp.allocationIndex,
            entityId: requests[i].entityId,
          });
        }
      }

      return edgeResults.size > 0 ? { edgeResults } : {};
    } catch {
      return {};
    }
  }

  private _logOfflineWarning(error: unknown): void {
    const now = Date.now();
    if (now - this._state.lastOfflineWarning > OFFLINE_WARNING_INTERVAL_MS) {
      console.warn(
        `[Traffical] Failed to fetch config: ${error instanceof Error ? error.message : String(error)}. Using ${this._state.bundle ? "cached" : "local"} config.`
      );
      this._state.lastOfflineWarning = now;
    }
  }

  private _logMalformedBundleWarning(): void {
    const now = Date.now();
    if (now - this._state.lastMalformedWarning > MALFORMED_BUNDLE_WARNING_INTERVAL_MS) {
      console.warn(
        `[Traffical] Discarded malformed config bundle (invalid hashing/shape). Using ${this._state.bundle ? "cached" : "local"} config.`
      );
      this._state.lastMalformedWarning = now;
    }
  }

  /**
   * Caches a decision for attribution lookup when track() is called.
   * Maintains a bounded cache to prevent memory leaks.
   */
  private _cacheDecision(decision: DecisionResult): void {
    // Evict oldest entries if cache is full
    if (this._decisionCache.size >= DECISION_CACHE_MAX_SIZE) {
      // Get first (oldest) key and delete it
      const firstKey = this._decisionCache.keys().next().value;
      if (firstKey) {
        this._decisionCache.delete(firstKey);
      }
    }
    this._decisionCache.set(decision.decisionId, decision);
  }

  /**
   * Accumulates attribution entries from a decision into the session-level map.
   * Keyed by unitKey → layerId:policyId with last-write-wins semantics.
   * This ensures attribution survives decision cache eviction.
   */
  private _updateCumulativeAttribution(decision: DecisionResult): void {
    const unitKey = decision.metadata.unitKeyValue;
    if (!unitKey) return;

    let userAttrs = this._cumulativeAttribution.get(unitKey);
    if (!userAttrs) {
      userAttrs = new Map<string, TrackAttribution>();
      this._cumulativeAttribution.set(unitKey, userAttrs);
    }

    for (const l of decision.metadata.layers) {
      if (!l.policyId || !l.allocationName) continue;
      const key = `${l.layerId}:${l.policyId}`;
      // Last-write-wins: later decisions overwrite earlier ones.
      // For per-entity dynamic allocation policies this keeps only the most
      // recent allocation; for normal policies allocationName is deterministic
      // so the overwrite is a no-op.
      userAttrs.set(key, {
        layerId: l.layerId,
        policyId: l.policyId,
        allocationName: l.allocationName,
      });
    }
  }

  /**
   * Builds attribution for a track event based on the configured attribution mode.
   *
   * - "cumulative": Collects layers from ALL cached decisions for this unit,
   *   deduplicated by layerId:policyId (last-write-wins). This ensures cross-page
   *   funnels (e.g., catalog -> PDP -> checkout) attribute correctly to all
   *   policies the user is exposed to. For per-entity dynamic allocation
   *   policies, only the most recent allocation is kept to avoid attributing
   *   rewards to allocations from other entities (e.g., different products).
   *
   * - "decision": Only uses layers from the single decision matching decisionId.
   *   Legacy behavior for strict single-decision attribution.
   */
  private _buildAttribution(
    unitKey: string,
    decisionId?: string
  ): TrackAttribution[] | undefined {
    if (this._options.attributionMode === "decision") {
      // Legacy behavior: single-decision attribution
      if (!decisionId) return undefined;
      const cachedDecision = this._decisionCache.get(decisionId);
      if (!cachedDecision) return undefined;
      return cachedDecision.metadata.layers
        .filter((l) => l.policyId && l.allocationName)
        .map((l) => ({
          layerId: l.layerId,
          policyId: l.policyId!,
          allocationName: l.allocationName!,
        }));
    }

    // Cumulative mode: use the pre-built cumulative attribution map.
    // This map accumulates entries from ALL decide() calls for this unit during
    // the session, deduplicated by layerId:policyId (last-write-wins).
    // Unlike iterating _decisionCache, this is immune to cache eviction —
    // e.g. when per-entity OptimizedProductCard decisions push out earlier
    // page-level decisions that contain important layer assignments.
    const userAttrs = this._cumulativeAttribution.get(unitKey);
    return userAttrs && userAttrs.size > 0
      ? Array.from(userAttrs.values())
      : undefined;
  }
}

// =============================================================================
// Factory Functions
// =============================================================================

/**
 * Creates and initializes a Traffical client.
 */
export async function createTrafficalClient<TEvents extends TrackEventMap = TrackEventMap>(options: TrafficalClientOptions): Promise<TrafficalClient<TEvents>> {
  const client = new TrafficalClient<TEvents>(options);
  await client.initialize();
  return client;
}

/**
 * Creates a Traffical client without initializing (synchronous).
 */
export function createTrafficalClientSync<TEvents extends TrackEventMap = TrackEventMap>(options: TrafficalClientOptions): TrafficalClient<TEvents> {
  return new TrafficalClient<TEvents>(options);
}

