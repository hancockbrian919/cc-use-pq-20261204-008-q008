import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at } from '../demo/fixture.mjs';
import { signBody } from '../src/trust/signatures.mjs';
import { hash } from '../src/trust/values.mjs';
import { setup } from './support.mjs';

// 每个 practice 按 t0 顺序推进身份、会话、声明、审核与签发；
// 因此第二位练习者的 t0 必须晚于前一位整条流程的最后时刻（t0+11）。
function practice(f, id, t0, seat, label, topic = 'worksheet') {
  const who = f.identity(id, 'east', t0);
  const session = f.open(who, seat, label, t0 + 6);
  const item = f.item(label + '-piece', who, session, t0 + 9, { topic });
  f.decide(item, t0 + 10);
  const packet = f.packet(item, t0 + 11);
  return { who, session, item, packet };
}

const startDoc = (arrival, packet, claimant, note = '现场发现记名与实际到场者不符') => ({
  kind: 'correction-start', arrival, certificate: packet, claimant, note,
});
const evidenceDoc = (correction, material, note = '独立现场材料已核证') =>
  ({ kind: 'correction-evidence', correction, material, note });
const decideDoc = (correction, material, decision = 'accept', note = '核对时间、场次与持有人资格') =>
  ({ kind: 'correction-decide', correction, decision, material, note });

function holdBody(site, started, arrival, exhibit, claimant, who, material) {
  return {
    site, correction: started.correction, arrival, exhibit, room: 'east', claimant,
    credential: who.credential, epoch: 1, nonce: started.nonce, expires: started.expires, material,
  };
}

