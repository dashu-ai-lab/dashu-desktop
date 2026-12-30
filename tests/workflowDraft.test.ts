import { describe, expect, it } from 'vitest';
import {
  addWorkflowNode,
  connectWorkflowNodes,
  edgeKey,
  moveWorkflowNode,
  removeWorkflowEdge,
  removeWorkflowNode,
  type WorkflowDraft,
} from '../src/domain/workflowDraft';

const empty = (): WorkflowDraft => ({
  definition: { schema_version: '1.0', nodes: [], edges: [] },
  layout: new Map(),
});
const graph = () =>
  addWorkflowNode(
    addWorkflowNode(
      addWorkflowNode(addWorkflowNode(empty(), 'start', 'start'), 'mcp_tool', 'tool'),
      'mcp_tool',
      'second',
    ),
    'end',
    'end',
  );

describe('workflow studio draft', () => {
  it('keeps DSL and layout separate and preserves execution fields when editing', () => {
    const draft = graph();
    const tool = draft.definition.nodes.find((node) => node.id === 'tool')!;
    const resource_ref = { resource_id: 'resource', version: '2', action: 'read' };
    const definition = {
      ...draft.definition,
      policy: { mode: 'test' },
      nodes: draft.definition.nodes.map((node) =>
        node === tool ? { ...node, resource_ref } : node,
      ),
      edges: [{ source: 'start', target: 'tool', metadata: { tag: 'keep' } }],
    };
    const moved = moveWorkflowNode({ ...draft, definition }, 'tool', { x: 180, y: 110 });
    expect(moved.definition).toBe(definition);
    expect(moved.layout.get('tool')).toEqual({ x: 180, y: 110 });
    expect(draft.layout.get('tool')).not.toEqual({ x: 180, y: 110 });
    const updated = connectWorkflowNodes(moved, 'tool', 'end');
    expect(updated.definition.policy).toEqual({ mode: 'test' });
    expect(updated.definition.nodes.find((node) => node.id === 'tool')?.resource_ref).toEqual(
      resource_ref,
    );
    expect(updated.definition.edges[0]).toBe(definition.edges[0]);
  });
  it('rejects duplicate boundary nodes, bad directions, duplicate edges and cycles', () => {
    let draft = graph();
    expect(addWorkflowNode(draft, 'start', 'other-start')).toBe(draft);
    expect(addWorkflowNode(draft, 'end', 'other-end')).toBe(draft);
    expect(addWorkflowNode(draft, 'mcp_tool', 'tool')).toBe(draft);
    draft = connectWorkflowNodes(connectWorkflowNodes(draft, 'start', 'tool'), 'tool', 'second');
    for (const [from, to] of [
      ['start', 'tool'],
      ['end', 'tool'],
      ['tool', 'start'],
      ['second', 'tool'],
      ['tool', 'tool'],
      ['missing', 'end'],
    ]) {
      expect(connectWorkflowNodes(draft, from, to)).toBe(draft);
    }
  });
  it('removes incident edges and layout without changing another workspace draft', () => {
    const draft = connectWorkflowNodes(
      connectWorkflowNodes(connectWorkflowNodes(graph(), 'start', 'tool'), 'tool', 'second'),
      'second',
      'end',
    );
    const next = removeWorkflowNode(draft, 'tool');
    expect(next.layout.has('tool')).toBe(false);
    expect(next.definition.edges).toEqual([{ source: 'second', target: 'end' }]);
    expect(removeWorkflowEdge(next, edgeKey(next.definition.edges[0])).definition.edges).toEqual(
      [],
    );
    expect(draft.definition.edges).toHaveLength(3);
    expect(empty().definition.nodes).toEqual([]);
  });
});
