import { PORTS } from '@webpulse/shared';
import { buildGatewayApp } from './app.js';

const start = async () => {
  const { app } = await buildGatewayApp({ logger: true });
  try {
    await app.listen({ port: PORTS.GATEWAY, host: '127.0.0.1' });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

void start();
