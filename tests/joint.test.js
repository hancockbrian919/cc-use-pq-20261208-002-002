import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest } from '../lib/format.js';
import { generateIdentity, signDocument } from '../lib/signature.js';
import { activatePolicy } from '../lib/policy/activate.js';
import { stage } from '../lib/dispatch/stage.js';
import { dispatch } from '../lib/dispatch/handoff.js';
import { settle } from '../lib/dispatch/closeout.js';
import { addJoint, openJoint } from '../lib/joint/registry.js';
import { jointCoverage, jointIdentity } from '../lib/joint/view.js';
import { auditDesk } from '../lib/journal/audit.js';
import { code, request, route, setup, tms } from './setup.js';

const trendLine = witness => route(witness, {
  id: 'trend-line', endpoint: 'trend.example.invalid', side: 'trend',
  fields: [{ name: 'heat', use: 'rounded', places: 1 }, { name: 'pressure', use: 'copy', places: 0 }]
});

const verifyLine = witness => route(witness, {
  id: 'verify-line', endpoint: 'verify.example.invalid', side: 'verify',
  fields: [
    { name: 'heat', use: 'rounded', places: 1 },
    { name: 'pressure', use: 'copy', places: 0 },
    { name: 'moisture', use: 'rounded', places: 2 }
  ]
});

function pair(t, extra = {}) {
  const ctx = setup(t, extra);
  const trendWitness = ctx.keys.extra;
  const verifyWitness = generateIdentity();
  const trend = trendLine(trendWitness);
  const verify = verifyLine(verifyWitness);
  activatePolicy(ctx.db, { version: 2, routes: [trend, verify] }, tms(1));
  return { ...ctx, trend, verify, trendWitness, verifyWitness };
}

function on(line, id, at, metrics, changes = {}) {
  return request(id, {
    route: line.id, measurements: [{ sensor: 'furnace-a', at, metrics }], ...changes
  });
}

function proof(ctx, line, witnessKey, reservation, at = tms(100)) {
  return signDocument('channel', {
    id: reservation.id, route: reservation.route, version: reservation.version,
    payloadHash: reservation.payloadHash, endpoint: line.endpoint, port: line.port,
    pin: line.pin, tls: '1.3', verified: true, channel: digest(reservation.id),
    observedAt: at
  }, witnessKey.privateKey);
}

function deliver(ctx, line, witnessKey, reservation, at = tms(400), result = 'delivered') {
  const packet = dispatch(ctx.db, reservation.id, proof(ctx, line, witnessKey, reservation, at - 200), ctx.keys.desk.privateKey, at - 100);
  const receipt = signDocument('result', {
    id: reservation.id, route: reservation.route, version: reservation.version,
    payloadHash: reservation.payloadHash, permitHash: digest(packet.permit),
    channel: packet.permit.body.channel, result, bytes: result === 'delivered' ? packet.permit.body.bytes : 0,
    observedAt: at
  }, witnessKey.privateKey);
  settle(ctx.db, reservation.id, receipt, at + 100);
  return packet;
}

