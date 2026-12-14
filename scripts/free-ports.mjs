// Prints N free TCP ports on localhost, distinct, separated by spaces (scripts/verify.sh: the e2e
// suite's four servers). A port is free on both of localhost's addresses, 127.0.0.1 and ::1: the
// servers (vite, wrangler) may bind either, and a port another process holds on ::1 alone would
// otherwise be handed out. Each is held open until all are found, so the system hands out N different
// ones; another process may still take one before the servers bind it, which fails the step
// (--strictPort) rather than test another server.
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';

const listen = (port, host) =>
  new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail).listen(port, host, () => done(server));
  });
const close = (server) => new Promise((done) => server.close(done));

// a machine without IPv6 on its loopback: 127.0.0.1 is localhost's only address
const NO_IPV6 = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

/**
 * `count` distinct ports, each free on 127.0.0.1 and on ::1. `candidates` are tried first (0: one the
 * system picks), for the tests; a port taken on ::1 is kept held while the search goes on, so the
 * system does not hand it out again.
 */
export const freePorts = async (count, candidates = []) => {
  if (!Number.isInteger(count) || count < 1 || count > 16) throw new Error(`free-ports: expected a count from 1 to 16, not ${count}`);
  const held = [];
  const found = [];
  try {
    for (let tries = 0; found.length < count; tries++) {
      if (tries >= 64) throw new Error('free-ports: no port free on both 127.0.0.1 and ::1 after 64 tries');
      const v4 = await listen(candidates[tries] ?? 0, '127.0.0.1').catch((e) => (e.code === 'EADDRINUSE' ? null : Promise.reject(e)));
      if (!v4) continue;
      held.push(v4);
      const port = v4.address().port;
      const v6 = await listen(port, '::1').catch((e) => (NO_IPV6.has(e.code) ? 'none' : e.code === 'EADDRINUSE' ? null : Promise.reject(e)));
      if (!v6) continue; // taken on ::1: held on 127.0.0.1 until the end, so not offered again
      if (v6 !== 'none') held.push(v6);
      found.push(port);
    }
    return found;
  } finally {
    await Promise.all(held.map(close));
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log((await freePorts(Number(process.argv[2] ?? '1'))).join(' '));
}
