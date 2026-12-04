import type {
  Incident,
  IncidentSector,
  IncidentSeverity,
  IncidentStatus,
  IncidentStep,
} from '@webpulse/shared';

export const SEED_INCIDENT_COUNT = 72;
export const ASSET_FAMILY_COUNT = 12;

export interface AssetFamilyMeta {
  assetId: string;
  sector: IncidentSector;
  caption: string;
  dominantColor: string;
  accentColor: string;
  rgbBase: [number, number, number];
  rgbAccent: [number, number, number];
}

export const ASSET_FAMILIES: readonly AssetFamilyMeta[] = [
  {
    assetId: 'asset-001',
    sector: 'power_grid',
    caption: 'Substation 132kV Transformer Bay Thermal Scan',
    dominantColor: '#1e293b',
    accentColor: '#f97316',
    rgbBase: [24, 34, 52],
    rgbAccent: [249, 115, 22],
  },
  {
    assetId: 'asset-002',
    sector: 'power_grid',
    caption: 'High-Voltage Overhead Feeder Insulator Array',
    dominantColor: '#1e1b4b',
    accentColor: '#f59e0b',
    rgbBase: [28, 25, 62],
    rgbAccent: [245, 158, 11],
  },
  {
    assetId: 'asset-003',
    sector: 'power_grid',
    caption: 'Distribution Switchgear Busbar Arc Inspection',
    dominantColor: '#172554',
    accentColor: '#ef4444',
    rgbBase: [22, 36, 74],
    rgbAccent: [239, 68, 68],
  },
  {
    assetId: 'asset-004',
    sector: 'telecom_tower',
    caption: 'Macro 5G Sector Antenna Mast Alignment Check',
    dominantColor: '#0f172a',
    accentColor: '#38bdf8',
    rgbBase: [16, 28, 48],
    rgbAccent: [56, 189, 248],
  },
  {
    assetId: 'asset-005',
    sector: 'telecom_tower',
    caption: 'Microwave Backhaul Dish Waveguide Enclosure',
    dominantColor: '#0c4a6e',
    accentColor: '#22d3ee',
    rgbBase: [15, 58, 86],
    rgbAccent: [34, 211, 238],
  },
  {
    assetId: 'asset-006',
    sector: 'telecom_tower',
    caption: 'Base Station Rectifier & Lithium Backup Rack',
    dominantColor: '#1e293b',
    accentColor: '#818cf8',
    rgbBase: [30, 41, 59],
    rgbAccent: [129, 140, 248],
  },
  {
    assetId: 'asset-007',
    sector: 'water_main',
    caption: '600mm Trunk Main Acoustic Leak Correlation View',
    dominantColor: '#042f2e',
    accentColor: '#14b8a6',
    rgbBase: [10, 48, 48],
    rgbAccent: [20, 184, 166],
  },
  {
    assetId: 'asset-008',
    sector: 'water_main',
    caption: 'Booster Pump Station Pressure Relief Manifold',
    dominantColor: '#083344',
    accentColor: '#06b6d4',
    rgbBase: [12, 50, 68],
    rgbAccent: [6, 182, 212],
  },
  {
    assetId: 'asset-009',
    sector: 'water_main',
    caption: 'Reservoir Intake Sluice Gate Valve Chamber',
    dominantColor: '#064e3b',
    accentColor: '#34d399',
    rgbBase: [12, 64, 52],
    rgbAccent: [52, 211, 153],
  },
  {
    assetId: 'asset-010',
    sector: 'bridge_inspection',
    caption: 'Viaduct Pier Expansion Joint Strain Telemetry',
    dominantColor: '#27272a',
    accentColor: '#a3e635',
    rgbBase: [40, 40, 46],
    rgbAccent: [163, 230, 53],
  },
  {
    assetId: 'asset-011',
    sector: 'bridge_inspection',
    caption: 'Cable-Stayed Deck Girder Ultrasonic Weld Scan',
    dominantColor: '#1c1917',
    accentColor: '#fbbf24',
    rgbBase: [34, 30, 28],
    rgbAccent: [251, 191, 36],
  },
  {
    assetId: 'asset-012',
    sector: 'bridge_inspection',
    caption: 'River Crossing Abutment Scour Sonar Profile',
    dominantColor: '#1f2937',
    accentColor: '#60a5fa',
    rgbBase: [31, 41, 55],
    rgbAccent: [96, 165, 250],
  },
] as const;

const SECTOR_TITLES: Record<IncidentSector, readonly string[]> = {
  power_grid: [
    'Transformer Thermal Overload',
    'Feeder Breaker Trip Anomaly',
    'Substation Busbar Harmonic Drift',
    'Ring Main Unit SF6 Pressure Drop',
    'Capacitor Bank Phase Imbalance',
    'Underground Cable Joint Fault',
  ],
  telecom_tower: [
    'Backhaul Microwave SNR Collapse',
    '5G gNodeB Sector Link Flap',
    'Tower Battery Bank Deep Discharge',
    'Fiber Fronthaul Attenuation Spike',
    'Antenna Tilt Actuator Fault',
    'Edge Cabinet Thermal Alarm',
  ],
  water_main: [
    'Trunk Main Pressure Transient',
    'District Metered Area Leak Surge',
    'Booster Pump Cavitation Alert',
    'Valve Chamber Telemetry Loss',
    'Chlorine Dosing Sensor Drift',
    'Reservoir Intake Strainer Blockage',
  ],
  bridge_inspection: [
    'Expansion Joint Displacement Alert',
    'Pier Tiltmeter Micro-Shift',
    'Deck Girder Fatigue Crack Review',
    'Cable Tension Load Cell Variance',
    'Abutment Drainage Culvert Scour',
    'Bearing Pad Elastomer Shear Check',
  ],
};

