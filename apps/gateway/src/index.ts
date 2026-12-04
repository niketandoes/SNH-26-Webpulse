import Fastify from 'fastify';
import cors from '@fastify/cors';
import { PORTS } from '@webpulse/shared';

const app = Fastify({ logger: true });

await app.register(cors, {
  origin: [
    `http://localhost:${PORTS.CONSOLE}`,
    `http://localhost:${PORTS.CLIENT_NAIVE}`,
    `http://localhost:${PORTS.CLIENT_REACTIVE}`,
    `http://localhost:${PORTS.CLIENT_PREDICTIVE}`,
  ],
});

app.get('/health', async () => ({
  status: 'ok',
  service: 'webpulse-gateway',
  port: PORTS.GATEWAY,
  sqliteDriver: 'node:sqlite',
}));

const start = async () => {
  try {
    await app.listen({ port: PORTS.GATEWAY, host: '127.0.0.1' });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

void start();
