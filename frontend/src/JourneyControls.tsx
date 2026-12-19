import { useEffect, useRef, useState } from 'react';
import { Bell, CheckCircle2, MessageSquare, Power, ShieldAlert } from 'lucide-react';
import { describeError, type HistoryPage, type journeyApi, type PublicJourneySummary } from './api';
import { DataChip, RiskBadge } from './components';
import type { Check } from './monitoring';

type Api = ReturnType<typeof journeyApi>;
type Link = Awaited<ReturnType<Api['telegram']>>;
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const time = (value: string | number) => clock.format(new Date(value)) + ' IST';

export function JourneyControls({
  api,
  journey,
  check,
  closed,
  busy,
  setBusy,
  close,
  section = 'all',
}: {
  api: Api;
  journey: PublicJourneySummary;
  check?: Check;
  closed: boolean;
  busy: boolean;
  setBusy: (value: boolean) => void;
  close: (status: PublicJourneySummary['status']) => void;
  section?: 'all' | 'notifications' | 'controls';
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
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const showNotifications = section === 'all' || section === 'notifications';
  const showControls = section === 'all' || section === 'controls';

  return (
    <>
      {showNotifications && (
        <section className="panel space-y-3" aria-label="Notifications and acknowledgment">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="section-title">
              <Bell size={20} aria-hidden />
              <h2>Notification history</h2>
            </div>
            <DataChip mode={journey.dataMode} compact />
          </div>

          {!check && <p className="text-sm text-slate-600" role="status">Checking for alerts…</p>}
          {check?.historyError && <p role="alert" className="error">{check.historyError} Alert history unavailable.</p>}

          {history?.ack && (
            <div className="ack-banner" role="status">
              <CheckCircle2 size={18} aria-hidden />
              <p className="m-0">
                {history.ack.ackedLevel.replace('_', ' ')} acknowledged at {time(history.ack.ackedAt)}.{' '}
                Got it can silence reminders, but it does not reduce risk or confirm your transfer.
              </p>
            </div>
          )}

          {page && !records.length && (
            <p className="text-sm text-slate-600 m-0">No notifications recorded yet.</p>
          )}
          {journey.dataMode === 'SIMULATED' && (
            <p className="small m-0">Simulation only · These records do not verify Telegram delivery.</p>
          )}

          {records.length > 0 && (
            <ul className="notif-list">
              {records.map((n, i) => {
                const key = n.notificationKey;
                const delivered = n.channel === 'DASHBOARD' && key
                  ? page?.dashboardNotifications.find(d => d.notificationKey === key)
                  : undefined;
                const canAck = !closed && !older && key && (delivered || ['SENT', 'AVAILABLE'].includes(n.status)) &&
                  !['SAFE', 'UNKNOWN'].includes(n.level) && n.alertKind !== 'RECOVERY' &&
                  history?.ack?.ackedNotificationKey !== key;
                const ackedThis = !!key && history?.ack?.ackedNotificationKey === key;
                const badgeSuffix =
                  n.missedCertainty === 'ESTIMATED'
                    ? 'Estimated'
                    : n.missedCertainty === 'CONFIRMED'
                      ? 'Confirmed'
                      : n.alertKind === 'RECOVERY'
                        ? n.level === 'WATCH'
                          ? 'Improved · still tight'
                          : 'Recovery'
                        : undefined;
                return (
                  <li key={i} className={`notif-item ${n.level}`}>
                    <div className="notif-item-head">
                      <RiskBadge
                        level={n.level}
                        size="sm"
                        suffix={badgeSuffix}
                      />
                      <span className="notif-meta tabular">
                        {time(n.createdAt)} · {n.channel === 'TELEGRAM' ? 'Telegram' : 'Dashboard'} · {n.status.replace('_', ' ')}
                      </span>
                    </div>
                    {delivered && <p className="notif-msg">{delivered.messageText}</p>}
                    {delivered && <p className="notif-meta tabular">Available on dashboard · {time(delivered.availableAt)}</p>}
                    {canAck && (
                      <button
                        type="button"
                        disabled={busy}
                        className="ack-btn"
                        onClick={() => run(async signal => {
                          const result = await api.acknowledge(journey, signal, key);
                          return () => setMessage(result.updated
                            ? 'Acknowledged. Risk is unchanged.'
                            : 'No change to the existing acknowledgment.');
                        })}
                      >
                        <CheckCircle2 size={16} aria-hidden />
                        Got it
                      </button>
                    )}
                    {ackedThis && (
                      <p className="mt-2 mb-0 text-xs font-bold text-teal-800">Acknowledged · {closed ? 'Monitoring ended' : 'Monitoring continues'}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {(older || page?.nextCursor) && (
            <div className="flex flex-wrap gap-4">
              {older && (
                <button type="button" disabled={busy} className="text-action" onClick={() => setOlder(undefined)}>
                  Latest alerts
                </button>
              )}
              {page?.nextCursor && (
                <button
                  type="button"
                  disabled={busy}
                  className="text-action"
                  onClick={() => run(async signal => {
                    const next = await api.history(journey, signal, page.nextCursor);
                    return () => setOlder(next);
                  })}
                >
                  Older alerts
                </button>
              )}
            </div>
          )}

          {showNotifications && !showControls && (
            <>
              <p className="text-sm font-medium text-teal-800 m-0" role="status">{busy ? 'Please wait…' : message}</p>
              {error && <p role="alert" className="error m-0">{error}</p>}
            </>
          )}
        </section>
      )}

      {showControls && !closed && (
        <section className="panel space-y-4" aria-label="Telegram and monitoring controls">
          <div className="section-title">
            <MessageSquare size={20} aria-hidden />
            <h2>Telegram &amp; monitoring controls</h2>
          </div>

          <div className="controls-split">
            <div className="control-box">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3>Telegram alerts</h3>
                {check?.summary && (
                  <span className="text-xs font-bold text-slate-600">
                    Status: {check.summary.journey.telegramLinked ? 'Linked' : 'Not linked'}
                  </span>
                )}
              </div>
              {(api.isMock(journey) || link?.mock) && (
                <p>Mock Telegram link — no Telegram bot active locally.</p>
              )}
              {link && (
                link.mock ? (
                  <p className="tabular">Simulated expiry: {time(link.deadline)}. No message was sent.</p>
                ) : (
                  <p className="tabular">
                    Single-use link expires {time(link.deadline)}. Tap Start in Telegram and check the bot’s reply to confirm.
                  </p>
                )
              )}
              <div className="control-actions">
                {link && !link.mock && (
                  <button type="button" className="btn-primary" disabled={busy} onClick={link.open}>
                    Open Telegram
                  </button>
                )}
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => run(async signal => {
                    const result = await api.telegram(journey, signal);
                    return () => setLink(result);
                  })}
                >
                  {api.isMock(journey) || link?.mock ? 'Check mock link' : link ? 'Request another link' : 'Connect Telegram'}
                </button>
              </div>
            </div>

            <div className={`control-box${confirm ? ' danger' : ''}`}>
              <div className="flex items-center gap-2">
                {confirm ? <ShieldAlert size={18} className="text-red-700" aria-hidden /> : <Power size={18} className="text-slate-600" aria-hidden />}
                <h3>Stop monitoring</h3>
              </div>
              {!confirm ? (
                <>
                  <p>End automatic checks and alerts for this journey.</p>
                  <div className="control-actions">
                    <button type="button" disabled={busy} className="btn-secondary" onClick={() => setConfirm(true)}>
                      Stop monitoring
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p>End checks for this journey? No further evaluations or alerts will be generated.</p>
                  <div className="control-actions">
                    <button
                      type="button"
                      disabled={busy}
                      className="btn-danger"
                      onClick={() => run(async signal => {
                        const status = await api.stop(journey, signal);
                        return () => { setLink(undefined); close(status); };
                      })}
                    >
                      Yes, stop monitoring
                    </button>
                    <button type="button" disabled={busy} className="btn-secondary" onClick={() => setConfirm(false)}>
                      Keep monitoring
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>

          <p className="text-sm font-medium text-teal-800 m-0" role="status">{busy ? 'Please wait…' : message}</p>
          {error && <p role="alert" className="error m-0">{error}</p>}
        </section>
      )}
    </>
  );
}
