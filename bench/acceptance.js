import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { build } from './build.js';
import { handset, launch, measurements } from './browser.js';
import { gateway } from '../station/gateway.js';
import { Ledger } from '../station/ledger.js';
import { seed } from '../station/sample.js';

async function section(page, title, heading) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: heading, exact: true }).waitFor();
}

function declaration(grams, handling) {
  return {
    seal: 'SEAL-X' + grams,
    items: [{
      id: 'LIST-1', label: '合成样本', units: 1, grams,
      regime: 'standard', handling
    }]
  };
}

let stockSequence = 0;

function stock(ledger, id, grams, handling, flight) {
  let version = 0;
  const send = (action, role, data) => {
    ledger.execute({
      request: 'STOCK-' + (++stockSequence), parcel: id, version, role, action, data
    });
    version++;
  };
  const data = declaration(grams, handling);
  send('register', 'warehouse', data);
  send('scan', 'warehouse', {
    seal: data.seal, grams, counts: [{ id: 'LIST-1', units: 1 }]
  });
  send('decide', 'customs', { id: 'LIST-1', outcome: 'pass', reason: '查验通过' });
  send('inspect', 'security', {
    method: handling === 'controlled' ? 'manual' : 'xray', outcome: 'pass', reason: '安检通过'
  });
  if (flight) send('allocate', 'ramp', { flight });
}

async function openLoad(page, id) {
  await page.locator('#scan-input').fill(id);
  await page.locator('#find button').click();
  await page.getByRole('heading', { name: id }).waitFor();
  await section(page, '装载交接', '航班额度与装载');
}

async function flightAdjust(page, fields) {
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: '调整航班额度', exact: true }) });
  for (const [name, value] of Object.entries(fields)) await form.locator('[name="' + name + '"]').fill(value);
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
    form.getByRole('button', { name: '调整航班额度', exact: true }).click()
  ]);
  await page.waitForFunction(() => /超额待腾挪|已交接/.test(document.querySelector('#workspace')?.innerText ?? ''));
}

async function operation(page, title, fields, summary) {
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  for (const [name, value] of Object.entries(fields)) {
    const control = form.locator('[name="' + name + '"]');
    if (await control.evaluate(element => element.tagName === 'SELECT')) await control.selectOption(value);
    else await control.fill(value);
  }
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
    form.getByRole('button', { name: title, exact: true }).click()
  ]);
  await page.locator('#workspace .meta').getByText(summary, { exact: false }).waitFor();
  await page.locator('#workspace .tablist button[aria-pressed="true"]').waitFor({ state: 'detached' });
}


