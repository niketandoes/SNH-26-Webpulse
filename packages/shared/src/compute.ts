import type {
  ChartBucket,
  ComputeLocus,
  ComputeQuery,
  ComputeResult,
  Incident,
  IncidentCompact,
  IncidentSector,
  IncidentSeverity,
  ScoredIncident,
} from './types.js';

const SEVERITY_BASE_SCORE: Record<IncidentSeverity, number> = {
  critical: 100,
  high: 75,
  medium: 45,
  low: 20,
};

const SECTOR_LABELS: Record<IncidentSector, string> = {
  power_grid: 'Power Grid',
  telecom_tower: 'Telecom Tower',
  water_main: 'Water Main',
  bridge_inspection: 'Bridge Inspection',
};

const SEVERITY_LABELS: Record<IncidentSeverity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

type ComputeInputIncident = Incident | (IncidentCompact & { notes?: string; steps?: { completed: boolean }[] });

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Pure deterministic incident search, priority scoring, and analytics aggregation.
 * Shared identically by the Gateway (Server Compute) and Browser Web Worker (Local Edge Compute)
 * so both computation locations return bit-identical rankings and chart buckets.
 */
export function runTriageCompute(
  incidents: readonly ComputeInputIncident[],
  query: ComputeQuery,
  computeLocus: ComputeLocus,
): ComputeResult {
  const start = performance.now();
  const normalizedSearch = query.search.trim().toLowerCase();
  const { severityWeight, slaAgeWeight, populationWeight, incompleteStepsWeight } = query.weights;

  const matched: ScoredIncident[] = [];
  const sectorAccum = new Map<IncidentSector, { count: number; scoreSum: number }>();
  const severityAccum = new Map<IncidentSeverity, { count: number; scoreSum: number }>();

  for (const inc of incidents) {
    if (query.sector && query.sector !== 'all' && inc.sector !== query.sector) {
      continue;
    }
    if (query.severity && query.severity !== 'all' && inc.severity !== query.severity) {
      continue;
    }
    if (query.status && query.status !== 'all' && inc.status !== query.status) {
      continue;
    }
    if (normalizedSearch.length > 0) {
      const haystack = `${inc.id} ${inc.title} ${inc.assignee} ${inc.sector} ${inc.notes ?? ''}`.toLowerCase();
      if (!haystack.includes(normalizedSearch)) {
        continue;
      }
    }

    const incompleteSteps = inc.steps
      ? inc.steps.filter((s) => !s.completed).length
      : inc.status === 'resolved'
        ? 0
        : 2;

    const sevScore = SEVERITY_BASE_SCORE[inc.severity];
    const slaScore = Math.min(100, (inc.slaAgeMinutes / 240) * 100);
    const popScore = Math.min(100, Math.log10(Math.max(10, inc.impactedPopulation)) * 20);
    const stepScore = Math.min(100, incompleteSteps * 25);

    const totalWeight = Math.max(
      0.0001,
      severityWeight + slaAgeWeight + populationWeight + incompleteStepsWeight,
    );

    const priorityScore = round2(
      (sevScore * severityWeight +
        slaScore * slaAgeWeight +
        popScore * populationWeight +
        stepScore * incompleteStepsWeight) /
        totalWeight,
    );

    matched.push({
      id: inc.id,
      title: inc.title,
      sector: inc.sector,
      severity: inc.severity,
      status: inc.status,
      priorityScore,
      incompleteSteps,
      slaAgeMinutes: inc.slaAgeMinutes,
      impactedPopulation: inc.impactedPopulation,
    });

    const secEntry = sectorAccum.get(inc.sector) ?? { count: 0, scoreSum: 0 };
    secEntry.count += 1;
    secEntry.scoreSum += priorityScore;
    sectorAccum.set(inc.sector, secEntry);

    const sevEntry = severityAccum.get(inc.severity) ?? { count: 0, scoreSum: 0 };
    sevEntry.count += 1;
    sevEntry.scoreSum += priorityScore;
    severityAccum.set(inc.severity, sevEntry);
  }

  matched.sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) {
      return b.priorityScore - a.priorityScore;
    }
    return a.id.localeCompare(b.id);
  });

  const sectorBuckets: ChartBucket[] = (Object.keys(SECTOR_LABELS) as IncidentSector[]).map((sector) => {
    const agg = sectorAccum.get(sector);
    return {
      key: sector,
      label: SECTOR_LABELS[sector],
      count: agg?.count ?? 0,
      avgPriorityScore: agg && agg.count > 0 ? round2(agg.scoreSum / agg.count) : 0,
    };
  });

  const severityBuckets: ChartBucket[] = (Object.keys(SEVERITY_LABELS) as IncidentSeverity[]).map(
    (severity) => {
      const agg = severityAccum.get(severity);
      return {
        key: severity,
        label: SEVERITY_LABELS[severity],
        count: agg?.count ?? 0,
        avgPriorityScore: agg && agg.count > 0 ? round2(agg.scoreSum / agg.count) : 0,
      };
    },
  );

  const computeMs = round2(performance.now() - start);

  return {
    results: matched,
    sectorBuckets,
    severityBuckets,
    totalMatched: matched.length,
    computeLocus,
    computeMs,
    datasetCount: incidents.length,
  };
}
