/// <reference lib="webworker" />

import {
  runTriageCompute,
  type ComputeQuery,
  type ComputeResult,
  type Incident,
  type IncidentCompact,
} from '@webpulse/shared';

export type ComputeWorkerRequest =
  | { type: 'sync_dataset'; incidents: Array<Incident | IncidentCompact> }
  | { type: 'run_compute'; id: number; query: ComputeQuery };

export interface ComputeWorkerResponse {
  type: 'compute_result';
  id: number;
  result: ComputeResult;
}

const workerScope = self as unknown as DedicatedWorkerGlobalScope;
let localDataset: Array<Incident | IncidentCompact> = [];

workerScope.onmessage = (event: MessageEvent<ComputeWorkerRequest>) => {
  const msg = event.data;
  if (msg.type === 'sync_dataset') {
    localDataset = msg.incidents;
    return;
  }
  if (msg.type === 'run_compute') {
    const result = runTriageCompute(localDataset, msg.query, 'local-edge');
    const response: ComputeWorkerResponse = {
      type: 'compute_result',
      id: msg.id,
      result,
    };
    workerScope.postMessage(response);
  }
};