async function loadShedding(browser, origin, mode, ledger) {
  stock(ledger, 'BOX-LOAD-A', 4000, 'general', 'ZX-610');
  stock(ledger, 'BOX-LOAD-B', 3000, 'controlled', 'ZX-610');
  const { context, page } = await handset(browser, origin);
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/' + mode + '/');
    await page.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
    await openLoad(page, 'BOX-LOAD-B');
    await page.getByRole('heading', { name: '调整航班额度', exact: true }).waitFor();
    const stale = await context.newPage();
    await stale.goto(origin + '/' + mode + '/');
    await stale.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
    await openLoad(stale, 'BOX-LOAD-B');
    await stale.getByRole('heading', { name: '调整航班额度', exact: true }).waitFor();
    const entry = await measurements(page, 'load-view');
    if (mode === 'split') assert.ok(entry.scripts.bytes <= 16896, 'load view scripts ' + entry.scripts.bytes);
    assert.ok(entry.cls <= 0.05, 'entry cls ' + entry.cls);
    await flightAdjust(page, { allowance: '6500', controlledAllowance: '2000', reason: '机型调配减载' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.match(await page.locator('#workspace').innerText(), /超额待腾挪/);
    assert.equal(ledger.flight('ZX-610').pendingTransfer, true);
    await page.getByRole('heading', { name: '改配到其他航班', exact: true }).waitFor();
    const shedding = await measurements(page, 'load-shedding');
    if (mode === 'split') assert.ok(shedding.scripts.bytes <= 16896, 'load-shedding scripts ' + shedding.scripts.bytes);
    assert.ok(shedding.cls <= 0.05, 'shedding cls ' + shedding.cls);
    assert.ok(Math.max(...shedding.resources.filter(resource => resource.path.startsWith('/api/'))
      .map(resource => resource.bytes)) <= 4096);
    const transferForm = page.locator('form').filter({
      has: page.getByRole('heading', { name: '改配到其他航班', exact: true })
    });
    await transferForm.locator('[name="flight"]').selectOption('ZX-615');
    await transferForm.locator('[name="reason"]').fill('受限货外迁');
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
      transferForm.getByRole('button', { name: '改配到其他航班', exact: true }).click()
    ]);
    await section(page, '装载交接', '航班额度与装载');
    assert.match(await page.locator('#workspace .detail').innerText(), /ZX-615/);
    assert.equal(ledger.detail('BOX-LOAD-B').allocation.flight, 'ZX-615');
    // BOX-001 already occupies ZX-610; BOX-LOAD-A remains there after the controlled move.
    assert.equal(ledger.flight('ZX-610').grams, 6100);
    assert.equal(ledger.flight('ZX-610').controlledGrams, 0);
    assert.equal(ledger.flight('ZX-610').pendingTransfer, false);
    assert.equal(ledger.flight('ZX-615').controlledGrams, 3000);
    const after = await measurements(page, 'after-transfer');
    if (mode === 'split') assert.ok(after.scripts.bytes <= 16896);
    assert.ok(after.cls <= 0.05, 'after cls ' + after.cls);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const handoff = stale.locator('form').filter({
      has: stale.getByRole('heading', { name: '确认交接', exact: true })
    });
    await handoff.locator('[name="receipt"]').fill('RCPT-STALE');
    await Promise.all([
      stale.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 409),
      handoff.getByRole('button', { name: '确认交接', exact: true }).click()
    ]);
    await stale.getByText(/已改配至 ZX-615/).waitFor();
    assert.equal(ledger.detail('BOX-LOAD-B').stage, 'allocated');
    assert.equal(stale.url(), origin + '/' + mode + '/');
    assert.deepEqual(errors, []);
    return { entry, shedding, after };
  } finally {
    await context.close();
  }
}

