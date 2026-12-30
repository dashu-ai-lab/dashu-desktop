import { ArrowRight, Boxes, Layers3, Plus, Plug, RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  controlApi,
  resourceKinds,
  UnknownMutationError,
  type Resource,
  type ResourceKind as ManagedKind,
} from '../../data/controlApi';
import type { ResourceKind } from './types';

type Registration = Omit<Resource, 'id'>;
const formText = (data: FormData, key: string) => String(data.get(key) ?? '').trim();
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const managedKindFor = (kind: ResourceKind): ManagedKind | 'ALL' =>
  (
    ({
      'MCP 工具': 'MCP',
      Skill: 'SKILL',
      插件: 'PLUGIN',
      代码: 'CODE',
      服务: 'SERVICE',
      工作流: 'WORKFLOW',
    }) as Partial<Record<ResourceKind, ManagedKind>>
  )[kind] ?? 'ALL';

export function ManagedResources({
  api,
  owner,
  initialKind,
  addOnEntry,
  onAddHandled,
  openAdmin,
  openHarness,
}: {
  api: ReturnType<typeof controlApi>;
  owner: boolean;
  initialKind: ResourceKind;
  addOnEntry: boolean;
  onAddHandled: () => void;
  openAdmin: () => void;
  openHarness: () => void;
}) {
  const initial = managedKindFor(initialKind);
  const [rows, setRows] = useState<Resource[]>();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ManagedKind | 'ALL'>(initial);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<ManagedKind>(initial === 'ALL' ? 'MCP' : initial);
  const [codeIds, setCodeIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [uncertain, setUncertain] = useState<Registration | undefined>(() =>
    api.pendingRegistration(),
  );
  const dialog = useRef<HTMLDialogElement>(null),
    form = useRef<HTMLFormElement>(null);
  const alive = useRef(false),
    requestSeq = useRef(0),
    locked = useRef(false);
  async function refresh() {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError('');
    try {
      const result = await api.listResources();
      if (alive.current && seq === requestSeq.current) setRows(result);
    } catch (e) {
      if (alive.current && seq === requestSeq.current) {
        setRows(undefined);
        setError(errorMessage(e));
      }
    } finally {
      if (alive.current && seq === requestSeq.current) setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
      requestSeq.current++;
    };
  }, [api]);
  useEffect(() => {
    if (addOnEntry) {
      if (owner) setOpen(true);
      onAddHandled();
    }
  }, [addOnEntry, owner, onAddHandled]);
  useEffect(() => {
    const el = dialog.current;
    if (open && !el?.open) el?.showModal();
    else if (!open && el?.open) el.close();
  }, [open]);
  const codes = rows?.filter((r) => r.kind === 'CODE') ?? [];
  const nameOf = (id: string) => rows?.find((r) => r.id === id)?.name ?? id;
  const visible = rows?.filter(
    (item) =>
      (filter === 'ALL' || item.kind === filter) &&
      `${item.name} ${resourceKinds[item.kind]} ${item.plugin_package_ref ?? ''} ${item.description} ${item.id} ${item.code_path ?? ''} ${item.workflow_ref ?? ''} ${(item.related_code_ids ?? []).map(nameOf).join(' ')} ${item.test_deployment_ref ?? ''} ${item.production_deployment_ref ?? ''}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const currentPage = Math.min(page, Math.max(0, Math.ceil((visible?.length ?? 0) / 20) - 1));
  function createDialog() {
    if (!owner) return;
    if (!uncertain) {
      setKind(filter === 'ALL' ? 'MCP' : filter);
      setCodeIds([]);
      form.current?.reset();
      setFormError('');
    }
    setOpen(true);
  }
  function closeDialog() {
    if (!locked.current) setOpen(false);
  }
  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!owner || locked.current || (!rows && !uncertain)) return;
    let input = uncertain;
    if (!input) {
      const data = new FormData(event.currentTarget);
      const common = {
        kind,
        name: formText(data, 'name'),
        description: formText(data, 'description'),
      };
      if (!common.name || !common.description) {
        setFormError('请输入资源别名及描述。');
        return;
      }
      if (kind === 'CODE') input = { ...common, code_path: formText(data, 'code_path') };
      else if (kind === 'WORKFLOW')
        input = { ...common, workflow_ref: formText(data, 'workflow_ref') };
      else if (kind === 'PLUGIN') {
        const scope = formText(data, 'plugin_scope'),
          digest = formText(data, 'plugin_digest');
        if (
          !/^[a-f0-9]{64}$/.test(digest) ||
          !formText(data, 'plugin_package_ref') ||
          !formText(data, 'plugin_compatibility') ||
          !['PLATFORM', 'SESSION'].includes(scope)
        ) {
          setFormError('请填写正确的插件制品引用、SHA-256 摘要、兼容版本及安装范围。');
          return;
        }
        input = {
          ...common,
          plugin_host: 'HARNESS',
          plugin_scope: scope as Resource['plugin_scope'],
          plugin_package_ref: formText(data, 'plugin_package_ref'),
          plugin_digest: `sha256:${digest}`,
          plugin_compatibility: formText(data, 'plugin_compatibility'),
        };
      } else if (kind === 'SERVICE') {
        const test = formText(data, 'test_deployment_ref'),
          prod = formText(data, 'production_deployment_ref');
        if (!codeIds.length || codeIds.some((id) => !codes.some((c) => c.id === id))) {
          setFormError('请选择有效的已登记代码资源。');
          return;
        }
        if (!test || !prod || test === prod) {
          setFormError('测试和正式部署必须分别指定不同的目标引用。');
          return;
        }
        input = {
          ...common,
          related_code_ids: [...codeIds],
          test_deployment_ref: test,
          production_deployment_ref: prod,
        };
      } else input = common;
      if ((kind === 'CODE' && !input.code_path) || (kind === 'WORKFLOW' && !input.workflow_ref)) {
        setFormError('请填写必需的资源引用。');
        return;
      }
    }
    locked.current = true;
    setSaving(true);
    setFormError('');
    setNotice('');
    try {
      const created = await api.register(input);
      if (alive.current) {
        setUncertain(undefined);
        setCodeIds([]);
        form.current?.reset();
        setOpen(false);
        setFilter(created.kind);
        setQuery(created.name);
        setPage(0);
        setSelected(created.id);
        setNotice(`已登记：${created.name}`);
        await refresh();
      }
    } catch (e) {
      if (alive.current) {
        setUncertain(e instanceof UnknownMutationError ? api.pendingRegistration() : undefined);
        setFormError(errorMessage(e));
      }
    } finally {
      locked.current = false;
      if (alive.current) setSaving(false);
    }
  }
  return (
    <>
      <div className="actions page-tools managed-resource-tools">
        <input
          type="search"
          aria-label="搜索登记资源"
          placeholder="搜索别名、路径、关联及描述"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
        />
        <button className="secondary" disabled={loading} onClick={() => void refresh()}>
          <RefreshCw size={14} />
          刷新
        </button>
        <button className="secondary" onClick={openHarness}>
          智能对话
        </button>
        {owner && (
          <button className="primary" aria-haspopup="dialog" onClick={createDialog}>
            <Plus size={16} />
            新增资源
          </button>
        )}
      </div>
      <div className="tabs" aria-label="资源分类">
        <button
          aria-pressed={filter === 'ALL'}
          onClick={() => {
            setFilter('ALL');
            setSelected(undefined);
            setPage(0);
          }}
        >
          全部
        </button>
        {Object.entries(resourceKinds).map(([key, label]) => (
          <button
            key={key}
            aria-pressed={filter === key}
            onClick={() => {
              setFilter(key as ManagedKind);
              setSelected(undefined);
              setPage(0);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p role="alert" className="error">
          目录读取失败：{error}
        </p>
      )}
      {loading ? (
        <p role="status">正在同步资源…</p>
      ) : (
        rows && (
          <>
            <div className="spread">
              <small>
                {visible?.length ?? 0} / {rows.length} 项资源
              </small>
              <button className="subtle" onClick={openAdmin}>
                审批与发布 <ArrowRight size={14} />
              </button>
            </div>
            {!visible?.length && (
              <div className="card pad">
                {rows.length
                  ? '没有匹配资源。'
                  : owner
                    ? '暂无登记资源，点击新增资源。'
                    : '暂无当前作用域内的登记资源。'}
              </div>
            )}
            <div className="stack">
              {visible?.slice(currentPage * 20, (currentPage + 1) * 20).map((item) => (
                <article className="card" key={item.id}>
                  <button
                    type="button"
                    className="row resource-row"
                    aria-expanded={selected === item.id}
                    onClick={() => setSelected(selected === item.id ? undefined : item.id)}
                  >
                    <span className="rowtext">
                      <strong>{item.name}</strong>
                      <small>{item.description}</small>
                    </span>
                    <span className="pill">
                      {item.kind === 'PLUGIN' ? 'Harness 插件' : resourceKinds[item.kind]}
                    </span>
                    <small>已登记</small>
                    <ArrowRight size={15} />
                  </button>
                  {selected === item.id && (
                    <div className="pad resource-detail-panel">
                      {item.kind === 'PLUGIN' && (
                        <>
                          <dl className="diagnostics resource-details">
                            <div>
                              <dt>宿主</dt>
                              <dd>Harness</dd>
                            </div>
                            <div>
                              <dt>安装范围</dt>
                              <dd>
                                {item.plugin_scope === 'SESSION'
                                  ? '会话级'
                                  : item.plugin_scope === 'PLATFORM'
                                    ? '平台级'
                                    : '未配置'}
                              </dd>
                            </div>
                            <div>
                              <dt>制品引用</dt>
                              <dd>{item.plugin_package_ref ?? '未配置'}</dd>
                            </div>
                            <div>
                              <dt>兼容版本</dt>
                              <dd>{item.plugin_compatibility ?? '未配置'}</dd>
                            </div>
                            <div>
                              <dt>摘要</dt>
                              <dd>{item.plugin_digest ?? '未配置'}</dd>
                            </div>
                          </dl>
                          <small>登记不代表已安装或可执行；受控加载链路尚未接入。</small>
                        </>
                      )}
                      {item.kind === 'CODE' && (
                        <p className="admin-id">
                          <b>代码路径：</b>
                          {item.code_path ?? '未配置'}
                        </p>
                      )}
                      {item.kind === 'WORKFLOW' && (
                        <p className="admin-id">
                          <b>流程引用：</b>
                          {item.workflow_ref ?? '未配置'}
                        </p>
                      )}
                      {item.kind === 'SERVICE' && (
                        <dl className="diagnostics resource-details">
                          <div>
                            <dt>关联代码</dt>
                            <dd>{item.related_code_ids?.map(nameOf).join('、') || '未配置'}</dd>
                          </div>
                          <div>
                            <dt>测试部署（候选）</dt>
                            <dd>{item.test_deployment_ref ?? '未配置'}</dd>
                          </div>
                          <div>
                            <dt>正式部署（候选）</dt>
                            <dd>{item.production_deployment_ref ?? '未配置'}</dd>
                          </div>
                        </dl>
                      )}
                      <small className="admin-id">资源 ID：{item.id}</small>
                    </div>
                  )}
                </article>
              ))}
            </div>
            {(visible?.length ?? 0) > 20 && (
              <div className="resource-pagination">
                <button
                  className="secondary"
                  disabled={currentPage === 0}
                  onClick={() => setPage(currentPage - 1)}
                >
                  上一页
                </button>
                <small>
                  {currentPage + 1} / {Math.ceil((visible?.length ?? 0) / 20)}
                </small>
                <button
                  className="secondary"
                  disabled={(currentPage + 1) * 20 >= (visible?.length ?? 0)}
                  onClick={() => setPage(currentPage + 1)}
                >
                  下一页
                </button>
              </div>
            )}
          </>
        )
      )}
      {owner && (
        <dialog
          ref={dialog}
          className="connection-dialog resource-dialog"
          aria-labelledby="resource-dialog-title"
          onCancel={(event) => {
            event.preventDefault();
            closeDialog();
          }}
          onClose={() => setOpen(false)}
        >
          <header className="spread dialog-header">
            <h2 id="resource-dialog-title">新增资源</h2>
            <button
              type="button"
              className="iconbutton"
              aria-label="关闭新增资源"
              disabled={saving}
              onClick={closeDialog}
            >
              <X size={20} />
            </button>
          </header>
          <form ref={form} onSubmit={register} className="resource-create-form">
            {!uncertain && (
              <fieldset className="form resource-fields" disabled={saving}>
                <label>
                  资源类型
                  <select
                    value={kind}
                    onChange={(e) => {
                      setKind(e.target.value as ManagedKind);
                      setCodeIds([]);
                      setFormError('');
                    }}
                  >
                    {Object.entries(resourceKinds).map(([key, label]) => (
                      <option value={key} key={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {kind === 'CODE'
                    ? '代码别名'
                    : kind === 'SERVICE'
                      ? '服务别名'
                      : kind === 'WORKFLOW'
                        ? '工作流别名'
                        : '资源别名'}
                  <input name="name" required maxLength={60} />
                </label>
                {kind === 'PLUGIN' && (
                  <>
                    <label>
                      安装范围
                      <select name="plugin_scope">
                        <option value="PLATFORM">平台级</option>
                        <option value="SESSION">会话级</option>
                      </select>
                    </label>
                    <label className="wide">
                      插件制品引用
                      <input
                        required
                        name="plugin_package_ref"
                        maxLength={330}
                        placeholder="私有制品库或原生包版本引用"
                      />
                    </label>
                    <label className="wide">
                      SHA-256 摘要
                      <input
                        required
                        name="plugin_digest"
                        pattern="[a-f0-9]{64}"
                        maxLength={64}
                        placeholder="64 位小写十六进制摘要"
                      />
                    </label>
                    <label className="wide">
                      宿主兼容版本
                      <input
                        required
                        name="plugin_compatibility"
                        maxLength={180}
                        placeholder="例如：0.3.0-rc.4"
                      />
                    </label>
                    <small className="wide">
                      仅登记 Harness 插件制品元数据，不下载、安装或启用插件。
                    </small>
                  </>
                )}
                {kind === 'CODE' && (
                  <label className="wide">
                    代码路径（仓库地址或仓库/模块路径）
                    <input
                      name="code_path"
                      required
                      maxLength={330}
                      placeholder="https://git.example.invalid/team/repo"
                    />
                    <small>只登记路径，不访问仓库；不要包含凭据。</small>
                  </label>
                )}
                {kind === 'WORKFLOW' && (
                  <label className="wide">
                    流程应用引用
                    <input
                      name="workflow_ref"
                      required
                      maxLength={330}
                      placeholder="流程应用标识（不含凭据）"
                    />
                  </label>
                )}
                <label className="wide">
                  {kind === 'CODE'
                    ? '代码描述（功能、入口及职责）'
                    : kind === 'SERVICE'
                      ? '服务描述'
                      : '功能说明'}
                  <textarea name="description" required rows={3} maxLength={400} />
                </label>
                {kind === 'SERVICE' && (
                  <>
                    <fieldset className="wide resource-association">
                      <legend>关联代码（可多选）</legend>
                      {!codes.length ? (
                        <small>请先登记代码资源。</small>
                      ) : (
                        codes.map((code) => (
                          <label key={code.id} className="code-option">
                            <input
                              type="checkbox"
                              checked={codeIds.includes(code.id)}
                              disabled={!codeIds.includes(code.id) && codeIds.length >= 32}
                              onChange={(e) =>
                                setCodeIds((ids) =>
                                  e.target.checked
                                    ? [...ids, code.id]
                                    : ids.filter((id) => id !== code.id),
                                )
                              }
                            />
                            <span>
                              <b>{code.name}</b>
                              <small>{code.code_path}</small>
                            </span>
                          </label>
                        ))
                      )}
                    </fieldset>
                    <label>
                      测试环境部署配置引用
                      <input
                        name="test_deployment_ref"
                        required
                        maxLength={330}
                        placeholder="test/order-service"
                      />
                    </label>
                    <label>
                      正式（生产）环境部署配置引用
                      <input
                        name="production_deployment_ref"
                        required
                        maxLength={330}
                        placeholder="prod/order-service"
                      />
                    </label>
                    <small className="wide">
                      两个环境独立配置，登记候选引用不触发部署；生产需独立审批。
                    </small>
                  </>
                )}
              </fieldset>
            )}
            {formError && (
              <p role="alert" className="error">
                {formError}
              </p>
            )}
            {uncertain && (
              <p role="status">
                「{uncertain.name}」（{resourceKinds[uncertain.kind]}
                ）登记结果未确认；重试将使用原输入和幂等键。
              </p>
            )}
            {!uncertain && !rows && (
              <div className="actions" role="status">
                {loading ? (
                  '正在同步目录…'
                ) : (
                  <>
                    <span>目录读取失败，暂不能新增。</span>
                    <button type="button" className="secondary" onClick={() => void refresh()}>
                      重新读取
                    </button>
                  </>
                )}
              </div>
            )}
            <div className="actions resource-dialog-actions">
              <button type="button" className="secondary" disabled={saving} onClick={closeDialog}>
                关闭
              </button>
              <button
                type="submit"
                className="primary"
                disabled={
                  saving ||
                  (!uncertain && (!rows || loading || (kind === 'SERVICE' && !codeIds.length)))
                }
              >
                {saving ? '提交中…' : uncertain ? '重试原请求' : '确认新增'}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </>
  );
}
