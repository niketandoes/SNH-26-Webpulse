import type {
  CLIENT_TIERS,
  COMPUTE_LOCI,
  FSM_STATES,
  MEDIA_TIERS,
  PROJECTION_MODES,
  SYNC_MODES,
  TELEMETRY_FEATURE_NAMES,
  TRACE_SCENARIO_IDS,
} from './constants.js';

export type FsmState = (typeof FSM_STATES)[number];
export type ClientTier = (typeof CLIENT_TIERS)[number];
export type MediaTier = (typeof MEDIA_TIERS)[number];
export type ProjectionMode = (typeof PROJECTION_MODES)[number];
export type ComputeLocus = (typeof COMPUTE_LOCI)[number];
export type SyncMode = (typeof SYNC_MODES)[number];
export type TraceScenarioId = (typeof TRACE_SCENARIO_IDS)[number];
export type TelemetryFeatureName = (typeof TELEMETRY_FEATURE_NAMES)[number];

export type IncidentSeverity = 'critical' | 'high' | 'medium' | 'low';
export type IncidentStatus = 'open' | 'triaging' | 'dispatched' | 'resolved';
export type IncidentSector = 'power_grid' | 'telecom_tower' | 'water_main' | 'bridge_inspection';

export interface IncidentStep {
  id: string;
  incidentId: string;
  stepOrder: number;
  title: string;
  instructions: string;
  completed: boolean;
  updatedAt: number;
}

export interface Incident {
  id: string;
  title: string;
  sector: IncidentSector;
  severity: IncidentSeverity;
  status: IncidentStatus;
  assignee: string;
  notes: string;
  latitude: number;
  longitude: number;
  slaAgeMinutes: number;
  impactedPopulation: number;
  mediaAssetId: string;
  version: number;
  fieldTimestamps: Record<string, number>;
  updatedAt: number;
  steps?: IncidentStep[];
}

export interface IncidentCompact {
  id: string;
  title: string;
  sector: IncidentSector;
  severity: IncidentSeverity;
  status: IncidentStatus;
  assignee: string;
  slaAgeMinutes: number;
  impactedPopulation: number;
  mediaAssetId: string;
  version: number;
  updatedAt: number;
}

export interface IncidentPatch {
  title?: string;
  severity?: IncidentSeverity;
  status?: IncidentStatus;
  assignee?: string;
  notes?: string;
  stepId?: string;
  stepCompleted?: boolean;
}

export interface NextStepBundle {
  incidentId: string;
  version: number;
  nextStep: IncidentStep | null;
  remainingSteps: number;
  thumbnailUrl: string;
  textSummary: string;
  dominantColor: string;
  byteEstimate: number;
}

export type ConflictMode = 'lww' | 'strict';
export type MutationPriority = 'high' | 'normal' | 'low';

export interface MutationEnvelope {
  idempotencyKey: string;
  clientId: string;
  causalSeq: number;
  incidentId: string;
  baseVersion: number;
  fieldPatches: IncidentPatch;
  clientTimestamp: number;
  conflictMode: ConflictMode;
  priority: MutationPriority;
}

export type MutationResultStatus = 'applied' | 'duplicate_ignored' | 'conflict' | 'rejected';

export interface MutationItemResult {
  idempotencyKey: string;
  causalSeq: number;
  status: MutationResultStatus;
  httpStatus: 200 | 400 | 409;
  newVersion?: number;
  serverState?: Incident;
  conflictingFields?: string[];
  errorMessage?: string;
}

export interface BatchSyncRequest {
  clientId: string;
  clientTier: ClientTier;
  mutations: MutationEnvelope[];
}

export interface BatchSyncResponse {
  processedAt: number;
  results: MutationItemResult[];
}

export interface DeadLetterItem {
  envelope: MutationEnvelope;
  httpStatus: 400 | 409;
  reason: string;
  conflictingFields?: string[];
  serverState?: Incident;
  failedAt: number;
}