test('accepted correction reattributes the wrong arrival and frees the named person for their first check-in', (t) => {
  const f = setup(t);
  const site = f.initialized.result.site;
  const a = practice(f, 'student-a', 4, 'east-a', 'a-base');
  const b = practice(f, 'student-b', 16, 'east-b', 'b-base', 'field-notes');
  f.put('corr-exhibit', 'reviewer', 28, {
    kind: 'exhibit', room: 'east', label: '归属更正展场', starts: at(30), ends: at(220),
    capacity: 2, desks: ['desk-a', 'desk-b'],
  });
  f.put('corr-approve', 'admin', 29, { kind: 'approve-exhibit', exhibit: 'corr-exhibit', note: '场次已核准' });
  const checkin = { kind: 'exhibit-checkin', exhibit: 'corr-exhibit', desk: 'desk-a', certificate: a.packet };
  const signed = f.put('wrong-arrival', 'checker', 30, checkin);
  assert.equal(signed.alias, a.packet.body.alias);
  assert.equal(signed.seatsLeft, 1);

  // 只有原核验员能发起；外课堂核验员与其他职责被拒。
  assert.throws(() => f.put('start-wrong-room', 'west-checker', 31, startDoc('wrong-arrival', a.packet, 'student-b')),
    { code: 'room_scope' });
  assert.throws(() => f.put('start-wrong-role', 'reviewer', 31, startDoc('wrong-arrival', a.packet, 'student-b')),
    { code: 'role' });
  assert.throws(() => f.put('repeat-before', 'checker', 31, { ...checkin, desk: 'desk-b' }),
    { code: 'exhibit_duplicate' });

  const started = f.put('corr-start-1', 'checker', 32, startDoc('wrong-arrival', a.packet, 'student-b'));
  assert.equal(started.correction, 'corr-start-1');
  assert.equal(started.originalAlias, a.packet.body.alias);

  // 等待决定时不得提前采用新归属：有效归属仍是被记名的 A，重复签到仍被拦。
  const pending = f.view('exhibit', { exhibit: 'corr-exhibit' }, 32, 'checker');
  const pendingRow = pending.items.find((row) => row.id === 'wrong-arrival');
  assert.equal(pendingRow.effectivePerson, 'student-a');
  assert.equal(pendingRow.correction.state, 'pending');
  assert.equal(pending.attended, 1);
  assert.throws(() => f.put('repeat-pending', 'checker', 32, { ...checkin, desk: 'desk-b' }),
    { code: 'exhibit_duplicate' });

  const material = hash({ ref: 'field-note-001', desk: 'desk-a', observed: 'student-b' });
  const body = holdBody(site, started, 'wrong-arrival', 'corr-exhibit', 'student-b', b.who, material);
  assert.throws(() => f.put('corr-proof-badsig', 'student-b', 33, {
    kind: 'correction-proof', correction: 'corr-start-1', credential: b.who.credential, material,
    signature: signBody(a.who.key.privateKey, 'correction-hold', body),
  }), { code: 'signature' });
  const proof = f.put('corr-proof-1', 'student-b', 33, {
    kind: 'correction-proof', correction: 'corr-start-1', credential: b.who.credential, material,
    signature: signBody(b.who.key.privateKey, 'correction-hold', body),
  });
  assert.equal(proof.status, 'proved');

  // 证据未齐不能决定；原核验员不能核证独立材料；材料摘要必须绑定。
  assert.throws(() => f.put('corr-decide-early', 'reviewer', 34, decideDoc('corr-start-1', material)),
    { code: 'correction_evidence' });
  assert.throws(() => f.put('corr-ev-self', 'checker', 34, evidenceDoc('corr-start-1', material)),
    { code: 'correction_independent' });
  assert.throws(() => f.put('corr-ev-wrong', 'host', 34, evidenceDoc('corr-start-1', hash({ other: true }))),
    { code: 'correction_material' });
  f.put('corr-evidence-1', 'host', 35, evidenceDoc('corr-start-1', material));
  assert.equal(f.view('correction', { correction: 'corr-start-1' }, 35, 'audit').state, 'waiting-decision');
  assert.throws(() => f.put('corr-decide-badmat', 'reviewer', 35, decideDoc('corr-start-1', hash({ x: 1 }))),
    { code: 'correction_material' });

  const decision = f.put('corr-decide-1', 'reviewer', 36,
    decideDoc('corr-start-1', material, 'accept', '时间、同一场次与真实持有人资格核对一致'));
  assert.equal(decision.resolution, 'reattributed');
  assert.equal(decision.effectivePerson, 'student-b');
  assert.deepEqual(decision.counts, { recorded: 1, effective: 1, capacity: 2 });

  // 原凭证与最初签到记录原样保留。
  const rawArrival = f.db.get('SELECT alias,certificate,verifier,desk FROM exhibit_arrivals WHERE id=?', 'wrong-arrival');
  assert.equal(rawArrival.alias, a.packet.body.alias);
  assert.equal(rawArrival.certificate, a.packet.body.id);
  assert.equal(rawArrival.verifier, 'checker');
  assert.equal(rawArrival.desk, 'desk-a');

  const after = f.view('exhibit', { exhibit: 'corr-exhibit' }, 37, 'checker');
  assert.equal(after.attended, 1);
  assert.equal(after.recorded, 1);
  const rowAfter = after.items.find((row) => row.id === 'wrong-arrival');
  assert.equal(rowAfter.effectivePerson, 'student-b');
  assert.equal(rowAfter.counted, true);
  assert.equal(rowAfter.correction.state, 'accepted');
  assert.equal(rowAfter.correction.resolution, 'reattributed');

  const dossier = f.view('correction', { correction: 'corr-start-1' }, 37, 'audit');
  assert.equal(dossier.state, 'accepted');
  assert.equal(dossier.seenCredential.signatureValid, true);
  assert.equal(dossier.seenCredential.documentMatches, true);
  assert.equal(dossier.seenCredential.owner, 'student-a');
  assert.equal(dossier.seenCredential.current, 'current');
  assert.equal(dossier.evidence.holdValid, true);
  assert.equal(dossier.evidence.certifiedBy, 'host');
  assert.equal(dossier.decision.reviewer, 'reviewer');
  assert.equal(dossier.decision.openedBy, 'checker');
  assert.equal(dossier.effective.person, 'student-b');
  assert.equal(dossier.counts.effective, 1);
  assert.equal(dossier.claimant.person, 'student-b');
  assert.equal(dossier.claimant.membership.removed, null);
  assert.equal(dossier.claimant.showcaseCertificates[0].status, 'current');

  // 被错误记名者 A 实际尚未到场：更正后用自己的有效凭证第一次到场仍可办理。
  const firstA = f.put('a-first-arrival', 'checker', 38, {
    kind: 'exhibit-checkin', exhibit: 'corr-exhibit', desk: 'desk-b', certificate: a.packet,
  });
  assert.equal(firstA.checkin, 'a-first-arrival');
  assert.equal(firstA.alias, a.packet.body.alias);
  assert.equal(firstA.seatsLeft, 0);
  assert.throws(() => f.put('a-repeat', 'checker', 39, { ...checkin, desk: 'desk-a' }),
    { code: 'exhibit_duplicate' });

  const final = f.view('exhibit', { exhibit: 'corr-exhibit' }, 40, 'checker');
  assert.equal(final.attended, 2);
  assert.equal(final.recorded, 2);
  const byId = Object.fromEntries(final.items.map((row) => [row.id, row]));
  assert.equal(byId['wrong-arrival'].effectivePerson, 'student-b');
  assert.equal(byId['a-first-arrival'].effectivePerson, 'student-a');

  // 受影响者的当前资格与独立链仍可核验。
  const personA = f.view('person', { person: 'student-a' }, 40, 'audit');
  assert.equal(personA.suspended, null);
  assert.equal(personA.memberships[0].room, 'east');
  assert.equal(personA.credentials[0].revoked, null);
  const personB = f.view('person', { person: 'student-b' }, 40, 'audit');
  assert.equal(personB.epoch, 1);
  assert.equal(f.view('verify', { certificate: a.packet, audience: 'showcase' }, 40, 'checker').status, 'current');
  const chain = f.view('certificate-chain', { certificate: a.packet.body.id, material: a.item.material }, 40, 'audit');
  assert.equal(chain.proof.proofValid, true);
  const list = f.view('corrections', { room: 'east' }, 40, 'reviewer');
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].state, 'accepted');
  assert.equal(f.view('audit', {}, 41).status, 'verified');
});

