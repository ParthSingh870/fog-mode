import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, FlaskConical, History, Radio, Route, TrainFront } from 'lucide-react';
import { describeError, journeyApi, readMode, type PublicJourneySummary } from './api';
import { blank, demo } from './journey';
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

function App({ mode }: { mode: PublicJourneySummary['dataMode'] }) {
  const [page, setPage] = useState(currentPage);
  const [values, setValues] = useState(mode === 'SIMULATED' ? demo : blank);
  const [journey, setJourney] = useState<PublicJourneySummary>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const request = useRef<AbortController | null>(null);
  const main = useRef<HTMLElement>(null);
  const source = page === 'replay' ? 'SIMULATED' : mode;
  const ModeIcon = source === 'SIMULATED' ? FlaskConical : source === 'RECORDED' ? History : Radio;

  useEffect(() => {
    function navigate() {
      request.current?.abort();
      setPending(false);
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
    if (pending) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setFailure('');
    setJourney(undefined);
    try {
      const created = await api.create(input, controller.signal);
      if (controller.signal.aborted) return;
      setJourney(created);
      location.hash = 'monitor';
    } catch (error) {
      if (!controller.signal.aborted) setFailure(describeError(error));
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return <>
    <header><div className="shell topbar">
      <a href="#setup" className="brand"><img width="39" height="39" src="/mark.svg" alt="" />Fog Mode</a>
      <nav aria-label="Journey">
        {pages.map(([id, label, Icon]) => <a key={id} href={'#' + id}
          aria-current={page === id ? 'page' : undefined}><Icon size={18} aria-hidden />{label}</a>)}
      </nav>
      <span className="mode"><ModeIcon size={15} aria-hidden />{source}</span>
    </div></header>
    <main className="shell" ref={main} tabIndex={-1}>
      {page === 'setup' ? <Setup values={values} update={next => {
        setValues(next);
        setFailure('');
        if (pending) { request.current?.abort(); setPending(false); }
      }} mode={mode} pending={pending} failure={failure} submit={start} /> :
        page === 'replay' ? <Replay scenarios={scenarios} /> :
        journey ? <Monitor journey={journey} api={api} /> :
          <div className="panel empty">
            <TrainFront aria-hidden /><h1>No journey selected</h1><p>Set up your two trains to check the connection.</p>
            <a className="primary" href="#setup">Go to setup</a>
          </div>}
    </main>
  </>;
}

const api = journeyApi(import.meta.env.VITE_API_URL ?? '/api');
const root = createRoot(document.getElementById('root')!);
try {
  root.render(<App mode={readMode(import.meta.env.VITE_DATA_MODE)} />);
} catch (error) {
  root.render(<p role="alert">{describeError(error)}</p>);
}
