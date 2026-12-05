import { PORTS, type ClientTier } from '@webpulse/shared';
import { WebPulseRuntime } from './webpulseRuntime.js';

const TIER_PROXY_PORT: Record<ClientTier, number> = {
  naive: PORTS.CHAOS_PIPE_NAIVE,
  reactive: PORTS.CHAOS_PIPE_REACTIVE,
  predictive: PORTS.CHAOS_PIPE_PREDICTIVE,
};

export function resolveTier(): ClientTier {
  const raw = import.meta.env.VITE_CLIENT_TIER as string | undefined;
  return raw === 'naive' || raw === 'reactive' || raw === 'predictive' ? raw : 'predictive';
}

export function createRuntimeFromEnv(): WebPulseRuntime {
  const tier = resolveTier();
  const proxyBaseUrl =
    (import.meta.env.VITE_PROXY_URL as string | undefined) ??
    `http://localhost:${TIER_PROXY_PORT[tier]}`;
  const gatewayUrl =
    (import.meta.env.VITE_GATEWAY_URL as string | undefined) ?? `http://localhost:${PORTS.GATEWAY}`;
  const controlUrl =
    (import.meta.env.VITE_CHAOS_CONTROL_URL as string | undefined) ??
    `http://localhost:${PORTS.CHAOS_CONTROL}`;

  return new WebPulseRuntime({ tier, proxyBaseUrl, gatewayUrl, controlUrl });
}
