import { describe, expect, it } from 'vitest';
import { createSessionAdapter } from '../src/data/session';
import { isCurrentQuery, useGenerationSafeQuery } from '../src/application/useGenerationSafeQuery';
import { isWhitelistedV2, partitionFromError, requestV2, V2RequestError } from '../src/data/http';
import { createTaskAdapter } from '../src/data/tasks';
import { createCatalogAdapter } from '../src/data/catalog';
import { createUsageAdapter } from '../src/data/usage';
import { createHarnessAdapter } from '../src/data/harnessGateway';
import { createManagedUsageAdapter } from '../src/data/managedUsage';
import { diagnosticFrom, diagnosticText, errorCategoryFromHttp } from '../src/domain/partition';
import {
  isCanonicalPath,
  isValidDigest,
  isValidId,
  isValidOrigin,
  isValidUuid,
} from '../src/domain/validators';
import { statusLabel, taskStatusLabels } from '../src/domain/statusLabels';

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const envelope = (data: unknown) => ({ code: 0, message: 'ok', data });

describe('identity and environment isolation', () => {
  it('reads trusted environment metadata separately from tenant identity', async () => {
    const session = createSessionAdapter({
      getToken: () => 'platform-token',
      fetcher: (async () =>
        jsonResponse(
          envelope({
            environment_ref: 'prod',
            issuer: 'https://identity.example.invalid/approved',
            audience: 'desktop',
            api_versions: ['v2'],
          }),
        )) as typeof fetch,
    });
    const state = await session.environment();
    expect(state.status).toBe('ready');
    if (state.status === 'ready') {
      expect(state.data.environmentRef).toBe('prod');
      expect(state.data.issuer).toContain('https://');
      expect(state.data.tenantType).toBeUndefined();
    }
  });

  it('refuses login source fallback when identity origin is absent or unreachable', async () => {
    const unconfigured = createSessionAdapter();
    expect((await unconfigured.loginProviders()).status).toBe('unconnected');
    expect((await unconfigured.passwordLogin('alice', 'secret')).ok).toBe(false);

    const broken = createSessionAdapter({
      identityOrigin: 'https://identity.example.invalid',
      fetcher: (async () => {
        throw new Error('network down');
      }) as typeof fetch,
    });
    const providers = await broken.loginProviders();
    expect(providers.status).toBe('dependencyError');
    expect((await broken.passwordLogin('alice', 'secret')).ok).toBe(false);
  });

  it('maps policy outage to policyUnavailable and revocation to denied without inheriting grants', async () => {
    const session = createSessionAdapter({
      refreshPermissions: async () => ({
        generation: 'g-2',
        employee: 'e-1',
        tenant: 'tenant-a',
        environment: 'test',
        profile: 'p',
        expiresAtMs: Date.now() + 60_000,
        permissionIssue: 'policyUnavailable',
        adminNavigation: true,
      }),
    });
    const degraded = await session.refreshPermissions('g-2');
    expect(degraded.status).toBe('dependencyError');
    expect(degraded.message).toContain('权限权威暂不可用');
    expect(errorCategoryFromHttp(503, 503002)).toBe('dependencyUnavailable');
    expect(
      partitionFromError(new V2RequestError(403, 403001, diagnosticFrom('req-1', 'forbidden')))
        .status,
    ).toBe('denied');
  });

  it('never treats a local diagnostic id as a server request id', () => {
    const info = diagnosticFrom('local-abc123', 'network');
    expect(info.serverRequestId).toBeUndefined();
    expect(info.localDiagnosticId).toMatch(/^local-/);
    const text = diagnosticText(info);
    expect(text).toContain(info.localDiagnosticId);
    expect(text).toContain('服务端请求号不可用');
    expect(text).not.toMatch(/local-abc123.*服务端请求号/);
  });
});