test('correction for a claimant who already checked in at another desk resolves already-arrived without a second attendance', (t) => {
  const f = setup(t);
  const site = f.initialized.result.site;
  const a = practice(f, 'student-a', 4, 'east-a', 'a-base');
  const b = practice(f, 'student-b', 16, 'east-b', 'b-base', 'field-notes');
  f.put('dup-exhibit', 'reviewer', 28, {
    kind: 'exhibit', room: 'east', label: '另一台柜同场', starts: at(30), ends: at(320),
    capacity: 3, desks: ['cab-a', 'cab-b', 'cab-c'],
  });
  f.put('dup-approve', 'admin', 29, { kind: 'approve-exhibit', exhibit: 'dup-exhibit', note: '核准' });

  const bOwn = f.put('b-own-cab', 'checker', 30, {
    kind: 'exhibit-checkin', exhibit: 'dup-exhibit', desk: 'cab-b', certificate: b.packet,
  });
  assert.equal(bOwn.seatsLeft, 2);
  const wrong = f.put('wrong-cab', 'checker', 31, {
    kind: 'exhibit-checkin', exhibit: 'dup-exhibit', desk: 'cab-a', certificate: a.packet,
  });
  assert.equal(wrong.seatsLeft, 1);

  const started = f.put('corr-start-2', 'checker', 32, startDoc('wrong-cab', a.packet, 'student-b'));
  const material = hash({ ref: 'field-note-002', desks: ['cab-a', 'cab-b'] });
  const body = holdBody(site, started, 'wrong-cab', 'dup-exhibit', 'student-b', b.who, material);
  f.put('corr-proof-2', 'student-b', 33, {
    kind: 'correction-proof', correction: 'corr-start-2', credential: b.who.credential, material,
    signature: signBody(b.who.key.privateKey, 'correction-hold', body),
  });
  f.put('corr-ev-2', 'host', 34, evidenceDoc('corr-start-2', material, '另一柜签到记录可相互印证'));
  const decision = f.put('corr-decide-2', 'reviewer', 35,
    decideDoc('corr-start-2', material, 'accept', 'B 已在另一台柜为同场合法到场'));
  assert.equal(decision.resolution, 'already-arrived');
  assert.equal(decision.resolvedArrival, 'b-own-cab');
  assert.deepEqual(decision.counts, { recorded: 2, effective: 1, capacity: 3 });

  // 更正没有新增任何签到行；B 的另一条有效事实原样保留。
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM exhibit_arrivals WHERE exhibit=?', 'dup-exhibit').n, 2);
  const bRow = f.db.get('SELECT alias,certificate,desk FROM exhibit_arrivals WHERE id=?', 'b-own-cab');
  assert.equal(bRow.alias, b.packet.body.alias);
  assert.equal(bRow.certificate, b.packet.body.id);
  assert.equal(bRow.desk, 'cab-b');

  const view = f.view('exhibit', { exhibit: 'dup-exhibit' }, 36, 'checker');
  assert.equal(view.recorded, 2);
  assert.equal(view.attended, 1);
  const bItem = view.items.find((row) => row.id === 'b-own-cab');
  const wItem = view.items.find((row) => row.id === 'wrong-cab');
  assert.equal(bItem.effectivePerson, 'student-b');
  assert.equal(bItem.counted, true);
  assert.equal(wItem.effectivePerson, 'student-a');
  assert.equal(wItem.counted, false);
  assert.equal(wItem.correction.resolution, 'already-arrived');
  const dossier = f.view('correction', { correction: 'corr-start-2' }, 36, 'audit');
  assert.equal(dossier.state, 'accepted');
  assert.equal(dossier.decision.resolvedArrival, 'b-own-cab');

  // 被错误记名者 A 此后用自己的有效凭证第一次到场，席位按真实占用计算。
  const aReal = f.put('a-real-cab', 'checker', 37, {
    kind: 'exhibit-checkin', exhibit: 'dup-exhibit', desk: 'cab-c', certificate: a.packet,
  });
  assert.equal(aReal.seatsLeft, 1);
  const after = f.view('exhibit', { exhibit: 'dup-exhibit' }, 38, 'checker');
  assert.equal(after.recorded, 3);
  assert.equal(after.attended, 2);
  assert.equal(f.view('audit', {}, 39).status, 'verified');
});

