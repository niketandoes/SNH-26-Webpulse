import http from 'node:http';
import { PORTS } from '@webpulse/shared';

const controlServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'webpulse-chaos-proxy',
        controlPort: PORTS.CHAOS_CONTROL,
        pipePorts: {
          naive: PORTS.CHAOS_PIPE_NAIVE,
          reactive: PORTS.CHAOS_PIPE_REACTIVE,
          predictive: PORTS.CHAOS_PIPE_PREDICTIVE,
        },
      }),
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not implemented yet (WP 1D)' }));
});

controlServer.listen(PORTS.CHAOS_CONTROL, '127.0.0.1', () => {
  console.log(`[chaos-proxy] control plane listening on http://127.0.0.1:${PORTS.CHAOS_CONTROL}`);
});