describe('v2 whitelist and diagnostic routing', () => {
  it('only allows real wired /api/v2 routes in production', async () => {
    expect(isWhitelistedV2('GET', '/api/v2/environment')).toBe(true);
    expect(isWhitelistedV2('GET', '/api/v2/me')).toBe(true);
    expect(isWhitelistedV2('POST', '/api/v2/task-drafts/preview')).toBe(true);
    expect(isWhitelistedV2('POST', '/api/v2/tasks')).toBe(true);
    expect(isWhitelistedV2('GET', '/api/v2/tasks/task-1/events')).toBe(true);
    expect(isWhitelistedV2('GET', '/api/v2/usage/employees')).toBe(true);
    expect(isWhitelistedV2('GET', '/api/v2/artifacts/artifact-1')).toBe(false);
    expect(isWhitelistedV2('GET', '/api/v2/task-materials')).toBe(false);
    expect(isWhitelistedV2('POST', '/api/v1/tasks')).toBe(false);
    const fetcher = (async () => {
      throw new Error('must not send');
    }) as typeof fetch;
    const tasks = createTaskAdapter(() => 'secret-token', fetcher);
    const catalog = createCatalogAdapter(() => 'secret-token', fetcher);
    const usage = createUsageAdapter(() => 'secret-token', fetcher);
    expect(tasks.artifactsAvailable).toBe(false);
    expect(catalog.runtimeCatalogAvailable).toBe(false);
    await expect(
      requestV2('GET', '/api/v2/artifacts/artifact-1', 'secret-token', { fetcher }),
    ).rejects.toMatchObject({ diagnostic: { category: 'unconnected' } });
    await expect(usage.employeeUsage('../employee')).resolves.toMatchObject({ status: 'denied' });
  });

  it('sends idempotency and if-match headers only on whitelisted writes and maps errors without leaking credentials', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return jsonResponse(
        envelope({ operation_id: 'op-1', task_id: 'task-1', status: 'QUEUED' }),
        202,
        { 'X-Request-ID': 'req-202' },
      );
    }) as typeof fetch;
    await requestV2('POST', '/api/v2/tasks', 'secret-token', {
      body: { submission: {} },
      idempotencyKey: 'idem-1',
      ifMatch: 'etag-1',
      fetcher,
    });
    expect(calls).toHaveLength(1);
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get('Authorization')).toBe('Bearer secret-token');
    expect(headers.get('Idempotency-Key')).toBe('idem-1');
    expect(headers.get('If-Match')).toBe('etag-1');

    const statuses = [
      [409, 409001, 'versionConflict'],
      [412, 412001, 'versionConflict'],
      [429, 429001, 'quotaExceeded'],
      [503, 503002, 'dependencyUnavailable'],
    ] as const;
    for (const [status, code, category] of statuses) {
      const failing = (async () =>
        jsonResponse({ code, message: 'rejected', data: null }, status, {
          'X-Request-ID': `req-${status}`,
        })) as typeof fetch;
      const error = await requestV2('GET', '/api/v2/me', 'secret-token', {
        fetcher: failing,
      }).catch((cause) => cause);
      expect(error).toBeInstanceOf(V2RequestError);
      expect(error.diagnostic.category).toBe(category);
      expect(error.diagnostic.serverRequestId).toBe(`req-${status}`);
      expect(error.diagnostic.localDiagnosticId).toMatch(/^local-/);
      expect(partitionFromError(error).status).toBe('dependencyError');
      expect(diagnosticText(error.diagnostic)).not.toContain('secret-token');
    }
  });

  it('reports only a local diagnostic number when native IPC has no server request id', async () => {
    const nativeError = new V2RequestError(0, undefined, diagnosticFrom(undefined, 'unconnected'));
    const state = partitionFromError(nativeError);
    expect(state.status).toBe('unconnected');
    if (state.diagnostic) {
      expect(state.diagnostic.serverRequestId).toBeUndefined();
      expect(state.diagnostic.localDiagnosticId).toMatch(/^local-/);
    }
  });
});

describe('usage and governed harness boundaries', () => {
  it('keeps unknown settlement as null instead of zero and requires valid usage query parameters', async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string) => {
      calls.push(String(url));
      return jsonResponse(
        envelope({
          items: [
            {
              employee_id: 'employee_1',
              display_name: null,
              metrics: {
                invocation_count: 1,
                physical_call_count: 1,
                unknown_count: 1,
                tokens: null,
                token_unknown_count: 1,
                costs: [{ currency: 'CNY', confirmed_amount: null, estimated_amount: null }],
                cost_unknown_count: 1,
              },
            },
          ],
          next_cursor: null,
          as_of: '2026-12-27T00:00:00Z',
        }),
      );
    }) as typeof fetch;
    const usage = createUsageAdapter(() => 'token', fetcher);
    const rows = await usage.employeeUsage(
      'employee_1',
      '2026-12-01T00:00:00Z',
      '2026-12-27T00:00:00Z',
    );
    expect(rows.status).toBe('ready');
    if (rows.status !== 'ready') return;
    expect(rows.data[0]).toMatchObject({
      employeeId: 'employee_1',
      confirmedCost: null,
      estimatedCost: null,
      costUnknownCount: 1,
    });
    expect(rows.data[0].confirmedCost).not.toBe('0');
    expect(calls[0]).toContain('subject_ref=employee_1');
    expect(calls[0]).toContain('from=2026-12-01T00%3A00%3A00Z');
    expect((await usage.employeeUsage('../bad')).status).toBe('denied');
  });

  it('reads usage detail without inventing settled cost and rejects forbidden queries', async () => {
    const allowed = (async () =>
      jsonResponse(
        envelope({
          invocation_id: 'inv_1',
          employee_id: 'employee_1',
          task_id: null,
          resource_id: 'model_1',
          unit: 'TOKEN',
          reserved: '100',
          settled: null,
        }),
      )) as typeof fetch;
    const usage = createUsageAdapter(() => 'token', allowed);
    const detail = await usage.invocation('inv_1');
    expect(detail.status).toBe('ready');
    if (detail.status !== 'ready') return;
    expect(detail.data.settled).toBeNull();
    expect(detail.data.reserved).toBe('100');
    const denied = createUsageAdapter(() => 'token', (async () =>
      jsonResponse({ code: 403001, message: 'forbidden', data: null }, 403)) as typeof fetch);
    expect((await denied.invocation('inv_2')).status).toBe('denied');
  });

  it('never offers governed model delegation or governed send from the harness port', () => {
    const harness = createHarnessAdapter();
    expect(harness.governedSendAvailable).toBe(false);
    expect(harness.governedModelDelegationAvailable).toBe(false);
  });
});

