import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectProjectFixture,
  controlApi as versionedControlApi,
  officeReceiptStore,
  taskOperationFromUnknown,
  verifyManagedOfficeIdentity,
} from '../src/data/controlApi';
import { verifyLocalOfficeSession } from '../src/pages/tasks';
const controlApi = (token: string) => versionedControlApi(token, 'v1');

afterEach(() => vi.unstubAllGlobals());
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

describe('saved office receipt', () => {
  const actor = {
    ID: 'employee-1',
    Role: 'employee',
    Scope: { Tenant: 'tenant-a', Environment: 'test', Team: 'engineering' },
  };
  function fixture() {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    };
  }
  it('restores one explicitly saved receipt in the original scope without retaining payload or status', () => {
    const storage = fixture();
    const receipt = {
      taskID: 'task-1',
      operationID: 'op-1',
      instruction: 'not stored',
      status: 'QUEUED',
    };
    officeReceiptStore(storage, actor).save(receipt);
    expect([...storage.map.values()]).toEqual(['{"taskID":"task-1","operationID":"op-1"}']);
    expect(officeReceiptStore(storage, structuredClone(actor)).read()).toEqual({
      taskID: 'task-1',
      operationID: 'op-1',
    });
    for (const other of [
      { ...actor, ID: 'employee-2' },
      { ...actor, Role: 'owner' },
      ...(['Tenant', 'Environment', 'Team'] as const).map((key) => ({
        ...actor,
        Scope: { ...actor.Scope, [key]: 'other' },
      })),
    ]) {
      expect(officeReceiptStore(storage, other).read()).toBeUndefined();
      officeReceiptStore(storage, other).clear();
    }
    expect(officeReceiptStore(storage, actor).read()?.taskID).toBe('task-1');
    officeReceiptStore(storage, actor).clear();
    expect(officeReceiptStore(storage, actor).read()).toBeUndefined();
  });
  it('restores an unknown write with an authorized operation ID using only a GET in the new client', async () => {
    const reply = (body: unknown, status = 200, operation?: string) =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          'Content-Type': 'application/json',
          'X-Request-ID': 'req-unknown',
          ...(operation ? { 'X-Operation-ID': operation } : {}),
        },
      });
    const fetcher = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        reply({ code: 504001, message: '结果待核对', data: null }, 504, 'op-1'),
      )
      .mockResolvedValueOnce(
        reply({
          code: 0,
          message: 'success',
          data: { id: 'op-1', task_id: 'task-1', status: 'QUEUED' },
        }),
      );
    vi.stubGlobal('fetch', fetcher);
    const previous = versionedControlApi('token');
    const error = await previous
      .startTask({ instruction: '不保存此内容', material_ref: 'material-1' })
      .catch((cause) => cause);
    const operationID = taskOperationFromUnknown(error);
    expect(operationID).toBe('op-1');
    const storage = fixture();
    officeReceiptStore(storage, actor).save({ operationID: operationID! });
    expect([...storage.map.values()]).toEqual(['{"operationID":"op-1"}']);
    expect(officeReceiptStore(storage, { ...actor, ID: 'different' }).read()).toBeUndefined();
    const restored = officeReceiptStore(storage, structuredClone(actor)).read();
    expect(restored?.taskID).toBeUndefined();
    await expect(
      versionedControlApi('fresh-session').lookupTask({
        kind: 'operation',
        id: restored!.operationID!,
      }),
    ).resolves.toMatchObject({ taskID: 'task-1', status: 'QUEUED' });
    expect(fetcher.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
      ['/api/v2/tasks', 'POST'],
      ['/api/v2/task-operations/op-1', 'GET'],
    ]);
    expect(new Headers(fetcher.mock.calls[1][1].headers).has('Idempotency-Key')).toBe(false);
  });
  it('does not invent an operation number after pure network loss', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('offline')));
    const error = await versionedControlApi('token')
      .startTask({ instruction: '示例', material_ref: 'material-1' })
      .catch((cause) => cause);
    expect(taskOperationFromUnknown(error)).toBeUndefined();
  });
  it('rejects invalid numbers, missing scope and corrupted storage', () => {
    const storage = fixture(),
      store = officeReceiptStore(storage, actor);
    expect(() => store.save({ taskID: '../task-1' })).toThrow('编号无效');
    expect(() =>
      officeReceiptStore(storage, { ...actor, Scope: { ...actor.Scope, Tenant: '' } }),
    ).toThrow('缺少完整');
    store.save({ taskID: 'task-1' });
    const [key] = storage.map.keys();
    storage.map.set(key, 'not JSON');
    expect(() => store.read()).toThrow();
    store.clear();
    expect(store.read()).toBeUndefined();
  });
});

