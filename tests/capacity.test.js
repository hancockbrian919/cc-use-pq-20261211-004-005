import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ledger } from '../station/ledger.js';
import { demoData } from '../station/sample.js';
import { fixture, fixtureTime, refuses } from './workflow.js';

function weighted(grams, handling = 'general') {
  const data = demoData();
  data.items = [{ ...data.items[0], units: 1, grams, handling }];
  return data;
}

let requestSequence = 0;

function adjust(ledger, flight, version, data) {
  return ledger.execute({
    request: 'ADJ-' + flight + '-' + (++requestSequence),
    flight,
    version,
    role: 'ramp',
    action: 'adjust',
    data
  });
}

function retain(ledger, flight, version, data) {
  return ledger.execute({
    request: 'RET-' + flight + '-' + (++requestSequence),
    flight,
    version,
    role: 'ramp',
    action: 'retain',
    data
  });
}

function transfer(submit, id, flight, reason = '腾挪受限货') {
  return submit(id, 'transfer', { flight, reason });
}

test('raising and lowering flight limits persists across restart and rejects limits below dispatched weight', context => {
  const directory = mkdtempSync(join(tmpdir(), 'freight-limits-'));
  const path = join(directory, 'data.sqlite');
  const opened = [];
  context.after(() => {
    for (const connection of opened) connection.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const first = fixture(path);
  opened.push(first.ledger);
  first.prepare('BOX-A', weighted(6500), 6500);
  first.prepare('BOX-B', weighted(4000), 4000);
  first.reserve('BOX-A', 'ZX-612');
  first.handOver('BOX-A', 'RCPT-A', 'ZX-612');
  const raised = adjust(first.ledger, 'ZX-612', 0, {
    allowance: 16000, controlledAllowance: 200, reason: '机型调配'
  });
  assert.equal(raised.flight.allowance, 16000);
  assert.equal(raised.flight.controlledAllowance, 200);
  assert.equal(raised.flight.version, 1);
  refuses(() => adjust(first.ledger, 'ZX-612', 0, {
    allowance: 15000, controlledAllowance: 200, reason: '旧版本'
  }), 'STALE_FLIGHT', { currentVersion: 1 });
  refuses(() => adjust(first.ledger, 'ZX-612', 1, {
    allowance: 6400, controlledAllowance: 0, reason: '低于已交接'
  }), 'ADJUST_BELOW_DISPATCHED', { dispatchedGrams: 6500 });
  const partial = adjust(first.ledger, 'ZX-612', 1, { controlledAllowance: 300, reason: '只调受限额度' });
  assert.equal(partial.flight.allowance, 16000);
  assert.equal(partial.flight.controlledAllowance, 300);
  first.ledger.close();
  opened.shift();
  const restarted = new Ledger(path, () => new Date(fixtureTime));
  opened.push(restarted);
  assert.equal(restarted.flight('ZX-612').allowance, 16000);
  assert.equal(restarted.flight('ZX-612').controlledAllowance, 300);
  assert.equal(restarted.flight('ZX-612').version, 2);
  assert.deepEqual(restarted.flightHistory('ZX-612').events.map(event => event.action), ['adjust', 'adjust']);
});

test('a lowered ceiling turns an over-committed flight into pending transfer, blocking new reservations', context => {
  const { prepare, reserve, submit, ledger } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-A', weighted(6500), 6500);
  prepare('BOX-B', weighted(5500), 5500);
  reserve('BOX-A');
  reserve('BOX-B');
  const result = adjust(ledger, 'ZX-610', 0, {
    allowance: 9000, controlledAllowance: 0, reason: '气象配载'
  });
  assert.equal(result.flight.overageGrams, 3000);
  assert.equal(result.flight.overageControlledGrams, 0);
  assert.equal(result.flight.pendingTransfer, true);
  assert.equal(result.flight.retained, false);
  prepare('BOX-C', weighted(1000), 1000);
  refuses(() => reserve('BOX-C'), 'FLIGHT_OVERAGE_PENDING',
    { flight: 'ZX-610', overageGrams: 3000 });
});

test('controlled overage keeps the flight from being handovered until deficit is moved out', context => {
  const { prepare, reserve, handOver, ledger, submit } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-GEN', weighted(4000), 4000);
  prepare('BOX-CTL', weighted(3000, 'controlled'), 3000, 'manual');
  reserve('BOX-GEN');
  reserve('BOX-CTL');
  adjust(ledger, 'ZX-610', 0, { allowance: 18000, controlledAllowance: 2000, reason: '下调受限额度' });
  const state = ledger.flight('ZX-610');
  assert.equal(state.overageControlledGrams, 1000);
  assert.equal(state.overageGrams, 0);
  refuses(() => handOver('BOX-GEN', 'RCPT-GEN'), 'TRANSFER_PENDING',
    { overageControlledGrams: 1000 });
  transfer(submit, 'BOX-CTL', 'ZX-615');
  const after = ledger.flight('ZX-610');
  assert.equal(after.overageControlledGrams, 0);
  assert.equal(after.pendingTransfer, false);
  handOver('BOX-GEN', 'RCPT-GEN');
  handOver('BOX-CTL', 'RCPT-CTL', 'ZX-615');
  assert.deepEqual(ledger.manifest('ZX-610').records.map(row => row.receipt), ['RCPT-GEN']);
  assert.deepEqual(ledger.manifest('ZX-615').records.map(row => row.receipt), ['RCPT-CTL']);
});

test('retention explicitly covers the pending deficit and reopens reservation and handoff', context => {
  const { prepare, reserve, handOver, ledger, submit } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-A', weighted(6500), 6500);
  prepare('BOX-B', weighted(5500), 5500);
  reserve('BOX-A');
  reserve('BOX-B');
  adjust(ledger, 'ZX-610', 0, { allowance: 9000, controlledAllowance: 0, reason: '减载' });
  refuses(() => retain(ledger, 'ZX-610', 1, { grams: 2000, controlledGrams: 0, reason: '部分留置' }),
    'RETENTION_SHORT', { overageGrams: 3000 });
  const scoped = retain(ledger, 'ZX-610', 1, { grams: 3000, controlledGrams: 0, reason: '监管留置' });
  assert.equal(scoped.flight.retained, true);
  prepare('BOX-C', weighted(500), 500);
  reserve('BOX-C', 'ZX-612');
  handOver('BOX-A', 'RCPT-A');
  const view = ledger.flight('ZX-610');
  assert.equal(view.pendingTransfer, true);
  assert.equal(view.retained, true);
  assert.equal(view.grams, 12000);
  assert.equal(view.handedOver, 1);
  assert.deepEqual(ledger.flightHistory('ZX-610').events.map(event => event.action), ['retain', 'adjust']);
});

test('transfer moves a reservation atomically only when the target has both total and controlled headroom', context => {
  const { prepare, reserve, submit, ledger, handOver } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-CTL', weighted(3000, 'controlled'), 3000, 'manual');
  reserve('BOX-CTL');
  const before = ledger.detail('BOX-CTL');
  refuses(() => transfer(submit, 'BOX-CTL', 'ZX-612'), 'OVER_CONTROLLED_CAPACITY',
    { available: 0, required: 3000 });
  assert.deepEqual(ledger.detail('BOX-CTL').allocation, before.allocation);
  assert.equal(ledger.flight('ZX-610').grams, 3000);
  assert.equal(ledger.flight('ZX-612').grams, 0);
  transfer(submit, 'BOX-CTL', 'ZX-615', '受限货须转入有受限额度的航班');
  const moved = ledger.flight('ZX-610');
  assert.equal(moved.grams, 0);
  assert.equal(moved.controlledGrams, 0);
  assert.equal(ledger.flight('ZX-615').grams, 3000);
  assert.equal(ledger.flight('ZX-615').controlledGrams, 3000);
  const trail = ledger.detail('BOX-CTL').allocation.reassignments;
  assert.deepEqual(trail, [{
    from: 'ZX-610',
    to: 'ZX-615',
    at: fixtureTime,
    actor: 'ramp',
    reason: '受限货须转入有受限额度的航班'
  }]);
  refuses(() => handOver('BOX-CTL', 'RCPT-CTL', 'ZX-610'), 'FLIGHT_MISMATCH',
    { currentFlight: 'ZX-615', reassigned: true });
  handOver('BOX-CTL', 'RCPT-CTL', 'ZX-615');
  const receipt = ledger.receipt('RCPT-CTL');
  assert.equal(receipt.reassignments.length, 1);
  assert.equal(receipt.reassignments[0].to, 'ZX-615');
  const facts = ledger.historyFact('BOX-CTL', ledger.history('BOX-CTL').events[1].seq);
  assert.equal(facts.evidence.flight, 'ZX-615');
});

test('a transfer that exceeds the target total capacity leaves the origin reservation untouched', context => {
  const { prepare, reserve, submit, ledger } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-BIG', weighted(8000), 8000);
  prepare('BOX-FILL', weighted(5000), 5000);
  reserve('BOX-BIG');
  reserve('BOX-FILL');
  transfer(submit, 'BOX-BIG', 'ZX-612');
  refuses(() => transfer(submit, 'BOX-FILL', 'ZX-612'), 'OVER_CAPACITY',
    { available: 4000, required: 5000 });
  assert.equal(ledger.detail('BOX-FILL').allocation.flight, 'ZX-610');
  assert.equal(ledger.flight('ZX-612').grams, 8000);
  assert.equal(ledger.flight('ZX-610').grams, 5000);
});

test('flight limits and adjustment evidence survive process restart with completed handovers intact', context => {
  const directory = mkdtempSync(join(tmpdir(), 'freight-restart-'));
  const path = join(directory, 'data.sqlite');
  const opened = [];
  context.after(() => {
    for (const connection of opened) connection.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const first = fixture(path);
  opened.push(first.ledger);
  first.prepare('BOX-ONE', weighted(4000), 4000);
  first.prepare('BOX-TWO', weighted(4000), 4000);
  first.reserve('BOX-ONE');
  first.reserve('BOX-TWO');
  first.handOver('BOX-ONE', 'RCPT-ONE');
  adjust(first.ledger, 'ZX-610', 0, { allowance: 6000, controlledAllowance: 0, reason: '减载' });
  first.ledger.close();
  opened.shift();
  const restarted = new Ledger(path, () => new Date(fixtureTime));
  opened.push(restarted);
  const view = restarted.flight('ZX-610');
  assert.equal(view.allowance, 6000);
  assert.equal(view.handedOver, 1);
  assert.equal(view.overageGrams, 2000);
  assert.equal(view.pendingTransfer, true);
  const fact = restarted.flightHistoryFact('ZX-610', restarted.flightHistory('ZX-610').events[0].seq);
  assert.equal(fact.evidence.reason, '减载');
  assert.equal(fact.result.overageGrams, 2000);
  assert.equal(restarted.receipt('RCPT-ONE').grams, 4000);
});
