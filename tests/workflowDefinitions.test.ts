import { describe, expect, it, vi } from 'vitest';
import {
  createWorkflowDefinitions,
  prepareWorkflowSave,
  type WorkflowRequest,
  type WorkflowResponse,
} from '../src/application/workflowDefinitions';
import { moveWorkflowNode } from '../src/domain/workflowDraft';

const id = '65e81382-8acd-4a86-b05e-64605431d06b',
  operation = '344ad48f-a845-429d-ae5b-53555f0c50ed';
const digest = `sha256:${'a'.repeat(64)}`;
const metadata = {
  workflow_id: id,
  name: '受管流程',
  owner_ref: 'project:example',
  status: 'ACTIVE',
  updated_at: '2026-12-22T00:00:00Z',
};
const dsl = {
  workflow_id: id,
  schema_version: '1.0',
  inputs: {},
  outputs: {},
  policy: {},
  nodes: [{ id: 'start-1', type: 'start', node_version: '1' }],
  edges: [],
};
const serverDraft = {
  ...metadata,
  revision: '9007199254740993',
  draft_digest: digest,
  dsl,
  layout: { nodes: { 'start-1': { x: 10, y: 20, width: 80 } }, viewport: { x: 0, y: 0, zoom: 1 } },
};
const ok = (data: unknown, etag?: string): WorkflowResponse => ({
  status: 200,
  etag,
  body: { code: 0, message: 'success', data },
});
const failed = (status: number, code: number): WorkflowResponse => ({
  status,
  body: { code, data: null },
});

describe('Workflow Definition v2 frontend contract', () => {
  it('lists with the opaque cursor and distinguishes unavailable from an authorized empty list', async () => {
    const wire = vi
      .fn<(request: WorkflowRequest) => Promise<WorkflowResponse>>()
      .mockResolvedValueOnce(ok({ items: [metadata], next_cursor: 'a+/=' }))
      .mockResolvedValueOnce(ok({ items: [], next_cursor: null }))
      .mockResolvedValueOnce(failed(404, 404001));
    const api = createWorkflowDefinitions(wire);
    expect((await api.list()).items[0].workflow_id).toBe(id);
    await expect(api.list('a+/=')).resolves.toEqual({ items: [], nextCursor: null });
    expect(wire.mock.calls[1][0]).toEqual({
      method: 'GET',
      path: '/api/v2/workflow-definitions',
      query: { limit: 20, cursor: 'a+/=' },
    });
    await expect(api.list()).rejects.toMatchObject({ reason: 'unavailable' });
  });
  it('reopens a draft and preserves layout options and exact revision precision during save', async () => {
    const wire = vi
      .fn<(request: WorkflowRequest) => Promise<WorkflowResponse>>()
      .mockResolvedValueOnce(ok(serverDraft, '"draft-1"'))
      .mockResolvedValueOnce(
        ok(
          { operation_id: operation, revision: '9007199254740994', draft_digest: digest },
          '"draft-2"',
        ),
      );
    const api = createWorkflowDefinitions(wire),
      open = await api.open(id);
    expect(open.version.revision).toBe('9007199254740993');
    const updated = moveWorkflowNode(open.draft, 'start-1', { x: 42, y: 23 });
    const intent = prepareWorkflowSave(open, updated, 'write-1');
    expect(JSON.parse(intent.body)).toEqual({
      dsl,
      layout: { ...serverDraft.layout, nodes: { 'start-1': { x: 42, y: 23, width: 80 } } },
    });
    await expect(api.save(intent)).resolves.toEqual({
      revision: '9007199254740994',
      digest,
      etag: '"draft-2"',
    });
    expect(wire.mock.calls[1][0]).toEqual({
      method: 'PUT',
      path: `/api/v2/workflow-definitions/${id}/draft`,
      headers: {
        'If-Match': '"draft-1"',
        'Idempotency-Key': 'write-1',
        'Content-Type': 'application/json',
      },
      body: intent.body,
    });
  });
  it('never retries automatically, preserves an original intent for explicit retry and reports conflict', async () => {
    const wire = vi
      .fn<(request: WorkflowRequest) => Promise<WorkflowResponse>>()
      .mockResolvedValueOnce(ok(serverDraft, '"draft-1"'))
      .mockRejectedValueOnce(new Error('connection closed'))
      .mockResolvedValueOnce(failed(412, 412001));
    const api = createWorkflowDefinitions(wire),
      open = await api.open(id);
    const intent = prepareWorkflowSave(open, open.draft, 'write-1');
    await expect(api.save(intent)).rejects.toMatchObject({ reason: 'unknown' });
    expect(wire).toHaveBeenCalledTimes(2);
    await expect(api.save(intent)).rejects.toMatchObject({ reason: 'conflict' });
    expect(wire.mock.calls[1][0]).toEqual(wire.mock.calls[2][0]);
  });
  it('rejects malformed version evidence and does not edit port graphs outside this editor subset', async () => {
    const wire = vi
      .fn<(request: WorkflowRequest) => Promise<WorkflowResponse>>()
      .mockResolvedValueOnce(ok(serverDraft, 'W/"draft-1"'))
      .mockResolvedValueOnce(
        ok(
          {
            ...serverDraft,
            dsl: { ...dsl, edges: [{ source: 'start-1', target: 'start-1', source_port: 'out' }] },
          },
          '"draft-1"',
        ),
      )
      .mockResolvedValueOnce(ok(serverDraft, '"draft-1"'))
      .mockResolvedValueOnce(ok({ operation_id: operation, revision: '3', draft_digest: digest }));
    const api = createWorkflowDefinitions(wire);
    await expect(api.open('../other')).rejects.toMatchObject({ reason: 'invalid' });
    await expect(api.open(id)).rejects.toMatchObject({ reason: 'invalid' });
    const unsupported = await api.open(id);
    expect(unsupported.editableGraph).toBe(false);
    expect(() => prepareWorkflowSave(unsupported, unsupported.draft, 'write-1')).toThrow();
    const open = await api.open(id);
    await expect(api.save(prepareWorkflowSave(open, open.draft, 'write-2'))).rejects.toMatchObject({
      reason: 'unknown',
    });
  });
});
