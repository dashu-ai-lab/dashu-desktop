import type { WorkflowDefinition, WorkflowDraft, WorkflowPosition } from '../domain/workflowDraft';
import { isValidDigest, isValidUuid } from '../domain/validators';

// Transport is supplied by the native bridge, never by a credential-bearing Webview fetch.
export type WorkflowRequest = {
  method: 'GET' | 'PUT';
  path: string;
  query?: { limit: number; cursor?: string };
  headers?: { 'If-Match': string; 'Idempotency-Key': string; 'Content-Type': 'application/json' };
  body?: string;
};
export type WorkflowResponse = { status: number; etag?: string; body: unknown };
export type WorkflowSummary = {
  workflow_id: string;
  name: string;
  owner_ref: string;
  status: 'ACTIVE' | 'ARCHIVED';
  updated_at: string;
};
export type WorkflowPage = { items: WorkflowSummary[]; nextCursor: string | null };
export type WorkflowRevision = { revision: string; digest: string; etag: string };
export type OpenWorkflow = {
  summary: WorkflowSummary;
  version: WorkflowRevision;
  draft: WorkflowDraft;
  layout: Record<string, unknown>;
  editableGraph: boolean;
};
export type SaveWorkflow = { id: string; etag: string; key: string; body: string };
export type WorkflowFailure =
  'conflict' | 'denied' | 'missing' | 'unavailable' | 'invalid' | 'rejected' | 'unknown';
export class WorkflowError extends Error {
  constructor(readonly reason: WorkflowFailure) {
    super(reason);
  }
}
const route = '/api/v2/workflow-definitions';
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const uuid = isValidUuid;
const strongTag = (value: unknown): value is string =>
  typeof value === 'string' && /^"[\x21\x23-\x7e]+"$/.test(value);
const invalid = (): never => {
  throw new WorkflowError('invalid');
};

function summary(value: unknown): WorkflowSummary {
  if (
    !record(value) ||
    !uuid(value.workflow_id) ||
    !text(value.name) ||
    !text(value.owner_ref) ||
    !(value.status === 'ACTIVE' || value.status === 'ARCHIVED') ||
    !text(value.updated_at)
  )
    return invalid();
  return {
    workflow_id: value.workflow_id,
    name: value.name,
    owner_ref: value.owner_ref,
    status: value.status,
    updated_at: value.updated_at,
  };
}
function version(data: Record<string, unknown>, etag: unknown): WorkflowRevision {
  if (
    !strongTag(etag) ||
    typeof data.revision !== 'string' ||
    !/^[1-9][0-9]*$/.test(data.revision) ||
    !isValidDigest(data.draft_digest)
  )
    return invalid();
  return { revision: data.revision, digest: data.draft_digest, etag };
}
function draftPath(id: string) {
  if (!uuid(id)) return invalid();
  return `${route}/${id}/draft`;
}
function parseDraft(data: Record<string, unknown>, id: string, etag: unknown): OpenWorkflow {
  const meta = summary(data),
    dsl = data.dsl,
    layout = data.layout;
  if (
    meta.workflow_id !== id ||
    !record(dsl) ||
    dsl.workflow_id !== id ||
    !text(dsl.schema_version) ||
    !record(dsl.inputs) ||
    !record(dsl.outputs) ||
    !record(dsl.policy) ||
    !Array.isArray(dsl.nodes) ||
    !Array.isArray(dsl.edges) ||
    !record(layout)
  )
    return invalid();
  const ids = new Set<string>();
  let editableGraph = dsl.schema_version === '1.0';
  for (const node of dsl.nodes) {
    if (
      !record(node) ||
      !text(node.id) ||
      !text(node.type) ||
      !text(node.node_version) ||
      ids.has(node.id)
    )
      return invalid();
    ids.add(node.id);
    if (!['start', 'end', 'mcp_tool'].includes(node.type) || node.node_version !== '1')
      editableGraph = false;
  }
  const edges = new Set<string>();
  for (const edge of dsl.edges) {
    if (
      !record(edge) ||
      !text(edge.source) ||
      !text(edge.target) ||
      !ids.has(edge.source) ||
      !ids.has(edge.target)
    )
      return invalid();
    const key = JSON.stringify([edge.source, edge.target]);
    if (edges.has(key) || 'source_port' in edge || 'target_port' in edge) editableGraph = false;
    edges.add(key);
  }
  const positions = new Map<string, WorkflowPosition>();
  if ('nodes' in layout) {
    if (!record(layout.nodes)) return invalid();
    for (const [nodeId, point] of Object.entries(layout.nodes)) {
      if (
        !record(point) ||
        typeof point.x !== 'number' ||
        !Number.isFinite(point.x) ||
        typeof point.y !== 'number' ||
        !Number.isFinite(point.y)
      )
        return invalid();
      if (ids.has(nodeId)) positions.set(nodeId, { x: point.x, y: point.y });
    }
  }
  return {
    summary: meta,
    version: version(data, etag),
    draft: { definition: dsl as WorkflowDefinition, layout: positions },
    layout,
    editableGraph,
  };
}

