import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RUNS_DIR = path.resolve(__dirname, '../../../../artifacts/runs');

export interface JsonlRecord {
  kind: 'telemetry' | 'benchmark' | 'fsm_transition' | 'chaos_frame';
  recordedAt: number;
  payload: unknown;
}

function sanitizeRunId(runId: string): string {
  return runId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function getRunJsonlPath(runId: string, runsDir: string = DEFAULT_RUNS_DIR): string {
  return path.join(runsDir, `${sanitizeRunId(runId)}.jsonl`);
}

export function appendJsonlRecords(
  runId: string,
  records: readonly JsonlRecord[],
  runsDir: string = DEFAULT_RUNS_DIR,
): string {
  fs.mkdirSync(runsDir, { recursive: true });
  const filePath = getRunJsonlPath(runId, runsDir);
  if (records.length === 0) {
    return filePath;
  }
  const chunk = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.appendFileSync(filePath, chunk, 'utf8');
  return filePath;
}

export function readJsonlRecords(
  runId: string,
  runsDir: string = DEFAULT_RUNS_DIR,
): JsonlRecord[] {
  const filePath = getRunJsonlPath(runId, runsDir);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const content = fs.readFileSync(filePath, 'utf8');
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as JsonlRecord);
}
