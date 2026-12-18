import { useEffect, useRef, useState } from 'react';
import { describeError, type HistoryPage, type journeyApi, type PublicJourneySummary } from './api';
import type { Check } from './monitoring';

type Api = ReturnType<typeof journeyApi>;
type Link = Awaited<ReturnType<Api['telegram']>>;
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const time = (value: string | number) => clock.format(new Date(value)) + ' IST';

export function JourneyControls({ api, journey, check, closed, busy, setBusy, close }: {
  api: Api; journey: PublicJourneySummary; check?: Check; closed: boolean;
  busy: boolean; setBusy: (value: boolean) => void; close: (status: PublicJourneySummary['status']) => void;
}) {
  const [link, setLink] = useState<Link>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [older, setOlder] = useState<HistoryPage>();
  const [confirm, setConfirm] = useState(false);
  const active = useRef<AbortController | null>(null);
  const history = check?.history;
  const page = older ?? history;
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!link || link.mock) return;
    const timer = window.setTimeout(() => {
      setLink(undefined);
      setMessage('Telegram link expired. Request a new one if needed.');
    }, Math.max(0, link.deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [link]);

  async function run(action: (signal: AbortSignal) => Promise<() => void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const commit = await action(controller.signal);
      if (!controller.signal.aborted) commit();
    } catch (err) {
      if (!controller.signal.aborted) setError(describeError(err));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const dashboard = older ? [] : history?.dashboardNotifications.filter(d =>
    !history.notifications.some(n => n.channel === 'DASHBOARD' && n.notificationKey === d.notificationKey)) ?? [];
  const records = [
    ...(page?.notifications ?? []),
    ...dashboard.map(d => ({ ...d, createdAt: d.availableAt, status: 'AVAILABLE' })),
  ].sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return <section className="panel space-y-3" aria-label="Journey controls">
    <h2>Notification history · {journey.dataMode}</h2>
    {!check && <p role="status">Checking for alerts…</p>}
    {check?.historyError && <p role="alert" className="error">{check.historyError} Alert history unavailable.</p>}
    {history?.ack && <p role="status">{history.ack.ackedLevel.replace('_',' ')} acknowledged at {time(history.ack.ackedAt)}.
      {' '}Got it can silence reminders, but it does not reduce risk or confirm your transfer.</p>}
    {page && !records.length && <p>No notifications recorded.</p>}
    {journey.dataMode === 'SIMULATED' && <p className="small">Simulation only · These records do not verify Telegram delivery.</p>}
    <ul>{records.map((n, i) => {
      const key = n.notificationKey;
      const delivered = n.channel === 'DASHBOARD' && key ?
        history?.dashboardNotifications.find(d => d.notificationKey === key) : undefined;
      const canAck = !closed && !older && key && (delivered || ['SENT','AVAILABLE'].includes(n.status)) &&
        !['SAFE','UNKNOWN'].includes(n.level) && history?.ack?.ackedNotificationKey !== key;
      return <li key={i} className="border-t border-slate-200 py-3">
        <strong>{n.level.replace('_', ' ')} {n.missedCertainty === 'ESTIMATED' ? '· Estimated' :
          n.missedCertainty === 'CONFIRMED' ? '· Confirmed' : ''}</strong>
        {delivered && <p>{delivered.messageText}</p>}
        <p className="small">{time(n.createdAt)} · {n.channel === 'TELEGRAM' ? 'Telegram' : 'Dashboard'} · {n.status.replace('_',' ')}</p>
        {delivered && <p className="small">Available on dashboard · {time(delivered.availableAt)}</p>}
        {canAck && <button disabled={busy} className="text-action" onClick={() => run(async signal => {
          const result = await api.acknowledge(journey, signal, key);
          return () => setMessage(result.updated ? 'Acknowledged. Risk is unchanged and monitoring continues.' :
            'No change to the existing acknowledgment.');
        })}>Got it</button>}
      </li>;
    })}</ul>
    <div className="flex flex-wrap gap-4">
      {older && <button disabled={busy} className="text-action" onClick={() => setOlder(undefined)}>Latest alerts</button>}
      {page?.nextCursor && <button disabled={busy} className="text-action" onClick={() => run(async signal => {
        const next = await api.history(journey, signal, page.nextCursor);
        return () => setOlder(next);
      })}>Older alerts</button>}
    </div>
    {!closed && <>
      <h3>Telegram alerts</h3>
      {check?.summary && <p>Telegram: {check.summary.journey.telegramLinked ? 'Linked' : 'Not linked'}</p>}
      {(api.isMock(journey) || link?.mock) && <p>Mock Telegram link — no Telegram bot active locally.</p>}
      {link && (link.mock ? <p>Simulated expiry: {time(link.deadline)}. No message was sent.</p> :
        <><p>Single-use link expires {time(link.deadline)}. Tap Start in Telegram and check the bot’s reply to confirm.</p>
          <button className="text-action" disabled={busy} onClick={link.open}>Open Telegram</button></>)}
      <button className="text-action" disabled={busy} onClick={() => run(async signal => {
        const result = await api.telegram(journey, signal);
        return () => setLink(result);
      })}>{api.isMock(journey) || link?.mock ? 'Check mock link' : link ? 'Request another link' : 'Connect Telegram'}</button>
      {!confirm ? <button disabled={busy} className="text-action" onClick={() => setConfirm(true)}>Stop monitoring</button> :
        <div><p>End checks for this journey?</p>
          <button disabled={busy} className="text-action" onClick={() => run(async signal => {
            const status = await api.stop(journey, signal);
            return () => { setLink(undefined); close(status); };
          })}>Yes, stop monitoring</button>
          <button disabled={busy} className="text-action" onClick={() => setConfirm(false)}>Keep monitoring</button>
        </div>}
    </>}
    <p role="status">{busy ? 'Please wait…' : message}</p>
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}