describe('managed native usage port', () => {
  it('projects native read-only usage without turning unknown settlement into zero', async () => {
    const queries: unknown[] = [];
    const usage = createManagedUsageAdapter('7', async (query) => {
      queries.push(query);
      if (query.mode === 'employees') {
        return {
          state: 'ready',
          items: [
            {
              employeeId: 'employee_1',
              invocationCount: 1,
              unknownCount: 1,
              confirmedCost: null,
              estimatedCost: null,
              costUnknownCount: 1,
            },
          ],
        };
      }
      return {
        state: 'ready',
        invocationId: query.invocationId,
        reserved: '100',
        settled: null,
        cost: null,
      };
    });
    const rows = await usage.employeeUsage('employee_1');
    expect(queries[0]).toMatchObject({ mode: 'employees', subjectRef: 'employee_1' });
    expect(rows.status).toBe('ready');
    if (rows.status === 'ready') {
      expect(rows.data[0].confirmedCost).toBeNull();
      expect(rows.data[0].estimatedCost).toBeNull();
      expect(rows.data[0].costUnknownCount).toBe(1);
    }
    const detail = await usage.invocation('inv_1');
    expect(detail.status).toBe('ready');
    if (detail.status === 'ready') expect(detail.data.settled).toBeNull();
  });

  it('maps forbidden and invalid native queries to explicit partitions without sending HTTP', async () => {
    const usage = createManagedUsageAdapter('7', async (query) =>
      query.mode === 'invocation' ? { state: 'forbidden' } : { state: 'invalidQuery' },
    );
    expect((await usage.invocation('inv_1')).status).toBe('denied');
    const employees = await usage.employeeUsage('employee_1');
    expect(employees.status).toBe('dependencyError');
    if (employees.status === 'dependencyError')
      expect(employees.diagnostic.category).toBe('invalidInput');
  });
});

describe('shared validators and status labels', () => {
  it('validates ids, uuids, digests, origins and canonical paths', () => {
    expect(isValidId('employee_1')).toBe(true);
    expect(isValidId('../employee')).toBe(false);
    expect(isValidUuid('11111111-1111-4111-9111-111111111111')).toBe(true);
    expect(isValidUuid('not-a-uuid')).toBe(false);
    expect(isValidDigest(`sha256:${'a'.repeat(64)}`)).toBe(true);
    expect(isValidDigest('sha256:short')).toBe(false);
    expect(isValidOrigin('https://identity.example.invalid')).toBe(true);
    expect(isValidOrigin('https://user@identity.example.invalid')).toBe(false);
    expect(isValidOrigin('https://identity.example.invalid/path')).toBe(false);
    expect(isCanonicalPath('/Users/demo/workspace')).toBe(true);
    expect(isCanonicalPath('/Users/demo/../secret')).toBe(false);
    expect(isCanonicalPath('relative/path')).toBe(false);
    expect(statusLabel(taskStatusLabels, 'QUEUED')).toBe('排队中');
    expect(statusLabel(taskStatusLabels, 'CUSTOM')).toBe('CUSTOM');
  });
});

describe('generation-safe query', () => {
  it('discards late responses after a generation switch but keeps same-generation view switches', () => {
    expect(typeof useGenerationSafeQuery).toBe('function');
    const old = 'personal|home|0';
    expect(isCurrentQuery(old, 'personal', 'home')).toBe(true);
    expect(isCurrentQuery(old, 'enterprise', 'home')).toBe(false);
    expect(isCurrentQuery(old, 'personal', 'resources')).toBe(false);
    expect(isCurrentQuery('personal|resources|0', 'personal', 'resources')).toBe(true);
  });
});
