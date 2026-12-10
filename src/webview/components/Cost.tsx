import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { CostEstimate } from '../../shared/protocol';
import { totalTokens } from '../../shared/protocol';
import { fmtCost, fmtTokens } from '../../shared/format';

/** workflowLens.showCost: when false, every cost element renders nothing. */
export const ShowCost = createContext(true);
export const useShowCost = () => useContext(ShowCost);

export function costTitle(c?: CostEstimate | null): string {
  if (!c) return '';
  const lines = ['Estimate at Anthropic API list prices (not your plan or invoice).'];
  if (c.unpricedTokens > 0) lines.push(`${fmtTokens(c.unpricedTokens)} tokens from models without a known price are not included (workflowLens.pricing).`);
  return lines.join('\n');
}

export function CostBadge({ cost, class: cls }: { cost?: CostEstimate | null; class?: string }) {
  const show = useShowCost();
  if (!show || !cost) return null;
  return (
    <span class={`cost ${cls ?? ''}`} title={costTitle(cost)}>
      {fmtCost(cost)}
    </span>
  );
}

/** Estimated cost by model (one row per model the agent or run used). */
export function CostTable({ cost }: { cost?: CostEstimate | null }) {
  const show = useShowCost();
  if (!show || !cost || !cost.byModel.length) return null;
  return (
    <table class="token-table cost-table">
      <thead>
        <tr>
          <th>Model</th>
          <th class="num">Tokens</th>
          <th class="num">Est. cost</th>
        </tr>
      </thead>
      <tbody>
        {cost.byModel.map((m) => (
          <tr>
            <td class="mono ellipsis">{m.model}</td>
            <td class="num">{fmtTokens(totalTokens(m.tokens))}</td>
            <td class="num">
              {m.usd === undefined ? (
                <span class="muted" title="No price is known for this model. Add one with the workflowLens.pricing setting.">
                  no price
                </span>
              ) : (
                fmtCost({ usd: m.usd, unpricedTokens: 0 })
              )}
            </td>
          </tr>
        ))}
        {cost.parts.webSearch > 0 && (
          <tr>
            <td>web search</td>
            <td />
            <td class="num">{fmtCost({ usd: cost.parts.webSearch, unpricedTokens: 0 })}</td>
          </tr>
        )}
      </tbody>
    </table>
  );
}