describe('managed office identity candidate', () => {
  const policy = {
    origin: 'https://control.example.com',
    issuer: 'https://identity.example.com',
    tenant: 'tenant-1',
    environment: 'pilot',
    profile: 'corp-pilot',
  };
  const environment = {
    issuer: policy.issuer,
    audience: 'control-plane-api',
    environment_ref: policy.environment,
    api_versions: ['v2'],
  };
  const facts = () => ({
    employee_id: 'employee-1',
    tenant_id: policy.tenant,
    environment_ref: policy.environment,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const reply = (data: unknown) =>
    new Response(JSON.stringify({ code: 0, message: 'success', data }), {
      headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-managed' },
    });
  const fetcher = () => vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
  it('uses only credential-free discovery and authenticated identity on the managed origin', async () => {
    const fetch = fetcher()
      .mockResolvedValueOnce(reply(environment))
      .mockResolvedValueOnce(reply({ ...facts(), Role: 'owner', grants: ['submit'] }));
    vi.stubGlobal('fetch', fetch);
    const result = await verifyManagedOfficeIdentity(
      'candidate.1',
      policy,
      new AbortController().signal,
    );
    expect(result).toEqual({
      employee: 'employee-1',
      tenant: policy.tenant,
      environment: 'pilot',
      profile: policy.profile,
      expiresAt: expect.any(Number),
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(
      fetch.mock.calls.map(([url, init]) => [
        url,
        init.method,
        new Headers(init.headers).get('Authorization'),
        init.redirect,
        init.credentials,
      ]),
    ).toEqual([
      [`${policy.origin}/api/v2/environment`, 'GET', null, 'error', 'omit'],
      [`${policy.origin}/api/v2/me`, 'GET', 'Bearer candidate.1', 'error', 'omit'],
    ]);
  });
  it.each([
    'http://control.example.com',
    'https://user@control.example.com',
    'https://control.example.com/sub',
    'https://127.0.0.1',
    'https://control-plane.local-demo.invalid',
  ])('rejects unapproved origin form %s before network access', async (origin) => {
    const fetch = fetcher();
    vi.stubGlobal('fetch', fetch);
    await expect(
      verifyManagedOfficeIdentity('candidate', { ...policy, origin }, new AbortController().signal),
    ).rejects.toThrow('配置无效');
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    { issuer: 'https://other.example.com' },
    { audience: 'local-demo' },
    { environment_ref: 'other' },
    { api_versions: ['v2', 'v1'] },
  ])('does not send a token when discovery mismatches %j', async (patch) => {
    const fetch = fetcher().mockResolvedValueOnce(reply({ ...environment, ...patch }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      verifyManagedOfficeIdentity('candidate', policy, new AbortController().signal),
    ).rejects.toThrow('拒绝发送');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new Headers(fetch.mock.calls[0][1].headers).has('Authorization')).toBe(false);
  });
  it.each([
    { tenant_id: 'other' },
    { environment_ref: 'other' },
    { expires_at: '2000-01-01T00:00:00Z' },
    { employee_id: '../employee' },
  ])('rejects identity facts that do not bind the current profile %j', async (patch) => {
    const fetch = fetcher()
      .mockResolvedValueOnce(reply(environment))
      .mockResolvedValueOnce(reply({ ...facts(), ...patch }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      verifyManagedOfficeIdentity('candidate', policy, new AbortController().signal),
    ).rejects.toThrow('拒绝建立会话');
  });
  it('does not send a credential when the candidate is canceled during discovery', async () => {
    const controller = new AbortController();
    const fetch = fetcher().mockImplementationOnce(async () => {
      controller.abort();
      return reply(environment);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      verifyManagedOfficeIdentity('candidate', policy, controller.signal),
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('office session lifecycle', () => {
  const env = {
    issuer: 'https://control-plane.local-demo.invalid',
    audience: 'control-plane-local-demo',
    environment_ref: 'test',
    api_versions: ['v2', 'v1'],
  };
  const actor = { ID: 'employee-1', Role: 'employee', Scope: { Environment: 'test' } };
  const v2 = (data: unknown) =>
    new Response(JSON.stringify({ code: 0, message: 'success', data }), {
      headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-office' },
    });
  it('never sends a credential to an untrusted candidate or invalidates the active connection', async () => {
    const active = new AbortController();
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(v2(env))
      .mockResolvedValueOnce(v2(actor))
      .mockResolvedValueOnce(v2({ ...env, issuer: 'https://wrong.invalid' }))
      .mockResolvedValueOnce(v2(actor));
    vi.stubGlobal('fetch', mock);
    const current = await verifyLocalOfficeSession('current', active, 1);
    await expect(verifyLocalOfficeSession('candidate', new AbortController(), 2)).rejects.toThrow(
      '拒绝连接',
    );
    expect(new Headers(mock.mock.calls[2][1].headers).has('Authorization')).toBe(false);
    await expect(current.api.actor()).resolves.toEqual(actor);
    expect(new Headers(mock.mock.calls[3][1].headers).get('Authorization')).toBe('Bearer current');
  });
  it('ignores late replies and refuses subsequent calls on a closed session', async () => {
    let finish!: (reply: Response) => void;
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(v2(env))
      .mockResolvedValueOnce(v2(actor))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    vi.stubGlobal('fetch', mock);
    const current = await verifyLocalOfficeSession('current', new AbortController(), 1);
    const late = current.api.actor();
    current.close();
    finish(v2(actor));
    await expect(late).rejects.toThrow();
    await expect(current.legacyTaskApi!.actor()).rejects.toThrow();
    expect(mock.mock.calls[2][1].signal?.aborted).toBe(true);
    expect(mock).toHaveBeenCalledTimes(3);
  });
  it('tracks pending writes on the legacy client and clears them only after the same-key receipt', async () => {
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(v2(env))
      .mockResolvedValueOnce(v2(actor))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(json({ id: 'task1' }, 202));
    vi.stubGlobal('fetch', mock);
    const current = await verifyLocalOfficeSession('current', new AbortController(), 1);
    const input = { instruction: '整理', material_ref: 'demo-material-1' };
    const first = current.legacyTaskApi!.startTask(input);
    expect(current.hasPendingWrites()).toBe(true);
    await expect(first).rejects.toThrow('结果未确认');
    expect(current.hasPendingWrites()).toBe(true);
    await expect(current.legacyTaskApi!.startTask(input)).resolves.toMatchObject({ id: 'task1' });
    expect(current.hasPendingWrites()).toBe(false);
    expect(new Headers(mock.mock.calls[2][1].headers).get('Idempotency-Key')).toBe(
      new Headers(mock.mock.calls[3][1].headers).get('Idempotency-Key'),
    );
  });
});

describe('isolated project fixture', () => {
  const env = {
    issuer: 'https://control-plane.local-target.invalid',
    audience: 'control-plane-local-target',
    environment_ref: 'test',
    api_versions: ['v2'],
  };
  const actor = {
    employee_id: 'demo-employee',
    tenant_id: 'local-demo',
    environment_ref: 'test',
    expires_at: '2099-01-01T00:00:00Z',
    capabilities: ['project.list'],
  };
  const project = { id: 'project-1', name: '项目一', description: '联调样例' };
  const page = (items: unknown[], next_cursor: string | null = null) => ({ items, next_cursor });
  const reply = (data: unknown) =>
    new Response(JSON.stringify({ code: 0, message: 'success', data }), {
      headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-project' },
    });
  const stub = (...responses: unknown[]) => {
    const mock = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
    for (const data of responses) mock.mockResolvedValueOnce(reply(data));
    vi.stubGlobal('fetch', mock);
    return mock;
  };
  it('checks the public environment before sending the fixture credential, then reads paginated projects, details, tasks and services', async () => {
    const mock = stub(
      env,
      actor,
      page([project], 'next +'),
      page([]),
      project,
      page([]),
      page([
        {
          ...project,
          id: 'service-1',
          kind: 'SERVICE',
          project_ref: project.id,
          status: 'REGISTERED',
        },
      ]),
    );
    const session = await connectProjectFixture('fixture-token');
    expect(Object.keys(session).sort()).toEqual([
      'employee',
      'project',
      'projects',
      'services',
      'task',
      'taskEvents',
      'tasks',
    ]);
    const first = await session.projects({ query: '  A+B  ' });
    expect(first).toEqual({ items: [project], nextCursor: 'next +' });
    expect(mock).toHaveBeenCalledTimes(3);
    await expect(
      session.projects({ query: 'A+B', cursor: first.nextCursor ?? undefined }),
    ).resolves.toEqual({ items: [], nextCursor: null });
    await expect(session.project(project.id)).resolves.toEqual(project);
    await expect(session.tasks(project.id)).resolves.toEqual({ items: [], nextCursor: null });
    await expect(session.services(project.id)).resolves.toMatchObject({
      items: [{ id: 'service-1', status: 'REGISTERED' }],
      nextCursor: null,
    });
    expect(mock.mock.calls.map(([path]) => path)).toEqual(
      [
        '/environment',
        '/me',
        '/projects?limit=20&q=A%2BB',
        '/projects?limit=20&q=A%2BB&cursor=next+%2B',
        '/projects/project-1',
        '/projects/project-1/tasks?limit=20',
        '/projects/project-1/services?limit=20',
      ].map((path) => '/project-fixture/api/v2' + path),
    );
    expect(new Headers(mock.mock.calls[0][1].headers).has('Authorization')).toBe(false);
    for (const [, init] of mock.mock.calls.slice(1)) {
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture-token');
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
    }
  });
  it('reads project task details and paginated events without requesting any write', async () => {
    const timestamp = '2026-12-20T06:00:00Z';
    const task = {
      id: 'task-1',
      project_ref: project.id,
      stage: '等待执行',
      status: 'QUEUED',
      execution_mode: 'BACKGROUND',
      operation_id: 'op-1',
      updated_at: timestamp,
    };
    const event = {
      event_id: 'event-1',
      task_id: task.id,
      sequence: 1,
      type: 'ACCEPTED',
      summary: '已受理',
      occurred_at: timestamp,
    };
    const mock = stub(env, actor, task, page([event], 'next'), page([]));
    const session = await connectProjectFixture('fixture-token');
    await expect(session.task(project.id, task.id)).resolves.toMatchObject({
      executionMode: 'BACKGROUND',
      operationID: 'op-1',
      status: 'QUEUED',
    });
    await expect(session.taskEvents(task.id, { limit: 1 })).resolves.toMatchObject({
      items: [{ id: 'event-1', sequence: 1, type: 'ACCEPTED' }],
      nextCursor: 'next',
    });
    await expect(session.taskEvents(task.id, { limit: 1, cursor: 'next' })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    expect(mock.mock.calls.slice(2).map(([path, init]) => [path, init.method])).toEqual(
      [
        '/tasks/task-1',
        '/tasks/task-1/events?limit=1',
        '/tasks/task-1/events?limit=1&cursor=next',
      ].map((path) => ['/project-fixture/api/v2' + path, 'GET']),
    );
  });
  it('rejects invalid task IDs, wrong project and events from another task', async () => {
    const mock = stub(
      env,
      actor,
      { id: 'task-1', project_ref: 'other' },
      page([{ event_id: 'event-1', task_id: 'task-2' }]),
    );
    const session = await connectProjectFixture('fixture-token');
    await expect(session.task(project.id, '../task-1')).rejects.toThrow('任务 ID 无效');
    expect(mock).toHaveBeenCalledTimes(2);
    await expect(session.task(project.id, 'task-1')).rejects.toThrow('不属于当前项目');
    expect(() => session.taskEvents('../task-1')).toThrow('任务 ID 无效');
    await expect(session.taskEvents('task-1')).rejects.toThrow('不属于当前任务');
  });
  it('rejects oversized pages, duplicate records and a repeated next cursor', async () => {
    const mock = stub(
      env,
      actor,
      page([project, { ...project, id: 'other' }]),
      page([project, project]),
      page([project], 'page-two'),
    );
    const session = await connectProjectFixture('fixture-token');
    await expect(session.projects({ limit: 0 })).rejects.toThrow('分页大小');
    await expect(session.projects({ query: '测'.repeat(257) })).rejects.toThrow('256');
    await expect(session.projects({ cursor: ' ' })).rejects.toThrow('游标无效');
    expect(mock).toHaveBeenCalledTimes(2);
    await expect(session.projects({ limit: 1 })).rejects.toMatchObject({
      request_id: 'req-project',
      diagnostic_id: undefined,
    });
    await expect(session.projects()).rejects.toMatchObject({
      request_id: 'req-project',
      diagnostic_id: undefined,
    });
    await expect(session.projects({ cursor: 'page-two' })).rejects.toMatchObject({
      request_id: 'req-project',
      diagnostic_id: undefined,
    });
  });
  it('cancels project-page reads and does not authenticate a cancelled connection', async () => {
    const connectAbort = new AbortController();
    const mock = stub(env, env, actor);
    const cancelledConnection = connectProjectFixture('fixture-token', connectAbort.signal);
    connectAbort.abort();
    await expect(cancelledConnection).rejects.toThrow();
    expect(mock).toHaveBeenCalledTimes(1);
    const session = await connectProjectFixture('fixture-token');
    const readAbort = new AbortController();
    mock.mockImplementationOnce(
      (_path, init) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        }),
    );
    const cancelledRead = session.projects({ signal: readAbort.signal });
    readAbort.abort();
    await expect(cancelledRead).rejects.toThrow();
    expect(mock.mock.calls.at(-1)?.[1].signal?.aborted).toBe(true);
  });
  it('does not send the credential to the office mock or fall back to office endpoints', async () => {
    const mock = stub({ ...env, issuer: 'https://control-plane.local-demo.invalid' });
    await expect(connectProjectFixture('fixture-token')).rejects.toThrow('隔离项目联调环境');
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('rejects an identity scoped to another environment or without project list access', async () => {
    const mock = stub(env, { ...actor, environment_ref: 'prod' }, env, {
      ...actor,
      capabilities: [],
    });
    await expect(connectProjectFixture('fixture-token')).rejects.toThrow('联调身份无效');
    await expect(connectProjectFixture('fixture-token')).rejects.toThrow('联调身份无效');
    expect(mock.mock.calls.map(([path]) => path.split('/').at(-1))).toEqual([
      'environment',
      'me',
      'environment',
      'me',
    ]);
  });
  it('rejects mismatched details and cross-project rows without reading an invalid path', async () => {
    const mock = stub(
      env,
      actor,
      { ...project, id: 'wrong' },
      page([{ id: 'task-1', project_ref: 'wrong', stage: '等待执行', status: 'QUEUED' }]),
      page([{ ...project, project_ref: project.id, kind: 'CODE', status: 'REGISTERED' }]),
    );
    const session = await connectProjectFixture('fixture-token');
    await expect(session.project('../wrong')).rejects.toThrow('项目 ID 无效');
    await expect(session.project(project.id)).rejects.toThrow('详情与当前项目不匹配');
    await expect(session.tasks(project.id)).rejects.toThrow('任务记录无效');
    await expect(session.services(project.id)).rejects.toThrow('服务记录无效');
    expect(mock).toHaveBeenCalledTimes(5);
  });
});

describe('v2 response contract', () => {
  const response = (
    data: unknown,
    status = 200,
    code = 0,
    message = 'success',
    location?: string,
  ) =>
    new Response(JSON.stringify({ code, message, data }), {
      status,
      headers: {
        'Content-Type': 'application/json',
        'X-Request-ID': 'req-v2',
        ...(location ? { Location: location } : {}),
      },
    });
  it('unwraps a list and uses the new version by default', async () => {
    const mock = vi.fn(async (_path: string) => response({ items: [], next_cursor: null }));
    vi.stubGlobal('fetch', mock);
    await expect(versionedControlApi('token').tasks()).resolves.toEqual([]);
    expect(mock.mock.calls[0][0]).toBe('/api/v2/tasks');
  });
  it('follows opaque list cursors without discarding existing filters', async () => {
    const fetcher = vi
      .fn<(path: string) => Promise<Response>>()
      .mockResolvedValueOnce(response({ items: [{ id: 'a' }], next_cursor: 'a&b=+' }))
      .mockResolvedValueOnce(response({ items: [{ id: 'b' }], next_cursor: null }));
    vi.stubGlobal('fetch', fetcher);
    await expect(versionedControlApi('token').templates()).resolves.toEqual([
      { id: 'a' },
      { id: 'b' },
    ]);
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/v2/workflow-templates?available=true',
      '/api/v2/workflow-templates?available=true&cursor=a%26b%3D%2B',
    ]);
  });
  it('rejects a cursor loop without surfacing a partial list as complete', async () => {
    const fetcher = vi.fn(async () => response({ items: [{ id: 'a' }], next_cursor: 'repeat' }));
    vi.stubGlobal('fetch', fetcher);
    await expect(versionedControlApi('token').tasks()).rejects.toMatchObject({
      error_id: 902003,
      request_id: 'req-v2',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('handles a bodyless 405 with headers and without inventing a business code', async () => {
    const reply = new Response(null, {
      status: 405,
      headers: { 'X-Request-ID': 'req-method', Allow: 'GET, HEAD', 'Cache-Control': 'no-store' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply),
    );
    await expect(versionedControlApi('token').tasks()).rejects.toMatchObject({
      status: 405,
      allow: 'GET, HEAD',
      request_id: 'req-method',
      code: undefined,
      error_id: undefined,
      diagnostic_id: undefined,
    });
  });
  it('clearly separates network diagnostic IDs from server request IDs', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce(
          new Response('malformed', { headers: { 'X-Request-ID': 'req-malformed' } }),
        ),
    );
    const api = versionedControlApi('token');
    await expect(api.tasks()).rejects.toMatchObject({
      diagnostic_id: expect.any(String),
      request_id: undefined,
    });
    await expect(api.tasks()).rejects.toMatchObject({
      diagnostic_id: undefined,
      request_id: 'req-malformed',
      message: expect.stringContaining('req-malformed'),
    });
  });
  it.each([false, true])(
    'recovers a stale event cursor once via the task snapshot (conflict again: %s)',
    async (again) => {
      const conflict = () => response(null, 409, 409001, '游标失效');
      const page = {
        items: [
          {
            event_id: 'event-6',
            task_id: 'task1',
            sequence: 6,
            type: 'PROGRESS',
            summary: '继续',
            occurred_at: '2026-12-25T10:00:00Z',
          },
        ],
        next_cursor: null,
      };
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(conflict())
        .mockResolvedValueOnce(response({ id: 'task1', snapshot_sequence: 5 }))
        .mockResolvedValueOnce(again ? conflict() : response(page));
      vi.stubGlobal('fetch', fetcher);
      const read = versionedControlApi('token').taskEvents('task1', { cursor: 'stale' }, 20);
      if (again)
        await expect(read).rejects.toMatchObject({ cause: { status: 409, error_id: 409001 } });
      else await expect(read).resolves.toEqual({ ...page, recovered_from_sequence: 5 });
      expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
        '/api/v2/tasks/task1/events?cursor=stale&limit=20',
        '/api/v2/tasks/task1',
        '/api/v2/tasks/task1/events?after_sequence=5&limit=20',
      ]);
    },
  );
  it('reads a previously accepted task without resubmitting it', async () => {
    const fetcher = vi.fn(async (_path: string, _init: RequestInit) =>
      response({ id: 'task1', status: 'QUEUED', snapshot_sequence: 1 }),
    );
    vi.stubGlobal('fetch', fetcher);
    await expect(versionedControlApi('token').task('task1')).resolves.toMatchObject({
      id: 'task1',
      status: 'QUEUED',
      snapshot_sequence: 1,
    });
    expect(fetcher.mock.calls[0][0]).toBe('/api/v2/tasks/task1');
    expect(fetcher.mock.calls[0][1].method).toBe('GET');
    expect(new Headers(fetcher.mock.calls[0][1].headers).has('Idempotency-Key')).toBe(false);
  });
  it('looks up saved task and operation IDs without sending any write', async () => {
    const fetcher = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(response({ id: 'task1', operation_id: 'op1', status: 'QUEUED' }))
      .mockResolvedValueOnce(response({ id: 'op1', task_id: 'task1', status: 'QUEUED' }));
    vi.stubGlobal('fetch', fetcher);
    const expected = { taskID: 'task1', operationID: 'op1', status: 'QUEUED' };
    await expect(
      versionedControlApi('token').lookupTask({ kind: 'task', id: 'task1' }),
    ).resolves.toMatchObject(expected);
    await expect(
      versionedControlApi('token').lookupTask({ kind: 'operation', id: 'op1' }),
    ).resolves.toMatchObject(expected);
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/v2/tasks/task1',
      '/api/v2/task-operations/op1',
    ]);
    expect(
      fetcher.mock.calls.every(
        ([, init]) => init.method === 'GET' && !new Headers(init.headers).has('Idempotency-Key'),
      ),
    ).toBe(true);
  });
  it('rejects invalid identifiers and mismatched readback without falling back to another route', async () => {
    const fetcher = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(response({ id: 'op2', task_id: 'task1', status: 'QUEUED' }))
      .mockResolvedValueOnce(response({ id: 'task1', operation_id: 'op1' }));
    vi.stubGlobal('fetch', fetcher);
    const api = versionedControlApi('token');
    await expect(api.lookupTask({ kind: 'task', id: '../task1' })).rejects.toThrow('有效');
    await expect(api.lookupTask({ kind: 'operation', id: 'op1' })).rejects.toThrow('不匹配');
    await expect(api.lookupTask({ kind: 'task', id: 'task1' })).rejects.toThrow('有效状态');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('reads linked mock results with a fresh authorized GET for every access', async () => {
    const item = {
      id: 'artifact1',
      task_id: 'task1',
      mock: true,
      name: '模拟成果.txt',
      content: '示例',
    };
    const fetcher = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        response({
          id: 'task1',
          operation_id: 'op1',
          artifact_refs: [{ id: item.id, version_id: 'v1' }],
        }),
      )
      .mockResolvedValueOnce(response(item))
      .mockResolvedValueOnce(response(item));
    vi.stubGlobal('fetch', fetcher);
    const api = versionedControlApi('token');
    await expect(api.lookupTaskArtifacts('task1', 'op1')).resolves.toEqual([
      { id: item.id, versionID: 'v1' },
    ]);
    await expect(api.readMockArtifact('task1', item.id)).resolves.toEqual(item);
    await expect(api.readMockArtifact('task1', item.id)).resolves.toEqual(item);
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/v2/tasks/task1',
      '/api/v2/artifacts/artifact1',
      '/api/v2/artifacts/artifact1',
    ]);
    expect(
      fetcher.mock.calls.every(
        ([, init]) =>
          init.method === 'GET' &&
          new Headers(init.headers).get('Authorization') === 'Bearer token',
      ),
    ).toBe(true);
  });
  it('rejects a mismatched operation and mock artifacts from another task or unverified source', async () => {
    const item = {
      id: 'artifact1',
      task_id: 'task1',
      mock: true,
      name: '模拟成果.txt',
      content: '示例',
    };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response({ id: 'task1', operation_id: 'op2', artifact_refs: [] }))
      .mockResolvedValueOnce(response({ ...item, task_id: 'task2' }))
      .mockResolvedValueOnce(response({ ...item, mock: false }));
    vi.stubGlobal('fetch', fetcher);
    const api = versionedControlApi('token');
    await expect(api.lookupTaskArtifacts('task1', 'op1')).rejects.toThrow('不匹配');
    await expect(api.readMockArtifact('task1', item.id)).rejects.toThrow('不一致');
    await expect(api.readMockArtifact('task1', item.id)).rejects.toThrow('不一致');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('uses either the snapshot offset or the opaque task-event cursor', async () => {
    const event = {
      event_id: 'event2',
      task_id: 'task1',
      sequence: 2,
      type: 'PROGRESS',
      summary: '进行中',
      occurred_at: '2026-12-20T06:00:00Z',
    };
    const fetcher = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(response({ items: [event], next_cursor: 'a&b=+' }))
      .mockResolvedValueOnce(response({ items: [], next_cursor: null }));
    vi.stubGlobal('fetch', fetcher);
    const api = versionedControlApi('token');
    const page = await api.taskEvents('task1', { after_sequence: 1 }, 1);
    expect(page.items).toEqual([event]);
    await expect(api.taskEvents('task1', { cursor: page.next_cursor! })).resolves.toEqual({
      items: [],
      next_cursor: null,
    });
    await expect(controlApi('token').taskEvents('task1', { after_sequence: 0 })).rejects.toThrow(
      'v2',
    );
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/v2/tasks/task1/events?after_sequence=1&limit=1',
      '/api/v2/tasks/task1/events?cursor=a%26b%3D%2B',
    ]);
    expect(
      fetcher.mock.calls.every(
        ([, init]) => init.method === 'GET' && !new Headers(init.headers).has('Idempotency-Key'),
      ),
    ).toBe(true);
  });
  it('rejects foreign events, duplicate sequences and a repeated cursor', async () => {
    const event = {
      event_id: 'event2',
      task_id: 'task1',
      sequence: 2,
      type: 'PROGRESS',
      summary: '进行中',
      occurred_at: '2026-12-20T06:00:00Z',
    };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        response({ items: [{ ...event, task_id: 'other' }], next_cursor: null }),
      )
      .mockResolvedValueOnce(
        response({ items: [event, { ...event, event_id: 'event3' }], next_cursor: null }),
      )
      .mockResolvedValueOnce(response({ items: [], next_cursor: 'same' }));
    vi.stubGlobal('fetch', fetcher);
    const api = versionedControlApi('token');
    await expect(api.taskEvents('../task1', { after_sequence: 0 })).rejects.toThrow('编号无效');
    await expect(api.taskEvents('task1', { after_sequence: 0 })).rejects.toMatchObject({
      request_id: 'req-v2',
    });
    await expect(api.taskEvents('task1', { after_sequence: 0 })).rejects.toMatchObject({
      request_id: 'req-v2',
    });
    await expect(api.taskEvents('task1', { cursor: 'same' })).rejects.toMatchObject({
      request_id: 'req-v2',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('suppresses an event reply after cancelling the read', async () => {
    let finish!: (reply: Response) => void;
    const fetcher = vi.fn(
      (_path: string, _init: RequestInit) =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();
    const read = versionedControlApi('token').taskEvents(
      'task1',
      { after_sequence: 0 },
      20,
      controller.signal,
    );
    controller.abort();
    finish(response({ items: [], next_cursor: null }));
    await expect(read).rejects.toThrow();
    expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
  });
  it('preserves the numeric business error and original key on conflict', async () => {
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(response(null, 409, 409002, 'Key conflict'))
      .mockResolvedValueOnce(
        response(
          { id: 'task1', operation_id: 'task1', status: 'QUEUED' },
          202,
          0,
          'success',
          '/api/v2/tasks/task1',
        ),
      );
    vi.stubGlobal('fetch', mock);
    const api = versionedControlApi('token'),
      input = { instruction: '整理', material_ref: 'm' };
    await expect(api.startTask(input)).rejects.toMatchObject({
      failure: { code: 409002, error_id: 409002, request_id: 'req-v2' },
    });
    await expect(api.startTask(input)).resolves.toMatchObject({ id: 'task1' });
    expect(
      new Set(mock.mock.calls.map(([, init]) => new Headers(init.headers).get('Idempotency-Key')))
        .size,
    ).toBe(1);
  });
  it('accepts independent task and operation IDs with an operation Location', async () => {
    const receipt = { task_id: 'task1', operation_id: 'op1', status: 'QUEUED' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(receipt, 202, 0, 'success', '/api/v2/task-operations/op1')),
    );
    await expect(
      versionedControlApi('token').startTask({ instruction: '整理', material_ref: 'm' }),
    ).resolves.toEqual(receipt);
  });
  it('rejects a target task receipt whose Location does not identify the operation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        response(
          { task_id: 'task1', operation_id: 'op1', status: 'QUEUED' },
          202,
          0,
          'success',
          '/api/v2/task-operations/task1',
        ),
      ),
    );
    await expect(
      versionedControlApi('token').startTask({ instruction: '整理', material_ref: 'm' }),
    ).rejects.toMatchObject({ failure: { error_id: 902003 } });
  });
  it('accepts a publication receipt without a resource id', async () => {
    const receipt = { operation_id: 'op1', status: 'QUEUED' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(receipt, 202, 0, 'success', '/api/v2/operations/op1')),
    );
    await expect(versionedControlApi('token').publish('binding1', 'approval1')).resolves.toEqual(
      receipt,
    );
  });
  it('preserves an authorized original operation id and reuses the key after an unknown write', async () => {
    const unknown = new Response(
      JSON.stringify({ code: 503003, message: 'Dependency unavailable', data: null }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'X-Request-ID': 'req-v2',
          'X-Operation-ID': 'original-op',
        },
      },
    );
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(unknown)
      .mockResolvedValueOnce(
        response(
          { operation_id: 'original-op', status: 'QUEUED' },
          202,
          0,
          'success',
          '/api/v2/operations/original-op',
        ),
      );
    vi.stubGlobal('fetch', mock);
    const api = versionedControlApi('token');
    await expect(api.publish('binding1', 'approval1')).rejects.toMatchObject({
      failure: { code: 503003, operation_id: 'original-op' },
    });
    await api.publish('binding1', 'approval1');
    expect(
      new Set(mock.mock.calls.map(([, init]) => new Headers(init.headers).get('Idempotency-Key')))
        .size,
    ).toBe(1);
  });
  it('keeps successful governance shards visible and identifies an unavailable one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) =>
        path.endsWith('/operations')
          ? response(null, 503, 503003, 'Unavailable')
          : response({ items: [{ id: path }], next_cursor: null }),
      ),
    );
    const view = await versionedControlApi('token').snapshot();
    expect(view.resources).toEqual([{ id: '/api/v2/resources' }]);
    expect(view.approvals).toEqual([{ id: '/api/v2/approvals' }]);
    expect(view.operations).toEqual([]);
    expect(view.failedShards).toEqual({ operations: 'Unavailable 请求 ID：req-v2' });
  });
  it.each([
    response(null, 409, 30203, 'Old code'),
    response(null, 409, 403001, 'Mismatch'),
    response(null, 409, 902003, 'Local code'),
    response({ id: 'x' }, 202),
    json({ id: 'x' }),
    response({ items: [], next_cursor: null }, 200, 0, 'not success'),
  ])('rejects malformed v2 responses', async (reply) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply),
    );
    await expect(
      versionedControlApi('token').startTask({ instruction: 'x', material_ref: 'm' }),
    ).rejects.toMatchObject({ failure: { error_id: 902003 } });
  });
});

