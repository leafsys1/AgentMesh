import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';

function startMockSmtp() {
  const messages = [];
  const server = createNetServer(socket => {
    let dataMode = false;
    let current = { from: '', to: [], data: '' };
    let buf = '';
    socket.write('220 mock.smtp.local ESMTP\r\n');
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      while (true) {
        if (dataMode) {
          const endIdx = buf.indexOf('\r\n.\r\n');
          if (endIdx === -1) break;
          current.data = buf.slice(0, endIdx);
          buf = buf.slice(endIdx + 5);
          dataMode = false;
          messages.push({ ...current });
          current = { from: '', to: [], data: '' };
          socket.write('250 OK queued\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-mock.smtp.local\r\n250 OK\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          current.from = line.slice(10).trim();
          socket.write('250 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          current.to.push(line.slice(8).trim());
          socket.write('250 OK\r\n');
        } else if (upper === 'DATA') {
          dataMode = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else if (upper === 'RSET' || upper === 'NOOP') {
          socket.write('250 OK\r\n');
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        messages,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

function startMockCodexWeb(expectedKey, expectedPassword) {
  let authedSessions = new Map();
  let nextSeq = 1;
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = (req.url || '/').split('?', 1)[0];
      const cookieMap = Object.fromEntries(
        String(req.headers.cookie || '').split(';').map(s => s.trim()).filter(Boolean).map(s => {
          const idx = s.indexOf('=');
          return idx === -1 ? [s, ''] : [s.slice(0, idx), s.slice(idx + 1)];
        }),
      );
      const sid = cookieMap.cc_session || '';
      const sess = authedSessions.get(sid);
      if (req.method === 'POST' && url === '/api/auth/key') {
        const body = JSON.parse(raw || '{}');
        if (body.key !== expectedKey) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_key' }));
        }
        const id = 'cw_' + (nextSeq++);
        authedSessions.set(id, { admin: false });
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': `cc_session=${id}; Path=/; HttpOnly; SameSite=Strict`,
        });
        return res.end(JSON.stringify({ authenticated: true, admin: false }));
      }
      if (req.method === 'POST' && url === '/api/auth/admin') {
        const body = JSON.parse(raw || '{}');
        if (!sess || body.password !== expectedPassword) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_admin' }));
        }
        sess.admin = true;
        const setCookies = ['cc_admin=1; Path=/; HttpOnly; SameSite=Strict'];
        if (body.trustBrowser) {
          setCookies.push(`__Host-cctrust=trust_${sid}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=34560000`);
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': setCookies,
        });
        return res.end(JSON.stringify({ authenticated: true, admin: true }));
      }
      if (req.method === 'POST' && url === '/api/auth/trusted-browser') {
        const body = JSON.parse(raw || '{}');
        if (!sess?.admin || !body.admin) {
          res.writeHead(403, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'admin_required' }));
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': [`__Host-cctrust=upgraded_${sid}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=34560000`],
        });
        return res.end(JSON.stringify({ authenticated: true, admin: true, trustedBrowser: true }));
      }
      if (req.method === 'POST' && url === '/api/auth/logout') {
        if (sid) authedSessions.delete(sid);
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'cc_session=; Path=/; Max-Age=0',
        });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.method === 'GET' && url === '/api/admin/overview') {
        if (!sess?.admin) {
          res.writeHead(403, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'admin_required' }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, admin: true }));
      }
      if (req.method === 'GET' && url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><html><body>CodexWeb Mock</body></html>');
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

function decodeSmtpBody(raw) {
  const split = raw.indexOf('\r\n\r\n');
  if (split === -1) return raw;
  const headers = raw.slice(0, split);
  const body = raw.slice(split + 4);
  if (/content-transfer-encoding:\s*base64/i.test(headers)) {
    return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  if (/content-transfer-encoding:\s*quoted-printable/i.test(headers)) {
    const joined = body.replace(/=\r?\n/g, '');
    const bytes = [];
    for (let i = 0; i < joined.length; i++) {
      if (joined[i] === '=' && /^[0-9a-fA-F]{2}$/.test(joined.slice(i + 1, i + 3))) {
        bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(joined.charCodeAt(i));
      }
    }
    return Buffer.from(bytes).toString('utf8');
  }
  return body;
}

function gwReq(port, host, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers: { host, ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('admin-only standalone mode & single-key direct login with auto-admin unlock and email', {
  skip: !process.env.DATABASE_URL,
  timeout: 30000,
}, async t => {
  const smtp = await startMockSmtp();
  t.after(() => smtp.close());

  const upstreamKey = 'cck_0123456789abcdef.' + 'A'.repeat(43);
  const upstreamPass = 'MockAdminPass!123';
  const mockCw = await startMockCodexWeb(upstreamKey, upstreamPass);
  t.after(() => mockCw.close());

  const gwPort = 19876;
  process.env.HUB_AGENT_DIR = '/tmp/am-direct-login-test';
  process.env.HUB_AGENT_PUBLIC_SUFFIX = `localhost:${gwPort}`;
  process.env.HUB_AGENT_LOOPBACK_HTTP = '1';
  process.env.HUB_AGENT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.HUB_ADMIN_SMTP_URL = `smtp://127.0.0.1:${smtp.port}`;
  process.env.HUB_ADMIN_SMTP_FROM = 'agentmesh@test.local';

  const { db, one, transaction } = await import('../packages/database/index.js');
  const agents = await import('../packages/domain/agents.js');
  const { mountAgentGateway } = await import('../apps/api/agent-gateway.js');

  const app = Fastify({ logger: false });
  mountAgentGateway(app, {
    routeHost: req => String(req.headers.host || '').toLowerCase(),
    sameServer: () => true,
    secure: () => true,
    loopback: () => true,
  });
  await app.listen({ host: '127.0.0.1', port: gwPort });
  t.after(async () => { await app.close(); });

  const adminActor = { id: 'admin', role: 'owner', name: '部门管理员' };
  const memberActor = { id: 'lead', role: 'member', name: '普通成员' };
  const otherAdminActor = { id: 'reviewer', role: 'admin', name: '其他管理员' };

  // 1. Only built-in `admin` (role=owner) gets standalone_admin_enabled
  assert.equal((await agents.agents(adminActor)).standalone_admin_enabled, true);
  assert.equal((await agents.agents(adminActor)).direct_mail_enabled, true);
  assert.equal((await agents.agents(memberActor)).standalone_admin_enabled, false);
  assert.equal((await agents.agents(otherAdminActor)).standalone_admin_enabled, false);

  // 2. Non-admin cannot create standalone managed agent
  await assert.rejects(
    transaction(cx => agents.addAgent(cx, memberActor, { kind: 'managed', name: 'Forbidden', standalone: true })),
    { code: 'FORBIDDEN' },
  );
  await assert.rejects(
    transaction(cx => agents.addAgent(cx, otherAdminActor, { kind: 'managed', name: 'Forbidden2', standalone: true })),
    { code: 'FORBIDDEN' },
  );

  // 3. Built-in admin creates standalone managed agent -> zero MCP tokens, standalone=true
  const created = await transaction(cx => agents.addAgent(cx, adminActor, { kind: 'managed', name: '外部门测试实例', standalone: true }));
  const agentId = created.data.agent_id;
  t.after(async () => {
    await db.query('DELETE FROM agents WHERE id=$1', [agentId]);
    await db.query('DELETE FROM jobs WHERE dedupe=$1', ['agent_provision:' + agentId]);
    await db.end();
  });

  // Simulate provisioned ready state pointing to mock CodexWeb upstream
  await db.query(
    `UPDATE agents SET state='ready', upstream_port=$2, login_secret=$3 WHERE id=$1`,
    [agentId, mockCw.port, agents.seal(agentId, 'login', { key: upstreamKey, password: upstreamPass })],
  );
  const createdRow = await one('SELECT standalone, task_token_id, task_secret FROM agents WHERE id=$1', [agentId]);
  assert.equal(createdRow.standalone, true);
  assert.equal(createdRow.task_token_id, null);
  assert.equal(createdRow.task_secret, null);

  // 4. Non-admin cannot edit managed agent or view direct key
  await assert.rejects(
    transaction(cx => agents.updateManaged(cx, otherAdminActor, {
      id: agentId, name: 'Hack', direct_login_enabled: true, direct_owner_email: 'x@example.com', send_email: false,
    })),
    { code: 'FORBIDDEN' },
  );
  await assert.rejects(agents.directKeyInfo(otherAdminActor, agentId), { code: 'FORBIDDEN' });

  const origin = agents.agentOrigin(agentId);
  const host = new URL(origin).host;

  // 5. Before enabling direct login: root returns 401 (AgentMesh message), direct-login returns 403
  assert.equal((await gwReq(gwPort, host, '/', { headers: { accept: 'text/html' } })).status, 401);
  assert.equal((await gwReq(gwPort, host, '/.agentmesh/direct-login')).status, 403);

  // 6. Admin enables direct login + owner email + send_email -> SMTP delivers URL + key
  const updated = await transaction(cx => agents.updateManaged(cx, adminActor, {
    id: agentId,
    name: '市场部-CodexWeb-01',
    direct_login_enabled: true,
    direct_owner_email: 'owner@other-dept.example',
    send_email: true,
  }));
  assert.equal(updated.data.direct_login_enabled, true);
  assert.equal(updated.data.email_sent, true);
  assert.equal(updated.data.direct_url, origin);
  assert.match(updated.data.direct_key, /^amdk_[\w-]{32}$/);
  const key1 = updated.data.direct_key;

  assert.equal(smtp.messages.length, 1);
  assert.ok(smtp.messages[0].to.some(r => r.includes('owner@other-dept.example')));
  const mailBody1 = decodeSmtpBody(smtp.messages[0].data);
  assert.ok(mailBody1.includes(origin), mailBody1);
  assert.ok(mailBody1.includes(key1), mailBody1);

  // directKeyInfo returns same key
  const keyInfo = await agents.directKeyInfo(adminActor, agentId);
  assert.equal(keyInfo.direct_key, key1);

  // 7. Gateway: unauthenticated HTML navigation redirects to direct-login page
  const rootRedir = await gwReq(gwPort, host, '/', { headers: { accept: 'text/html' } });
  assert.equal(rootRedir.status, 302);
  assert.equal(rootRedir.headers.location, '/.agentmesh/direct-login');

  const loginPage = await gwReq(gwPort, host, '/.agentmesh/direct-login');
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.text, /市场部-CodexWeb-01/);

  // 8. Wrong key rejected with 401
  const badLogin = await gwReq(gwPort, host, '/.agentmesh/direct-login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'amdk_wrong_key' }),
  });
  assert.equal(badLogin.status, 401);

  // 9. Correct single key logs in AND auto-unlocks admin on CodexWeb!
  const goodLogin = await gwReq(gwPort, host, '/.agentmesh/direct-login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ key: key1 }),
  });
  assert.equal(goodLogin.status, 204, goodLogin.text);
  const rawSetCookies = goodLogin.headers['set-cookie'] || [];
  assert.ok(rawSetCookies.some(c => c.includes('Max-Age=31536000')), rawSetCookies.join('\n'));
  const cookies = rawSetCookies.map(c => c.split(';', 1)[0]).join('; ');
  assert.match(cookies, /agentmesh-instance-local=/);
  assert.match(cookies, /cc_session=/);
  assert.match(cookies, /cc_admin=1/);

  // 9b. Verify DB lease is persisted for ~365 days (>360 days)
  const leaseRow = await one('SELECT expires_at FROM agent_direct_leases WHERE agent_id=$1 ORDER BY created_at DESC LIMIT 1', [agentId]);
  assert.ok(new Date(leaseRow.expires_at).getTime() - Date.now() > 360 * 86400 * 1000);

  // 9c. Simulate legacy 12h lease getting auto-renewed to 365 days on next GET request
  await db.query("UPDATE agent_direct_leases SET expires_at=now()+interval '6 hours' WHERE agent_id=$1", [agentId]);
  const renewResp = await gwReq(gwPort, host, '/api/admin/overview', { headers: { cookie: cookies } });
  assert.equal(renewResp.status, 200);
  const renewCookies = renewResp.headers['set-cookie'] || [];
  assert.ok(renewCookies.some(c => c.includes('Max-Age=31536000')), 'Expected 365d lease cookie renewal');
  const renewedRow = await one('SELECT expires_at FROM agent_direct_leases WHERE agent_id=$1 ORDER BY created_at DESC LIMIT 1', [agentId]);
  assert.ok(new Date(renewedRow.expires_at).getTime() - Date.now() > 360 * 86400 * 1000);

  // 10. Can directly access CodexWeb admin endpoint without entering any second password!
  const overview = await gwReq(gwPort, host, '/api/admin/overview', { headers: { cookie: cookies } });
  assert.equal(overview.status, 200, overview.text);
  assert.equal(JSON.parse(overview.text).admin, true);

  // 11. Logout revokes direct lease immediately
  const logout = await gwReq(gwPort, host, '/api/auth/logout', {
    method: 'POST',
    headers: { origin, cookie: cookies },
  });
  assert.equal(logout.status, 200);
  const afterLogout = await gwReq(gwPort, host, '/api/admin/overview', { headers: { cookie: cookies } });
  assert.equal(afterLogout.status, 401);

  // 12. Re-login, then rotate key -> old session kicked out & old key invalid, new key works
  const login2 = await gwReq(gwPort, host, '/.agentmesh/direct-login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ key: key1 }),
  });
  assert.equal(login2.status, 204);
  const cookies2 = (login2.headers['set-cookie'] || []).map(c => c.split(';', 1)[0]).join('; ');
  assert.equal((await gwReq(gwPort, host, '/api/admin/overview', { headers: { cookie: cookies2 } })).status, 200);

  const rotated = await transaction(cx => agents.updateManaged(cx, adminActor, {
    id: agentId,
    name: '市场部-CodexWeb-01',
    direct_login_enabled: true,
    direct_owner_email: 'owner@other-dept.example',
    rotate_key: true,
    send_email: true,
  }));
  const key2 = rotated.data.direct_key;
  assert.notEqual(key2, key1);
  assert.equal(rotated.data.rotated, true);
  assert.equal(smtp.messages.length, 2);
  const mailBody2 = decodeSmtpBody(smtp.messages[1].data);
  assert.ok(mailBody2.includes(key2), mailBody2);

  // Old session immediately kicked out
  assert.equal((await gwReq(gwPort, host, '/api/admin/overview', { headers: { cookie: cookies2 } })).status, 401);
  // Old key rejected
  assert.equal((await gwReq(gwPort, host, '/.agentmesh/direct-login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ key: key1 }),
  })).status, 401);
  // New key succeeds
  const login3 = await gwReq(gwPort, host, '/.agentmesh/direct-login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ key: key2 }),
  });
  assert.equal(login3.status, 204);
  const cookies3 = (login3.headers['set-cookie'] || []).map(c => c.split(';', 1)[0]).join('; ');
  assert.equal((await gwReq(gwPort, host, '/api/admin/overview', { headers: { cookie: cookies3 } })).status, 200);

  // 13. Disabling direct login immediately kills active session and blocks login page
  await transaction(cx => agents.updateManaged(cx, adminActor, {
    id: agentId,
    name: '市场部-CodexWeb-01',
    direct_login_enabled: false,
    direct_owner_email: 'owner@other-dept.example',
    send_email: false,
  }));
  assert.equal((await gwReq(gwPort, host, '/api/admin/overview', { headers: { cookie: cookies3 } })).status, 401);
  assert.equal((await gwReq(gwPort, host, '/.agentmesh/direct-login')).status, 403);
  assert.equal((await gwReq(gwPort, host, '/', { headers: { accept: 'text/html' } })).status, 401);

  // 14. HTTPS origin auto-trust: signIn(trustBrowser=true) & grantTrustedBrowser() issue __Host-cctrust
  const { signIn, grantTrustedBrowser } = await import('../packages/domain/agent-runtime.js');
  const httpsOrigin = `https://agent-${agentId}.leafs.dpdns.org:8899`;
  const trustedAuth = await signIn(mockCw.port, httpsOrigin, { key: upstreamKey, password: upstreamPass }, { trustBrowser: true, userAgent: 'TestPhone/1.0' });
  assert.ok(trustedAuth.cookies.some(c => c.startsWith('__Host-cctrust=')), trustedAuth.cookies.join('\n'));
  const plainAuth = await signIn(mockCw.port, httpsOrigin, { key: upstreamKey, password: upstreamPass }, { trustBrowser: false });
  assert.ok(!plainAuth.cookies.some(c => c.startsWith('__Host-cctrust=')));
  const upgraded = await grantTrustedBrowser(mockCw.port, httpsOrigin, plainAuth.session, 'TestPC/1.0');
  assert.equal(upgraded.ok, true);
  assert.ok(upgraded.cookies.some(c => c.startsWith('__Host-cctrust=upgraded_')), upgraded.cookies.join('\n'));
});