export type TelemetryFeatureVector = Record<TelemetryFeatureName, number>;

export interface PredictionOutput {
  pDegrade: number;
  confidence: number;
  topDrivers: string[];
  inferenceMs: number;
}

export interface FsmTransitionEvent {
  ts: number;
  fromState: FsmState;
  toState: FsmState;
  triggerReason: string;
  pDegrade: number;
  topDrivers: string[];
}

export interface TelemetrySnapshot {
  runId: string;
  clientTier: ClientTier;
  tsMs: number;
  fsmState: FsmState;
  pDegrade: number;
  rttMs: number;
  jitterMs: number;
  throughputKbps: number;
  computeLocus: ComputeLocus;
  computeMs: number;
  syncMode: SyncMode;
  syncIntervalMs: number;
  mediaTier: MediaTier;
  prefetchUsedBytes: number;
  walDepth: number;
  dlqDepth: number;
  bytesTx: number;
  bytesRx: number;
  rawBytesBeforeOpt: number;
}

export interface TraceFrame {
  tMs: number;
  bandwidthKbps: number;
  latencyMs: number;
  jitterMs: number;
  dropRate: number;
  resetProbability: number;
  labelDegradingSoon: 0 | 1;
}

export interface TraceScenario {
  id: TraceScenarioId;
  name: string;
  description: string;
  durationMs: number;
  hasPrecursor: boolean;
  frames: TraceFrame[];
}

export interface ChaosPipeMetrics {
  tier: ClientTier;
  port: number;
  activeConnections: number;
  bytesTx: number;
  bytesRx: number;
  droppedRequests: number;
  forcedResets: number;
}

export interface ChaosStatusSnapshot {
  running: boolean;
  runId: string | null;
  scenarioId: TraceScenarioId | null;
  elapsedMs: number;
  activeFrame: TraceFrame | null;
  pipes: Record<ClientTier, ChaosPipeMetrics>;
}

export interface ComputeWeights {
  severityWeight: number;
  slaAgeWeight: number;
  populationWeight: number;
  incompleteStepsWeight: number;
}

export interface ComputeQuery {
  search: string;
  sector?: IncidentSector | 'all';
  severity?: IncidentSeverity | 'all';
  status?: IncidentStatus | 'all';
  weights: ComputeWeights;
}

export interface ScoredIncident {
  id: string;
  title: string;
  sector: IncidentSector;
  severity: IncidentSeverity;
  status: IncidentStatus;
  priorityScore: number;
  incompleteSteps: number;
  slaAgeMinutes: number;
  impactedPopulation: number;
}

export interface ChartBucket {
  key: string;
  label: string;
  count: number;
  avgPriorityScore: number;
}

export interface ComputeResult {
  results: ScoredIncident[];
  sectorBuckets: ChartBucket[];
  severityBuckets: ChartBucket[];
  totalMatched: number;
  computeLocus: ComputeLocus;
  computeMs: number;
  datasetCount: number;
}

export interface BenchmarkTierMetrics {
  clientTier: ClientTier;
  workflowCompletionPct: number;
  actionLatencyP50Ms: number;
  actionLatencyP95Ms: number;
  computeLatencyP95Ms: number;
  totalWireBytes: number;
  bytesSavedPct: number;
  mutationsSubmitted: number;
  mutationsApplied: number;
  mutationLossPct: number;
  duplicateMutationPct: number;
  dlqIsolatedCount: number;
  fsmTransitions: number;
  warningLeadTimeMs: number | null;
  offlineReloadPassed: boolean;
}

export interface BenchmarkScenarioResult {
  scenarioId: TraceScenarioId;
  startedAt: number;
  completedAt: number;
  tiers: Record<ClientTier, BenchmarkTierMetrics>;
}

export interface BenchmarkReport {
  runId: string;
  generatedAt: number;
  scenarios: BenchmarkScenarioResult[];
}
