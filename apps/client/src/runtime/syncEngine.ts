import {
  ADAPTATION_DEFAULTS,
  type ClientTier,
  type ConflictMode,
  type DeadLetterItem,
  type FsmState,
  type Incident,
  type IncidentPatch,
  type MutationEnvelope,
  type MutationPriority,
  type SyncMode,
} from '@webpulse/shared';
import type { ClientStorage } from '../storage/idbStore.js';
import { computeMinimalFieldDelta, type AdaptiveTransport } from './transport.js';

export interface SyncStatus {
  syncMode: SyncMode;
  syncIntervalMs: number;
  maxKnownVersion: number;
  walDepth: number;
  dlqDepth: number;
  totalApplied: number;
  totalDuplicatesIgnored: number;
  totalConflictsRoutedToDlq: number;
  isDraining: boolean;
}

export interface DrainBatchSummary {
  batchesSent: number;
  applied: number;
  duplicatesIgnored: number;
  routedToDlq: number;
  remainingWal: number;
  networkInterrupted: boolean;
}

export interface AdaptiveSyncEngineOptions {
  clientId: string;
  clientTier: ClientTier;
  storage: ClientStorage;
  transport: AdaptiveTransport;
  /** Optional custom pacing delay between RECONCILING token-bucket batches (ms). */
  drainBatchPacingMs?: (rttMs: number) => number;
  /** Naive baseline: always pull full JSON (no delta projection / sinceVersion). */
  alwaysFullProjection?: boolean;
  onIncidentsChanged?: (incidents: Incident[]) => void;
  onConflict?: (item: DeadLetterItem) => void;
  onNetworkDrainError?: (err: unknown) => void;
}

/**
 * Adaptive Synchronization Scheduler & Poison-Pill-Proof WAL/DLQ Engine (WP 3D).
 *
 * - Graduated sync frequency (Lever 3):
 *     OPTIMAL           -> 2,000 ms delta sync
 *     DEGRADING_WARNING -> 10,000 ms compact delta sync
 *     CRITICAL_PREEMPT  -> paused (local IndexedDB only)
 *     OFFLINE_FIRST     -> paused (local IndexedDB only)
 *     RECONCILING       -> token-bucket batch drain (10-25 mutations/batch paced by RTT)
 * - Poison-pill isolation: 400/409 responses route individual mutations into
 *   dead_letter_queue while remaining WAL entries continue draining cleanly.
 */
export class AdaptiveSyncEngine {
  private readonly clientId: string;
  private readonly clientTier: ClientTier;
  private readonly storage: ClientStorage;
  private readonly transport: AdaptiveTransport;
  private readonly drainBatchPacingMs: (rttMs: number) => number;
  private readonly onIncidentsChanged?: (incidents: Incident[]) => void;
  private readonly onConflict?: (item: DeadLetterItem) => void;
  private readonly onNetworkDrainError?: (err: unknown) => void;
  private readonly alwaysFullProjection: boolean;

  private fsmState: FsmState = 'OPTIMAL';
  private syncMode: SyncMode = 'realtime';
  private syncIntervalMs: number = ADAPTATION_DEFAULTS.SYNC_INTERVAL_OPTIMAL_MS;
  private maxKnownVersion = 0;
  private causalSeq = 0;
  private lastMeasuredRttMs = 40;

  private totalApplied = 0;
  private totalDuplicatesIgnored = 0;
  private totalConflictsRoutedToDlq = 0;
  private isDraining = false;

