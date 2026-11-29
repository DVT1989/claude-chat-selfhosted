// Relays the host docker socket (mounted at $1) to a second socket ($2, default /var/run/docker.sock) that only
// root and gid 0 can use. The admin chat runs as uid 1001 gid 0 and loses all supplementary groups when it is
// spawned, so a host socket like root:docker 660 (Ubuntu, Debian, Fedora) would be out of reach for it.
// Plain byte pipe (half-close kept), so attach/exec/hijacked streams work.
const net = require('net');
const fs = require('fs');
const up = process.argv[2];
const listen = process.argv[3] || '/var/run/docker.sock';
if (!up) { console.error('usage: docker-sock-relay.js UPSTREAM [LISTEN]'); process.exit(2); }
try { fs.unlinkSync(listen); } catch {}
const srv = net.createServer({ allowHalfOpen: true }, (c) => {
  const u = net.connect({ path: up, allowHalfOpen: true });
  const end = () => { c.destroy(); u.destroy(); };
  c.on('error', end); u.on('error', end);
  c.pipe(u); u.pipe(c);
});
srv.on('error', (e) => { console.error('docker-sock-relay:', e.message); process.exit(1); });
srv.listen(listen, () => { fs.chownSync(listen, 0, 0); fs.chmodSync(listen, 0o660); });
