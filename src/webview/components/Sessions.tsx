import type { SessionView } from '../../shared/protocol';
import { fmtAgo, fmtCost } from '../../shared/format';
import { Dot, Empty, Icon } from './common';
import { costTitle, useShowCost } from './Cost';
import { sessionName } from './Sidebar';

/** What each tracked session holds and (estimated) spent; shown when nothing is selected. */
export function SessionsOverview({ sessions, now, hint }: { sessions: SessionView[]; now: number; hint: string }) {
  const showCost = useShowCost();
  const shown = sessions.filter((s) => s.runIds.length || s.agentCount || s.taskCount || s.mainCost.usd > 0);
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>Sessions</h1>
        </div>
        <p class="run-desc">
          {hint} {showCost && 'Costs are estimates at Anthropic API list prices: the main conversation, plus every workflow run and agent the session started.'}
        </p>
      </header>
      <div class="tab-body">
        {!shown.length ? (
          <Empty icon="history" title="No sessions yet" />
        ) : (
          <table class="token-table sessions-table">
            <thead>
              <tr>
                <th>Session</th>
                <th class="num">Workflows</th>
                <th class="num">Agents</th>
                <th class="num">Tasks</th>
                <th class="num">Active</th>
                {showCost && <th class="num">Main</th>}
                {showCost && <th class="num">Total</th>}
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <tr key={s.sessionId} title={`Session ${s.sessionId} · ${s.project}`}>
                  <td class="ellipsis">
                    <Dot class={`inline ${s.live ? 'tone-ok' : 'tone-muted'}`} title={s.live ? 'Live session' : 'Session not running'} /> {sessionName(s, s.sessionId)}
                    {s.loading && <Icon name="loading~spin" class="muted" title="Still reading the transcript; totals are partial" />}
                  </td>
                  <td class="num">{s.runIds.length || '–'}</td>
                  <td class="num">{s.agentCount || '–'}</td>
                  <td class="num">{s.taskCount || '–'}</td>
                  <td class="num muted">{s.lastActivity ? fmtAgo(now - s.lastActivity) : ''}</td>
                  {showCost && (
                    <td class="num" title={costTitle(s.mainCost)}>
                      {fmtCost(s.mainCost)}
                    </td>
                  )}
                  {showCost && (
                    <td class="num" title={costTitle(s.totalCost)}>
                      <strong>{fmtCost(s.totalCost)}</strong>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
