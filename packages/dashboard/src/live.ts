// Live updates: the server's change feed (SSE) tells us what changed; we refetch it.
import { useEffect, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';

export function useLiveUpdates(qc: QueryClient) {
  useEffect(() => {
    let timer: number | undefined;
    const pending = new Set<string>();
    const flush = () => {
      timer = undefined;
      for (const key of pending) void qc.invalidateQueries({ queryKey: [key] });
      pending.clear();
    };
    const mark = (...keys: string[]) => {
      keys.forEach((k) => pending.add(k));
      timer ??= window.setTimeout(flush, 120);
    };
    const es = new EventSource('/api/stream');
    es.addEventListener('run', () => mark('runs', 'run', 'tree', 'events', 'stats'));
    es.addEventListener('signals', () => mark('approvals', 'stats', 'events'));
    es.addEventListener('workers', () => mark('workers', 'stats'));
    // Heartbeat ages change continuously, and NOTIFY is only a hint: refresh on a tick too.
    es.addEventListener('tick', () => mark('workers', 'runs', 'run', 'events', 'tree', 'approvals'));
    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, [qc]);
}

export function useHashRoute(): string {
  const [route, setRoute] = useState(() => window.location.hash.slice(1) || '/');
  useEffect(() => {
    const on = () => setRoute(window.location.hash.slice(1) || '/');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

export const go = (path: string) => {
  window.location.hash = path;
};
