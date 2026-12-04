import { fileURLToPath } from 'node:url';
import { DEFAULT_DB_PATH, GatewayDatabase } from './database.js';
import { buildSeedDataset } from './seedData.js';
import {
  DEFAULT_ASSETS_DIR,
  assetsAlreadyGenerated,
  generateTieredAssets,
} from '../assets/generateAssets.js';

export interface ResetResult {
  dbPath: string;
  incidentsSeeded: number;
  stepsSeeded: number;
  assetsGeneratedNow: boolean;
  elapsedMs: number;
}

export function resetGatewayDatabase(options?: {
  dbPath?: string;
  assetsDir?: string;
  forceAssets?: boolean;
  skipAssets?: boolean;
}): ResetResult {
  const start = performance.now();
  const dbPath = options?.dbPath ?? DEFAULT_DB_PATH;
  const assetsDir = options?.assetsDir ?? DEFAULT_ASSETS_DIR;
  const forceAssets = options?.forceAssets ?? false;
  const skipAssets = options?.skipAssets ?? false;

  let assetsGeneratedNow = false;
  if (!skipAssets && (forceAssets || !assetsAlreadyGenerated(assetsDir))) {
    generateTieredAssets(assetsDir, forceAssets);
    assetsGeneratedNow = true;
  }

  const db = new GatewayDatabase(dbPath);
  try {
    db.clearAllTables();
    const { incidents, steps } = buildSeedDataset();
    db.insertSeedData(incidents, steps);
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
    return {
      dbPath,
      incidentsSeeded: incidents.length,
      stepsSeeded: steps.length,
      assetsGeneratedNow,
      elapsedMs,
    };
  } finally {
    db.close();
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();

if (isDirectEntry) {
  const forceAssets = process.argv.includes('--force-assets');
  const onlyAssets = process.argv.includes('--only-assets');

  if (onlyAssets) {
    const start = performance.now();
    const reports = generateTieredAssets(DEFAULT_ASSETS_DIR, true);
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
    const minRatio = Math.min(...reports.map((r) => r.highToThumbRatio));
    const sample = reports[0];
    console.log(
      `[assets:generate] generated ${reports.length} asset families (4 tiers each) in ${elapsedMs}ms`,
    );
    if (sample) {
      console.log(
        `[assets:generate] sample ${sample.assetId}: high=${Math.round(sample.sizes.high / 1024)}KB, ` +
          `medium=${Math.round(sample.sizes.medium / 1024)}KB, ` +
          `thumbnail=${Math.round(sample.sizes.thumbnail / 1024)}KB, ` +
          `text-only=${sample.sizes['text-only']}B (min high/thumb ratio=${minRatio}x)`,
      );
    }
  } else {
    const res = resetGatewayDatabase({ forceAssets });
    console.log(
      `[db:reset] seeded ${res.incidentsSeeded} incidents and ${res.stepsSeeded} steps in ${res.elapsedMs}ms ` +
        `(assetsGeneratedNow=${res.assetsGeneratedNow}) -> ${res.dbPath}`,
    );
  }
}
