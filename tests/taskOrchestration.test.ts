import { describe, expect, it } from 'vitest';
import { createTaskAdapter, createTaskEventCursor } from '../src/data/tasks';
import {
  createTaskOrchestration,
  planContinuation,
  planExecutionRetry,
} from '../src/application/taskOrchestration';
import type { TaskInput, TaskPreview } from '../src/application/ports';

const digest = `sha256:${'a'.repeat(64)}`;
const previewDigest = `sha256:${'b'.repeat(64)}`;
const ref = { id: 'material_1', versionId: 'material_v1', digest };
const configRef = { id: 'config_1', versionId: 'config_v1', digest };
const taskInput: TaskInput = {
  kind: 'OPEN_TASK',
  instruction: '整理已授权的材料',
  materialRefs: [ref],
  executionMode: 'LOCAL',
  runtimeConfigRef: configRef,
  runtimeResources: [],
};
const wireInput = {
  kind: 'OPEN_TASK',
  instruction: taskInput.instruction,
  material_refs: [{ id: ref.id, version_id: ref.versionId, digest: ref.digest }],
  execution_mode: 'LOCAL',
  runtime_config_ref: {
    id: configRef.id,
    version_id: configRef.versionId,
    digest: configRef.digest,
  },
  runtime_resources: [],
};
const previewReply = (overrides: Record<string, unknown> = {}) =>
  json(
    envelope({
      input: wireInput,
      input_digest: digest,
      budget: { status: 'AVAILABLE', estimated_units: '10', unit: 'TOKEN' },
      allowed_execution_modes: ['LOCAL'],
      missing_permissions: [],
      blocking_issues: [],
      expected_outputs: ['摘要'],
      expires_at: '2099-01-01T00:00:00Z',
      preview_digest: previewDigest,
      continuation: null,
      effective_runtime_config_ref: wireInput.runtime_config_ref,
      ...overrides,
    }),
  );
const acceptedReply = () =>
  json(envelope({ operation_id: 'op_1', task_id: 'task_1', status: 'QUEUED' }), 202, {
    Location: '/api/v2/task-operations/op_1',
  });

const envelope = (data: unknown) => ({ code: 0, message: 'success', data });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-events', ...headers },
  });
const conflict = () => json({ code: 409001, message: 'stale cursor', data: null }, 409);
const event = (sequence: number, extra: Record<string, unknown> = {}) => ({
  event_id: `event_${sequence}`,
  sequence,
  task_id: 'task_1',
  type: 'PROGRESS',
  occurred_at: '2026-12-27T00:00:00Z',
  summary: `step ${sequence}`,
  ...extra,
});
const eventPage = (items: unknown[], nextCursor: string | null = null) =>
  json(envelope({ items, next_cursor: nextCursor }));
const taskSnapshot = (snapshotSequence: number, extra: Record<string, unknown> = {}) =>
  json(
    envelope({
      id: 'task_1',
      status: 'RUNNING',
      task_id: 'task_1',
      snapshot_sequence: snapshotSequence,
      ...extra,
    }),
  );