export function prepareWorkflowSave(
  open: OpenWorkflow,
  draft: WorkflowDraft,
  key: string,
): SaveWorkflow {
  const id = open.summary.workflow_id;
  if (
    !open.editableGraph ||
    open.summary.status !== 'ACTIVE' ||
    draft.definition.workflow_id !== id ||
    !text(key)
  )
    return invalid();
  const original = record(open.layout.nodes) ? open.layout.nodes : {};
  const nodes = Object.fromEntries(
    draft.definition.nodes.flatMap(({ id }) => {
      const position = draft.layout.get(id);
      const prior = Object.hasOwn(original, id) ? original[id] : undefined;
      return position ? [[id, { ...(record(prior) ? prior : {}), ...position }]] : [];
    }),
  );
  return {
    id,
    etag: open.version.etag,
    key,
    body: JSON.stringify({ dsl: draft.definition, layout: { ...open.layout, nodes } }),
  };
}

export function createWorkflowDefinitions(
  transport: (request: WorkflowRequest) => Promise<WorkflowResponse>,
) {
  async function send(request: WorkflowRequest) {
    let reply: WorkflowResponse;
    try {
      reply = await transport(request);
    } catch {
      throw new WorkflowError(request.method === 'PUT' ? 'unknown' : 'unavailable');
    }
    const body = record(reply.body) ? reply.body : {};
    if (reply.status !== 200 || body.code !== 0 || !record(body.data)) {
      if (
        request.method === 'PUT' &&
        ((reply.status >= 200 && reply.status < 300) || reply.status >= 500)
      )
        throw new WorkflowError('unknown');
      if (reply.status === 412 && body.code === 412001) throw new WorkflowError('conflict');
      if (reply.status === 401 || reply.status === 403) throw new WorkflowError('denied');
      if (reply.status === 404 && body.code === 404001 && request.path !== route)
        throw new WorkflowError('missing');
      throw new WorkflowError(
        reply.status === 404 || reply.status >= 500
          ? 'unavailable'
          : reply.status === 200
            ? 'invalid'
            : 'rejected',
      );
    }
    return { data: body.data, etag: reply.etag };
  }
  return {
    async list(cursor?: string): Promise<WorkflowPage> {
      const { data } = await send({
        method: 'GET',
        path: route,
        query: { limit: 20, ...(cursor ? { cursor } : {}) },
      });
      if (
        !Array.isArray(data.items) ||
        !(data.next_cursor === null || text(data.next_cursor)) ||
        (cursor && cursor === data.next_cursor)
      )
        return invalid();
      const items = data.items.map(summary);
      if (items.length > 20 || new Set(items.map((item) => item.workflow_id)).size !== items.length)
        return invalid();
      return { items, nextCursor: data.next_cursor };
    },
    async open(id: string): Promise<OpenWorkflow> {
      const { data, etag } = await send({ method: 'GET', path: draftPath(id) });
      return parseDraft(data, id, etag);
    },
    async save(intent: SaveWorkflow): Promise<WorkflowRevision> {
      if (!strongTag(intent.etag) || !text(intent.key)) return invalid();
      const { data, etag } = await send({
        method: 'PUT',
        path: draftPath(intent.id),
        headers: {
          'Content-Type': 'application/json',
          'If-Match': intent.etag,
          'Idempotency-Key': intent.key,
        },
        body: intent.body,
      });
      try {
        if (!uuid(data.operation_id) || etag === intent.etag) return invalid();
        return version(data, etag);
      } catch {
        throw new WorkflowError('unknown');
      }
    },
  };
}
export type WorkflowDefinitions = ReturnType<typeof createWorkflowDefinitions>;

export function workflowNativeOperation(request: WorkflowRequest) {
  if (request.path === route && request.method === 'GET')
    return { kind: 'list', cursor: request.query?.cursor ?? null } as const;
  const id = request.path.slice(route.length + 1, -'/draft'.length);
  if (!uuid(id) || request.path !== draftPath(id)) return invalid();
  if (request.method === 'GET') return { kind: 'open', id } as const;
  if (!request.headers || !request.body) return invalid();
  return {
    kind: 'save',
    id,
    etag: request.headers['If-Match'],
    key: request.headers['Idempotency-Key'],
    body: request.body,
  } as const;
}
