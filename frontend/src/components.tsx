import {
  CircleCheck, CircleHelp, CircleX, Clock3, FlaskConical, History,
  OctagonAlert, Radio, TriangleAlert, type LucideIcon,
} from 'lucide-react';
import type { DataLabel, RiskLevel } from '../../shared/types';

export const RISK_META: Record<RiskLevel, { label: string; Icon: LucideIcon }> = {
  SAFE: { label: 'SAFE', Icon: CircleCheck },
  WATCH: { label: 'WATCH', Icon: Clock3 },
  AT_RISK: { label: 'AT RISK', Icon: TriangleAlert },
  CRITICAL: { label: 'CRITICAL', Icon: OctagonAlert },
  MISSED: { label: 'MISSED', Icon: CircleX },
  UNKNOWN: { label: 'UNKNOWN', Icon: CircleHelp },
};

export function RiskBadge({
  level,
  size = 'md',
  suffix,
}: {
  level?: RiskLevel;
  size?: 'sm' | 'md' | 'lg';
  suffix?: string;
}) {
  const key = level ?? 'UNKNOWN';
  const { label, Icon } = RISK_META[key];
  const iconSize = size === 'sm' ? 14 : size === 'lg' ? 18 : 16;
  return (
    <span className={`risk-badge risk-${key} risk-${size}`}>
      <Icon size={iconSize} aria-hidden />
      <span>{level ? label : 'Unavailable'}{suffix ? ` · ${suffix}` : ''}</span>
    </span>
  );
}

const MODE_META: Record<DataLabel, { Icon: LucideIcon; title: string }> = {
  SIMULATED: { Icon: FlaskConical, title: 'Simulated railway data' },
  RECORDED: { Icon: History, title: 'Recorded historical observations' },
  LIVE: { Icon: Radio, title: 'Live railway feed' },
};

export function DataChip({
  mode,
  detail,
  compact = false,
}: {
  mode: DataLabel;
  detail?: string;
  compact?: boolean;
}) {
  const { Icon, title } = MODE_META[mode];
  return (
    <span className={`data-chip mode-${mode}${compact ? ' compact' : ''}`} title={title}>
      <Icon size={compact ? 13 : 14} aria-hidden />
      <span>{mode}</span>
      {detail && <span className="data-chip-detail">· {detail}</span>}
    </span>
  );
}