test('两路有效交付才形成共同范围，联合查询逐段给出获准内容与两侧收据', t => {
  const ctx = pair(t);
  const a = stage(ctx.db, on(ctx.trend, 'trend-a', tms(50), { heat: 41.26, pressure: 8.1 }), tms(50));
  const b = stage(ctx.db, on(ctx.verify, 'verify-a', tms(50), { heat: 41.26, pressure: 8.1, moisture: 62.431 }), tms(55));
  deliver(ctx, ctx.trend, ctx.trendWitness, a, tms(400));
  deliver(ctx, ctx.verify, ctx.verifyWitness, b, tms(600));

  const joint = openJoint(ctx.db, { id: 'window-a', requests: ['trend-a', 'verify-a'] }, tms(700));
  assert.equal(joint.replayed, false);
  assert.deepEqual(joint.members.map(item => [item.request, item.side]), [['trend-a', 'trend'], ['verify-a', 'verify']]);
  assert.deepEqual(joint.samples, [tms(50)]);

  const status = jointCoverage(ctx.db, { id: 'window-a' }, tms(800));
  const [view] = status.joints;
  assert.deepEqual(view.common.samples, [tms(50)]);
  assert.deepEqual(view.common.segments, [{ start: tms(50), end: tms(50) }]);
  assert.equal(view.common.ready, true);
  assert.deepEqual(view.used[0].metrics, { heat: 41.3, pressure: 8.1, moisture: 62.43 });
  assert.equal(view.used[0].side, 'verify');
  assert.deepEqual(view.gaps, []);
  for (const side of ['trend', 'verify']) {
    assert.deepEqual(view.sides[side].requests.map(item => [item.request, item.state, item.evidenceOk]),
      [[side === 'trend' ? 'trend-a' : 'verify-a', 'delivered', true]]);
    assert.equal(view.sides[side].requests[0].receipt.permitHash, digest(
      JSON.parse(ctx.db.prepare('SELECT departure FROM requests WHERE id=?')
        .get(side === 'trend' ? 'trend-a' : 'verify-a').departure).permit));
  }
  const identity = jointIdentity(ctx.db, 'window-a');
  assert.deepEqual(identity, {
    id: 'window-a', zone: 'plant-a',
    samples: [tms(50)], windowHash: digest({ zone: 'plant-a', samples: [tms(50)] })
  });
  assert.equal(auditDesk(ctx.db).ok, true);
});

test('趋势端已独立可用段无需等校验端，共同范围只取两路同段', t => {
  const ctx = pair(t);
  const first = stage(ctx.db, on(ctx.trend, 'trend-a', tms(50), { heat: 40, pressure: 9 }), tms(50));
  deliver(ctx, ctx.trend, ctx.trendWitness, first, tms(400));
  const second = stage(ctx.db, on(ctx.trend, 'trend-b', tms(65000), { heat: 42, pressure: 9.5 }), tms(65000));
  const verify = stage(ctx.db, on(ctx.verify, 'verify-b', tms(65000), { heat: 42, pressure: 9.5, moisture: 51 }), tms(65010));
  deliver(ctx, ctx.trend, ctx.trendWitness, second, tms(65400));
  deliver(ctx, ctx.verify, ctx.verifyWitness, verify, tms(65700), 'absent');
  const firstSegment = openJoint(ctx.db, { id: 'window-a', requests: ['trend-a', 'trend-b'] }, tms(65900));
  assert.deepEqual(firstSegment.samples, [tms(50), tms(65000)]);
  const before = jointCoverage(ctx.db, { id: 'window-a' }, tms(66_000)).joints[0];
  assert.deepEqual(before.common.samples, []);
  assert.deepEqual(before.sides.trend.covered, [tms(50), tms(65000)]);
  assert.deepEqual(before.sides.verify.covered, []);
  assert.deepEqual(before.sides.verify.gaps, [
    { at: tms(50), reason: 'missing', requests: [] },
    { at: tms(65000), reason: 'missing', requests: [] }
  ]);
  assert.deepEqual(before.used, []);

  addJoint(ctx.db, { id: 'window-a', requests: ['verify-b'] }, tms(66_100));
  const after = jointCoverage(ctx.db, { id: 'window-a' }, tms(66_200)).joints[0];
  assert.deepEqual(after.common.samples, []);
  assert.deepEqual(after.sides.verify.gaps.map(gap => [gap.at, gap.reason]),
    [[tms(50), 'missing'], [tms(65000), 'absent']]);
  assert.deepEqual(after.gaps, ['absent', 'missing']);
  assert.equal(auditDesk(ctx.db).ok, true);
});

