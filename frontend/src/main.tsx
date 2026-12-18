import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, History, Route, TrainFront } from 'lucide-react';
import { ApiError, continuousMode, describeError, journeyApi, readMode, type PublicJourneySummary } from './api';
import { blank, continuousDemo, demo } from './journey';
import { DataChip } from './components';
import { Setup } from './Setup';
import { Monitor } from './Monitor';
import { Replay } from './replay/Replay';
import type { Scenario } from './replay/engine';
import '@fontsource-variable/plus-jakarta-sans';
import './styles.css';
import './replay/replay.css';

declare const __REPLAY_SCENARIOS__: Scenario[];
const scenarios = __REPLAY_SCENARIOS__;

const pages = [['setup', 'Setup', Route], ['monitor', 'Monitor', Activity], ['replay', 'Replay', History]] as const;
const currentPage = () => pages.find(([id]) => location.hash === '#' + id)?.[0] ?? 'setup';

function App({ mode, continuous }: { mode: PublicJourneySummary['dataMode']; continuous: boolean }) {
  const [closed, setClosed] = useState<PublicJourneySummary['status']>();
  const [page, setPage] = useState(currentPage);
  const alternatives = continuous && import.meta.env.VITE_ALTERNATIVES === 'true';
  const [values, setValues] = useState(() => mode === 'SIMULATED' ? continuous ? continuousDemo(undefined, alternatives) : demo : blank);
  const [journey, setJourney] = useState<PublicJourneySummary>();
  const active = continuous && !!journey && !closed;
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const request = useRef<AbortController | null>(null);
  const main = useRef<HTMLElement>(null);
  const source = page === 'replay' ? 'SIMULATED' : mode;

  useEffect(() => {
    function navigate() {
      setPage(currentPage());
      window.scrollTo(0, 0);
      main.current?.focus({ preventScroll: true });
    }
    window.addEventListener('hashchange', navigate);
    return () => {
      request.current?.abort();
      window.removeEventListener('hashchange', navigate);
    };
  }, []);

  async function start(input: Parameters<typeof api.create>[0]) {
    if (request.current || active) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setFailure('');
    try {
      const created = await api.create(input, controller.signal);
      if (controller.signal.aborted) return;
      setJourney(created);
      setClosed(undefined);
      if (currentPage() === 'setup') location.hash = 'monitor';
    } catch (error) {
      if (!controller.signal.aborted) setFailure(describeError(error));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return <>
    <header className="app-header">
      <div className="shell topbar">
        <a href="#setup" className="brand">
          <img width="36" height="36" src="/mark.svg" alt="" />
          <span className="brand-text">
            <span className="brand-name">Fog Mode</span>
            <span className="brand-sub">Connection intelligence</span>
          </span>
        </a>
        <nav className="app-nav" aria-label="Journey">
          {pages.map(([id, label, Icon]) => (
            <a key={id} href={'#' + id} aria-current={page === id ? 'page' : undefined}>
              <Icon size={17} aria-hidden />
              <span>{label}</span>
            </a>
          ))}
        </nav>
        <div className="topbar-meta">
          <DataChip mode={source} />
        </div>
      </div>
    </header>
    <main className="shell" ref={main} tabIndex={-1}>
      {page === 'setup' ? (
        <Setup
          values={values}
          update={next => {
            setValues(next);
            setFailure('');
          }}
          mode={mode}
          active={active}
          continuous={continuous}
          alternatives={alternatives}
          pending={pending}
          failure={failure}
          submit={start}
        />
      ) : page === 'replay' ? (
        <Replay scenarios={scenarios} />
      ) : pending ? (
        <p className="panel" role="status">Creating journey…</p>
      ) : journey ? (
        <Monitor key={journey.journeyId} journey={journey} api={api} continuous={continuous} alternatives={alternatives} closed={closed} setClosed={setClosed} />
      ) : (
        <div className="panel empty">
          <TrainFront aria-hidden />
          <h1>No journey selected</h1>
          <p>Set up your incoming and connecting trains to monitor the transfer window.</p>
          {continuous && <p>Reloading clears this tab’s controls. It does not stop an existing journey on the server.</p>}
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <a className="primary" href="#setup">Go to setup</a>
            <a className="btn-secondary" href="#replay">Try Replay Demo</a>
          </div>
        </div>
      )}
    </main>
  </>;
}

const api = journeyApi(import.meta.env.VITE_API_URL ?? '/api');
const root = createRoot(document.getElementById('root')!);
try {
  const mode = readMode(import.meta.env.VITE_DATA_MODE);
  const continuous = continuousMode(mode, import.meta.env.VITE_MONITORING);
  const endpoint = new URL(import.meta.env.VITE_API_URL ?? '/api', location.origin);
  if ((continuous || mode !== 'SIMULATED') && (endpoint.port === '3002' ||
      (import.meta.env.DEV && endpoint.origin === location.origin && endpoint.pathname.replace(/\/+$/, '') === '/api')))
    throw new ApiError('The local /api proxy is a fixed simulation. Configure a separate API URL.');
  root.render(<App mode={mode} continuous={continuous} />);
} catch (error) {
  root.render(<p role="alert">{describeError(error)}</p>);
}
