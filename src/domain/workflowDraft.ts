// The executable document is independent of designer-only coordinates.
export type WorkflowNode = {
  id: string;
  type: string;
  node_version: string;
  [field: string]: unknown;
};
export type WorkflowEdge = { source: string; target: string; [field: string]: unknown };
export type WorkflowDefinition = {
  schema_version: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  [field: string]: unknown;
};
export type WorkflowPosition = { x: number; y: number };
export type WorkflowDraft = {
  definition: WorkflowDefinition;
  layout: ReadonlyMap<string, WorkflowPosition>;
};
export const studioKinds = { start: '开始', mcp_tool: 'MCP 工具', end: '结束' } as const;
export type StudioKind = keyof typeof studioKinds;
export const edgeKey = (edge: WorkflowEdge) => JSON.stringify([edge.source, edge.target]);

export function moveWorkflowNode(
  draft: WorkflowDraft,
  id: string,
  position: WorkflowPosition,
): WorkflowDraft {
  if (
    !draft.definition.nodes.some((node) => node.id === id) ||
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y)
  )
    return draft;
  return { ...draft, layout: new Map(draft.layout).set(id, position) };
}

export function addWorkflowNode(draft: WorkflowDraft, kind: StudioKind, id: string): WorkflowDraft {
  const { definition } = draft;
  if (
    !id ||
    definition.nodes.some((node) => node.id === id || (kind !== 'mcp_tool' && node.type === kind))
  )
    return draft;
  return moveWorkflowNode(
    {
      ...draft,
      definition: {
        ...definition,
        nodes: [...definition.nodes, { id, type: kind, node_version: '1' }],
      },
    },
    id,
    { x: 48 + Math.min(definition.nodes.length, 4) * 25, y: 45 + definition.nodes.length * 80 },
  );
}

export function removeWorkflowNode(draft: WorkflowDraft, id: string): WorkflowDraft {
  const { definition } = draft;
  const layout = new Map(draft.layout);
  layout.delete(id);
  return {
    layout,
    definition: {
      ...definition,
      nodes: definition.nodes.filter((node) => node.id !== id),
      edges: definition.edges.filter((edge) => edge.source !== id && edge.target !== id),
    },
  };
}

export function workflowConnectionError(
  definition: WorkflowDefinition,
  source: string,
  target: string,
): string | undefined {
  const from = definition.nodes.find((node) => node.id === source);
  const to = definition.nodes.find((node) => node.id === target);
  if (!from || !to || source === target || from.type === 'end' || to.type === 'start')
    return '请选择有效的输出和输入节点。';
  if (definition.edges.some((edge) => edge.source === source && edge.target === target))
    return '此连线已存在。';
  const pending = [target],
    seen = new Set<string>();
  while (pending.length) {
    const node = pending.pop()!;
    if (node === source) return 'W0 草稿不支持循环连线。';
    if (seen.has(node)) continue;
    seen.add(node);
    for (const edge of definition.edges) if (edge.source === node) pending.push(edge.target);
  }
}

export function connectWorkflowNodes(
  draft: WorkflowDraft,
  source: string,
  target: string,
): WorkflowDraft {
  if (workflowConnectionError(draft.definition, source, target)) return draft;
  return {
    ...draft,
    definition: { ...draft.definition, edges: [...draft.definition.edges, { source, target }] },
  };
}

export function removeWorkflowEdge(draft: WorkflowDraft, id: string): WorkflowDraft {
  return {
    ...draft,
    definition: {
      ...draft.definition,
      edges: draft.definition.edges.filter((edge) => edgeKey(edge) !== id),
    },
  };
}