describe('task event sequence and cursor continuation', () => {
  it('continues by sequence and cursor, deduplicates by event_id and never lets old attempts override new state', async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string) => {
      calls.push(String(url));
      if (calls.length === 1)
        return eventPage(
          [event(1, { attempt_id: 'attempt_1' }), event(2, { attempt_id: 'attempt_1' })],
          'cursor_2',
        );
      if (calls.length === 2)
        return eventPage(
          [
            event(2, { attempt_id: 'attempt_1' }),
            event(1, { attempt_id: 'attempt_1' }),
            event(3, { attempt_id: 'attempt_2' }),
          ],
          null,
        );
      return eventPage(
        [event(2, { attempt_id: 'attempt_1' }), event(4, { attempt_id: 'attempt_2' })],
        null,
      );
    }) as typeof fetch;
    const cursor = createTaskEventCursor(() => 'token', fetcher);
    const first = await cursor.read('task_1');
    expect(first.status).toBe('ready');
    if (first.status !== 'ready') return;
    expect(first.data.events.map((item) => item.sequence)).toEqual([1, 2]);
    expect(first.data.nextCursor).toBe('cursor_2');

    const second = await cursor.read('task_1');
    expect(second.status).toBe('ready');
    if (second.status !== 'ready') return;
    expect(second.data.events.map((item) => item.sequence)).toEqual([3]);
    expect(second.data.events[0].attemptId).toBe('attempt_2');
    expect(cursor.state().latestAttemptId).toBe('attempt_2');

    const third = await cursor.read('task_1');
    expect(third.status).toBe('ready');
    if (third.status !== 'ready') return;
    expect(third.data.events.map((item) => item.sequence)).toEqual([4]);
    expect(calls).toEqual([
      '/api/v2/tasks/task_1/events?after_sequence=0',
      '/api/v2/tasks/task_1/events?cursor=cursor_2',
      '/api/v2/tasks/task_1/events?after_sequence=3',
    ]);
  });

  it('discards a stale cursor on 409/409001 and resumes once from the authoritative snapshot sequence', async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string) => {
      calls.push(String(url));
      if (calls.length === 1) return eventPage([event(1)], 'stale_cursor');
      if (calls.length === 2) return conflict();
      if (calls.length === 3) return taskSnapshot(5, { attempt_id: 'attempt_2', version: 'v2' });
      return eventPage([
        event(4, { attempt_id: 'attempt_1', version: 'v1' }),
        event(5, { attempt_id: 'attempt_2', version: 'v2' }),
        event(6, { attempt_id: 'attempt_2', version: 'v2' }),
      ]);
    }) as typeof fetch;
    const cursor = createTaskEventCursor(() => 'token', fetcher);
    const first = await cursor.read('task_1');
    expect(first.status).toBe('ready');
    const recovered = await cursor.read('task_1');
    expect(recovered.status).toBe('ready');
    if (recovered.status !== 'ready') return;
    expect(recovered.data.events.map((item) => item.sequence)).toEqual([6]);
    expect(recovered.data.events[0].attemptId).toBe('attempt_2');
    expect(recovered.data.recoveredFromSequence).toBe(5);
    expect(cursor.state().lastRecoveredFrom).toBe(5);
    expect(cursor.state().latestAttemptId).toBe('attempt_2');
    expect(calls).toEqual([
      '/api/v2/tasks/task_1/events?after_sequence=0',
      '/api/v2/tasks/task_1/events?cursor=stale_cursor',
      '/api/v2/tasks/task_1',
      '/api/v2/tasks/task_1/events?after_sequence=5',
    ]);
  });

  it('prompts on a second unrecoverable cursor instead of retrying with the old cursor or inventing an empty page', async () => {
    let count = 0;
    const fetcher = (async (url: string) => {
      count += 1;
      if (count === 1) return eventPage([event(1)], 'stale_cursor');
      if (count === 2 || count === 4) return conflict();
      return taskSnapshot(5);
    }) as typeof fetch;
    const cursor = createTaskEventCursor(() => 'token', fetcher);
    await cursor.read('task_1');
    const failed = await cursor.read('task_1');
    expect(failed.status).toBe('dependencyError');
    expect(failed.message).toContain('再次不可续读');
    expect(cursor.state().cursor).toBeNull();
    expect(cursor.state().afterSequence).toBe(1);
    expect(count).toBe(4);
    const again = await cursor.read('task_1');
    expect(again.status).toBe('dependencyError');
    expect(count).toBe(5);
  });

  it('resets cursor state when switching tasks or generations', async () => {
    const fetcher = (async (url: string) => {
      const taskId = String(url).match(/tasks\/([^/]+)\/events/)?.[1] ?? 'task_1';
      return eventPage([event(1, { task_id: taskId })], 'cursor_1');
    }) as typeof fetch;
    const cursor = createTaskEventCursor(() => 'token', fetcher);
    await cursor.read('task_1');
    expect(cursor.state().afterSequence).toBe(1);
    await cursor.read('task_2');
    expect(cursor.state()).toMatchObject({ afterSequence: 1, seenEventIds: ['event_1'] });
    cursor.reset();
    expect(cursor.state()).toMatchObject({ afterSequence: 0, cursor: null, seenEventIds: [] });
  });

  it('exposes event continuation through the task port without claiming artifact access', async () => {
    const fetcher = (async () =>
      eventPage([event(1), event(2, { attempt_id: 'attempt_2' })])) as typeof fetch;
    const port = createTaskAdapter(() => 'token', fetcher);
    expect(port.artifactsAvailable).toBe(false);
    const state = await port.getEvents('task_1', { afterSequence: 0 });
    expect(state.status).toBe('ready');
    if (state.status !== 'ready') return;
    expect(state.data.events.map((item) => item.eventId)).toEqual(['event_1', 'event_2']);
    expect(state.data.events[1].attemptId).toBe('attempt_2');
  });
});

