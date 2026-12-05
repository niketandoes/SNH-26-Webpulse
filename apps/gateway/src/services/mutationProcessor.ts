import type {
  Incident,
  IncidentPatch,
  IncidentSeverity,
  IncidentStatus,
  MutationEnvelope,
  MutationItemResult,
} from '@webpulse/shared';
import type { GatewayDatabase } from '../db/database.js';

const VALID_SEVERITIES = new Set<IncidentSeverity>(['critical', 'high', 'medium', 'low']);
const VALID_STATUSES = new Set<IncidentStatus>(['open', 'triaging', 'dispatched', 'resolved']);
const PATCHABLE_FIELDS = ['title', 'severity', 'status', 'assignee', 'notes'] as const;

function validateEnvelope(envelope: unknown): { valid: true; data: MutationEnvelope } | { valid: false; error: string } {
  if (!envelope || typeof envelope !== 'object') {
    return { valid: false, error: 'Mutation envelope must be an object' };
  }
  const e = envelope as Partial<MutationEnvelope>;

  if (typeof e.idempotencyKey !== 'string' || e.idempotencyKey.trim().length === 0) {
    return { valid: false, error: 'Missing or invalid idempotencyKey' };
  }
  if (typeof e.clientId !== 'string' || e.clientId.trim().length === 0) {
    return { valid: false, error: 'Missing or invalid clientId' };
  }
  if (typeof e.causalSeq !== 'number' || !Number.isFinite(e.causalSeq) || e.causalSeq < 0) {
    return { valid: false, error: 'Missing or invalid causalSeq' };
  }
  if (typeof e.incidentId !== 'string' || e.incidentId.trim().length === 0) {
    return { valid: false, error: 'Missing or invalid incidentId' };
  }
  if (typeof e.baseVersion !== 'number' || !Number.isFinite(e.baseVersion) || e.baseVersion < 0) {
    return { valid: false, error: 'Missing or invalid baseVersion' };
  }
  if (typeof e.clientTimestamp !== 'number' || !Number.isFinite(e.clientTimestamp)) {
    return { valid: false, error: 'Missing or invalid clientTimestamp' };
  }
  if (e.conflictMode !== 'lww' && e.conflictMode !== 'strict') {
    return { valid: false, error: 'Invalid conflictMode (must be lww or strict)' };
  }
  if (!e.fieldPatches || typeof e.fieldPatches !== 'object') {
    return { valid: false, error: 'Missing fieldPatches object' };
  }

  const p = e.fieldPatches as IncidentPatch;
  const hasAnyPatch =
    p.title !== undefined ||
    p.severity !== undefined ||
    p.status !== undefined ||
    p.assignee !== undefined ||
    p.notes !== undefined ||
    p.stepId !== undefined;

  if (!hasAnyPatch) {
    return { valid: false, error: 'fieldPatches must modify at least one field or step' };
  }
  if (p.title !== undefined && (typeof p.title !== 'string' || p.title.trim().length === 0)) {
    return { valid: false, error: 'Invalid title patch' };
  }
  if (p.severity !== undefined && !VALID_SEVERITIES.has(p.severity)) {
    return { valid: false, error: `Invalid severity: ${String(p.severity)}` };
  }
  if (p.status !== undefined && !VALID_STATUSES.has(p.status)) {
    return { valid: false, error: `Invalid status: ${String(p.status)}` };
  }
  if (p.assignee !== undefined && (typeof p.assignee !== 'string' || p.assignee.trim().length === 0)) {
    return { valid: false, error: 'Invalid assignee patch' };
  }
  if (p.notes !== undefined && typeof p.notes !== 'string') {
    return { valid: false, error: 'Invalid notes patch' };
  }
  if (p.stepId !== undefined && (typeof p.stepId !== 'string' || typeof p.stepCompleted !== 'boolean')) {
    return { valid: false, error: 'stepId requires boolean stepCompleted' };
  }

  return { valid: true, data: e as MutationEnvelope };
}

export interface BatchProcessOutcome {
  results: MutationItemResult[];
  changedIncidentIds: string[];
}

/**
 * Processes each mutation independently inside its own SQLite transaction so a
 * malformed (400) or version-conflicted (409) poison-pill item never aborts or
 * stalls valid subsequent mutations in the same batch.
 */