const ZONES = [
  'North Corridor',
  'East Industrial',
  'Metro Central',
  'Riverfront Sector',
  'West Highlands',
  'South Ring',
] as const;

const ASSIGNEES = [
  'A. Rao',
  'M. Patel',
  'S. Kulkarni',
  'R. Deshmukh',
  'N. Verma',
  'K. Iyer',
  'P. Nair',
  'D. Joshi',
] as const;

const SEVERITIES: readonly IncidentSeverity[] = ['critical', 'high', 'medium', 'low'];
const STATUSES: readonly IncidentStatus[] = ['open', 'triaging', 'dispatched', 'resolved'];

const STEP_TEMPLATES: readonly { title: string; instructions: string }[] = [
  {
    title: 'Step 1: Safety & Site Perimeter Verification',
    instructions:
      'Confirm lockout/tagout status, verify PPE compliance, inspect site perimeter hazards, and record baseline sensor reading before touching hardware.',
  },
  {
    title: 'Step 2: Diagnostic Capture & Damage Assessment',
    instructions:
      'Run field diagnostic probe, capture visual/thermal verification, compare telemetry against nominal thresholds, and classify repair urgency.',
  },
  {
    title: 'Step 3: Dispatch Action & Restoration Sign-off',
    instructions:
      'Apply containment or repair action, validate post-intervention telemetry stability, attach field notes, and sign off handoff to operations.',
  },
];

function seededUnit(seed: number): number {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export function buildSeedDataset(baseTimestampMs = 1_764_800_000_000): {
  incidents: Incident[];
  steps: IncidentStep[];
} {
  const incidents: Incident[] = [];
  const steps: IncidentStep[] = [];
  const sectors: readonly IncidentSector[] = [
    'power_grid',
    'telecom_tower',
    'water_main',
    'bridge_inspection',
  ];

  for (let i = 0; i < SEED_INCIDENT_COUNT; i += 1) {
    const idNum = String(i + 1).padStart(3, '0');
    const incidentId = `inc-${idNum}`;
    const sector = sectors[i % sectors.length]!;
    const titles = SECTOR_TITLES[sector];
    const baseTitle = titles[Math.floor(i / sectors.length) % titles.length]!;
    const zone = ZONES[i % ZONES.length]!;
    const sectorAssets = ASSET_FAMILIES.filter((a) => a.sector === sector);
    const asset = sectorAssets[i % sectorAssets.length]!;

    const r1 = seededUnit(i * 7 + 1);
    const r2 = seededUnit(i * 13 + 3);
    const r3 = seededUnit(i * 19 + 5);

    const severity: IncidentSeverity =
      r1 < 0.22
        ? 'critical'
        : r1 < 0.55
          ? 'high'
          : r1 < 0.82
            ? 'medium'
            : SEVERITIES[3]!;

    const status: IncidentStatus =
      i % 9 === 0 ? 'resolved' : STATUSES[i % 3]!;

    const slaAgeMinutes = Math.round(15 + r2 * 260);
    const impactedPopulation = Math.round(250 + Math.pow(r3, 2) * 48000);
    const updatedAt = baseTimestampMs - (SEED_INCIDENT_COUNT - i) * 60_000;

    const fieldTimestamps: Record<string, number> = {
      title: updatedAt,
      severity: updatedAt,
      status: updatedAt,
      assignee: updatedAt,
      notes: updatedAt,
    };

    const incident: Incident = {
      id: incidentId,
      title: `${zone} - ${baseTitle} #${idNum}`,
      sector,
      severity,
      status,
      assignee: ASSIGNEES[i % ASSIGNEES.length]!,
      notes:
        `Automated field telemetry flagged ${baseTitle.toLowerCase()} in ${zone}. ` +
        `Asset ref ${asset.assetId} (${asset.caption}). Initial SLA age ${slaAgeMinutes}m, ` +
        `estimated ${impactedPopulation.toLocaleString('en-US')} residents/endpoints in service area. ` +
        `Carry portable diagnostic kit and verify local telemetry continuity in degraded cellular zones.`,
      latitude: Number((18.48 + r1 * 0.14).toFixed(5)),
      longitude: Number((73.78 + r2 * 0.16).toFixed(5)),
      slaAgeMinutes,
      impactedPopulation,
      mediaAssetId: asset.assetId,
      version: 1,
      fieldTimestamps,
      updatedAt,
    };

    incidents.push(incident);

    for (let s = 0; s < STEP_TEMPLATES.length; s += 1) {
      const tpl = STEP_TEMPLATES[s]!;
      const completed =
        status === 'resolved' ||
        (status === 'dispatched' && s < 2) ||
        (status === 'triaging' && s === 0);

      steps.push({
        id: `${incidentId}-step-${s + 1}`,
        incidentId,
        stepOrder: s + 1,
        title: tpl.title,
        instructions: `${tpl.instructions} [Site: ${zone} / ${asset.assetId}]`,
        completed,
        updatedAt,
      });
    }
  }

  return { incidents, steps };
}
