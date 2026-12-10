// How the hook bridge's health is shown: the dashboard badge and the status bar tooltip.
import type { BridgeInfo, BridgeState } from './protocol';

export interface BridgeBadge {
  state: BridgeState;
  label: string;
  /** Codicon name. */
  icon: string;
  /** The fix the badge offers (it runs "Install Hook Bridge…"); none when installed. */
  verb?: 'Install' | 'Update' | 'Repair';
  title: string;
}

export function bridgeBadge(b: BridgeInfo): BridgeBadge {
  const state: BridgeState = b.state ?? (b.installed ? 'installed' : 'off');
  const where = b.detail ? ` (${b.detail})` : '';
  const sent = b.installed ? 'Actions are still sent to Claude.' : 'Actions open the Claude chat with the request prefilled.';
  const also = b.warning ? ` Note: ${b.warning}.` : '';
  switch (state) {
    case 'installed':
      return { state, label: 'Bridge', icon: 'plug', title: `Hook bridge installed${where}. Actions are sent to Claude directly.${also}` };
    case 'outdated':
      return { state, label: 'Update bridge', icon: 'sync', verb: 'Update', title: `Hook bridge outdated${b.reason ? `: ${b.reason}` : ''}${where}. ${sent}${also} Click to update it.` };
    case 'broken':
      return { state, label: 'Bridge broken', icon: 'warning', verb: 'Repair', title: `Hook bridge broken${b.reason ? `: ${b.reason}` : ''}. ${sent}${also} Click to repair it.` };
    default:
      return {
        state: 'off',
        label: 'Bridge off',
        icon: 'debug-disconnect',
        verb: 'Install',
        title: `${b.detail || 'The hook bridge is not installed'}. Actions open the Claude chat with the request prefilled. Click to install the hook bridge.`,
      };
  }
}
