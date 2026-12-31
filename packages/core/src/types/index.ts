/**
 * Traffical SDK Core Types
 *
 * These types define the contract between the SDK and the Control Plane.
 * They are designed to be self-contained and independent of the control-plane package.
 */

import type { OnResolutionError, ResolutionReason } from "../safety/error-policy.js";

// =============================================================================
// Base Types
// =============================================================================

/** ISO 8601 timestamp string */
export type Timestamp = string;

/** Unique identifier */
export type Id = string;

/** Parameter value types supported by the system */
export type ParameterType = "string" | "number" | "boolean" | "json";

/** Runtime value for a parameter */
export type ParameterValue = string | number | boolean | Record<string, unknown>;

/** Context for evaluation - arbitrary key-value pairs */
export type Context = Record<string, unknown>;

// =============================================================================
// Config Bundle Types
// =============================================================================

/**
 * ConfigBundle - the complete configuration for a project/environment.
 * This is what the SDK fetches and caches.
 */
export interface ConfigBundle {
  /** ISO timestamp for cache invalidation / ETag generation */
  version: Timestamp;
  /** Organization ID */
  orgId: Id;
  /** Project ID */
  projectId: Id;
  /** Environment (e.g., "production", "staging") */
  env: string;
  /** Hashing configuration for deterministic bucket assignment */
  hashing: BundleHashingConfig;
  /** All parameters for this project/env with defaults and layer membership */
  parameters: BundleParameter[];
  /** All layers with their policies */
  layers: BundleLayer[];
  /** DOM bindings for automatic value application (optional for backwards compatibility) */
  domBindings?: BundleDOMBinding[];
  /**
   * Per-entity optimization state for per-entity adaptive policies.
   * Only included for policies with resolutionMode: "bundle".
   */
  entityState?: Record<Id, BundleEntityPolicyState>;
}

/**
 * Hashing configuration in the bundle.
 */
export interface BundleHashingConfig {
  /** The context field name to use as the unit key */
  unitKey: string;
  /** Total number of buckets for allocation */
  bucketCount: number;
}

/**
 * Parameter definition in the bundle.
 */
export interface BundleParameter {
  /** Parameter key (e.g., "ui.primaryColor", "pricing.discount") */
  key: string;
  /** Value type */
  type: ParameterType;
  /** Default value when no policy overrides apply */
  default: ParameterValue;
  /** The layer this parameter belongs to */
  layerId: Id;
  /** Namespace for organizational purposes */
  namespace: string;
}

/**
 * DOM binding definition in the bundle.
 * Links a parameter to a DOM element for automatic value application.
 */
export interface BundleDOMBinding {
  /** Parameter key (denormalized for SDK lookup) */
  parameterKey: string;
  /** CSS selector for the target element */
  selector: string;
  /** Which property to modify: 'innerHTML', 'textContent', 'src', 'href', etc. */
  property: string;
  /** URL pattern (regex) where this binding applies */
  urlPattern: string;
}

/**
 * Layer definition in the bundle.
 */
export interface BundleLayer {
  /** Layer ID */
  id: Id;
  /**
   * Unit key override for this layer. When set, the SDK reads this context
   * field instead of `bundle.hashing.unitKey` for bucket computation.
   *
   * Only present for layers whose entity differs from the project's primary
   * entity (multi-entity projects). For single-entity projects this is
   * omitted to keep the bundle small.
   */
  unitKey?: string;
  /** Policies within this layer (evaluated in order) */
  policies: BundlePolicy[];
}

/**
 * Policy state determines whether it's active.
 */
export type PolicyState = "draft" | "running" | "paused" | "completed";

/**
 * Policy kind determines how allocations are managed.
 * - "static": Fixed allocations (A/B testing) - bucket ranges never change
 * - "adaptive": Dynamic allocations based on rewards (bandit-style learning)
 */
export type PolicyKind = "static" | "adaptive";

