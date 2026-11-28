import { useSyncExternalStore } from 'react';
import { WorkbenchStore, type StoreSnapshot } from '../state/store';

/** React 18 外部 store 订阅钩子，保证状态变更精确触发重渲染 */
export function useStore(store: WorkbenchStore): StoreSnapshot {
  return useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot(),
    () => store.getSnapshot(),
  );
}
