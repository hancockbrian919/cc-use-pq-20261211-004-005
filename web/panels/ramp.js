import { node } from '../components.js';
import { actionForm } from '../forms.js';
import { flightSummary, overageText, adjustmentForm, retentionForm, transferForm } from './capacity.js';

export function receiptView(receipt) {
  const panel = node('div', undefined, 'receipt');
  panel.append(
    node('h3', '已冻结的承运回执'),
    node('p', '回执 ' + receipt.receipt + ' · 航班 ' + receipt.flight + ' · 封签 ' + receipt.seal, 'meta'),
    node('p', '申报第 ' + receipt.revision + ' 版 · ' + receipt.grams + ' g · 交接于 ' + receipt.occurredAt, 'meta'),
    node('p', '安检依据 ' + receipt.inspection.reason, 'meta'),
    ...receipt.lines.map(line => node('p',
      line.id + ' · ' + line.label + ' · ' + line.units + ' 件 · ' + line.checked.reason, 'meta')),
    ...(receipt.reassignments ?? []).map(trail => node('p',
      '改配 ' + trail.from + ' → ' + trail.to + ' · ' + trail.reason + ' · ' + trail.at, 'meta')));
  return panel;
}

export async function render(parcel, context) {
  const receipt = parcel.dispatch && await context.request('/api/receipts/' + parcel.dispatch.receipt);
  if (receipt) return receiptView(receipt);
  const panel = node('div');
  panel.append(node('h3', '航班额度与装载'));
  const flights = await context.request('/api/flights');
  if (parcel.allocation) {
    const { seal, flight } = parcel.allocation;
    const moved = parcel.allocation.reassignments ?? [];
    panel.append(node('p', '已预留 ' + flight + ' · ' + parcel.allocation.grams + ' g'
      + (moved.length ? ' · 由 ' + moved.map(trail => trail.from).join('、') + ' 改配' : ''), 'meta'));
    const alert = overageText(flights.find(option => option.id === flight));
    if (alert) panel.append(node('p', alert, 'danger'));
    panel.append(actionForm('确认交接', [
      { name: 'seal', label: '交接封签', initial: seal },
      { name: 'receipt', label: '承运回执编码' }
    ], form => context.submit('dispatch', { ...form, flight })));
    panel.append(transferForm(parcel, flights, context.submit));
  } else if (parcel.readiness.ready) {
    panel.append(actionForm('预留航班', [{
      name: 'flight', label: '装载航班',
      options: flights.map(option => [option.id, option.id + ' · ' + option.gate]),
      initial: flights[0].id
    }], form => context.submit('allocate', form)));
  } else {
    panel.append(node('p', '等待全部清单查验和整箱安检通过。', 'note'));
  }
  const active = flights.find(option => option.id === (parcel.allocation?.flight ?? flights[0].id));
  panel.append(node('p', flights.map(flightSummary).join('\n'), 'meta'));
  if (active) panel.append(adjustmentForm(active, context.flightCommand));
  if (active?.pendingTransfer) panel.append(retentionForm(active, context.flightCommand));
  return panel;
}
