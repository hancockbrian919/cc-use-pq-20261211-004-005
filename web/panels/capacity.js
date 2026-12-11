import { node } from '../components.js';
import { actionForm } from '../forms.js';

export function flightSummary(flight) {
  return flight.id + ' · ' + flight.gate + ' · 余量 ' + (flight.allowance - flight.grams) + ' g · 受限余量 '
    + (flight.controlledAllowance - flight.controlledGrams) + ' g';
}

export function overageText(flight) {
  if (!flight.pendingTransfer) return null;
  return flight.id + ' 超额待腾挪 · 总重超 ' + flight.overageGrams + ' g · 受限超 '
    + flight.overageControlledGrams + ' g'
    + (flight.retained ? ' · 已纳入合规留置' : ' · 须改配或留置后方可新增预留与交接');
}

export function adjustmentForm(flight, submit) {
  return actionForm('调整航班额度', [
    { name: 'allowance', label: '总额度 g · ' + flight.id, type: 'number', initial: flight.allowance },
    { name: 'controlledAllowance', label: '受限额度 g', type: 'number', initial: flight.controlledAllowance },
    { name: 'reason', label: '调整依据' }
  ], form => submit('adjust', {
    allowance: Number(form.allowance),
    controlledAllowance: Number(form.controlledAllowance),
    reason: form.reason
  }, { flight: flight.id, version: flight.version }));
}

export function retentionForm(flight, submit) {
  return actionForm('合规留置超额', [
    { name: 'grams', label: '留置总重 g', type: 'number', initial: flight.overageGrams },
    { name: 'controlledGrams', label: '留置受限重 g', type: 'number', initial: flight.overageControlledGrams },
    { name: 'reason', label: '留置依据' }
  ], form => submit('retain', {
    grams: Number(form.grams),
    controlledGrams: Number(form.controlledGrams),
    reason: form.reason
  }, { flight: flight.id, version: flight.version }));
}

export function transferForm(parcel, flights, submit) {
  const options = flights.filter(flight => flight.id !== parcel.allocation.flight)
    .map(flight => [flight.id, flightSummary(flight)]);
  if (!options.length) return node('p', '暂无其他可改配航班。', 'note');
  return actionForm('改配到其他航班', [
    { name: 'flight', label: '目标航班', options, initial: options[0][0] },
    { name: 'reason', label: '改配依据' }
  ], form => submit('transfer', form));
}
