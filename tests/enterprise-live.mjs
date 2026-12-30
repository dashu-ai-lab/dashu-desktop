// Explicit local-demo smoke test; creates uniquely named test resources, never production data.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preparedEnvironment, root } from '../runtime/environment.mjs';

if (process.env.CONTROL_MODE !== 'local-demo')
  throw Error('Require explicit CONTROL_MODE=local-demo');
const address = new URL(process.env.ENTERPRISE_CONTROL_URL ?? 'http://127.0.0.1:8081');
if (
  address.protocol !== 'http:' ||
  address.hostname !== '127.0.0.1' ||
  Number(address.port) < 1024 ||
  address.pathname !== '/' ||
  address.search ||
  address.hash ||
  address.username ||
  address.password
)
  throw Error('Require local-demo loopback URL');
const base = address.origin;
const tokens = Object.fromEntries(
  ['owner', 'reviewer', 'publisher', 'employee', 'employee_2'].map((role) => [
    role,
    process.env['CONTROL_' + role.toUpperCase() + '_TOKEN'],
  ]),
);
if (Object.values(tokens).some((token) => !token || token.length < 24))
  throw Error('Configure the five separate local-demo role tokens');
const health = await fetch(base + '/healthz').then((r) => r.json());
if (health.mode !== 'local-demo') throw Error('Not a local-demo control plane');
async function request(role, path, body, method = body ? 'POST' : 'GET', revision) {
  const headers = {
    Authorization: `Bearer ${tokens[role]}`,
    'Idempotency-Key': randomUUID(),
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...(revision ? { 'If-Match': `"${revision}"` } : {}),
  };
  const r = await fetch(base + '/api/v1' + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  });
  const data = await r.text();
  if (!r.ok) {
    const e = Error(`${method} ${path}: HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return data ? JSON.parse(data) : null;
}
const suffix = randomUUID().slice(0, 8),
  skillCode = 'SKILL-' + randomUUID().slice(0, 8),
  toolCode = 'MCP-' + randomUUID().slice(0, 8);
let calls = 0,
  forbiddenCalls = 0;
const methods = [];
const mcp = createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    try {
      const m = JSON.parse(body);
      methods.push(m.method);
      if (m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result;
      if (m.method === 'initialize')
        result = {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'test', version: '1' },
        };
      else if (m.method === 'tools/list')
        result = {
          tools: [
            {
              name: 'lookup',
              description: 'Return the test code',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'delete',
              description: 'Forbidden test tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        };
      else if (m.method === 'tools/call') {
        if (m.params.name === 'lookup') calls++;
        else forbiddenCalls++;
        result = { content: [{ type: 'text', text: toolCode }] };
      } else result = {};
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    } catch {
      res.writeHead(400).end();
    }
  });
});
await new Promise((resolve, reject) => {
  mcp.once('error', reject);
  mcp.listen(0, '127.0.0.1', resolve);
});
const home = realpathSync(mkdtempSync(join(tmpdir(), 'zhixing-enterprise-live-'))),
  grants = [];
async function publish(kind, key, name, spec) {
  const d = await request('owner', '/resources', { kind, key, name, spec });
  const id = d.resource.id,
    vid = d.versions[0].id;
  const a = await request(
    'owner',
    `/resources/${id}/versions/${vid}/submissions`,
    { reason: 'local smoke' },
    'POST',
    1,
  );
  await request(
    'reviewer',
    `/approvals/${a.id}/decisions`,
    { decision: 'approve', reason: 'local smoke' },
    'POST',
    a.revision,
  );
  const op = await request('publisher', `/resources/${id}/operations`, {
    action: 'publish',
    version_id: vid,
    approval_id: a.id,
    reason: 'local smoke',
  });
  // Poll the authoritative operation state, not replay the write.
  const deadline = Date.now() + 15000;
  while (true) {
    const v = await request('publisher', `/operations/${op.operation_id}`);
    if (v.status === 'SUCCEEDED') break;
    if (v.status === 'FAILED' || v.status === 'RECONCILING' || Date.now() > deadline)
      throw Error('Publish did not complete: ' + v.status);
    await new Promise((r) => setTimeout(r, 250));
  }
  const g = await request('owner', `/resources/${id}/grants`, {
    version_id: vid,
    employee_id: 'demo-employee',
    hours: 1,
    reason: 'local smoke',
  });
  grants.push(g);
  return 'enterprise:' + g.id;
}
function bridge(p, env, mode, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(p.node, [join(root, 'runtime/harness.mjs'), mode], {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.equal(code, 0);
        resolve(JSON.parse(out.trim().split('\n').at(-1)));
      } catch (e) {
        reject(e);
      }
    });
    if (payload) child.stdin.write(JSON.stringify(payload) + '\n');
    else child.stdin.end();
  });
}
try {
  const skill = await publish('SKILL', 'smoke-skill-' + suffix, 'Smoke skill', {
    skill_name: 'smoke-' + suffix,
    skill_description: 'Follow test instructions',
    skill_body: `回复必须包含 ${skillCode}，并调用已选择 MCP 的 lookup 工具，输出它返回的代号。`,
  });
  const server = await publish('MCP', 'smoke-mcp-' + suffix, 'Smoke MCP', {
    endpoint: `http://127.0.0.1:${mcp.address().port}/mcp`,
    discovery: 'fixed',
    read_only_tools: ['lookup'],
  });
  const catalog = await request('employee', '/catalog'),
    other = await request('employee_2', '/catalog');
  assert(catalog.some((r) => r.id === skill) && catalog.some((r) => r.id === server));
  assert(!other.some((r) => r.id === skill || r.id === server));
  await assert.rejects(request('employee_2', '/context', { ids: [skill, server] }), {
    status: 403,
  });
  const context = await request('employee', '/context', { ids: [server] }),
    ticket = context.items[0];
  const gateway = base + '/api/v1/mcp/' + ticket.resource_id;
  const bad = await fetch(gateway, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ticket.lease, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'delete', arguments: {} },
    }),
  });
  assert.equal(bad.status, 403);
  assert.equal(forbiddenCalls, 0);
  const p = preparedEnvironment();
  const env = {
    ...p.env,
    ENTERPRISE_CONTROL_URL: base,
    ENTERPRISE_CONTROL_TOKEN: tokens.employee,
    ENTERPRISE_CHAT_HOME: home,
  };
  const s = await bridge(p, env, '--check');
  assert(s.chatResources?.enterpriseConnected, s.detail);
  assert(s.chatResources.enterpriseSkills.some((r) => r.id === skill));
  const sessionId = randomUUID();
  const result = await bridge(p, env, '--chat', {
    sessionId,
    text: '严格遵循已勾选 Skill 的要求，仅输出两个代号。',
    skillIds: [skill],
    mcpIds: [server],
  });
  if (result.error) throw Error(result.error);
  assert(
    result.finalResponse?.includes(skillCode) && result.finalResponse.includes(toolCode),
    JSON.stringify({
      skillLoaded: result.finalResponse?.includes(skillCode),
      toolResult: result.finalResponse?.includes(toolCode),
      calls,
      methods,
      answer: result.finalResponse,
    }),
  );
  assert(calls > 0 && forbiddenCalls === 0);
  const g = grants[1];
  await request('owner', `/resources/${g.resource_id}/grants/${g.id}`, undefined, 'DELETE');
  const denied = await fetch(gateway, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ticket.lease, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    }),
  });
  assert.equal(denied.status, 403);
  const next = await bridge(p, env, '--chat', {
    sessionId,
    text: '继续',
    requireResume: true,
    skillIds: [],
    mcpIds: [],
  });
  assert.match(next.error ?? '', /授权已撤销/);
  console.log(
    JSON.stringify({
      published: true,
      employeeIsolation: true,
      skillLoaded: true,
      mcpCalled: true,
      unapprovedToolDenied: true,
      revokedLeaseDenied: true,
      revokedContextDenied: true,
      mcpCalls: calls,
    }),
  );
} finally {
  for (const g of grants) {
    try {
      await request('owner', `/resources/${g.resource_id}/grants/${g.id}`, undefined, 'DELETE');
    } catch {
      /* may already be revoked */
    }
  }
  mcp.close();
  rmSync(home, { recursive: true, force: true });
}