test('趋势端旧签收不能顶替校验许可，校验补齐后才扩大共同范围', t => {
  const ctx = pair(t);
  const trend = stage(ctx.db, on(ctx.trend, 'trend-a', tms(50), { heat: 44, pressure: 7 }), tms(50));
  deliver(ctx, ctx.trend, ctx.trendWitness, trend, tms(400));
  openJoint(ctx.db, { id: 'window-a', requests: ['trend-a'] }, tms(500));
  const held = jointCoverage(ctx.db, { id: 'window-a' }, tms(550)).joints[0];
  assert.deepEqual(held.common.samples, []);
  assert.deepEqual(held.sides.trend.covered, [tms(50)]);

  const verify = stage(ctx.db, on(ctx.verify, 'verify-a', tms(50), { heat: 44, pressure: 7, moisture: 70 }), tms(61500));
  addJoint(ctx.db, { id: 'window-a', requests: ['verify-a'] }, tms(62000));
  const waiting = jointCoverage(ctx.db, { id: 'window-a' }, tms(63000)).joints[0];
  assert.deepEqual(waiting.common.samples, []);
  assert.deepEqual(waiting.sides.verify.gaps, [{ at: tms(50), reason: 'reserved', requests: ['verify-a'] }]);
  assert.equal(waiting.sides.verify.requests[0].receipt, null);

  deliver(ctx, ctx.verify, ctx.verifyWitness, verify, tms(64000));
  const complete = jointCoverage(ctx.db, { id: 'window-a' }, tms(65000)).joints[0];
  assert.deepEqual(complete.common.samples, [tms(50)]);
  assert.equal(complete.used[0].metrics.moisture, 70);
  assert.deepEqual(complete.gaps, []);
  assert.equal(addJoint(ctx.db, { id: 'window-a', requests: ['verify-a'] }, tms(66000)).replayed, true);
  assert.equal(auditDesk(ctx.db).ok, true);
});

test('联合办理拒绝另一联合的请求、不重合窗口和无侧别线路', t => {
  const ctx = pair(t);
  const a = stage(ctx.db, on(ctx.trend, 'trend-a', tms(50), { heat: 40, pressure: 8 }), tms(50));
  const b = stage(ctx.db, on(ctx.verify, 'verify-a', tms(50), { heat: 40, pressure: 8, moisture: 60 }), tms(55));
  openJoint(ctx.db, { id: 'window-a', requests: ['trend-a'] }, tms(100));
  assert.throws(() => openJoint(ctx.db, { id: 'window-b', requests: ['trend-a'] }, tms(110)), code('request_claimed'));
  addJoint(ctx.db, { id: 'window-a', requests: ['verify-a'] }, tms(120));
  assert.equal(addJoint(ctx.db, { id: 'window-a', requests: ['verify-a'] }, tms(130)).replayed, true);
  const c = stage(ctx.db, on(ctx.trend, 'trend-c', tms(65000), { heat: 41, pressure: 8 }), tms(65000));
  assert.throws(() => addJoint(ctx.db, { id: 'window-a', requests: ['trend-c'] }, tms(65010)), code('window_mismatch'));
  assert.throws(() => openJoint(ctx.db, { id: 'window-a', requests: ['verify-a'] }, tms(150)), code('joint_exists'));
  assert.throws(() => addJoint(ctx.db, { id: 'missing', requests: ['trend-a'] }, tms(160)), code('unknown_joint'));
  const plain = route(ctx.keys.extra, { id: 'plain-line', endpoint: 'plain.example.invalid' });
  activatePolicy(ctx.db, { version: 3, routes: [ctx.trend, ctx.verify, plain] }, tms(66000));
  stage(ctx.db, on(plain, 'plain-a', tms(65000), { heat: 40, pressure: 8 }), tms(66010));
  assert.throws(() => openJoint(ctx.db, { id: 'window-c', requests: ['plain-a'] }, tms(66020)), code('no_side'));
  assert.throws(() => jointCoverage(ctx.db, { id: 'missing' }, tms(66030)), code('unknown_joint'));
  assert.deepEqual(jointCoverage(ctx.db, {}, tms(66040)).joints.map(item => item.id), ['window-a']);
  assert.equal(a.side, undefined);
  assert.equal(b.state, 'reserved');
  assert.equal(c.createdAt, tms(65000));
});
