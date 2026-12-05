/// <reference lib="webworker" />

import {
  PREDICTOR_MODEL_META,
  predictDegradation,
} from './predictorModel.generated.js';

export interface PredictorWorkerRequest {
  id: number;
  features: Float32Array | number[];
}

export interface PredictorWorkerResponse {
  id: number;
  prediction: ReturnType<typeof predictDegradation>;
  modelMeta: typeof PREDICTOR_MODEL_META;
}

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

workerScope.onmessage = (event: MessageEvent<PredictorWorkerRequest>) => {
  const { id, features } = event.data;
  const prediction = predictDegradation(features);
  const response: PredictorWorkerResponse = {
    id,
    prediction,
    modelMeta: PREDICTOR_MODEL_META,
  };
  workerScope.postMessage(response);
};