test('a rejected correction leaves the original attribution authoritative and evidence gates the decision', (t) => {
  const f = setup(t);
  const site = f.initialized.result.site;
  const a = practice(f, 'student-a', 4, 'east-a', 'a-base');
  const b = practice(f, 'student-b', 16, 'east-b', 'b-base', 'notes');
  f.put('rej-exhibit', 'reviewer', 28, {
    kind: 'exhibit', room: 'east', label: '驳回更正展场', starts: at(30), ends: at(220),
    capacity: 2, desks: ['desk-a', 'desk-b'],
  });
  f.put('rej-approve', 'admin', 29, { kind: 'approve-exhibit', exhibit: 'rej-exhibit', note: '核准' });
  f.put('rej-arrival', 'checker', 30, {
    kind: 'exhibit-checkin', exhibit: 'rej-exhibit', desk: 'desk-a', certificate: a.packet,
  });
  const started = f.put('rej-start', 'checker', 31, startDoc('rej-arrival', a.packet, 'student-b'));
  const material = hash({ ref: 'field-note-003' });
  const body = holdBody(site, started, 'rej-arrival', 'rej-exhibit', 'student-b', b.who, material);

  // 持有证明只能由具名练习者本人提交。
  assert.throws(() => f.put('rej-proof-wrongactor', 'student-a', 32, {
    kind: 'correction-proof', correction: 'rej-start', credential: b.who.credential, material,
    signature: signBody(b.who.key.privateKey, 'correction-hold', body),
  }), { code: 'correction_actor' });
  f.put('rej-proof', 'student-b', 32, {
    kind: 'correction-proof', correction: 'rej-start', credential: b.who.credential, material,
    signature: signBody(b.who.key.privateKey, 'correction-hold', body),
  });
  f.put('rej-ev', 'host', 33, evidenceDoc('rej-start', material, '材料核证'));
  const rejected = f.put('rej-decide', 'reviewer', 34,
    decideDoc('rej-start', material, 'reject', '证据不足以认定新归属'));
  assert.equal(rejected.decision, 'reject');
  assert.equal(rejected.resolution, null);

  const view = f.view('exhibit', { exhibit: 'rej-exhibit' }, 35, 'checker');
  assert.equal(view.attended, 1);
  const row = view.items[0];
  assert.equal(row.effectivePerson, 'student-a');
  assert.equal(row.correction.state, 'rejected');
  assert.throws(() => f.put('rej-repeat', 'checker', 35, {
    kind: 'exhibit-checkin', exhibit: 'rej-exhibit', desk: 'desk-b', certificate: a.packet,
  }), { code: 'exhibit_duplicate' });

  const dossier = f.view('correction', { correction: 'rej-start' }, 35, 'audit');
  assert.equal(dossier.state, 'rejected');
  assert.equal(dossier.decision.reviewer, 'reviewer');
  assert.equal(f.view('audit', {}, 36).status, 'verified');
});
