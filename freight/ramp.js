import { code, integer, text, object, conflict, requireFact, requireOpen } from './terms.js';
import { declarationSummary } from './declarations.js';
import { requireCleared } from './checkpoint.js';

export const flightCatalog = Object.freeze([
  Object.freeze({ id: 'ZX-610', gate: '东侧 1', allowance: 18000, controlledAllowance: 5000 }),
  Object.freeze({ id: 'ZX-612', gate: '东侧 2', allowance: 12000, controlledAllowance: 0 }),
  Object.freeze({ id: 'ZX-615', gate: '南侧 1', allowance: 25000, controlledAllowance: 10000 })
]);

export function flightUsage(parcels) {
  const total = { grams: 0, controlledGrams: 0, reserved: 0, handedOver: 0 };
  for (const parcel of parcels) {
    total.grams += parcel.allocation.grams;
    if (parcel.allocation.handling === 'controlled') total.controlledGrams += parcel.allocation.grams;
    if (parcel.stage === 'dispatched') total.handedOver += 1;
    else total.reserved += 1;
  }
  return total;
}

export function dispatchedUsage(parcels) {
  const total = { grams: 0, controlledGrams: 0 };
  for (const parcel of parcels) {
    if (parcel.stage !== 'dispatched') continue;
    total.grams += parcel.allocation.grams;
    if (parcel.allocation.handling === 'controlled') total.controlledGrams += parcel.allocation.grams;
  }
  return total;
}

export function flightOverage(usage, limits) {
  return {
    grams: Math.max(0, usage.grams - limits.allowance),
    controlledGrams: Math.max(0, usage.controlledGrams - limits.controlledAllowance)
  };
}

export function retentionCovers(limits, overage) {
  const pending = overage.grams > 0 || overage.controlledGrams > 0;
  const scope = limits.retention;
  return pending && Boolean(scope)
    && scope.grams >= overage.grams && scope.controlledGrams >= overage.controlledGrams;
}

export function flightView(flight, limits, parcels) {
  const usage = flightUsage(parcels);
  const dispatched = dispatchedUsage(parcels);
  const overage = flightOverage(usage, limits);
  const pendingTransfer = overage.grams > 0 || overage.controlledGrams > 0;
  return {
    id: flight.id,
    gate: flight.gate,
    version: limits.version,
    allowance: limits.allowance,
    controlledAllowance: limits.controlledAllowance,
    grams: usage.grams,
    controlledGrams: usage.controlledGrams,
    reserved: usage.reserved,
    handedOver: usage.handedOver,
    dispatchedGrams: dispatched.grams,
    dispatchedControlledGrams: dispatched.controlledGrams,
    overageGrams: overage.grams,
    overageControlledGrams: overage.controlledGrams,
    pendingTransfer,
    retained: retentionCovers(limits, overage)
  };
}

export function flightById(id) {
  const flight = flightCatalog.find(option => option.id === code(id, '航班'));
  requireFact(flight, 'UNKNOWN_FLIGHT', '前置货站未开放该航班');
  return flight;
}

export function adjustedLimits(input, dispatched, current) {
  object(input, '额度调整', ['reason'], ['allowance', 'controlledAllowance']);
  requireFact(input.allowance !== undefined || input.controlledAllowance !== undefined,
    'INVALID_FIELDS', '额度调整至少需要一项新额度', { required: ['allowance', 'controlledAllowance'] });
  const allowance = input.allowance === undefined
    ? current.allowance : integer(input.allowance, '航班总额度', 0, 5000000);
  const controlledAllowance = input.controlledAllowance === undefined
    ? current.controlledAllowance : integer(input.controlledAllowance, '受限货额度', 0, 5000000);
  const reason = text(input.reason, '调整依据');
  conflict(allowance >= dispatched.grams, 'ADJUST_BELOW_DISPATCHED',
    '新总额度不得低于该航班已交接货箱实占克重',
    { dispatchedGrams: dispatched.grams, allowance });
  conflict(controlledAllowance >= dispatched.controlledGrams, 'ADJUST_BELOW_DISPATCHED',
    '新受限货额度不得低于该航班已交接受限货实占克重',
    { dispatchedControlledGrams: dispatched.controlledGrams, controlledAllowance });
  return { allowance, controlledAllowance, reason };
}

export function retentionScope(input, overage) {
  object(input, '合规留置', ['reason'], ['grams', 'controlledGrams']);
  const grams = input.grams === undefined ? overage.grams : integer(input.grams, '留置总重', 0, 5000000);
  const controlledGrams = input.controlledGrams === undefined
    ? overage.controlledGrams : integer(input.controlledGrams, '留置受限重', 0, 5000000);
  const reason = text(input.reason, '留置依据');
  conflict(grams >= overage.grams && controlledGrams >= overage.controlledGrams, 'RETENTION_SHORT',
    '合规留置范围须覆盖当前超额赤字', {
      overageGrams: overage.grams, overageControlledGrams: overage.controlledGrams,
      grams, controlledGrams
    });
  return { grams, controlledGrams, reason };
}

