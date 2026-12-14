/**
 * Starts a stub HTTP server on a dev port (3200-3799) for the tests that run scripts/verify-deploy.sh, which refuses any
 * other address. Never a colour or nginx port. 3659 is skipped: fetch and Next.js refuse it as a "bad port".
 */
import type { Server } from 'node:http';

const LOW = 3200;
const HIGH = 3799;
const BAD_PORTS = new Set([3659]);

export async function listenOnDevPort(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const port = LOW + Math.floor(Math.random() * (HIGH - LOW + 1));
    if (BAD_PORTS.has(port)) continue;
    const listening = await new Promise<boolean>((resolve) => {
      const onError = (): void => resolve(false);
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => { server.off('error', onError); resolve(true); });
    });
    if (listening) return port;
  }
  throw new Error('no free dev port (3200-3799) for the stub server');
}