describe('task orchestration', () => {
  it('previews with zero side effects and blocks submission when a mode is unwired or issues exist', async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push(String(url));
      expect(new Headers(init?.headers).has('Idempotency-Key')).toBe(false);
      return previewReply();
    }) as typeof fetch;
    const port = createTaskAdapter(() => 'token', fetcher);
    const orchestration = createTaskOrchestration(port);
    const preview = await orchestration.preview(taskInput);
    expect(preview.status).toBe('ready');
    if (preview.status !== 'ready') return;
    expect(preview.data.previewDigest).toBe(previewDigest);
    expect(preview.data.canConfirm).toBe(true);
    expect(calls).toEqual(['/api/v2/task-drafts/preview']);

    const changed: TaskInput = { ...taskInput, instruction: '擅自修改的内容' };
    expect((await orchestration.confirm(preview.data, changed, 'LOCAL')).status).toBe(
      'unconnected',
    );
    expect((await orchestration.confirm(preview.data, taskInput, 'BACKGROUND')).status).toBe(
      'unconnected',
    );
    expect(calls).toEqual(['/api/v2/task-drafts/preview']);

    const blockedFetcher = (async () =>
      previewReply({
        input: { ...wireInput, execution_mode: 'BACKGROUND' },
        allowed_execution_modes: ['LOCAL', 'BACKGROUND'],
        blocking_issues: [{ kind: 'BUDGET', message: '额度不足' }],
      })) as typeof fetch;
    const blocked = await createTaskOrchestration(
      createTaskAdapter(() => 'token', blockedFetcher),
    ).preview({ ...taskInput, executionMode: 'BACKGROUND' });
    expect(blocked.status).toBe('ready');
    if (blocked.status !== 'ready') return;
    expect(blocked.data.canConfirm).toBe(false);
  });

  it('keeps a valid preview unusable after expiry or blocking permissions', async () => {
    const fetcher = (async () =>
      previewReply({
        missing_permissions: ['task.create'],
        blocking_issues: [{ kind: 'BUDGET', message: '额度不足' }],
      })) as typeof fetch;
    const orchestration = createTaskOrchestration(createTaskAdapter(() => 'token', fetcher));
    const preview = await orchestration.preview(taskInput);
    expect(preview.status).toBe('ready');
    if (preview.status !== 'ready') return;
    expect(preview.data.canConfirm).toBe(false);
    expect((await orchestration.confirm(preview.data, taskInput, 'LOCAL')).status).toBe(
      'unconnected',
    );

    const expired: TaskPreview = {
      ...preview.data,
      canConfirm: true,
      expiresAt: '2000-01-01T00:00:00Z',
    };
    expect((await orchestration.confirm(expired, taskInput, 'LOCAL')).status).toBe('unconnected');
  });

  it('splits the 202 receipt and reads the original task directly without treating acceptance as completion', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/task-drafts/preview')) return previewReply();
      if (String(url) === '/api/v2/tasks' && init?.method === 'POST') return acceptedReply();
      if (String(url) === '/api/v2/tasks/task_1')
        return json(envelope({ id: 'task_1', status: 'QUEUED', snapshot_sequence: 1 }));
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const orchestration = createTaskOrchestration(
      createTaskAdapter(() => 'token', fetcher),
      {
        createKey: () => 'idem-submit-1',
      },
    );
    const preview = await orchestration.preview(taskInput);
    if (preview.status !== 'ready') throw new Error('preview failed');
    const confirmed = await orchestration.confirm(preview.data, taskInput, 'LOCAL');
    expect(confirmed.status).toBe('ready');
    if (confirmed.status !== 'ready') return;
    expect(confirmed.data).toMatchObject({
      operationId: 'op_1',
      taskId: 'task_1',
      location: '/api/v2/task-operations/op_1',
      status: 'QUEUED',
      submissionKey: 'idem-submit-1',
      uncertain: false,
    });
    expect(confirmed.data.verifiedTask?.status).toBe('QUEUED');
    expect(calls.map((call) => call.url)).toEqual([
      '/api/v2/task-drafts/preview',
      '/api/v2/tasks',
      '/api/v2/tasks/task_1',
    ]);
    const submitBody = JSON.parse(String(calls[1].init?.body));
    expect(submitBody).toEqual({ input: wireInput, preview_digest: previewDigest });
    expect(new Headers(calls[1].init?.headers).get('Idempotency-Key')).toBe('idem-submit-1');
  });

  it('replays a lost submission response with the same key and never creates a second task', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let submitted = false;
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/task-drafts/preview')) return previewReply();
      if (String(url) === '/api/v2/tasks' && init?.method === 'POST') {
        if (!submitted) {
          submitted = true;
          throw new Error('response lost');
        }
        return acceptedReply();
      }
      if (String(url) === '/api/v2/tasks/task_1')
        return json(envelope({ id: 'task_1', status: 'QUEUED', snapshot_sequence: 1 }));
      if (String(url) === '/api/v2/task-operations/op_1')
        return json(envelope({ id: 'op_1', task_id: 'task_1', status: 'QUEUED' }));
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const orchestration = createTaskOrchestration(
      createTaskAdapter(() => 'token', fetcher),
      {
        createKey: () => 'idem-submit-1',
      },
    );
    const preview = await orchestration.preview(taskInput);
    if (preview.status !== 'ready') throw new Error('preview failed');
    const lost = await orchestration.confirm(preview.data, taskInput, 'LOCAL');
    expect(lost.status).toBe('dependencyError');
    expect(orchestration.pending).toMatchObject({ submissionKey: 'idem-submit-1', previewDigest });

    // 重启后恢复待核对记录，按原键安全重放，不换键、不改输入。
    const restarted = createTaskOrchestration(createTaskAdapter(() => 'token', fetcher));
    restarted.restorePending(orchestration.pending);
    const recovered = await restarted.reconcile();
    expect(recovered.status).toBe('ready');
    const submits = calls.filter(
      (call) => call.url === '/api/v2/tasks' && call.init?.method === 'POST',
    );
    expect(submits).toHaveLength(2);
    expect(submits[0].init?.body).toBe(submits[1].init?.body);
    expect(new Headers(submits[0].init?.headers).get('Idempotency-Key')).toBe(
      new Headers(submits[1].init?.headers).get('Idempotency-Key'),
    );

    // 已确认回执后再核对，只读操作接口，不发出新写。
    const readOnly = await restarted.reconcile();
    expect(readOnly.status).toBe('ready');
    expect(
      calls.filter((call) => call.url === '/api/v2/tasks' && call.init?.method === 'POST'),
    ).toHaveLength(2);
    expect(calls.some((call) => call.url === '/api/v2/task-operations/op_1')).toBe(true);
  });

  it('deduplicates repeated cancel clicks and never claims cancellation settled the task or usage', async () => {
    let cancelCalls = 0;
    const fetcher = (async (url: string) => {
      if (String(url) === '/api/v2/tasks/task_1/cancellations') {
        cancelCalls += 1;
        return json(envelope({ id: 'op_cancel', status: 'CANCEL_REQUESTED' }), 202, {
          Location: '/api/v2/task-operations/op_cancel',
        });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const orchestration = createTaskOrchestration(createTaskAdapter(() => 'token', fetcher));
    const first = await orchestration.cancel('task_1');
    const second = await orchestration.cancel('task_1');
    const third = await orchestration.cancel('task_1');
    expect(cancelCalls).toBe(1);
    expect(first).toEqual({
      status: 'ready',
      data: { accepted: true, status: 'CANCEL_REQUESTED', settled: false },
    });
    expect(second).toEqual({
      status: 'ready',
      data: { accepted: false, status: 'CANCEL_REQUESTED', settled: false },
    });
    expect(third).toEqual(second);
  });

  it('marks continuations, artifacts and access tickets unconnected with zero outbound requests', async () => {
    const fetcher = (async () => {
      throw new Error('zero outbound expected');
    }) as typeof fetch;
    const orchestration = createTaskOrchestration(createTaskAdapter(() => 'token', fetcher));
    expect((await orchestration.continueTask('task_1', taskInput)).status).toBe('unconnected');
    expect(orchestration.artifacts().status).toBe('unconnected');
    expect(orchestration.accessTicket().status).toBe('unconnected');
    expect(orchestration.artifacts()).not.toHaveProperty('data');
    expect(planContinuation('task_1', [ref], taskInput)).toEqual({
      mode: 'new-root',
      parentTaskId: 'task_1',
      parentArtifactRefs: [ref],
      input: taskInput,
    });
    expect(planExecutionRetry('task_1', taskInput)).toEqual({
      mode: 'same-root',
      rootTaskId: 'task_1',
      input: taskInput,
    });
  });
});