/**
 * Context logging configuration in the bundle.
 *
 * Defines which context fields should be logged in exposure events
 * for contextual bandit training.
 */
export interface BundleContextLogging {
  /**
   * Context fields to include in exposure events (allowlist).
   * Only these fields will be logged for training.
   */
  allowedFields: string[];
}

// =============================================================================
// Contextual Model Types
// =============================================================================

/**
 * Contextual bandit model in the bundle.
 *
 * Used for linear_contextual policies. The SDK uses these coefficients
 * to compute per-allocation scores and select allocations via softmax.
 */
export interface BundleContextualModel {
  /** Softmax temperature (0-1). Lower = more deterministic. */
  gamma: number;
  /** Minimum probability for any allocation (ensures continued exploration). */
  actionProbabilityFloor: number;
  /** Default score for allocations without trained coefficients. */
  defaultAllocationScore: number;
  /** Coefficients per allocation, keyed by allocation name. */
  coefficients: Record<string, BundleAllocationCoefficients>;
  /**
   * Timestamp of the training run that produced these coefficients
   * (the control plane's trainingSummary.generatedAt). When absent, the
   * `modelVersion` alias is used as the model version for exposure logging
   * (spec 0.7.0 S7 — no further fallback to the policy's `stateVersion`).
   */
  generatedAt?: Timestamp;
  /**
   * Alias for `generatedAt` emitted by some bundle builders.
   * Read only when `generatedAt` is absent.
   */
  modelVersion?: Timestamp;
}

/**
 * Coefficients for a single allocation in the contextual model.
 */
export interface BundleAllocationCoefficients {
  /** Base score (bias term). */
  intercept: number;
  /** Numeric feature coefficients. */
  numeric: BundleNumericCoefficient[];
  /** Categorical feature coefficients. */
  categorical: BundleCategoricalCoefficient[];
}

/**
 * Numeric coefficient: score += coef * contextValue, or missing when absent.
 */
export interface BundleNumericCoefficient {
  /** Context field key. */
  key: string;
  /** Coefficient value. */
  coef: number;
  /** Value to add when the field is missing from context. */
  missing: number;
}

/**
 * Categorical coefficient: score += values[contextValue], or missing when absent/unknown.
 */
export interface BundleCategoricalCoefficient {
  /** Context field key. */
  key: string;
  /** Map of category values to their coefficients. */
  values: Record<string, number>;
  /** Value to add when the field is missing or has an unknown value. */
  missing: number;
}

/**
 * Configuration for per-entity adaptive policies.
 *
 * When present on an adaptive policy, optimization happens at a granular level
 * (per product, per user, or any combination of context keys) instead of globally.
 */
export interface EntityConfig {
  /**
   * Context keys that identify the entity.
   * The entity ID is built by joining these key values with "_".
   */
  entityKeys: string[];

  /**
   * How to resolve entity state.
   * - "bundle": State shipped in config bundle, SDK resolves locally
   * - "edge": SDK calls edge API for fresh state
   */
  resolutionMode: "bundle" | "edge";

  /**
   * For edge mode: timeout in milliseconds before falling back to bundle.
   */
  edgeTimeoutMs?: number;

  /**
   * When set, allocations are dynamically derived from a context key
   * instead of being fixed in the policy definition.
   */
  dynamicAllocations?: {
    /** Context key containing the count of options */
    countKey: string;
  };
}

/**
 * Entity weights for per-entity resolution.
 */
export interface EntityWeights {
  /** Entity ID */
  entityId: string;
  /** Selection weights per allocation (sum to 1.0) */
  weights: number[];
  /** When these weights were computed */
  computedAt: Timestamp;
}

/**
 * Per-entity state for a single policy in the bundle.
 */
export interface BundleEntityPolicyState {
  /** Global prior weights (used for cold start) */
  _global: EntityWeights;
  /** Per-entity learned weights */
  entities: Record<string, EntityWeights>;
}

/**
 * Policy definition in the bundle.
 */