describe('employee control API', () => {
  it('previews an exact task draft without an idempotency key or creating a task', async () => {
    const input = { instruction: '整理周报', material_ref: 'demo-material-1' };
    const mock = vi.fn(async (_path: string, _init: RequestInit) =>
      json({
        ...input,
        material_name: '测试材料',
        environment_ref: 'test',
        execution_mode: 'local-mock',
        output_kind: 'text/plain',
        mock: true,
      }),
    );
    vi.stubGlobal('fetch', mock);
    const api = controlApi('developer-token');
    expect(await api.previewTask(input)).toMatchObject({ ...input, mock: true });
    expect(mock).toHaveBeenCalledTimes(1);
    const [path, options] = mock.mock.calls[0];
    expect(path).toBe('/api/v1/task-drafts/preview');
    expect(JSON.parse(String(options.body))).toEqual(input);
    expect(new Headers(options.headers).has('Idempotency-Key')).toBe(false);
  });
  it('recommends without creating an instance or passing a command key', async () => {
    const mock = vi.fn(async (_path: string, _init: RequestInit) =>
      json([{ id: 'joint-review', version: 'v1' }]),
    );
    vi.stubGlobal('fetch', mock);
    const api = controlApi('developer-token');
    expect(await api.recommend('联合评审')).toHaveLength(1);
    expect(mock).toHaveBeenCalledTimes(1);
    const [path, options] = mock.mock.calls[0];
    expect(path).toBe('/api/v1/workflow-templates/recommendations');
    expect(new Headers(options.headers).has('Idempotency-Key')).toBe(false);
    expect(options.redirect).toBe('error');
  });
  it('reuses the same command key after an unknown network outcome', async () => {
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(json({ id: 'task1' }, 202));
    vi.stubGlobal('fetch', mock);
    const api = controlApi('developer-token');
    const input = { instruction: '整理', material_ref: 'demo-material-1' };
    await expect(api.startTask(input)).rejects.toThrow('结果未确认');
    await expect(api.startTask(input)).resolves.toMatchObject({ id: 'task1' });
    const keys = mock.mock.calls.map(([, init]) =>
      new Headers(init.headers).get('Idempotency-Key'),
    );
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).toBe(keys[1]);
  });
  it('does not replace an uncertain command key after a rejected retry', async () => {
    const input = { instruction: '整理', material_ref: 'demo-material-1' };
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(json({ code: 'FORBIDDEN' }, 403))
      .mockResolvedValueOnce(json({ id: 'task1' }, 202));
    vi.stubGlobal('fetch', mock);
    const api = controlApi('developer-token');
    await expect(api.startTask(input)).rejects.toThrow('结果未确认');
    await expect(api.startTask(input)).rejects.toThrow('结果未确认');
    await api.startTask(input);
    const keys = mock.mock.calls.map(([, init]) =>
      new Headers(init.headers).get('Idempotency-Key'),
    );
    expect(new Set(keys).size).toBe(1);
  });
  it('lists resources without creating a registration', async () => {
    const mock = vi.fn(async (_path: string, _init: RequestInit) =>
      json([{ id: 'code1', kind: 'CODE' }]),
    );
    vi.stubGlobal('fetch', mock);
    const api = controlApi('developer-token');
    expect(await api.listResources()).toMatchObject([{ id: 'code1', kind: 'CODE' }]);
    const [path, options] = mock.mock.calls[0];
    expect(path).toBe('/api/v1/resources');
    expect(options.method).toBe('GET');
    expect(new Headers(options.headers).has('Idempotency-Key')).toBe(false);
  });
  it('recovers an uncertain resource registration from the same session without changing its payload or key', async () => {
    const input = {
      kind: 'SERVICE' as const,
      name: '订单',
      description: '订单服务',
      related_code_ids: ['code1', 'code2'],
      test_deployment_ref: 'test/order',
      production_deployment_ref: 'prod/order',
    };
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(json({ id: 'svc1', ...input }, 201));
    vi.stubGlobal('fetch', mock);
    const api = controlApi('owner-token');
    await expect(api.register(input)).rejects.toThrow('结果未确认');
    expect(controlApi('another-session').pendingRegistration()).toBeUndefined();
    const retry = api.pendingRegistration()!;
    expect(retry).toEqual(input);
    retry.related_code_ids?.push('unexpected');
    await expect(api.register(retry)).rejects.toThrow('重试原请求');
    expect(mock).toHaveBeenCalledTimes(1);
    await expect(api.register(api.pendingRegistration()!)).resolves.toMatchObject({ id: 'svc1' });
    const [, first] = mock.mock.calls[0],
      [path, second] = mock.mock.calls[1];
    expect(path).toBe('/api/v1/resources');
    expect(first.body).toBe(second.body);
    expect(JSON.parse(String(second.body))).toEqual(input);
    expect(new Headers(first.headers).get('Idempotency-Key')).toBe(
      new Headers(second.headers).get('Idempotency-Key'),
    );
    expect(api.pendingRegistration()).toBeUndefined();
  });
  it('preserves a valid SYSTEM problem instead of relabeling it as CLIENT', async () => {
    const payload = {
      status: 504,
      title: 'Gateway Timeout',
      code: 'UPSTREAM_TIMEOUT',
      error_id: 10004,
      error_type: 'SYSTEM',
      request_id: 'req-1',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(payload), {
            status: 504,
            headers: { 'Content-Type': 'application/problem+json', 'X-Request-ID': 'req-1' },
          }),
      ),
    );
    await expect(controlApi('token').tasks()).rejects.toMatchObject({
      error_id: 10004,
      error_type: 'SYSTEM',
      status: 504,
      request_id: 'req-1',
    });
    await expect(
      controlApi('token').startTask({ instruction: '整理', material_ref: 'm' }),
    ).rejects.toMatchObject({ failure: { error_id: 10004, error_type: 'SYSTEM', status: 504 } });
  });
  it('does not invent HTTP status for unreadable responses or discard uncertain write keys', async () => {
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response('<html>proxy failure</html>', { status: 400 }))
      .mockResolvedValueOnce(json({ id: 'task1' }, 202));
    vi.stubGlobal('fetch', mock);
    const api = controlApi('token'),
      input = { instruction: '整理', material_ref: 'm' };
    await expect(api.startTask(input)).rejects.toMatchObject({
      failure: { error_id: 902003, error_type: 'CLIENT', status: undefined },
    });
    await api.startTask(input);
    const keys = mock.mock.calls.map(([, init]) =>
      new Headers(init.headers).get('Idempotency-Key'),
    );
    expect(keys[0]).toBe(keys[1]);
  });
  it('keeps a valid business error and its server trace ID', async () => {
    const payload = {
      status: 400,
      title: 'Bad Request',
      code: 'MISSING_PARAMETER',
      error_id: 30003,
      error_type: 'BUSINESS',
      request_id: 'req-2',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(payload), {
            status: 400,
            headers: { 'Content-Type': 'application/problem+json', 'X-Request-ID': 'req-2' },
          }),
      ),
    );
    await expect(
      controlApi('token').startTask({ instruction: '', material_ref: 'm' }),
    ).rejects.toMatchObject({
      error_id: 30003,
      error_type: 'BUSINESS',
      status: 400,
      request_id: 'req-2',
    });
  });
  const numericProblem = (status: number, error_id: number) =>
    new Response(
      JSON.stringify({
        status,
        error_id,
        title: 'Rejected',
        detail: 'Check the original request.',
        request_id: 'req-new',
      }),
      {
        status,
        headers: { 'Content-Type': 'application/problem+json', 'X-Request-ID': 'req-new' },
      },
    );
  it('preserves a registered six-digit platform error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => numericProblem(503, 503002)),
    );
    await expect(controlApi('token').tasks()).rejects.toMatchObject({
      code: 503002,
      error_id: 503002,
      error_type: 'SYSTEM',
      status: 503,
      request_id: 'req-new',
    });
  });
  it.each([409001, 902003, 503999])(
    'rejects an inconsistent, local or unregistered server code: %d',
    async (error_id) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => numericProblem(503, error_id)),
      );
      await expect(controlApi('token').tasks()).rejects.toMatchObject({
        error_id: 902003,
        error_type: 'CLIENT',
        status: undefined,
      });
    },
  );
  it('retains the command key on a verified idempotency conflict and on a network timeout', async () => {
    const mock = vi
      .fn<(path: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(numericProblem(409, 409002))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(json({ id: 'task1' }, 202));
    vi.stubGlobal('fetch', mock);
    const api = controlApi('token'),
      input = { instruction: '整理', material_ref: 'm' };
    await expect(api.startTask(input)).rejects.toMatchObject({
      failure: { error_id: 409002, status: 409 },
    });
    await expect(api.startTask(input)).rejects.toMatchObject({
      failure: { error_id: 902002, status: undefined },
    });
    await api.startTask(input);
    expect(
      new Set(mock.mock.calls.map(([, init]) => new Headers(init.headers).get('Idempotency-Key')))
        .size,
    ).toBe(1);
  });
  it('sends the exact material version to the unified approval endpoint', async () => {
    const mock = vi.fn(async (_path: string, _init: RequestInit) => json({ id: 'flow1' }));
    vi.stubGlobal('fetch', mock);
    await controlApi('developer-token').review('wf-review', 2, 'APPROVE');
    const [path, options] = mock.mock.calls[0];
    expect(path).toBe('/api/v1/approvals/wf-review/decisions');
    expect(JSON.parse(String(options.body))).toEqual({
      material_version: 2,
      action: 'APPROVE',
      reason: '',
    });
  });
});
