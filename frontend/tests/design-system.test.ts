import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PROFILE_MINUTES, type DataLabel, type RiskLevel } from '../../shared/types';
import { DataChip, RiskBadge } from '../src/components';
import { Setup } from '../src/Setup';
import { demo } from '../src/journey';

test('RiskBadge communicates every level with semantic class, icon and text', () => {
  const levels: RiskLevel[] = ['SAFE', 'WATCH', 'AT_RISK', 'CRITICAL', 'MISSED', 'UNKNOWN'];
  for (const level of levels) {
    const html = renderToStaticMarkup(createElement(RiskBadge, { level }));
    assert.ok(html.includes(`risk-${level}`), level);
    assert.ok(html.includes('<svg'), level);
    assert.ok(html.includes(level.replace('_', ' ')), level);
  }
});

test('DataChip renders distinct SIMULATED, RECORDED and LIVE labels', () => {
  const modes: DataLabel[] = ['SIMULATED', 'RECORDED', 'LIVE'];
  for (const mode of modes) {
    const html = renderToStaticMarkup(createElement(DataChip, { mode }));
    assert.ok(html.includes(`mode-${mode}`), mode);
    assert.ok(html.includes(mode), mode);
    assert.ok(html.includes('<svg'), mode);
  }
});

test('Setup renders structured journey legs, profile descriptions and demo action', () => {
  const html = renderToStaticMarkup(createElement(Setup, {
    mode: 'SIMULATED',
    values: demo,
    update() {},
    submit() {},
    pending: false,
    continuous: true,
    active: false,
    failure: '',
  }));
  for (const expected of [
    '1 · Incoming train',
    '2 · Interchange station',
    '3 · Connecting train',
    'Patna Junction (PNBE)',
    'Try Replay Demo',
    'Start monitoring',
    'Suitcases or heavy bags',
    `${PROFILE_MINUTES.luggage} min`,
    `${PROFILE_MINUTES.senior} min`,
  ]) {
    assert.ok(html.includes(expected), expected);
  }
});