export interface BundlePolicy {
  /** Policy ID for tracking and analytics */
  id: Id;
  /**
   * Stable policy identifier, emitted as `layers[].policyKey` and joined on in
   * warehouse assignment data. Optional only for pre-`key` bundles.
   */
  key?: string;
  /** Current state */
  state: PolicyState;
  /** Policy kind: "static" for fixed allocations, "adaptive" for learning-based */
  kind: PolicyKind;
  /** Allocations: bucket ranges mapped to parameter overrides */
  allocations: BundleAllocation[];
  /** Conditions: context predicates that must all match for eligibility */
  conditions: BundleCondition[];
  /**
   * For adaptive policies: version of the optimization state.
   * Updated when the optimization engine changes allocations.
   */
  stateVersion?: Timestamp;
  /**
   * For adaptive policies: context fields to log in exposure events.
   * Only fields in the allowlist are included to protect PII.
   */
  contextLogging?: BundleContextLogging;
  /**
   * For linear_contextual policies: trained model for SDK-side scoring.
   * When present, the SDK computes personalized allocation probabilities
   * instead of using bucket-based assignment.
   */
  contextualModel?: BundleContextualModel;
  /**
   * For per-entity adaptive policies: entity configuration.
   * When present, optimization happens at a granular level per entity.
   */
  entityConfig?: EntityConfig;
  /**
   * Optional bucket eligibility range for non-overlapping policies.
   * When set, this policy only applies to users whose bucket falls within [start, end].
   * If not set, the policy applies to all buckets (default behavior).
   */
  eligibleBucketRange?: { start: number; end: number };
}

/**
 * Allocation in the bundle.
 */
export interface BundleAllocation {
  /** Unique allocation ID */
  id: Id;
  /**
   * Human-readable allocation name (e.g. "Control", "Treatment A").
   * DISPLAY ONLY — never use as an identifier; see {@link BundleAllocation.key}.
   */
  name: string;
  /**
   * Stable allocation identifier — the value the warehouse joins on and the
   * key of every allocation-keyed map in the bundle (see
   * {@link BundleContextualModel.coefficients}). Optional only for bundles
   * produced before `key` existed: resolve as `key ?? name`, never `name`
   * alone. See the sdk-spec "Allocation identity" contract.
   */
  key?: string;
  /** Bucket range [start, end] inclusive */
  bucketRange: [number, number];
  /** Parameter overrides for units in this bucket range */
  overrides: Record<string, ParameterValue>;
}

/**
 * Condition operators for context matching.
 */
export type ConditionOperator =
  | "eq"
  | "neq"
  | "in"
  | "nin"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "startsWith"
  | "endsWith"
  | "regex"
  | "exists"
  | "notExists";

/**
 * Condition in the bundle.
 */
export interface BundleCondition {
  /** Context field to evaluate */
  field: string;
  /** Comparison operator */
  op: ConditionOperator;
  /** Single value for binary operators */
  value?: unknown;
  /** Multiple values for "in"/"nin" operators */
  values?: unknown[];
}

// =============================================================================
// SDK-Specific Types
// =============================================================================

/**
 * Parameter defaults - simple key-value pairs for fallback values.
 * TypeScript will infer the types from the values provided.
 */
export type ParameterDefaults<T extends Record<string, ParameterValue> = Record<string, ParameterValue>> = T;

/**
 * Layer resolution info for tracking.
 */
