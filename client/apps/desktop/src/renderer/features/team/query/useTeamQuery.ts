/**
 * 把 `useQuery` 包成「data / error / loading / refresh / setData」的形状，页面里原来的 state + 重拉写法
 * 换成缓存读写时不用重写调用处：`refresh` 重取、`setData` 乐观写进缓存（和别处共享同一份）。
 */
import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react';

import { teamQueryClient } from './client';

// S 是缓存里实际存的类型；T 是页面看到的类型（可以多出初始的 null）。key 带 DataTag 品牌，这里放宽成 any。
export function useTeamQuery<T, S extends T = T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  options: UseQueryOptions<S, Error, S, any>,
  initial: T,
) {
  const fallback = useRef(initial).current;
  const query = useQuery(options, teamQueryClient);
  const { refetch } = query;
  const key = options.queryKey;
  const keyId = JSON.stringify(key);
  const refresh = useCallback(() => void refetch(), [refetch]);
  const setData: Dispatch<SetStateAction<T>> = useCallback(
    (value) =>
      void teamQueryClient.setQueryData<S | T>(key, (old) =>
        typeof value === 'function' ? (value as (prev: T) => T)(old ?? fallback) : value) as S,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key 内容变了才换函数
    [keyId],
  );
  // error：最近一次取数失败（后台刷新失败时 data 还在）；loadError：一次都没取到，只有它该把内容换成错误态
  const loadError = query.data === undefined ? query.error : null;
  return { data: query.data ?? fallback, error: query.error, loadError, loading: query.isPending, refresh, setData };
}
