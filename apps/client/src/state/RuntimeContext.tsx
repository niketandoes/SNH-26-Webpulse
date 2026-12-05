import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { RuntimeSnapshot, WebPulseRuntime } from '../runtime/webpulseRuntime.js';
import { createRuntimeFromEnv } from '../runtime/runtimeEnv.js';

const RuntimeContext = createContext<WebPulseRuntime | null>(null);

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const [runtime] = useState(() => createRuntimeFromEnv());

  useEffect(() => {
    void runtime.start();
    return () => {
      runtime.stop();
    };
  }, [runtime]);

  return <RuntimeContext.Provider value={runtime}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): WebPulseRuntime {
  const rt = useContext(RuntimeContext);
  if (!rt) {
    throw new Error('useRuntime must be used inside <RuntimeProvider>');
  }
  return rt;
}

export function useSnapshot(): RuntimeSnapshot {
  const rt = useRuntime();
  return useSyncExternalStore(rt.subscribe, rt.getSnapshot);
}
