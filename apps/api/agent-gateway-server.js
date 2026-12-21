/**
 * Dedicated Standalone Managed CodexWeb Reverse-Proxy Gateway (`127.0.0.1:HUB_AGENT_LOOPBACK_PORT`).
 *
 * Decouples all managed CodexWeb container HTTP + WebSocket traffic (`agent-<id>.<suffix>`)
 * from `team-agent-hub-api.service`, so routine AgentMesh Web/API/Worker upgrades and restarts
 * cause ZERO disconnection (0 ms) for all managed CodexWeb users.
 *
 * Stateless: all session/launch/lease verification goes directly to PostgreSQL via `packages/domain/agents.js`.
 */
import Fastify from 'fastify';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../../packages/database/index.js';
import * as agents from '../../packages/domain/agents.js';
import { agentLoopbackIngress, mountAgentGateway } from './agent-gateway.js';

const localLAN = process.env.HUB_LAN_HOST || '127.0.0.1';
const proxyKey = process.env.HUB_PROXY_SECRET || '';
const ingressPort = Number(process.env.HUB_AGENT_LOOPBACK_PORT || 0);
const bearerName = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;
const hashKey = key => createHash('sha256').update(key).digest();
const expectedProxy = proxyKey ? hashKey(proxyKey) : null;

function routeHost(request) { return String(request.headers.host || '').toLowerCase(); }
function peer(request) { return request.socket.remoteAddress || ''; }
function loopback(request) { return bearerName.test(peer(request)); }
function sameServer(request) { return loopback(request) || peer(request).replace(/^::ffff:/, '') === localLAN; }
function secure(request) {
  if (request.socket.encrypted) return true;
  const supplied = request.headers['x-hub-proxy-key'];
  return Boolean(
    expectedProxy
    && typeof supplied === 'string'
    && request.headers['x-forwarded-proto'] === 'https'
    && timingSafeEqual(expectedProxy, hashKey(supplied)),
  );
}

export function buildAgentGatewayApp() {
  const app = Fastify({
    logger: false,
    bodyLimit: 256 * 1024,
    requestTimeout: 100000,
    connectionTimeout: 110000,
    genReqId: () => randomUUID(),
    maxParamLength: 100,
  });
  mountAgentGateway(app, { routeHost, sameServer, secure, loopback });
  app.all('/*', async (_request, reply) => reply.code(404).type('text/plain; charset=utf-8').send('未找到此入口。'));
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  if (!agents.managedEnabled) throw new Error('Managed agents are disabled (HUB_AGENT_DIR / HUB_AGENT_PUBLIC_SUFFIX / HUB_AGENT_SECRET required)');
  if (!Number.isInteger(ingressPort) || ingressPort < 1 || ingressPort > 65535 || !proxyKey) {
    throw new Error('HUB_AGENT_LOOPBACK_PORT and HUB_PROXY_SECRET are required');
  }
  const app = buildAgentGatewayApp();
  await app.ready();
  const startIngress = agentLoopbackIngress(app, ingressPort, proxyKey);
  try {
    await startIngress();
  } catch (error) {
    await app.close();
    await db.end();
    throw error;
  }
  console.log(`Team Agent Hub dedicated managed agent gateway listening on 127.0.0.1:${ingressPort}`);
  let closing = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, async () => {
      if (closing) return;
      closing = true;
      try { await app.close(); } catch {}
      try { await db.end(); } catch {}
      process.exit(0);
    });
  }
}
