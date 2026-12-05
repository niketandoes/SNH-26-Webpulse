import {
  featureVectorToFloat32Array,
  type PredictionOutput,
  type TelemetryFeatureVector,
} from '@webpulse/shared';
import {
  PREDICTOR_MODEL_META,
  predictDegradation,
} from '../workers/predictorModel.generated.js';
import type {
  PredictorWorkerRequest,
  PredictorWorkerResponse,
} from '../workers/predictor.worker.js';

/**
 * Main-thread bridge to the off-thread <20 KB Predictor Web Worker.
 * Automatically falls back to synchronous pure-TS execution in environments
 * without Web Workers (e.g. Node/Vitest) while using the identical model code.
 */
export class EdgePredictorClient {
  private worker: Worker | null = null;
  private reqId = 0;
  private readonly pending = new Map<number, (out: PredictionOutput) => void>();

  constructor(enableWorker = typeof Worker !== 'undefined') {
    if (enableWorker) {
      try {
        this.worker = new Worker(
          new URL('../workers/predictor.worker.ts', import.meta.url),
          { type: 'module' },
        );
        this.worker.onmessage = (event: MessageEvent<PredictorWorkerResponse>) => {
          const resolver = this.pending.get(event.data.id);
          if (resolver) {
            this.pending.delete(event.data.id);
            resolver(event.data.prediction);
          }
        };
      } catch {
        this.worker = null;
      }
    }
  }

  public get modelMeta() {
    return PREDICTOR_MODEL_META;
  }

  public get isOffMainThread(): boolean {
    return this.worker !== null;
  }

  public predict(input: TelemetryFeatureVector | Float32Array | number[]): Promise<PredictionOutput> {
    const features =
      input instanceof Float32Array || Array.isArray(input)
        ? input
        : featureVectorToFloat32Array(input);

    if (!this.worker) {
      return Promise.resolve(predictDegradation(features));
    }

    const id = ++this.reqId;
    return new Promise<PredictionOutput>((resolve) => {
      this.pending.set(id, resolve);
      const req: PredictorWorkerRequest = { id, features };
      this.worker!.postMessage(req);
    });
  }

  public dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.pending.clear();
  }
}