export interface LayerResolution {
  layerId: Id;
  /** The bucket computed for this layer */
  bucket: number;
  /** The policy that was applied (if any) */
  policyId?: Id;
  /** Stable key of the matched policy (for warehouse data matching) */
  policyKey?: string;
  /** The allocation ID that was selected (if any) */
  allocationId?: Id;
  /** The allocation name that was selected (if any) */
  allocationName?: string;
  /** Stable key of the matched allocation (for warehouse data matching) */
  allocationKey?: string;
  /**
   * The context field name used to compute the bucket for this layer. Only
   * present when the layer overrides the project's default unit key (multi-
   * entity projects). For default-entity layers this is omitted and the
   * top-level `hashing.unitKey` applies.
   */
  unitKey?: string;
  /**
   * The value of the unit key used for this layer's bucket computation. Only
   * present when `unitKey` is set.
   */
  unitKeyValue?: string;
  /**
   * Propensity of the CHOSEN allocation at decision time, in (0, 1].
   *
   * Only present for adaptive policies:
   * - linear_contextual: the floored-softmax probability of the chosen
   *   allocation.
   * - other adaptive policies (bucket-based bandits): the chosen allocation's
   *   bucket-range share = (bucketRange[1] - bucketRange[0] + 1) / bucketCount.
   * - per-entity policies (bundle mode): the entity weight the SDK actually
   *   used for weighted selection.
   *
   * Omitted for static policies and when the SDK did not compute the
   * selection itself (e.g. per-entity edge mode).
   */
  probability?: number;
  /**
   * For linear_contextual policies: version timestamp of the trained model
   * whose coefficients produced this selection (the bundle model's
   * `generatedAt`, falling back only to its `modelVersion` alias — per spec
   * 0.7.0 S7 there is NO fallback to the policy's `stateVersion`). Omitted for
   * all other policies, and when both model timestamps are absent.
   */
  modelVersion?: string;
  /**
   * When true, this layer was resolved for attribution/assignment purposes only —
   * no parameters from this layer were requested by the caller.
   *
   * Attribution-only layers are included in decision events and track-event
   * attribution (enabling intent-to-treat analysis and metric joins) but are
   * skipped by `trackExposure()` to avoid inflating exposure counts for
   * policies the user didn't actually see.
   */
  attributionOnly?: boolean;
}

/**
 * Decision result with metadata for tracking.
 */
export interface DecisionResult {
  /** Unique ID for this decision */
  decisionId: Id;
  /** Resolved parameter assignments */
  assignments: Record<string, ParameterValue>;
  /** Metadata about the resolution */
  metadata: DecisionMetadata;
}

/**
 * Metadata about a decision.
 */
export interface DecisionMetadata {
  /** Timestamp of the decision */
  timestamp: Timestamp;
  /** The unit key value used for bucket computation */
  unitKeyValue: string;
  /** Per-layer resolution info */
  layers: LayerResolution[];
  /**
   * Filtered context for exposure logging.
   * Contains only fields allowed by matched policies' contextLogging config.
   * Used for contextual bandit training without exposing PII.
   */
  filteredContext?: Context;
  /**
   * Which fields of `filteredContext` make this a different decision, even if
   * the unit gets the same allocation again: the fields logged by requested
   * policies that decide with a probability, and the entity keys of requested
   * per-entity policies. `filteredContext` itself also has the fields of
   * policies in layers that were not requested.
   *
   * Only used to deduplicate decision events, never sent. Omitted if no
   * requested policy is of that kind.
   */
  outcomeContextFields?: string[];
  /**
   * The config bundle version the SDK evaluated against, captured at
   * decision time (bundle mode: the bundle's `version`; server mode: the
   * resolve response's `stateVersion`). Events built from this decision
   * stamp this snapshot, not whatever version is current at event-build
   * time. Omitted on cold start (no bundle yet).
   */
  configVersion?: string;
  /**
   * Why this decision carries the values it does. Mirrors OpenFeature's
   * `reason`, and exists so degradation is visible in the return value rather
   * than only in logs — a swallowed exception can be missed, a field cannot.
   *
   * `"error"` means resolution failed and `assignments` are the caller's
   * defaults. Omitted by SDKs/paths that predate the field.
   */
  reason?: ResolutionReason;
}

// =============================================================================
// Event Types (for SDK tracking)
// =============================================================================

/**
 * Base fields for events sent to the control plane.
 */
