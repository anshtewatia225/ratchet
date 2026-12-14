import { useQueryClient } from '@tanstack/react-query';
import { go, useHashRoute, useLiveUpdates } from './live.ts';
import { ApprovalsPanel, RunsTable, StartRun, StatTiles, WorkersPanel } from './panels.tsx';
import { RunPage } from './RunPage.tsx';

export function App() {
  const qc = useQueryClient();
  useLiveUpdates(qc);
  const route = useHashRoute();
  const runMatch = route.match(/^\/runs\/(.+)$/);

  return (
    <div className="app">
      <header className="top">
        <a className="brand" href="#/" onClick={() => go('/')}>
          ratchet
        </a>
        <span className="muted small">durable execution for LLM agents</span>
        <span className="spacer" />
        <StartRun />
      </header>
      <main>
        {runMatch ? (
          <div className="layout">
            <div className="main-col">
              <RunPage id={decodeURIComponent(runMatch[1]!)} />
            </div>
            <aside className="side-col">
              <WorkersPanel />
            </aside>
          </div>
        ) : (
          <>
            <StatTiles />
            <div className="layout">
              <div className="main-col">
                <RunsTable />
              </div>
              <aside className="side-col">
                <ApprovalsPanel />
                <WorkersPanel />
              </aside>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
