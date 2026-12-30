import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Background, Controls, MarkerType, ReactFlow, type Node, type Edge } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  addWorkflowNode,
  connectWorkflowNodes,
  edgeKey,
  moveWorkflowNode,
  removeWorkflowEdge,
  removeWorkflowNode,
  studioKinds,
  workflowConnectionError,
  type StudioKind,
  type WorkflowDraft,
} from '../domain/workflowDraft';

import {
  prepareWorkflowSave,
  WorkflowError,
  type OpenWorkflow,
  type SaveWorkflow,
  type WorkflowDefinitions,
  type WorkflowFailure,
  type WorkflowPage,
} from '../application/workflowDefinitions';

export function WorkflowWorkspace({
  render,
  tools,
  enabled = true,
  definitions,
}: {
  render?: (tab: 'available' | 'runs') => ReactNode;
  tools?: ReactNode;
  enabled?: boolean;
  definitions?: WorkflowDefinitions;
}) {
  const [tab, setTab] = useState<'available' | 'runs' | 'studio'>('available');
  const [localSketch, setLocalSketch] = useState(false);
  const tabs = [
    ['available', '可用流程'],
    ['runs', '运行记录'],
    ['studio', '创作台'],
  ] as const;
  const label = tabs.find(([value]) => tab === value)![1];
  return (
    <section className="stack" aria-label="流程编排">
      <div className="spread workflow-page-tools">
        <nav className="tabs" aria-label="工作流模块">
          {tabs.map(([value, name]) => (
            <button
              type="button"
              key={value}
              aria-pressed={tab === value}
              onClick={() => {
                if (value !== tab) setLocalSketch(false);
                setTab(value);
              }}
            >
              {name}
            </button>
          ))}
        </nav>
        {tools}
      </div>
      {tab === 'studio' ? (
        enabled ? (
          definitions ? (
            <>
              <button
                type="button"
                className="secondary"
                onClick={() => setLocalSketch(!localSketch)}
              >
                {localSketch ? '返回服务端定义（丢弃本机草图）' : '打开本机草图'}
              </button>
              {localSketch ? (
                <WorkflowStudio />
              ) : (
                <WorkflowDefinitionBrowser definitions={definitions} />
              )}
            </>
          ) : (
            <>
              <p role="status">流程定义服务尚未接入；以下仅供本机草拟。</p>
              <WorkflowStudio />
            </>
          )
        ) : (
          <p role="status">离线试用未开放创作台。</p>
        )
      ) : (
        (render?.(tab) ?? (
          <section className="card pad stack" aria-label={label}>
            <div className="spread">
              <h2>{label}</h2>
              {tab === 'available' && (
                <button type="button" className="primary" disabled>
                  发起流程
                </button>
              )}
            </div>
            <table className="managed-directory-table" aria-label={`${label}列表`}>
              <thead>
                <tr>
                  {(tab === 'available'
                    ? ['流程名称', '版本', '状态', '更新时间']
                    : ['流程名称', '实例 ID', '状态', '开始时间']
                  ).map((column) => (
                    <th key={column} scope="col">
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td colSpan={4} role="status">
                    尚未连接工作流服务，列表数据未读取。
                  </td>
                </tr>
              </tbody>
            </table>
          </section>
        ))
      )}
    </section>
  );
}

const errorLabels: Record<WorkflowFailure, string> = {
  conflict:
    '草稿已被更新。当前修改未覆盖服务器版本；返回定义列表重新打开前，请确认不再保留本页修改。',
  denied: '当前会话无法访问或办理该操作。',
  missing: '草稿不存在或已不可见。',
  unavailable: '流程定义服务未接入或暂不可用。',
  invalid: '服务返回的草稿或回执不符合接口约定。',
  rejected: '服务未接受该操作。',
  unknown: '保存结果待核对。留在本页可按原请求核对；离开后请先重新读取草稿。',
};
const failure = (error: unknown): WorkflowFailure =>
  error instanceof WorkflowError ? error.reason : 'unavailable';

export function WorkflowDefinitionBrowser({ definitions }: { definitions: WorkflowDefinitions }) {
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [page, setPage] = useState<WorkflowPage>();
  const [selected, setSelected] = useState<string>();
  const [opened, setOpened] = useState<OpenWorkflow>();
  const [problem, setProblem] = useState<WorkflowFailure>();
  useEffect(() => {
    let current = true;
    if (selected)
      definitions.open(selected).then(
        (value) => {
          if (current) setOpened(value);
        },
        (error) => {
          if (current) setProblem(failure(error));
        },
      );
    else
      definitions.list(request.cursor).then(
        (value) => {
          if (current) setPage(value);
        },
        (error) => {
          if (current) setProblem(failure(error));
        },
      );
    return () => {
      current = false;
    };
  }, [definitions, request, selected]);
  function navigate(cursor?: string) {
    setOpened(undefined);
    setSelected(undefined);
    setProblem(undefined);
    setPage(undefined);
    setRequest({ cursor });
  }
  if (selected)
    return (
      <>
        <button type="button" className="secondary" onClick={() => navigate()}>
          返回定义列表（放弃本页未保存修改）
        </button>
        {problem ? (
          <p role="alert">{errorLabels[problem]}</p>
        ) : opened ? (
          <WorkflowStudio key={selected} remote={{ definitions, opened }} />
        ) : (
          <p role="status">正在读取草稿…</p>
        )}
      </>
    );
  return (
    <section className="card pad stack" aria-label="流程定义">
      <div className="spread">
        <h2>流程定义</h2>
        <button type="button" className="secondary" onClick={() => navigate()}>
          刷新
        </button>
      </div>
      {problem ? (
        <p role="alert">{errorLabels[problem]}</p>
      ) : page ? (
        <>
          {page.items.length ? (
            <ul>
              {page.items.map((item) => (
                <li key={item.workflow_id}>
                  <button
                    type="button"
                    className="subtle"
                    onClick={() => {
                      setSelected(item.workflow_id);
                      setProblem(undefined);
                    }}
                  >
                    {item.name}
                  </button>{' '}
                  · {item.status === 'ACTIVE' ? '活跃' : '已归档'}
                </li>
              ))}
            </ul>
          ) : (
            <p role="status">当前页没有可见的流程定义。</p>
          )}
          <div className="actions">
            {request.cursor && (
              <button type="button" className="secondary" onClick={() => navigate()}>
                返回首页
              </button>
            )}
            <button
              type="button"
              className="secondary"
              disabled={!page.nextCursor}
              onClick={() => navigate(page.nextCursor ?? undefined)}
            >
              下一页
            </button>
          </div>
        </>
      ) : (
        <p role="status">正在读取流程定义…</p>
      )}
    </section>
  );
}

export function WorkflowStudio({
  remote,
}: { remote?: { definitions: WorkflowDefinitions; opened: OpenWorkflow } } = {}) {
  const [draft, setDraft] = useState<WorkflowDraft>(
    () =>
      remote?.opened.draft ?? {
        definition: { schema_version: '1.0', nodes: [], edges: [] },
        layout: new Map(),
      },
  );
  const [baseline, setBaseline] = useState(draft);
  const [version, setVersion] = useState(remote?.opened.version);
  const [saving, setSaving] = useState(false);
  const [saveProblem, setSaveProblem] = useState<WorkflowFailure>();
  const [pending, setPending] = useState<SaveWorkflow>();
  const busy = useRef(false);
  const blocked = Boolean(
    remote &&
    (!remote.opened.editableGraph ||
      remote.opened.summary.status !== 'ACTIVE' ||
      saving ||
      pending ||
      saveProblem === 'conflict' ||
      saveProblem === 'denied' ||
      saveProblem === 'missing'),
  );
  const displayGraph = !remote || remote.opened.editableGraph;
  async function save() {
    if (!remote || !version || busy.current || (!pending && (blocked || draft === baseline)))
      return;
    busy.current = true;
    setSaving(true);
    setSaveProblem(undefined);
    setStatus('');
    let intent = pending;
    try {
      intent ??= prepareWorkflowSave(
        { ...remote.opened, version },
        draft,
        globalThis.crypto.randomUUID(),
      );
      setPending(intent);
      const saved = await remote.definitions.save(intent);
      setBaseline(draft);
      setVersion(saved);
      setPending(undefined);
      setStatus('草稿已保存。');
    } catch (error) {
      const reason = failure(error);
      setSaveProblem(reason);
      setPending(reason === 'unknown' ? intent : undefined);
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  const [selected, setSelected] = useState('');
  const [selectedEdge, setSelectedEdge] = useState('');
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const [status, setStatus] = useState('');
  const sequence = useRef(0);
  const current = draft.definition.nodes.find((node) => node.id === selected);
  const nodes: Node[] = draft.definition.nodes.map((node, index) => ({
    id: node.id,
    type: node.type === 'start' ? 'input' : node.type === 'end' ? 'output' : 'default',
    position: draft.layout.get(node.id) ?? {
      x: 40 + (index % 3) * 190,
      y: 40 + Math.floor(index / 3) * 90,
    },
    selected: node.id === selected,
    data: { label: studioKinds[node.type as StudioKind] ?? node.type },
  }));
  const edges: Edge[] = draft.definition.edges.map((edge) => ({
    id: edgeKey(edge),
    source: edge.source,
    target: edge.target,
    selected: edgeKey(edge) === selectedEdge,
    markerEnd: { type: MarkerType.ArrowClosed },
  }));
  function add(kind: StudioKind) {
    if (blocked) return;
    let id: string;
    do {
      id = `${kind}-${++sequence.current}`;
    } while (draft.definition.nodes.some((node) => node.id === id));
    setDraft((prev) => addWorkflowNode(prev, kind, id));
    setSelected(id);
    setSelectedEdge('');
    setStatus('');
  }
  function connect(from: string, to: string) {
    if (blocked) return;
    const error = workflowConnectionError(draft.definition, from, to);
    if (error) {
      setStatus(error);
      return;
    }
    setDraft((prev) => connectWorkflowNodes(prev, from, to));
    setStatus('已添加连线。');
  }
  function deleteSelection() {
    if (blocked) return;
    if (current) {
      setDraft((prev) => removeWorkflowNode(prev, current.id));
      setSelected('');
      if (source === current.id) setSource('');
      if (target === current.id) setTarget('');
    } else if (selectedEdge) {
      setDraft((prev) => removeWorkflowEdge(prev, selectedEdge));
      setSelectedEdge('');
    }
    setStatus('');
  }
  return (
    <section className="card pad stack" aria-label="大树创作台">
      <div className="spread">
        <h2>{remote?.opened.summary.name ?? '大树创作台'}</h2>
        <span className="pill">{version ? `草稿修订 ${version.revision}` : 'W0 · 内存草稿'}</span>
      </div>
      <p role="status">
        仅编辑流程结构，不读取企业资源。离开页面或切换会话后，未保存修改不会保留。
      </p>
      {remote?.opened.summary.status === 'ARCHIVED' && (
        <p role="status">此流程已归档，仅可查看。</p>
      )}
      {!displayGraph && (
        <p role="status">当前画布不支持此草稿的节点或端口，已禁用编辑及保存，避免覆盖原定义。</p>
      )}
      {saveProblem && <p role="alert">{errorLabels[saveProblem]}</p>}
      {displayGraph && (
        <>
          <div className="actions" aria-label="节点库">
            {(Object.entries(studioKinds) as [StudioKind, string][]).map(([kind, label]) => (
              <button
                type="button"
                className="secondary"
                key={kind}
                disabled={
                  blocked ||
                  (kind !== 'mcp_tool' && draft.definition.nodes.some((node) => node.type === kind))
                }
                onClick={() => add(kind)}
              >
                添加{label}
              </button>
            ))}
            <button
              type="button"
              className="secondary"
              disabled={blocked || (!current && !selectedEdge)}
              onClick={deleteSelection}
            >
              删除选中项
            </button>
          </div>
          <div className="workflow-studio-grid">
            <div className="workflow-studio-canvas" aria-label="流程画布">
              <ReactFlow
                nodes={nodes}
                edges={edges}
                deleteKeyCode={null}
                nodesDraggable={!blocked}
                nodesConnectable={!blocked}
                onNodesChange={(changes) => {
                  if (!blocked)
                    setDraft((prev) =>
                      changes.reduce(
                        (next, change) =>
                          change.type === 'position' && change.position
                            ? moveWorkflowNode(next, change.id, change.position)
                            : next,
                        prev,
                      ),
                    );
                }}
                onNodeClick={(_, node) => {
                  setSelected(node.id);
                  setSelectedEdge('');
                }}
                onEdgeClick={(_, edge) => {
                  setSelected('');
                  setSelectedEdge(edge.id);
                }}
                onPaneClick={() => {
                  setSelected('');
                  setSelectedEdge('');
                }}
                onConnect={(link) => connect(link.source, link.target)}
              >
                <Background />
                <Controls showInteractive={false} />
              </ReactFlow>
            </div>
            <aside className="stack" aria-label="节点配置">
              <h3>节点与连线</h3>
              <label>
                选中节点{' '}
                <select
                  value={selected}
                  onChange={(e) => {
                    setSelected(e.target.value);
                    setSelectedEdge('');
                  }}
                >
                  <option value="">请选择</option>
                  {nodes.map((node) => (
                    <option key={node.id} value={node.id}>
                      {String(node.data.label)} · {node.id}
                    </option>
                  ))}
                </select>
              </label>
              {current && (
                <small>
                  节点 ID：{current.id} · 类型版本：{current.node_version}
                </small>
              )}
              {current?.type === 'mcp_tool' && (
                <small>尚未接入授权资源选择，不能配置或调用 MCP。</small>
              )}
              <label>
                连线起点{' '}
                <select value={source} onChange={(e) => setSource(e.target.value)}>
                  <option value="">请选择</option>
                  {nodes
                    .filter((node) => node.type !== 'output')
                    .map((node) => (
                      <option key={node.id}>{node.id}</option>
                    ))}
                </select>
              </label>
              <label>
                连线终点{' '}
                <select value={target} onChange={(e) => setTarget(e.target.value)}>
                  <option value="">请选择</option>
                  {nodes
                    .filter((node) => node.type !== 'input')
                    .map((node) => (
                      <option key={node.id}>{node.id}</option>
                    ))}
                </select>
              </label>
              <button
                type="button"
                className="secondary"
                disabled={blocked || !source || !target}
                onClick={() => connect(source, target)}
              >
                添加连线
              </button>
              <label>
                选中连线{' '}
                <select
                  value={selectedEdge}
                  onChange={(e) => {
                    setSelectedEdge(e.target.value);
                    setSelected('');
                  }}
                >
                  <option value="">请选择</option>
                  {edges.map((edge) => (
                    <option value={edge.id} key={edge.id}>
                      {edge.source} → {edge.target}
                    </option>
                  ))}
                </select>
              </label>
              {status && <small role="status">{status}</small>}
            </aside>
          </div>
        </>
      )}
      <div className="actions">
        <button
          type="button"
          className="secondary"
          disabled={!remote || saving || (!pending && (blocked || draft === baseline))}
          onClick={() => void save()}
        >
          {saving ? '正在保存…' : pending ? '按原请求核对保存' : '保存草稿'}
        </button>
        {['校验', '试运行', '发布'].map((label) => (
          <button
            type="button"
            key={label}
            className="secondary"
            disabled
            title="尚未接入校验及执行服务"
          >
            {label}
          </button>
        ))}
      </div>
    </section>
  );
}