export interface BaseEventFields {
  /** Optional client-generated event ID */
  id?: Id;
  /** Organization ID */
  orgId: Id;
  /** Project ID */
  projectId: Id;
  /** Environment */
  env: string;
  /** Unit key value */
  unitKey: string;
  /** Event timestamp */
  timestamp: Timestamp;
  /** Optional context snapshot */
  context?: Context;
  /**
   * SDK that generated this event.
   * Examples: "js-client", "node", "react"
   */
  sdkName?: string;
  /**
   * Version of the SDK that generated this event.
   * Example: "0.1.0"
   */
  sdkVersion?: string;
}

/**
 * Exposure event for tracking parameter exposures.
 */
export interface ExposureEvent extends BaseEventFields {
  type: "exposure";
  /** Reference to the decision that was exposed */
  decisionId: Id;
  /** The parameter assignments that were exposed */
  assignments: Record<string, ParameterValue>;
  /** Per-layer resolution metadata */
  layers: LayerResolution[];
  /** The config bundle "version" the SDK evaluated against */
  configVersion?: string;
}

/**
 * Attribution for a track event to a specific policy/allocation.
 */
export interface TrackAttribution {
  layerId: Id;
  policyId: Id;
  allocationName: string;
  /** Attribution weight (0.0-1.0). Defaults to equal split if not provided. */
  weight?: number;
  /** Optional: which attribution model assigned this weight */
  model?: 'first_touch' | 'last_touch' | 'linear' | 'time_decay' | 'position_based';
}

/**
 * Track event - records user behavior/conversion.
 * 
 * Replaces the old ActionEvent and RewardEvent types.
 * Used for conversion tracking, engagement metrics, and optimization.
 */
export interface TrackEvent extends BaseEventFields {
  type: "track";
  /** Event name (e.g., 'purchase', 'add_to_cart', 'page_view') */
  event: string;
  /** Reference to the decision event for attribution */
  decisionId?: Id;
  /** Primary numeric value for optimization (e.g., revenue amount) */
  value?: number;
  /** Optional secondary values for multi-objective optimization */
  values?: Record<string, number>;
  /** Event properties/metadata (e.g., orderId, itemSku) */
  properties?: Record<string, unknown>;
  /**
   * Attribution chain - which policies/allocations influenced this.
   * SDK auto-populates this from cached decision when decisionId is provided.
   */
  attribution?: TrackAttribution[];
  /** For delayed events: the original event timestamp */
  eventTimestamp?: Timestamp;
}

/**
 * DecisionEvent - records that a decision was made (assignment computed).
 *
 * Used for:
 * - Intent-to-treat analysis: tracking all assignments, not just exposures
 * - Debugging: understanding why specific values were computed
 * - Audit trail: tracking all decisions made by the SDK
 *
 * Unlike ExposureEvent, which is tracked when the unit actually experiences
 * its allocation, DecisionEvent is tracked immediately when decide() is called.
 */
export interface DecisionEvent extends BaseEventFields {
  type: "decision";
  /** Parameters that were requested (keys from defaults) */
  requestedParameters?: string[];
  /** The resolved assignments */
  assignments: Record<string, ParameterValue>;
  /** Resolution metadata */
  layers: LayerResolution[];
  /** Processing time in milliseconds */
  latencyMs?: number;
  /** The config bundle "version" the SDK evaluated against */
  configVersion?: string;
}

/**
 * Union of all trackable events.
 */
export type TrackableEvent = ExposureEvent | TrackEvent | DecisionEvent;

// =============================================================================
// Warehouse-Native Assignment Logger Types
// =============================================================================

/**
 * Discriminator for which call produced an assignment row.
 * A subset of the canonical `BaseEvent.type` discriminator.
 */
export type AssignmentType = "decision" | "exposure";

/**
 * Structured assignment log entry for warehouse-native analytics.
 *
 * Emitted by the optional `assignmentLogger` callback. Contains exactly
 * the fields needed for an AssignmentDefinition SQL source in the
 * warehouse-native pipeline.
 *
 * Customers route these to their own pipeline (Segment, Rudderstack,
 * direct DB writes) → warehouse table → AssignmentDefinition SQL reads it.
 */
