import { useCallback, useEffect, useRef, useState } from 'react';
import { loadingState, type PartitionState } from '../domain/partition';

// 代次与请求指纹双重门禁：登录/退出/切换环境与租户使代次变化，普通筛选只换视图。
export function isCurrentQuery(
  activeToken: string,
  generation: string,
  fingerprint: string,
): boolean {
  return activeToken.startsWith(`${generation}|${fingerprint}|`);
}

export function useGenerationSafeQuery<T>(
  generation: string,
  fingerprint: string,
  query: () => Promise<PartitionState<T>>,
): { state: PartitionState<T> | undefined; refresh: () => void; generation: string } {
  const [state, setState] = useState<PartitionState<T>>();
  const [revision, setRevision] = useState(0);
  const active = useRef(`${generation}|${fingerprint}`);
  const queryRef = useRef(query);
  queryRef.current = query;

  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    const token = `${generation}|${fingerprint}|${revision}`;
    active.current = token;
    setState(loadingState());
    let alive = true;
    void queryRef
      .current()
      .then((next) => {
        if (alive && isCurrentQuery(active.current, generation, fingerprint)) setState(next);
      })
      .catch(() => {
        if (alive && isCurrentQuery(active.current, generation, fingerprint)) {
          setState({
            status: 'dependencyError',
            message: '请求未完成，请按诊断号查证。',
            diagnostic: {
              category: 'externalUnknown',
              localDiagnosticId: `local-${token.slice(0, 12)}`,
            },
          });
        }
      });
    return () => {
      alive = false;
    };
  }, [generation, fingerprint, revision]);

  useEffect(() => {
    if (active.current.startsWith(`${generation}|`)) return;
    setState(undefined);
  }, [generation]);

  return { state, refresh, generation };
}
