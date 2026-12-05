import { ChaosCluster } from './chaosCluster.js';

const cluster = new ChaosCluster();

const start = async () => {
  const ports = await cluster.start();
  console.log(
    `[chaos-proxy] control plane on http://127.0.0.1:${ports.controlPort} | ` +
      `pipes: naive=:${ports.pipePorts.naive}, reactive=:${ports.pipePorts.reactive}, predictive=:${ports.pipePorts.predictive}`,
  );
};

process.on('SIGINT', () => {
  void cluster.stop().then(() => process.exit(0));
});

process.on('SIGTERM', () => {
  void cluster.stop().then(() => process.exit(0));
});

void start();
