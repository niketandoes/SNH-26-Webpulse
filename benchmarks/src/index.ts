import { runFullBenchmarkSuite } from './runSuite.js';

const realtime = process.argv.includes('--realtime');
const timeScale = realtime ? 1 : 5;

void runFullBenchmarkSuite({ timeScale })
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[benchmarks] failed:', err);
    process.exit(1);
  });