export interface AssignmentLogEntry {
  /** The unit key / entity identifier (e.g., user_id) */
  unitKey: string;
  /** The policy identifier — matches AssignmentColumnMapping.policyKey */
  policyId: string;
  /** Stable key of the policy (for warehouse data matching) */
  policyKey?: string;
  /** The allocation name — matches AssignmentColumnMapping.allocationKey */
  allocationName: string;
  /** Stable key of the allocation (for warehouse data matching) */
  allocationKey?: string;
  /** ISO 8601 timestamp of the assignment */
  timestamp: string;
  /** The layer this assignment came from */
  layerId: string;
  /** The allocation ID (if available) */
  allocationId?: string;
  /** Organization ID */
  orgId: string;
  /** Project ID */
  projectId: string;
  /** Environment */
  env: string;
  /** SDK name that produced this entry */
  sdkName?: string;
  /** SDK version */
  sdkVersion?: string;
  /** Optional: context/properties for segmentation (CUPED covariates) */
  properties?: Record<string, unknown>;
  /** Event type that produced this row: matches BaseEvent.type discriminator */
  type: AssignmentType;
  /** Decision that produced this assignment (decision.decisionId) */
  decisionId?: string;
  /** Anonymous/stable id when available (client SDKs) */
  anonymousId?: string;
  /** Unique id for this assignment log entry */
  id?: string;
  /** The bucket computed for this layer (omitted when unknown, e.g. bucket -1) */
  bucket?: number;
  /** Propensity of the chosen allocation at decision time, in (0, 1] (adaptive policies only) */
  probability?: number;
  /** Version of the contextual model that produced this selection (linear_contextual only) */
  modelVersion?: string;
  /** The config bundle version the SDK evaluated against */
  configVersion?: string;
}

/** Callback type for routing assignment events to a customer-managed pipeline. */
export type AssignmentLogger = (entry: AssignmentLogEntry) => void;

/**
 * Callback for routing full SDK events (exposure/track/decision) to a
 * customer-managed pipeline (e.g. Jitsu, Segment, direct DB writes).
 */
export type TrackableEventLogger = (event: TrackableEvent) => void;

// =============================================================================
// Client Configuration Types
// =============================================================================

/**
 * Options for creating a Traffical client.
 */
export interface TrafficalClientOptions {
  /** Organization ID */
  orgId: Id;
  /** Project ID */
  projectId: Id;
  /** Environment (e.g., "production", "staging") */
  env: string;
  /** API key for authentication */
  apiKey: string;
  /** Base URL for the control plane API (optional, defaults to Traffical cloud) */
  baseUrl?: string;
  /** Local config bundle for offline fallback */
  localConfig?: ConfigBundle;
  /** Refresh interval in milliseconds (default: 60000) */
  refreshIntervalMs?: number;
  /**
   * What a resolution failure does (default: `"default"`).
   *
   * - `"default"` — `decide()`/`getParams()` return the caller's defaults and
   *   stamp `metadata.reason: "error"`. The right choice in production: the SDK
   *   sits in the request path of a product it does not own.
   * - `"throw"` — rethrow, so a broken bundle or integration is loud. Useful in
   *   CI and staging.
   *
   * This governs **resolution only**. Customer-supplied callbacks
   * (`assignmentLogger`, `eventLogger`, `onError`) are always contained and
   * never rethrow, in either mode — a delivery sink that fails must cost you a
   * log row, never an allocation.
   */
  onResolutionError?: OnResolutionError;
  /**
   * Called for every contained error, with a short tag and the error.
   * Deduplicated per `tag:name:message`. Errors it throws are swallowed.
   *
   * Use it to bridge SDK degradation into your own telemetry; pair it with
   * `getDiagnostics()` for counters.
   */
  onError?: (tag: string, error: Error) => void;