export function allocate(parcel, input, controls) {
  requireOpen(parcel);
  requireCleared(parcel);
  object(input, '预留', ['flight']);
  const flight = flightById(input.flight);
  const state = controls(flight.id);
  const allocated = flightUsage(state.parcels);
  const grams = parcel.scan.grams;
  const handling = declarationSummary(parcel).handling;

  conflict(!state.pendingTransfer || state.retained, 'FLIGHT_OVERAGE_PENDING',
    '航班超额待腾挪，须先消除赤字或纳入合规留置才能新增预留', {
      flight: flight.id, overageGrams: state.overageGrams,
      overageControlledGrams: state.overageControlledGrams
    });
  conflict(allocated.grams + grams <= state.allowance,
    'OVER_CAPACITY', '航班总额度不足', { available: state.allowance - allocated.grams, required: grams });
  const restricted = handling === 'controlled' ? grams : 0;
  conflict(allocated.controlledGrams + restricted <= state.controlledAllowance,
    'OVER_CONTROLLED_CAPACITY', '当前航班受限货额度不足',
    { available: state.controlledAllowance - allocated.controlledGrams, required: restricted });

  return {
    ...parcel,
    stage: 'allocated',
    allocation: { flight: flight.id, grams, handling, revision: parcel.revision, seal: parcel.seal }
  };
}

export function release(parcel, input) {
  conflict(parcel.stage === 'allocated', 'NOT_RESERVED', '只有尚未交接的预留可以解除');
  object(input, '解除预留', ['reason']);
  return { ...parcel, stage: 'open', allocation: null, releaseReason: text(input.reason, '解除依据') };
}

export function transfer(parcel, input, actor, occurredAt, controls) {
  conflict(parcel.stage === 'allocated', 'NOT_RESERVED', '只有尚未交接的预留可以改配');
  requireCleared(parcel);
  object(input, '改配预留', ['flight', 'reason']);
  const target = flightById(input.flight);
  conflict(target.id !== parcel.allocation.flight, 'SAME_FLIGHT', '目标航班不能是当前预留航班');
  const reason = text(input.reason, '改配依据');
  const state = controls(target.id);
  const used = flightUsage(state.parcels);
  const grams = parcel.allocation.grams;
  const restricted = parcel.allocation.handling === 'controlled' ? grams : 0;
  conflict(!state.pendingTransfer, 'FLIGHT_OVERAGE_PENDING',
    '目标航班超额待腾挪，不能接收改配', {
      flight: target.id, overageGrams: state.overageGrams,
      overageControlledGrams: state.overageControlledGrams
    });
  conflict(used.grams + grams <= state.allowance, 'OVER_CAPACITY', '目标航班总额度不足',
    { available: state.allowance - used.grams, required: grams });
  conflict(used.controlledGrams + restricted <= state.controlledAllowance,
    'OVER_CONTROLLED_CAPACITY', '目标航班不受理受限货或受限额度不足',
    { available: state.controlledAllowance - used.controlledGrams, required: restricted });
  const trail = {
    from: parcel.allocation.flight,
    to: target.id,
    at: occurredAt,
    actor,
    reason
  };
  return {
    ...parcel,
    allocation: {
      ...parcel.allocation,
      flight: target.id,
      reassignments: [...(parcel.allocation.reassignments ?? []), trail]
    }
  };
}

export function dispatch(parcel, input, actor, occurredAt, controls) {
  conflict(parcel.stage === 'allocated', 'NOT_RESERVED', '须预留航班才可交接');
  requireCleared(parcel);
  object(input, '装载交接', ['seal', 'flight', 'receipt']);
  const seal = code(input.seal, '交接封签');
  const flight = flightById(input.flight);
  const receipt = code(input.receipt, '承运回执');
  conflict(seal === parcel.allocation.seal, 'SEAL_MISMATCH', '交接封签与装载预留不符');
  conflict(flight.id === parcel.allocation.flight, 'FLIGHT_MISMATCH', '交接航班与预留航班不符',
    { currentFlight: parcel.allocation.flight, reassigned: Boolean(parcel.allocation.reassignments?.length) });
  const state = controls(flight.id);
  conflict(!state.pendingTransfer || state.retained, 'TRANSFER_PENDING',
    '航班超额待腾挪，未改配完的预留箱不能抢先交接', {
      flight: flight.id, overageGrams: state.overageGrams,
      overageControlledGrams: state.overageControlledGrams
    });
  return {
    ...parcel,
    stage: 'dispatched',
    dispatch: {
      receipt,
      occurredAt,
      actor,
      seal,
      flight: flight.id,
      revision: parcel.revision
    }
  };
}

export function frozenHandoff(parcel) {
  const { dispatch: signed, scan, items, decisions, inspection, allocation } = parcel;
  return {
    receipt: signed.receipt,
    parcelId: parcel.id,
    flight: signed.flight,
    seal: signed.seal,
    occurredAt: signed.occurredAt,
    signedBy: signed.actor,
    revision: signed.revision,
    grams: allocation.grams,
    handling: allocation.handling,
    reassignments: allocation.reassignments ?? [],
    lines: items.map(item => ({ ...item, checked: decisions[item.id] })),
    scan,
    inspection
  };
}
