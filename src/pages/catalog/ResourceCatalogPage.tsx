import { Boxes, Layers3, Plus, Plug, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  resourceKinds,
  UnknownMutationError,
  type Resource,
  type ResourceKind as ManagedKind,
} from '../../data/controlApi';
import {
  managedResourceKinds,
  resourceCategories,
  type CatalogRow,
  type ManagedCatalogList,
  type ManagedCatalogReply,
  type ManagedCatalogRequest,
  type ResourceCatalog,
} from '../../domain/model';
import type { ResourceKind } from './types';
import {
  catalogKey,
  catalogScopeLabel,
  managedAccessLabel,
  managedCompatibilityLabel,
  managedKindLabel,
  managedKinds,
  resourceReadErrors,
} from './helpers';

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

export function ResourceCatalogPage({
  catalog,
  initialKind = '全部',
  openHarness,
}: {
  catalog: ResourceCatalog;
  initialKind?: ResourceKind;
  openHarness: () => void;
}) {
  const [filter, setFilter] = useState<ResourceKind>(initialKind);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<CatalogRow['scope'] | ''>('');
  const [selected, setSelected] = useState<string>();
  const [page, setPage] = useState(0);
  const { snapshot } = catalog;
  const read = catalog.managed?.read;
  const [listRequest, setListRequest] = useState<ManagedCatalogList>(() => ({
    mode: 'list',
    kind: managedResourceKinds[managedKinds.find((kind) => kind === initialKind) ?? '模型'],
    accessState: 'AVAILABLE',
  }));
  const [detailRequest, setDetailRequest] =
    useState<Extract<ManagedCatalogRequest, { mode: 'detail' }>>();
  const request = detailRequest ?? listRequest;
  const [result, setResult] = useState<{
    request: ManagedCatalogRequest;
    reply: ManagedCatalogReply;
  }>();
  useEffect(() => {
    if (!read) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      void read(request)
        .then((reply) => {
          if (active) setResult({ request, reply });
        })
        .catch(() => {
          if (active) setResult({ request, reply: { state: 'requestFailed' } });
        });
    });
    return () => {
      active = false;
    };
  }, [read, request]);
  const reply = read && result?.request === request ? result.reply : undefined;
  const remotePage = reply?.state === 'ready' && 'items' in reply ? reply : undefined;
  const remoteDetail = reply?.state === 'ready' && 'detail' in reply ? reply.detail : undefined;
  const remoteStatus = !reply
    ? '正在读取当前账号可见的资源…'
    : reply.state === 'ready'
      ? '当前分类没有匹配资源。'
      : (resourceReadErrors[reply.state] ?? '暂时无法读取资源，请重试。');
  const changeList = (patch: Partial<ManagedCatalogList>) => {
    setDetailRequest(undefined);
    setListRequest({ ...listRequest, cursor: undefined, ...patch });
  };
  const ready = snapshot.state === 'ready' ? snapshot : undefined;
  const supported = !!ready && (filter === '全部' || ready.kinds.includes(filter));
  const scopes = [...new Set(ready?.rows.map((row) => row.scope))];
  const activeScope = scope && scopes.includes(scope) ? scope : '';
  const needle = query.trim().toLowerCase();
  const rows = (supported ? ready.rows : []).filter(
    (row) =>
      (filter === '全部' || row.kind === filter) &&
      (!activeScope || row.scope === activeScope) &&
      `${row.name} ${row.description} ${row.source ?? ''} ${row.id}`.toLowerCase().includes(needle),
  );
  const detail = rows.find((row) => catalogKey(row) === selected);
  const pages = Math.ceil(rows.length / 20);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const status = !ready
    ? snapshot.message
    : !supported
      ? '该类资源的可用目录尚未接入。'
      : ready.partial
        ? '当前已连接来源中没有匹配资源。'
        : '暂无匹配资源。';
  const reset = () => {
    setPage(0);
    setSelected(undefined);
  };
  const search = (e: FormEvent) => {
    e.preventDefault();
    if (read) changeList({ q: query.trim() || undefined });
  };
  return (
    <section className="stack" aria-label="资源中心">
      <nav className="tabs" aria-label="资源类型">
        {read
          ? managedKinds.map((kind) => (
              <button
                type="button"
                key={kind}
                aria-pressed={listRequest.kind === managedResourceKinds[kind]}
                onClick={() => changeList({ kind: managedResourceKinds[kind] })}
              >
                {kind}
              </button>
            ))
          : resourceCategories.map((kind) => (
              <button
                type="button"
                key={kind}
                aria-pressed={filter === kind}
                onClick={() => {
                  setFilter(kind);
                  reset();
                }}
              >
                {kind}
              </button>
            ))}
      </nav>
      {read && (
        <nav className="tabs" aria-label="资源可用范围">
          {(['AVAILABLE', 'REQUESTABLE'] as const).map((state) => (
            <button
              type="button"
              key={state}
              aria-pressed={listRequest.accessState === state}
              onClick={() => changeList({ accessState: state })}
            >
              {managedAccessLabel[state]}
            </button>
          ))}
        </nav>
      )}
      <form className="actions page-tools" onSubmit={search}>
        <input
          type="search"
          aria-label="搜索资源"
          placeholder={read ? '输入服务端搜索词' : '搜索名称、描述或标识'}
          value={query}
          disabled={!read && !supported}
          maxLength={read ? 256 : undefined}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!read) reset();
          }}
        />
        {read && (
          <button type="submit" className="secondary">
            搜索
          </button>
        )}
        {scopes.length > 1 && (
          <select
            aria-label="资源来源"
            value={activeScope}
            onChange={(e) => {
              const value = scopes.find((item) => item === e.target.value);
              setScope(value ?? '');
              reset();
            }}
          >
            <option value="">全部来源</option>
            {scopes.map((item) => (
              <option key={item} value={item}>
                {catalogScopeLabel[item]}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className="secondary"
          disabled={read ? !reply : !catalog.refresh || snapshot.state === 'loading'}
          onClick={() => {
            if (read) {
              if (detailRequest) setDetailRequest({ ...detailRequest });
              else changeList({});
            } else {
              reset();
              catalog.refresh?.();
            }
          }}
        >
          刷新
        </button>
        <button
          type="button"
          className="primary"
          disabled={!catalog.register}
          onClick={catalog.register}
        >
          <Plus size={15} />
          新增资源
        </button>
        <button type="button" className="secondary" onClick={openHarness}>
          进入智能对话
        </button>
      </form>
      {read ? (
        <small>
          当前只读范围：模型、Skill、MCP 工具。目录可见状态不等于已接通执行或申请办理。
          {listRequest.q && ` · 当前搜索：${listRequest.q}`}
        </small>
      ) : (
        ready && (
          <small>
            {ready.message}
            {supported && !ready.partial ? ` · ${rows.length} 项匹配` : ''}
          </small>
        )
      )}
      {!detailRequest && (
        <table className="managed-directory-table" aria-label="资源列表">
          <thead>
            <tr>
              <th scope="col">资源名称</th>
              <th scope="col">类型</th>
              <th scope="col">版本</th>
              <th scope="col">来源</th>
              {read && <th scope="col">访问与兼容性</th>}
            </tr>
          </thead>
          <tbody>
            {read ? (
              <>
                {remotePage?.items.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <button
                        type="button"
                        className="subtle"
                        onClick={() => setDetailRequest({ mode: 'detail', id: row.id })}
                      >
                        {row.name}
                      </button>
                      <small>{row.description}</small>
                    </td>
                    <td>{managedKindLabel[row.kind]}</td>
                    <td>{row.version ?? '—'}</td>
                    <td>{catalogScopeLabel.enterprise}</td>
                    <td>
                      {managedAccessLabel[row.accessState]} ·{' '}
                      {managedCompatibilityLabel[row.compatibility]}
                    </td>
                  </tr>
                ))}
                {!remotePage?.items.length && (
                  <tr>
                    <td colSpan={5} role={reply && reply.state !== 'ready' ? 'alert' : 'status'}>
                      {remoteStatus}
                    </td>
                  </tr>
                )}
              </>
            ) : (
              <>
                {rows.slice(currentPage * 20, (currentPage + 1) * 20).map((row) => (
                  <tr key={catalogKey(row)}>
                    <td>
                      <button
                        type="button"
                        className="subtle"
                        aria-pressed={selected === catalogKey(row)}
                        onClick={() =>
                          setSelected(selected === catalogKey(row) ? undefined : catalogKey(row))
                        }
                      >
                        {row.name}
                      </button>
                      <small>{row.description}</small>
                    </td>
                    <td>{row.kind}</td>
                    <td>{row.version ?? '—'}</td>
                    <td>{catalogScopeLabel[row.scope]}</td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr>
                    <td colSpan={4} role={snapshot.state === 'error' ? 'alert' : 'status'}>
                      {status}
                    </td>
                  </tr>
                )}
              </>
            )}
          </tbody>
        </table>
      )}
      {read && !detailRequest && (listRequest.cursor || remotePage?.nextCursor) && (
        <div className="resource-pagination">
          {listRequest.cursor && (
            <button type="button" className="secondary" onClick={() => changeList({})}>
              返回第一页
            </button>
          )}
          {remotePage?.nextCursor && (
            <button
              type="button"
              className="secondary"
              onClick={() => changeList({ cursor: remotePage.nextCursor ?? undefined })}
            >
              下一页
            </button>
          )}
        </div>
      )}
      {read && detailRequest && (
        <section className="card pad skill-detail" aria-label="资源详情">
          {remoteDetail ? (
            <>
              <h2>{remoteDetail.name}</h2>
              <p>{remoteDetail.description}</p>
              <p>资源编号：{remoteDetail.id}</p>
              <small>
                {managedKindLabel[remoteDetail.kind]} · {remoteDetail.version ?? '暂无可见活动版本'}{' '}
                · {managedAccessLabel[remoteDetail.accessState]} ·{' '}
                {managedCompatibilityLabel[remoteDetail.compatibility]}
              </small>
            </>
          ) : (
            <p role={reply ? 'alert' : 'status'}>{remoteStatus}</p>
          )}
          <button
            type="button"
            className="secondary"
            onClick={() => changeList({ cursor: listRequest.cursor })}
          >
            返回列表并重新读取
          </button>
        </section>
      )}
      {pages > 1 && (
        <div className="resource-pagination">
          <button
            type="button"
            className="secondary"
            disabled={currentPage === 0}
            onClick={() => {
              setPage(currentPage - 1);
              setSelected(undefined);
            }}
          >
            上一页
          </button>
          <small>
            {currentPage + 1} / {pages}
          </small>
          <button
            type="button"
            className="secondary"
            disabled={currentPage + 1 >= pages}
            onClick={() => {
              setPage(currentPage + 1);
              setSelected(undefined);
            }}
          >
            下一页
          </button>
        </div>
      )}
      {detail && (
        <section className="card pad skill-detail" aria-label={`${detail.name}详情`}>
          <h2>{detail.name}</h2>
          <p>{detail.detail ?? detail.description}</p>
          <small>
            {[catalogScopeLabel[detail.scope], detail.source, detail.version]
              .filter(Boolean)
              .join(' · ')}
          </small>
        </section>
      )}
    </section>
  );
}