  /**
   * Optional callback for routing assignment events to a customer-managed
   * pipeline (e.g., Segment, Rudderstack, direct DB writes).
   *
   * When provided, called on every decide()/trackExposure() with a structured
   * AssignmentLogEntry. This enables the "BYO assignment pipeline"
   * pattern for warehouse-native analytics.
   */
  assignmentLogger?: AssignmentLogger;

  /**
   * When true, the SDK will NOT send events (decisions, exposures, tracks)
   * to the Traffical control plane. The SDK still fetches config from
   * Traffical CDN/edge for flag evaluation.
   *
   * Default: false (events sent to Traffical as normal)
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
}

/**
 * Options for parameter resolution.
 */
export interface GetParamsOptions<T extends Record<string, ParameterValue> = Record<string, ParameterValue>> {
  /** Context for evaluation */
  context: Context;
  /** Default values for parameters - used as fallback when bundle unavailable */
  defaults: T;
}

/**
 * Options for making a decision.
 */
export interface DecideOptions<T extends Record<string, ParameterValue> = Record<string, ParameterValue>> {
  /** Context for evaluation */
  context: Context;
  /** Default values for parameters - used as fallback when bundle unavailable */
  defaults: T;
}

/**
 * Canonical options bag for the `track(event, properties?, options?)` method
 * (spec 0.7.0 design contract). Every field is optional; using a single bag
 * (rather than positional trailing args) is what lets `values` and
 * `eventTimestamp` exist consistently across all SDKs.
 */
export interface TrackEventOptions {
  /** Link this event to a prior decide() for attribution. */
  decisionId?: Id;
  /** Override the unit for this event. */
  unitKey?: string;
  /** Single numeric value (e.g. revenue). Falls back to `properties.value`. */
  value?: number;
  /** Multiple named numeric values for multi-objective optimization. */
  values?: Record<string, number>;
  /** Explicit event time (ISO 8601); defaults to "now" when omitted. */
  eventTimestamp?: Timestamp;
}

/**
 * Options for tracking an event.
 */
export interface TrackOptions {
  /** Event name (e.g., 'purchase', 'add_to_cart') */
  event: string;
  /** Primary value for optimization (optional) */
  value?: number;
  /** Additional event properties */
  properties?: Record<string, unknown>;
  /** Reference to the decision (optional, SDK can auto-populate) */
  decisionId?: Id;
  /** Secondary values for multi-objective optimization */
  values?: Record<string, number>;
}

// =============================================================================
// Typed Event Tracking
// =============================================================================

/**
 * Base constraint for event property maps.
 * Generated by `traffical generate-types` as `TrafficalEventProperties`.
 * When not provided, falls back to untyped Record<string, unknown>.
 */
export type TrackEventMap = Record<string, Record<string, unknown>>;

/**
 * Type-safe track function signature.
 * When TEvents is provided (from codegen), event names and properties are constrained.
 * When TEvents is the default (TrackEventMap), the signature is the same as today.
 */
export type TypedTrackFn<TEvents extends TrackEventMap = TrackEventMap> =
  <E extends Extract<keyof TEvents, string>>(
    event: E,
    properties?: TEvents[E],
    options?: { decisionId?: string; unitKey?: string }
  ) => void;

// =============================================================================
// Schema Validation Warnings
// =============================================================================

/** A single schema violation reported by the edge validator. */
export interface SchemaViolation {
  path: string;
  message: string;
  rule: string;
}

/** Schema warning for a single event in a batch. */
export interface EventSchemaWarning {
  index: number;
  event: string;
  violations: SchemaViolation[];
}

/** Batch event response from the edge worker. */
export interface EventBatchResponse {
  accepted: number;
  pipelineWritten?: number;
  validationErrors?: Array<{ index: number; error: string }>;
  schemaWarnings?: EventSchemaWarning[];
}

/**
 * Callback for schema validation warnings (dev-mode).
 * Receives warnings from the edge response after each batch flush.
 */
export type OnSchemaWarnings = (warnings: EventSchemaWarning[]) => void;