async function run(browser, mode) {
  const ledger = new Ledger(':memory:', () => new Date('2026-12-11T04:00:00Z'));
  seed(ledger, 47);
  const server = gateway(ledger, resolve('dist'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const { context, page } = await handset(browser, origin);
    let initial, warehouse, complete, receipt;
    try {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin + '/' + mode + '/');
      await page.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
      initial = await measurements(page, 'queue-selectable');
      assert.equal(initial.api.requests, 1);
      assert.ok(initial.api.bytes <= 3800);
      assert.deepEqual(initial.resources.filter(resource => resource.path.startsWith('/api/')).map(r => r.path),
        ['/api/queue']);
      assert.equal(initial.scripts.requests, 1);
      assert.ok(initial.scripts.bytes > 0);

      await page.getByRole('button', { name: 'BOX-001', exact: true }).click();
      await section(page, '仓内核对', '清单和封签');
      warehouse = await measurements(page, 'warehouse-panel');
      const lookup = warehouse.resources.filter(resource => resource.path.startsWith('/api/')).map(r => r.path);
      assert.deepEqual(lookup, ['/api/queue', '/api/parcels/BOX-001']);
      if (mode === 'split') {
        assert.ok(warehouse.resources.some(resource => /\/warehouse-[\w-]+\.js$/.test(resource.path)));
        assert.ok(!warehouse.resources.some(resource => /\/(ramp|history|security|customs)-[\w-]+\.js$/.test(resource.path)));
      }

      await operation(page, '记录实扫', { grams: '2100', 'count-LIST-1': '2', 'count-LIST-2': '0' }, '实扫有差异');
      await section(page, '仓内核对', '清单和封签');
      assert.match(await page.locator('.danger').textContent(), /实扫差异/);
      await operation(page, '记录实扫', { grams: '2100', 'count-LIST-1': '2', 'count-LIST-2': '1' }, '待清单查验');
      await section(page, '清单查验', '逐份清单查验');
      await operation(page, '保存清单裁决', { id: 'LIST-1', reason: '查验到两件申报货物' }, '待清单查验');
      await section(page, '清单查验', '逐份清单查验');
      await operation(page, '保存清单裁决', { id: 'LIST-2', reason: '查验到一件申报货物' }, '待安检');
      await section(page, '航空安检', '整箱航空安检');
      await operation(page, '保存安检', { reason: '现场通道判图通过' }, '可预留');
      await section(page, '装载交接', '航班额度与装载');
      await page.getByText(/ZX-610 .*18000 g/).waitFor();
      await operation(page, '预留航班', { flight: 'ZX-610' }, '已预留');
      await section(page, '装载交接', '航班额度与装载');
      await operation(page, '确认交接', { receipt: 'RCPT-001' }, '已交接');
      await section(page, '装载交接', '已冻结的承运回执');
      receipt = await page.locator('#workspace > .detail').innerText();
      assert.match(receipt, /RCPT-001/);
      assert.match(receipt, /查验到两件申报货物/);
      assert.match(receipt, /现场通道判图通过/);
      await section(page, '处理记录', '货箱操作历史');
      assert.match(await page.locator('#workspace > .detail').innerText(), /第 8 次变更 · 装载 · 交接/);
      const beforeEvidence = await measurements(page, 'handoff-and-history');
      assert.ok(!beforeEvidence.resources.some(resource => /history\/\d+$/.test(resource.path)));
      await page.getByRole('button', { name: '第 2 次变更 · 仓内 · 实扫' }).click();
      await page.getByRole('heading', { name: '第 2 次变更 · 仓内 · 实扫' }).waitFor();
      assert.match(await page.locator('#workspace .detail .detail').innerText(), /当时状态 实扫有差异/);
      await page.getByRole('button', { name: '航班交接单', exact: true }).click();
      await page.getByRole('heading', { name: '航班交接单' }).waitFor();
      const beforeReceipt = await measurements(page, 'manifest-selectable');
      assert.equal(beforeReceipt.resources.filter(resource => resource.path === '/api/receipts/RCPT-001').length, 1);
      await page.getByRole('button', { name: 'RCPT-001', exact: true }).click();
      await page.getByRole('heading', { name: '已冻结的承运回执' }).waitFor();
      complete = await measurements(page, 'manifest-receipt');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
    const capacity = await loadShedding(browser, origin, mode, ledger);
    return {
      initial, warehouse, complete, receipt, capacity,
      handoff: ledger.receipt('RCPT-001'),
      moved: ledger.detail('BOX-LOAD-B').allocation.reassignments,
      flights: ledger.flights()
    };
  } finally {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    ledger.close();
  }
}

await build();
const browser = await launch();
try {
  const split = await run(browser, 'split');
  const single = await run(browser, 'single');
  assert.ok(split.initial.scripts.bytes * 1.55 < single.initial.scripts.bytes);
  assert.ok(split.initial.scripts.bytes <= 10240);
  assert.deepEqual(split.handoff, single.handoff);
  assert.deepEqual(split.moved, single.moved);
  assert.deepEqual(split.flights, single.flights);
  assert.equal(split.receipt, single.receipt);

  const report = {
    chromium: browser.version(),
    identicalHandoff: true,
    identicalCapacity: true,
    profile: {
      split: [split.initial, split.warehouse, split.complete, split.capacity.entry,
        split.capacity.shedding, split.capacity.after],
      single: [single.initial, single.warehouse, single.complete]
    }
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
