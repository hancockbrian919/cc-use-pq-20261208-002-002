import { atomic, desk, policyRow, requestRow } from '../database.js';
import { check, digest, ident, instant } from '../format.js';
import { examineEvidence, exportEvidence } from '../journal/evidence.js';

const sides = ['trend', 'verify'];
const valid = new Set(['delivered']);

function receiptOf(row) {
  if (!row.result) return null;
  const body = JSON.parse(row.result).body;
  return {
    permitHash: body.permitHash,
    channel: body.channel,
    result: body.result,
    observedAt: body.observedAt,
    bytes: body.bytes,
    document: JSON.parse(row.result)
  };
}

function evidenceOf(db, row) {
  const trust = { issuerKey: desk(db).issuer_key, policyHash: policyRow(db, row.version).hash };
  try {
    const observed = examineEvidence(exportEvidence(db, row.id), trust);
    return { observation: observed.observation, evidenceOk: true };
  } catch (error) {
    return { observation: 'invalid', evidenceOk: false, code: error.code ?? 'bad_evidence_record' };
  }
}

function memberFacts(db, row, side) {
  const evidence = evidenceOf(db, row);
  return {
    request: row.id,
    side,
    version: row.version,
    route: row.route,
    state: row.state,
    observation: evidence.observation,
    evidenceOk: evidence.evidenceOk,
    ...(evidence.code ? { code: evidence.code } : {}),
    payloadHash: row.payload_hash,
    receipt: receiptOf(row),
    samples: JSON.parse(row.payload).samples.map(sample => ({
      at: sample.at, sensor: sample.sensor, metrics: sample.metrics
    }))
  };
}

function reason(facts) {
  if (facts.state === 'delivered' && facts.evidenceOk) return null;
  if (!facts.evidenceOk) return 'invalid_evidence';
  return facts.state;
}

function sideView(factsList, times) {
  const byTime = new Map();
  for (const facts of factsList) {
    for (const sample of facts.samples) {
      if (!byTime.has(sample.at)) byTime.set(sample.at, []);
      byTime.get(sample.at).push({ facts, sample });
    }
  }
  const content = new Map();
  const gaps = [];
  for (const time of times) {
    const rows = (byTime.get(time) ?? []).filter(item => reason(item.facts) === null);
    if (rows.length) {
      content.set(time, rows[0]);
    } else {
      const present = byTime.get(time) ?? [];
      gaps.push({
        at: time,
        reason: present.length ? reason(present[0].facts) : 'missing',
        requests: [...new Set(present.map(item => item.facts.request))]
      });
    }
  }
  return {
    requests: factsList.map(facts => ({
      request: facts.request, version: facts.version, state: facts.state,
      observation: facts.observation, evidenceOk: facts.evidenceOk,
      payloadHash: facts.payloadHash, receipt: facts.receipt
    })),
    covered: [...content.keys()].sort((a, b) => a - b),
    gaps,
    content
  };
}

function segments(times) {
  const output = [];
  for (const time of times) {
    const last = output.at(-1);
    if (last && last.end === time) last.end = time;
    else output.push({ start: time, end: time });
  }
  return output;
}

function coverage(db, joint, now) {
  const times = JSON.parse(joint.segments);
  const members = db.prepare('SELECT * FROM joint_members WHERE joint_id=? ORDER BY sequence').all(joint.id);
  const facts = members.map(member => memberFacts(db, requestRow(db, member.request_id), member.side));
  const views = {};
  for (const side of sides) {
    views[side] = sideView(facts.filter(item => item.side === side), times);
  }
  const common = views.trend.covered.filter(time => views.verify.covered.includes(time));
  const used = common.map(time => {
    const chosen = views.verify.content.get(time);
    return {
      at: time,
      side: 'verify',
      request: chosen.facts.request,
      sensor: chosen.sample.sensor,
      metrics: chosen.sample.metrics
    };
  });
  const pending = new Set();
  for (const side of sides) {
    for (const gap of views[side].gaps) {
      pending.add(gap.reason);
    }
  }
  return {
    id: joint.id,
    zone: joint.zone,
    window: { samples: times, hash: joint.samples_hash },
    sides: Object.fromEntries(sides.map(side => [side, {
      covered: views[side].covered,
      gaps: views[side].gaps,
      requests: views[side].requests
    }])),
    common: {
      samples: common,
      segments: segments(common),
      ready: common.length > 0
    },
    used,
    gaps: [...pending].sort()
  };
}

export function jointCoverage(db, value, now) {
  const input = value ?? {};
  if (input.id !== null && input.id !== undefined) ident(input.id, '联合编号');
  instant(now, '查看时间');
  return atomic(db, () => {
    check(now >= desk(db).written_at, 'bad_query_time', '查看时间不能早于台账最后写入');
    const rows = input.id !== null && input.id !== undefined
      ? db.prepare('SELECT * FROM joints WHERE id=?').all(input.id)
      : db.prepare('SELECT * FROM joints ORDER BY created,id').all();
    if (input.id !== null && input.id !== undefined) {
      check(rows.length === 1, 'unknown_joint', '没有此联合');
    }
    return {
      at: now,
      joints: rows.map(joint => coverage(db, joint, now))
    };
  }, true);
}

export function jointIdentity(db, id) {
  ident(id, '联合编号');
  const joint = db.prepare('SELECT * FROM joints WHERE id=?').get(id);
  check(joint, 'unknown_joint', '没有此联合');
  return {
    id: joint.id,
    zone: joint.zone,
    samples: JSON.parse(joint.segments),
    windowHash: digest({ zone: joint.zone, samples: JSON.parse(joint.segments) })
  };
}
