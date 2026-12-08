import { atomic, moveClock, policyRow, requestRow } from '../database.js';
import { canonical, check, digest, ident, instant, object, unique } from '../format.js';
import { append } from '../journal/events.js';
import { routeFor } from '../policy/contract.js';

export function payloadOf(row) {
  return JSON.parse(row.payload);
}

export function sampleTimes(row) {
  return [...new Set(payloadOf(row).samples.map(sample => sample.at))].sort((a, b) => a - b);
}

export function sideOf(db, row) {
  const route = routeFor(policyRow(db, row.version).body, row.route);
  return route.side ?? null;
}

export function windowHash(zone, samples) {
  return digest({ zone, samples });
}

function facts(db, id) {
  const row = requestRow(db, id);
  const payload = payloadOf(row);
  const route = routeFor(policyRow(db, row.version).body, row.route);
  return {
    row,
    payload,
    route,
    side: route.side ?? null,
    times: sampleTimes(row)
  };
}

function memberSummary(db, jointId) {
  return db.prepare('SELECT request_id,side,sequence FROM joint_members WHERE joint_id=? ORDER BY sequence')
    .all(jointId)
    .map(row => ({
      request: row.request_id,
      side: row.side,
      version: requestRow(db, row.request_id).version
    }));
}

function summary(db, joint, added) {
  return {
    id: joint.id,
    zone: joint.zone,
    samples: JSON.parse(joint.segments),
    windowHash: joint.samples_hash,
    added,
    replayed: added.length === 0,
    members: memberSummary(db, joint.id)
  };
}

function register(db, input, now, creating) {
  object(input, ['id', 'requests'], '联合办理');
  ident(input.id, '联合编号');
  unique(input.requests, 100, value => ident(value, '请求编号'), '联合请求');
  instant(now, '当前时间');
  return atomic(db, () => {
    const existing = db.prepare('SELECT * FROM joints WHERE id=?').get(input.id);
    if (creating) {
      check(!existing, 'joint_exists', '联合编号已存在，请在原联合下追加');
    } else {
      check(existing, 'unknown_joint', '没有此联合');
    }
    const factsList = input.requests.map(id => facts(db, id));
    const zone = existing ? existing.zone : factsList[0].payload.zone;
    for (const item of factsList) {
      check(item.side !== null, 'no_side', `线路 ${item.row.route} 未标注趋势或校验侧别`);
      check(item.payload.zone === zone, 'wrong_scope', '请求分区与联合采样窗口不符');
    }
    const members = existing ? memberSummary(db, existing.id) : [];
    const claimed = new Map(members.map(item => [item.request, item.side]));
    for (const item of factsList) {
      const owner = db.prepare('SELECT joint_id FROM joint_members WHERE request_id=?').get(item.row.id);
      check(!owner || owner.joint_id === input.id, 'request_claimed', `请求 ${item.row.id} 已属于另一联合`);
    }
    const current = existing ? JSON.parse(existing.segments) : [];
    const fresh = [];
    for (const item of factsList) {
      if (claimed.has(item.row.id)) continue;
      const overlaps = item.times.some(time => current.includes(time));
      check(!existing || overlaps, 'window_mismatch', `请求 ${item.row.id} 的采样时间与联合窗口不重合`);
      for (const time of item.times) if (!current.includes(time)) current.push(time);
      current.sort((a, b) => a - b);
      claimed.set(item.row.id, item.side);
      fresh.push(item);
    }
    if (fresh.length === 0) {
      return existing ? summary(db, existing, []) : summary(db, { ...existing }, []);
    }
    moveClock(db, now);
    const next = db.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM joint_members').get().sequence + 1;
    let sequence = next;
    let joint = existing;
    if (!joint) {
      const hash = windowHash(zone, current);
      db.prepare('INSERT INTO joints VALUES (?,?,?,?,?)')
        .run(input.id, zone, hash, canonical(current), now);
      joint = db.prepare('SELECT * FROM joints WHERE id=?').get(input.id);
    } else {
      const hash = windowHash(zone, current);
      if (canonical(JSON.parse(joint.segments)) !== canonical(current)) {
        db.prepare('UPDATE joints SET segments=?,samples_hash=? WHERE id=?')
          .run(canonical(current), hash, input.id);
        joint = db.prepare('SELECT * FROM joints WHERE id=?').get(input.id);
      }
    }
    const insert = db.prepare('INSERT INTO joint_members VALUES (?,?,?,?,?)');
    for (const item of fresh) {
      insert.run(sequence, input.id, item.row.id, item.side, now);
      sequence += 1;
    }
    append(db, now, 'joint', {
      id: input.id, zone, action: creating ? 'open' : 'add',
      added: fresh.map(item => ({ request: item.row.id, side: item.side })),
      samples: current, windowHash: joint.samples_hash
    });
    return summary(db, joint, fresh.map(item => item.row.id));
  });
}

export function openJoint(db, input, now) {
  return register(db, input, now, true);
}

export function addJoint(db, input, now) {
  return register(db, input, now, false);
}
