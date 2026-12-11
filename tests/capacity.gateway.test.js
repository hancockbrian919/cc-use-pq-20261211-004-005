import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateway } from '../station/gateway.js';
import { demoData } from '../station/sample.js';
import { fixture } from './workflow.js';

async function service(context) {
  const assets = await mkdtemp(join(tmpdir(), 'freight-capacity-gateway-'));
  const data = fixture();
  const server = gateway(data.ledger, assets);
  context.after(async () => {
    if (server.listening) {
      const shutdown = once(server, 'close');
      server.close();
      await shutdown;
    }
    data.ledger.close();
    await rm(assets, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const send = (path, options) => fetch(origin + path, options);
  return { ...data, origin, send };
}

async function payload(send, path, status, options) {
  const response = await send(path, options);
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  return response.json();
}

function post(value) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value)
  };
}

function weighted(grams, handling = 'general') {
  const data = demoData();
  data.items = [{ ...data.items[0], units: 1, grams, handling }];
  return data;
}

test('flight adjustment and retention travel through the JSON command endpoint', async context => {
  const { ledger, send, prepare, reserve, command } = await service(context);
  prepare('BOX-A', weighted(6500), 6500);
  prepare('BOX-B', weighted(5500), 5500);
  reserve('BOX-A');
  reserve('BOX-B');
  const adjust = command('ZX-610', 'adjust', {
    allowance: 9000, controlledAllowance: 0, reason: '气象配载'
  });
  adjust.request = 'HTTP-ADJUST';
  assert.equal((await payload(send, '/api/commands', 422, post({ ...adjust, role: 'customs' }))).code, 'WRONG_ROLE');
  assert.equal((await payload(send, '/api/commands', 422, post({ ...adjust, flight: 'ZX-999' }))).code, 'UNKNOWN_FLIGHT');
  const applied = await payload(send, '/api/commands', 201, post(adjust));
  assert.equal(applied.flight.allowance, 9000);
  assert.equal(applied.flight.pendingTransfer, true);
  assert.equal(applied.replayed, false);
  const replay = await payload(send, '/api/commands', 200, post(adjust));
  assert.deepEqual(replay, { ...applied, replayed: true });
  const flight = await payload(send, '/api/flights/ZX-610', 200);
  assert.equal(flight.overageGrams, 3000);
  assert.equal(flight.version, 1);
  assert.equal((await payload(send, '/api/flights/ZX-999', 404)).code, 'NOT_FOUND');
  const history = await payload(send, '/api/flights/ZX-610/history', 200);
  assert.deepEqual(history.events.map(event => event.action), ['adjust']);
  const fact = await payload(send, '/api/flights/ZX-610/history/' + history.events[0].seq, 200);
  assert.equal(fact.evidence.reason, '气象配载');
  assert.equal(fact.evidence.allowance, 9000);
  assert.equal(fact.result.overageGrams, 3000);
  assert.equal(ledger.epoch(), 10);
});

test('stale flight version and missing parcel/role fields are rejected without partial writes', async context => {
  const { ledger, send, prepare, reserve, handOver } = await service(context);
  prepare('BOX-A', weighted(4000), 4000);
  reserve('BOX-A');
  handOver('BOX-A', 'RCPT-A');
  const base = {
    request: 'HTTP-ONE', flight: 'ZX-610', version: 0, role: 'ramp', action: 'adjust',
    data: { allowance: 15000, controlledAllowance: 5000, reason: '调度' }
  };
  const applied = await payload(send, '/api/commands', 201, post(base));
  assert.equal(applied.flight.allowance, 15000);
  const stale = { ...base, request: 'HTTP-TWO' };
  assert.deepEqual((await payload(send, '/api/commands', 409, post(stale))).facts, { currentVersion: 1 });
  assert.equal((await payload(send, '/api/commands', 409,
    post({ ...base, request: 'HTTP-THREE', version: 1, data: { allowance: 3000, controlledAllowance: 0, reason: 'x' } })))
    .code, 'ADJUST_BELOW_DISPATCHED');
  assert.equal((await payload(send, '/api/commands', 422,
    post({ request: 'HTTP-FOUR', flight: 'ZX-610', version: 1, role: 'ramp',
      action: 'adjust', data: {} })))
    .code, 'INVALID_FIELDS');
  const partial = await payload(send, '/api/commands', 201,
    post({ request: 'HTTP-FIVE', flight: 'ZX-610', version: 1, role: 'ramp', action: 'adjust',
      data: { controlledAllowance: 0, reason: '只调受限额度' } }));
  assert.equal(partial.flight.allowance, 15000);
  assert.equal(partial.flight.controlledAllowance, 0);
  assert.equal(ledger.flight('ZX-610').allowance, 15000);
  assert.equal(ledger.flightHistory('ZX-610').events.length, 2);
});
