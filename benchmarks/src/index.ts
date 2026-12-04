import { PORTS, TRACE_SCENARIO_IDS } from '@webpulse/shared';

console.log('[benchmarks] scaffold ready', {
  chaosControlPort: PORTS.CHAOS_CONTROL,
  scenarios: TRACE_SCENARIO_IDS,
});