export function processMutationBatch(
  db: GatewayDatabase,
  rawMutations: readonly unknown[],
  nowMs: number = Date.now(),
): BatchProcessOutcome {
  const results: MutationItemResult[] = [];
  const changedIncidentIds = new Set<string>();

  for (const raw of rawMutations) {
    const partial = (raw && typeof raw === 'object' ? raw : {}) as Partial<MutationEnvelope>;
    const fallbackKey =
      typeof partial.idempotencyKey === 'string' && partial.idempotencyKey.length > 0
        ? partial.idempotencyKey
        : `invalid-${results.length}`;
    const fallbackSeq = typeof partial.causalSeq === 'number' ? partial.causalSeq : -1;

    const validation = validateEnvelope(raw);
    if (!validation.valid) {
      const rejected: MutationItemResult = {
        idempotencyKey: fallbackKey,
        causalSeq: fallbackSeq,
        status: 'rejected',
        httpStatus: 400,
        errorMessage: validation.error,
      };
      if (typeof partial.idempotencyKey === 'string' && partial.idempotencyKey.length > 0) {
        db.recordAppliedMutation(
          partial.idempotencyKey,
          typeof partial.clientId === 'string' ? partial.clientId : 'unknown',
          fallbackSeq,
          typeof partial.incidentId === 'string' ? partial.incidentId : 'unknown',
          rejected,
          nowMs,
        );
      }
      results.push(rejected);
      continue;
    }

    const env = validation.data;

    // 1. Idempotency check (0% duplicate mutations on retry/reconnect)
    const existing = db.getAppliedMutation(env.idempotencyKey);
    if (existing) {
      results.push({
        ...existing,
        status: 'duplicate_ignored',
        httpStatus: 200,
      });
      continue;
    }

    // 2. Per-item transaction for isolation
    const itemResult = db.transaction<MutationItemResult>(() => {
      const current = db.getIncidentById(env.incidentId);
      if (!current) {
        const notFoundResult: MutationItemResult = {
          idempotencyKey: env.idempotencyKey,
          causalSeq: env.causalSeq,
          status: 'rejected',
          httpStatus: 400,
          errorMessage: `Incident not found: ${env.incidentId}`,
        };
        db.recordAppliedMutation(
          env.idempotencyKey,
          env.clientId,
          env.causalSeq,
          env.incidentId,
          notFoundResult,
          nowMs,
        );
        return notFoundResult;
      }

      // 3. Strict optimistic concurrency check (surfaces 409 conflict for DLQ)
      if (env.conflictMode === 'strict' && env.baseVersion < current.version) {
        const conflictingFields = Object.keys(env.fieldPatches).filter(
          (k) => (env.fieldPatches as Record<string, unknown>)[k] !== undefined,
        );
        const conflictResult: MutationItemResult = {
          idempotencyKey: env.idempotencyKey,
          causalSeq: env.causalSeq,
          status: 'conflict',
          httpStatus: 409,
          serverState: current,
          conflictingFields,
          errorMessage: `Version mismatch: baseVersion ${env.baseVersion} < server version ${current.version}`,
        };
        db.recordAppliedMutation(
          env.idempotencyKey,
          env.clientId,
          env.causalSeq,
          env.incidentId,
          conflictResult,
          nowMs,
        );
        return conflictResult;
      }

      // 4. Field-level Last-Write-Wins merge
      const updated: Incident = {
        ...current,
        fieldTimestamps: { ...current.fieldTimestamps },
      };

      const patch = env.fieldPatches;
      for (const field of PATCHABLE_FIELDS) {
        const nextVal = patch[field];
        if (nextVal === undefined) {
          continue;
        }
        const serverFieldTs = updated.fieldTimestamps[field] ?? 0;
        if (env.conflictMode === 'strict' || env.clientTimestamp >= serverFieldTs) {
          (updated as unknown as Record<string, unknown>)[field] = nextVal;
          updated.fieldTimestamps[field] = Math.max(serverFieldTs, env.clientTimestamp);
        }
      }

      if (patch.stepId !== undefined && patch.stepCompleted !== undefined) {
        const stepFound = db.updateIncidentStep(
          env.incidentId,
          patch.stepId,
          patch.stepCompleted,
          nowMs,
        );
        if (!stepFound) {
          const badStep: MutationItemResult = {
            idempotencyKey: env.idempotencyKey,
            causalSeq: env.causalSeq,
            status: 'rejected',
            httpStatus: 400,
            errorMessage: `Step not found: ${patch.stepId}`,
          };
          db.recordAppliedMutation(
            env.idempotencyKey,
            env.clientId,
            env.causalSeq,
            env.incidentId,
            badStep,
            nowMs,
          );
          return badStep;
        }
      }

      updated.version = current.version + 1;
      updated.updatedAt = Math.max(current.updatedAt, nowMs);
      db.updateIncident(updated);

      const refreshed = db.getIncidentById(env.incidentId) ?? updated;
      const appliedResult: MutationItemResult = {
        idempotencyKey: env.idempotencyKey,
        causalSeq: env.causalSeq,
        status: 'applied',
        httpStatus: 200,
        newVersion: refreshed.version,
        serverState: refreshed,
      };
      db.recordAppliedMutation(
        env.idempotencyKey,
        env.clientId,
        env.causalSeq,
        env.incidentId,
        appliedResult,
        nowMs,
      );
      changedIncidentIds.add(env.incidentId);
      return appliedResult;
    });

    results.push(itemResult);
  }

  return {
    results,
    changedIncidentIds: [...changedIncidentIds],
  };
}