  private started = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: AdaptiveSyncEngineOptions) {
    this.clientId = options.clientId;
    this.clientTier = options.clientTier;
    this.storage = options.storage;
    this.transport = options.transport;
    this.drainBatchPacingMs =
      options.drainBatchPacingMs ?? ((rttMs) => Math.min(800, Math.max(40, Math.round(rttMs * 1.5))));
    this.onIncidentsChanged = options.onIncidentsChanged;
    this.onConflict = options.onConflict;
    this.onNetworkDrainError = options.onNetworkDrainError;
    this.alwaysFullProjection = options.alwaysFullProjection ?? false;
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.rescheduleTimers();
  }

  public stop(): void {
    this.started = false;
    this.clearTimers();
  }

  public updateMeasuredRtt(rttMs: number): void {
    this.lastMeasuredRttMs = Math.max(1, rttMs);
  }

  public setFsmState(nextState: FsmState): void {
    this.fsmState = nextState;
    switch (nextState) {
      case 'OPTIMAL':
        this.syncMode = 'realtime';
        this.syncIntervalMs = ADAPTATION_DEFAULTS.SYNC_INTERVAL_OPTIMAL_MS;
        break;
      case 'DEGRADING_WARNING':
        this.syncMode = 'throttled';
        this.syncIntervalMs = ADAPTATION_DEFAULTS.SYNC_INTERVAL_WARNING_MS;
        break;
      case 'CRITICAL_PREEMPT':
      case 'OFFLINE_FIRST':
        this.syncMode = 'paused';
        this.syncIntervalMs = 0;
        break;
      case 'RECONCILING':
        this.syncMode = 'draining';
        this.syncIntervalMs = 0;
        break;
    }

    if (this.started) {
      this.rescheduleTimers();
    }
  }

  public async getStatus(): Promise<SyncStatus> {
    const [walDepth, dlqDepth] = await Promise.all([
      this.storage.countWal(),
      this.storage.countDeadLetters(),
    ]);
    return {
      syncMode: this.syncMode,
      syncIntervalMs: this.syncIntervalMs,
      maxKnownVersion: this.maxKnownVersion,
      walDepth,
      dlqDepth,
      totalApplied: this.totalApplied,
      totalDuplicatesIgnored: this.totalDuplicatesIgnored,
      totalConflictsRoutedToDlq: this.totalConflictsRoutedToDlq,
      isDraining: this.isDraining,
    };
  }

  /**
   * Pulls fresh/delta incidents from the gateway according to the current FSM projection policy.
   */
  public async pullOnce(isBackground = true): Promise<Incident[]> {
    if (this.fsmState === 'CRITICAL_PREEMPT' || this.fsmState === 'OFFLINE_FIRST') {
      return await this.storage.listIncidents();
    }

    const projection = this.alwaysFullProjection
      ? 'full'
      : this.maxKnownVersion === 0
        ? this.fsmState === 'OPTIMAL'
          ? 'full'
          : 'compact'
        : 'delta';

    const res = await this.transport.fetchIncidents({
      projection,
      sinceVersion:
        !this.alwaysFullProjection && this.maxKnownVersion > 0 ? this.maxKnownVersion : undefined,
      fsmState: this.fsmState,
      isBackground,
    });

    if (!res.notModified && res.incidents.length > 0) {
      await this.storage.putIncidents(res.incidents);
    }
    if (res.maxVersion > this.maxKnownVersion) {
      this.maxKnownVersion = res.maxVersion;
    }

    const all = await this.storage.listIncidents();
    this.onIncidentsChanged?.(all);
    return all;
  }

  /**
   * Records a user mutation optimistically in local storage and durably in the
   * IndexedDB WAL. Sends immediately when OPTIMAL, or queues cleanly when
   * CRITICAL_PREEMPT / OFFLINE_FIRST / RECONCILING.
   */
  public async submitMutation(params: {
    incidentId: string;
    patch: IncidentPatch;
    conflictMode?: ConflictMode;
    priority?: MutationPriority;
    idempotencyKey?: string;
    forceBaseVersion?: number;
    /** Durably queue in the WAL but never attempt a network send (burst injection). */
    queueOnly?: boolean;
  }): Promise<{ envelope: MutationEnvelope; sentImmediately: boolean }> {
    const existing = await this.storage.getIncident(params.incidentId);
    const minimalPatch = computeMinimalFieldDelta(existing ?? undefined, params.patch);
    const finalPatch = Object.keys(minimalPatch).length > 0 ? minimalPatch : params.patch;

    const seq = ++this.causalSeq;
    const now = Date.now();
    const idempotencyKey =
      params.idempotencyKey ?? `${this.clientId}-${seq}-${now}-${Math.random().toString(36).slice(2, 7)}`;

    const envelope: MutationEnvelope = {
      idempotencyKey,
      clientId: this.clientId,
      causalSeq: seq,
      incidentId: params.incidentId,
      baseVersion: params.forceBaseVersion ?? existing?.version ?? 1,
      fieldPatches: finalPatch,
      clientTimestamp: now,
      conflictMode: params.conflictMode ?? 'lww',
      priority: params.priority ?? 'normal',
    };

    // 1. Optimistic local UI update immediately
    if (existing) {
      const optimistic: Incident = {
        ...existing,
        ...(finalPatch.title !== undefined ? { title: finalPatch.title } : {}),
        ...(finalPatch.severity !== undefined ? { severity: finalPatch.severity } : {}),
        ...(finalPatch.status !== undefined ? { status: finalPatch.status } : {}),
        ...(finalPatch.assignee !== undefined ? { assignee: finalPatch.assignee } : {}),
        ...(finalPatch.notes !== undefined ? { notes: finalPatch.notes } : {}),
        updatedAt: now,
      };
      if (finalPatch.stepId && finalPatch.stepCompleted !== undefined && optimistic.steps) {
        optimistic.steps = optimistic.steps.map((s) =>
          s.id === finalPatch.stepId ? { ...s, completed: finalPatch.stepCompleted! } : s,
        );
      }
      await this.storage.putIncidents([optimistic]);
      this.onIncidentsChanged?.(await this.storage.listIncidents());
    }

    // 2. Durable WAL write
    await this.storage.enqueueWal({
      idempotencyKey,
      envelope,
      attempts: 0,
      enqueuedAt: now,
    });

    // 3. Direct send only in OPTIMAL (or high-priority in DEGRADING_WARNING)
    const shouldSendNow =
      !params.queueOnly &&
      (this.fsmState === 'OPTIMAL' ||
        (this.fsmState === 'DEGRADING_WARNING' && envelope.priority === 'high'));

    if (shouldSendNow) {
      try {
        await this.drainBatchOnce(1);
        return { envelope, sentImmediately: true };
      } catch {
        // Safely preserved in WAL for reconciliation
        return { envelope, sentImmediately: false };
      }
    }

    return { envelope, sentImmediately: false };
  }

  /**
   * Computes adaptive token-bucket batch size (10-25 mutations) based on current RTT.
   */
  public computeAdaptiveBatchSize(): number {
    if (this.lastMeasuredRttMs <= 80) return 25;
    if (this.lastMeasuredRttMs <= 200) return 16;
    return 10;
  }

  /**
   * Sends a single priority+causal ordered batch from the WAL, routing 400/409
   * poison pills to DLQ without halting remaining items.
   */
  public async drainBatchOnce(explicitBatchSize?: number): Promise<{
    sentCount: number;
    applied: number;
    duplicatesIgnored: number;
    routedToDlq: number;
    remainingWal: number;
  }> {
    const ordered = await this.storage.listWalOrdered();
    if (ordered.length === 0) {
      return { sentCount: 0, applied: 0, duplicatesIgnored: 0, routedToDlq: 0, remainingWal: 0 };
    }

    const batchSize = explicitBatchSize ?? this.computeAdaptiveBatchSize();
    const slice = ordered.slice(0, batchSize);
    const byKey = new Map(slice.map((entry) => [entry.idempotencyKey, entry]));

    const compressGzip = this.fsmState !== 'OPTIMAL';
    const { response } = await this.transport.sendMutationBatch({
      request: {
        clientId: this.clientId,
        clientTier: this.clientTier,
        mutations: slice.map((e) => e.envelope),
      },
      fsmState: this.fsmState,
      compressGzip,
    });

    let applied = 0;
    let duplicatesIgnored = 0;
    let routedToDlq = 0;
    const updatedIncidents: Incident[] = [];

    for (const item of response.results) {
      const walEntry = byKey.get(item.idempotencyKey);
      if (!walEntry) continue;

      if (item.status === 'applied' || item.status === 'duplicate_ignored') {
        await this.storage.deleteWal(item.idempotencyKey);
        if (item.status === 'applied') {
          applied += 1;
          this.totalApplied += 1;
        } else {
          duplicatesIgnored += 1;
          this.totalDuplicatesIgnored += 1;
        }
        if (item.serverState) {
          updatedIncidents.push(item.serverState);
          if (item.serverState.version > this.maxKnownVersion) {
            this.maxKnownVersion = item.serverState.version;
          }
        }
      } else if (item.httpStatus === 400 || item.httpStatus === 409) {
        // Poison pill or strict conflict -> isolate to Dead-Letter Queue so queue NEVER stalls
        await this.storage.deleteWal(item.idempotencyKey);
        const dlqItem: DeadLetterItem = {
          envelope: walEntry.envelope,
          httpStatus: item.httpStatus,
          reason: item.errorMessage ?? `HTTP ${item.httpStatus}`,
          conflictingFields: item.conflictingFields,
          serverState: item.serverState,
          failedAt: Date.now(),
        };
        await this.storage.putDeadLetter(dlqItem);
        routedToDlq += 1;
        this.totalConflictsRoutedToDlq += 1;
        this.onConflict?.(dlqItem);
      }
    }

    if (updatedIncidents.length > 0) {
      await this.storage.putIncidents(updatedIncidents);
      this.onIncidentsChanged?.(await this.storage.listIncidents());
    }

    const remainingWal = await this.storage.countWal();
    return {
      sentCount: slice.length,
      applied,
      duplicatesIgnored,
      routedToDlq,
      remainingWal,
    };
  }

  /**
   * Token-bucket drains the entire WAL across RTT-paced batches until empty or
   * interrupted by network failure.
   */
  public async drainAllWal(options?: { batchSize?: number; skipPacing?: boolean }): Promise<DrainBatchSummary> {
    if (this.isDraining) {
      return {
        batchesSent: 0,
        applied: 0,
        duplicatesIgnored: 0,
        routedToDlq: 0,
        remainingWal: await this.storage.countWal(),
        networkInterrupted: false,
      };
    }

    this.isDraining = true;
    let batchesSent = 0;
    let applied = 0;
    let duplicatesIgnored = 0;
    let routedToDlq = 0;
    let networkInterrupted = false;

    try {
      while ((await this.storage.countWal()) > 0) {
        try {
          const step = await this.drainBatchOnce(options?.batchSize);
          batchesSent += 1;
          applied += step.applied;
          duplicatesIgnored += step.duplicatesIgnored;
          routedToDlq += step.routedToDlq;

          if (step.remainingWal === 0) {
            break;
          }
          if (!options?.skipPacing) {
            const delayMs = this.drainBatchPacingMs(this.lastMeasuredRttMs);
            await new Promise((r) => setTimeout(r, delayMs));
          }
        } catch (err) {
          networkInterrupted = true;
          // Increment attempt counter on head batch without losing any mutations
          const pending = await this.storage.listWalOrdered();
          for (const entry of pending.slice(0, options?.batchSize ?? this.computeAdaptiveBatchSize())) {
            await this.storage.updateWalAttempts(entry.idempotencyKey, entry.attempts + 1);
          }
          this.onNetworkDrainError?.(err);
          break;
        }
      }
    } finally {
      this.isDraining = false;
    }

    return {
      batchesSent,
      applied,
      duplicatesIgnored,
      routedToDlq,
      remainingWal: await this.storage.countWal(),
      networkInterrupted,
    };
  }

  /**
   * DLQ Action 1: "Accept Server State" (discards conflicted local mutation).
   */
  public async discardConflict(idempotencyKey: string): Promise<void> {
    const items = await this.storage.listDeadLetters();
    const target = items.find((d) => d.envelope.idempotencyKey === idempotencyKey);
    if (target?.serverState) {
      await this.storage.putIncidents([target.serverState]);
      this.onIncidentsChanged?.(await this.storage.listIncidents());
    }
    await this.storage.deleteDeadLetter(idempotencyKey);
  }

  /**
   * DLQ Action 2: "Rebase & Retry" (updates baseVersion to server's latest version
   * and re-enqueues onto mutation_wal with a fresh idempotencyKey).
   */
  public async rebaseAndRetryConflict(idempotencyKey: string): Promise<MutationEnvelope | null> {
    const items = await this.storage.listDeadLetters();
    const target = items.find((d) => d.envelope.idempotencyKey === idempotencyKey);
    if (!target) return null;

    await this.storage.deleteDeadLetter(idempotencyKey);
    const { envelope } = await this.submitMutation({
      incidentId: target.envelope.incidentId,
      patch: target.envelope.fieldPatches,
      conflictMode: target.envelope.conflictMode,
      priority: 'high',
      forceBaseVersion: target.serverState?.version ?? target.envelope.baseVersion + 1,
    });
    return envelope;
  }

  private clearTimers(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private rescheduleTimers(): void {
    this.clearTimers();
    if (!this.started) return;

    if (this.fsmState === 'RECONCILING') {
      this.drainTimer = setTimeout(() => {
        void this.drainAllWal();
      }, 50);
      return;
    }

    if (this.syncIntervalMs > 0) {
      const schedulePoll = (): void => {
        if (!this.started || this.syncIntervalMs <= 0) return;
        this.pollTimer = setTimeout(async () => {
          this.pollTimer = null;
          try {
            await this.pullOnce(true);
          } catch {
            // Swallow background poll errors; telemetry tracks failure
          }
          schedulePoll();
        }, this.syncIntervalMs);
      };
      schedulePoll();
    }
  }
}
