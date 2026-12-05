import { checkSignature } from '../trust/signatures.mjs';
import { code, expect, fields, hash, integer, one, random, sha, text } from '../trust/values.mjs';
import { activeMember, personBy, roomBy, roomRole } from '../identity/roster.mjs';
import { credentialBy, usableCredential } from '../identity/credentials.mjs';
import { authenticatePacket, certificateBy, currentState } from './certificates.mjs';
import { declarationBy } from './declarations.mjs';

const holdDomain = 'correction-hold';
const proofWindow = 15 * 60000;

export function correctionBy(db, id) {
  const row = db.get('SELECT * FROM arrival_corrections WHERE id=?', code(id));
  expect(row, 'correction', '没有此签到归属更正单');
  return row;
}

export function arrivalBy(db, id) {
  const row = db.get('SELECT * FROM exhibit_arrivals WHERE id=?', code(id));
  expect(row, 'arrival', '签到记录不存在');
  return row;
}

export function correctionForArrival(db, arrivalId) {
  return db.get('SELECT * FROM arrival_corrections WHERE arrival=?', arrivalId) ?? null;
}

export function arrivalOwner(db, arrival) {
  const cert = certificateBy(db, arrival.certificate);
  const declaration = declarationBy(db, cert.declaration);
  return { person: declaration.person, cert, declaration };
}

// 已受理（accept + reattributed）的更正把原签到的有效归属改为具名实际练习者；
// 等待中、退回或未发起更正时，有效归属仍是原凭证持有人，不得提前变更。
export function effectivePerson(db, arrival) {
  const correction = correctionForArrival(db, arrival.id);
  if (correction && correction.decision === 'accept' && correction.resolution === 'reattributed') {
    return correction.claimant;
  }
  return arrivalOwner(db, arrival).person;
}

// 若更正认定真正到场者已在同场另一柜形成合法签到，原误记行作为冗余记录保留，
// 但不再计入真实占用；其余行（含更正后改归属的行）仍占一个真实席位。
export function isCountedArrival(db, arrival) {
  const correction = correctionForArrival(db, arrival.id);
  return !(correction && correction.decision === 'accept' && correction.resolution === 'already-arrived');
}

export function effectiveUsed(db, exhibitId) {
  return db.get(
    `SELECT COUNT(*) AS used FROM exhibit_arrivals a WHERE a.exhibit=?
     AND NOT EXISTS (SELECT 1 FROM arrival_corrections c WHERE c.arrival=a.id
       AND c.decision='accept' AND c.resolution='already-arrived')`,
    exhibitId).used;
}

export function effectiveArrivals(db, exhibitId) {
  return db.all('SELECT * FROM exhibit_arrivals WHERE exhibit=? ORDER BY id', exhibitId).map((arrival) => ({
    arrival,
    correction: correctionForArrival(db, arrival.id),
    effectivePerson: effectivePerson(db, arrival),
    counted: isCountedArrival(db, arrival),
  }));
}

export function holdStatement(parts) {
  const { site, correction, arrival, exhibit, room, claimant, credential, epoch, nonce, expires, material } = parts;
  return { site, correction, arrival, exhibit, room, claimant, credential, epoch, nonce, expires, material };
}

function correctionContext(db, row, at) {
  const arrival = arrivalBy(db, row.arrival);
  const exhibit = db.get('SELECT * FROM exhibits WHERE id=?', row.exhibit);
  expect(exhibit && arrival.exhibit === exhibit.id && row.room === exhibit.room,
    'correction_link', '更正单与原签到或展评场次不属同一场次');
  const room = roomBy(db, exhibit.room);
  expect(exhibit.approved_by !== null, 'exhibit_approval', '展评场次未经核准');
  expect(exhibit.closed === null && exhibit.starts <= at && at < exhibit.ends,
    'correction_window', '展评场次当前不在可更正的办理时段');
  expect(room.closed === null && room.starts <= at && at < room.ends, 'room_time', '课堂办理未开放');
  return { arrival, exhibit, room };
}

// 1) 原核验员发起具名更正：锁定错误签到、当时见到的凭证与具名实际练习者。
export function startCorrection(db, ctx, raw) {
  fields(raw, ['kind', 'arrival', 'certificate', 'claimant', 'note']);
  const arrival = arrivalBy(db, raw.arrival);
  const exhibit = db.get('SELECT * FROM exhibits WHERE id=?', arrival.exhibit);
  expect(exhibit, 'exhibit', '展评场次未登记');
  roomRole(db, ctx.actor, exhibit.room, ['verifier']);
  expect(ctx.actor === arrival.verifier, 'correction_origin', '只有办理该笔签到的原核验员可以发起归属更正');
  const room = roomBy(db, exhibit.room);
  expect(exhibit.approved_by !== null && exhibit.closed === null &&
    exhibit.starts <= ctx.at && ctx.at < exhibit.ends, 'correction_window', '展评场次当前不在可更正的办理时段');
  expect(room.closed === null && room.starts <= ctx.at && ctx.at < room.ends, 'room_time', '课堂办理未开放');
  const packet = authenticatePacket(db, raw.certificate);
  expect(packet.record.id === arrival.certificate && packet.body.alias === arrival.alias,
    'correction_seen', '提交的凭证与原签到当时登记并见到的凭证不一致');
  expect(!db.get('SELECT id FROM arrival_corrections WHERE arrival=?', arrival.id),
    'correction_exists', '该笔签到已经发起过归属更正');
  const claimant = personBy(db, raw.claimant);
  expect(db.get('SELECT person FROM memberships WHERE person=? AND room=?', claimant.id, exhibit.room),
    'claimant_member', '具名实际练习者不具备此课堂成员资格');
  const note = text(raw.note, 400);
  const nonce = random();
  const expires = Math.min(ctx.at + proofWindow, exhibit.ends);
  db.run(`INSERT INTO arrival_corrections(id,arrival,exhibit,room,original_alias,seen_certificate,seen_document,
      claimant,nonce,expires,opened_by,opened,open_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ctx.id, arrival.id, exhibit.id, exhibit.room, arrival.alias, arrival.certificate, hash(raw.certificate),
    claimant.id, nonce, expires, ctx.actor, ctx.at, note);
  return {
    correction: ctx.id, arrival: arrival.id, exhibit: exhibit.id, room: exhibit.room,
    originalAlias: arrival.alias, seenCertificate: arrival.certificate, claimant: claimant.id,
    nonce, expires, status: 'waiting-hold',
  };
}

// 2) 实际练习者用本人当前登记凭据提交新的现场持有证明，并绑定独立现场材料摘要。
export function proofCorrection(db, ctx, raw) {
  fields(raw, ['kind', 'correction', 'credential', 'material', 'signature']);
  const row = correctionBy(db, raw.correction);
  expect(row.decision === null && row.hold_proof === null, 'correction_state', '更正单已决定或已提交持有证明');
  expect(ctx.at < row.expires, 'correction_time', '更正持有证明已超过办理时限');
  expect(ctx.actor === row.claimant, 'correction_actor', '须由具名实际练习者本人提交持有证明');
  correctionContext(db, row, ctx.at);
  const material = sha(raw.material);
  const claimant = personBy(db, row.claimant);
  const credential = usableCredential(db, claimant, raw.credential, ctx.at);
  expect(credential.epoch === claimant.epoch, 'correction_epoch', '持有凭据代次与该身份当前代次不符');
  const body = holdStatement({
    site: ctx.site, correction: row.id, arrival: row.arrival, exhibit: row.exhibit, room: row.room,
    claimant: row.claimant, credential: credential.id, epoch: credential.epoch,
    nonce: row.nonce, expires: row.expires, material,
  });
  checkSignature(credential.pub, holdDomain, body, raw.signature);
  db.run('UPDATE arrival_corrections SET hold_credential=?,hold_epoch=?,hold_proof=?,hold_at=?,material=? WHERE id=?',
    credential.id, credential.epoch, raw.signature, ctx.at, material, row.id);
  return { correction: row.id, status: 'proved', proof: hash(raw.signature), material };
}

// 3) 独立现场人员核证练习者绑定的独立现场材料；原核验员不得核证自己发起的更正。
export function certifyCorrection(db, ctx, raw) {
  fields(raw, ['kind', 'correction', 'material', 'note']);
  const row = correctionBy(db, raw.correction);
  expect(row.decision === null && row.hold_proof !== null && row.certified_by === null,
    'correction_state', '更正单当前不能核证现场材料');
  correctionContext(db, row, ctx.at);
  roomRole(db, ctx.actor, row.room, ['witness', 'verifier']);
  expect(ctx.actor !== row.opened_by, 'correction_independent', '原核验员不能核证本更正所依据的独立现场材料');
  expect(sha(raw.material) === row.material, 'correction_material', '核证材料摘要与持有证明绑定的材料不符');
  const note = text(raw.note, 400);
  db.run('UPDATE arrival_corrections SET certified_by=?,certified_at=?,certification_note=? WHERE id=?',
    ctx.actor, ctx.at, note, row.id);
  return { correction: row.id, status: 'certified', certifier: ctx.actor };
}

// 4) 未办理原签到的审核员核对时间、同一场次与真实持有人资格后作出更正决定。
export function decideCorrection(db, ctx, raw) {
  fields(raw, ['kind', 'correction', 'decision', 'material', 'note']);
  const row = correctionBy(db, raw.correction);
  const { arrival, exhibit } = correctionContext(db, row, ctx.at);
  roomRole(db, ctx.actor, exhibit.room, ['reviewer']);
  expect(ctx.actor !== arrival.verifier && ctx.actor !== row.opened_by,
    'correction_independent', '办理原签到的核验员不能作更正决定');
  const decision = one(raw.decision, ['accept', 'reject']);
  expect(row.decision === null, 'correction_decision', '更正单已经作出决定');
  expect(row.hold_proof !== null && row.certified_by !== null,
    'correction_evidence', '新的现场持有证明或独立材料核证尚未齐备');
  expect(sha(raw.material) === row.material, 'correction_material', '决定所核对的材料摘要与证据绑定不符');
  const credential = credentialBy(db, row.hold_credential);
  expect(credential.person === row.claimant && credential.epoch === row.hold_epoch && credential.revoked === null,
    'correction_hold', '持有证明所用凭据的登记事实不符');
  const site = db.get('SELECT site FROM settings WHERE singleton=1').site;
  const body = holdStatement({
    site, correction: row.id, arrival: row.arrival, exhibit: row.exhibit, room: row.room,
    claimant: row.claimant, credential: credential.id, epoch: row.hold_epoch,
    nonce: row.nonce, expires: row.expires, material: row.material,
  });
  checkSignature(credential.pub, holdDomain, body, row.hold_proof);
  const seen = certificateBy(db, row.seen_certificate);
  const seenDeclaration = declarationBy(db, seen.declaration);
  expect(row.seen_certificate === arrival.certificate && row.original_alias === arrival.alias &&
    seen.pseudonym === arrival.alias && seen.audience === 'showcase' && seenDeclaration.room === exhibit.room &&
    arrival.checked >= exhibit.starts && arrival.checked < exhibit.ends && row.opened >= arrival.checked,
  'correction_scope', '更正证据与原签到的时间、同一场次或所见凭证不一致');
  const claimant = activeMember(db, row.claimant, exhibit.room);
  usableCredential(db, claimant, credential.id, ctx.at);
  const note = text(raw.note, 400);
  let resolution = null;
  let resolvedArrival = null;
  let effectivePersonAfter = arrivalOwner(db, arrival).person;
  if (decision === 'accept') {
    const existing = effectiveArrivals(db, exhibit.id).filter((item) =>
      item.arrival.id !== arrival.id && item.counted && item.effectivePerson === row.claimant);
    if (existing.length > 0) {
      // 真正到场者已在另一台柜为同场形成合法签到：不新增到场，也不抹去那条有效事实。
      resolution = 'already-arrived';
      resolvedArrival = existing[0].arrival.id;
      effectivePersonAfter = arrivalOwner(db, arrival).person;
    } else {
      resolution = 'reattributed';
      effectivePersonAfter = row.claimant;
    }
  }
  db.run(`UPDATE arrival_corrections SET decision=?,decided=?,reviewer=?,review_note=?,resolution=?,resolved_arrival=?
     WHERE id=?`, decision, ctx.at, ctx.actor, note, resolution, resolvedArrival, row.id);
  return {
    correction: row.id, decision, resolution, arrival: arrival.id, exhibit: exhibit.id,
    effectivePerson: effectivePersonAfter, resolvedArrival,
    counts: { recorded: db.get('SELECT COUNT(*) AS n FROM exhibit_arrivals WHERE exhibit=?', exhibit.id).n,
      effective: effectiveUsed(db, exhibit.id), capacity: exhibit.capacity },
    status: decision === 'accept' ? 'accepted' : 'rejected',
  };
}

function correctionState(row) {
  if (row.decision === 'accept') return 'accepted';
  if (row.decision === 'reject') return 'rejected';
  if (row.certified_by) return 'waiting-decision';
  if (row.hold_proof) return 'waiting-certification';
  return 'waiting-hold';
}

function claimantQualification(db, row, at) {
  const person = personBy(db, row.claimant);
  const membership = db.get('SELECT room,admitted,removed FROM memberships WHERE person=? AND room=?',
    person.id, row.room);
  const credentials = db.all(
    'SELECT id,epoch,fingerprint,starts,ends,revoked FROM credentials WHERE person=? ORDER BY epoch,id', person.id);
  const showcase = db.all(`SELECT c.id,c.pseudonym AS alias,c.issued,c.expires,c.revoked,c.declaration
      FROM certificates c JOIN declarations d ON d.id=c.declaration
      WHERE d.person=? AND d.room=? AND c.audience='showcase' ORDER BY c.id`, person.id, row.room)
    .map((cert) => ({ id: cert.id, alias: cert.alias, issued: cert.issued, expires: cert.expires,
      revoked: cert.revoked, status: currentState(db, certificateBy(db, cert.id), at) }));
  return { person: person.id, label: person.label, epoch: person.epoch, suspended: person.suspended,
    membership, credentials, showcaseCertificates: showcase };
}

// 调查视图：原记录、所见凭证、更正证据链、有效计数与双方当前资格一次查清。
export function correctionView(db, ctx, raw) {
  fields(raw, ['correction']);
  const row = correctionBy(db, raw.correction);
  roomRole(db, ctx.actor, row.room, ['admin', 'reviewer', 'verifier', 'audit']);
  const arrival = arrivalBy(db, row.arrival);
  const exhibit = db.get('SELECT * FROM exhibits WHERE id=?', row.exhibit);
  const seen = certificateBy(db, row.seen_certificate);
  const seenPacket = { body: JSON.parse(seen.body), signature: seen.signature };
  const siteKey = db.get('SELECT site,public FROM settings WHERE singleton=1');
  checkSignature(siteKey.public, 'certificate', seenPacket.body, seenPacket.signature);
  const nominal = arrivalOwner(db, arrival);
  const nominalPerson = personBy(db, nominal.person);
  let holdValid = false;
  if (row.hold_proof) {
    const credential = credentialBy(db, row.hold_credential);
    const body = holdStatement({
      site: siteKey.site, correction: row.id, arrival: row.arrival, exhibit: row.exhibit, room: row.room,
      claimant: row.claimant, credential: credential.id, epoch: row.hold_epoch,
      nonce: row.nonce, expires: row.expires, material: row.material,
    });
    checkSignature(credential.pub, holdDomain, body, row.hold_proof);
    holdValid = true;
  }
  const recorded = db.get('SELECT COUNT(*) AS n FROM exhibit_arrivals WHERE exhibit=?', exhibit.id).n;
  return {
    correction: row.id, state: correctionState(row),
    exhibit: { id: exhibit.id, label: exhibit.label, starts: exhibit.starts, ends: exhibit.ends,
      capacity: exhibit.capacity, closed: exhibit.closed },
    originalRecord: {
      arrival: arrival.id, desk: arrival.desk, alias: arrival.alias, certificate: arrival.certificate,
      verifier: arrival.verifier, checked: arrival.checked,
    },
    seenCredential: {
      id: seen.id, alias: seen.pseudonym, audience: seen.audience,
      documentMatches: hash(seenPacket) === row.seen_document, signatureValid: true,
      current: currentState(db, seen, ctx.at),
      owner: nominal.person, ownerLabel: nominalPerson.label,
    },
    claimant: claimantQualification(db, row, ctx.at),
    evidence: {
      nonce: row.nonce, expires: row.expires,
      holdCredential: row.hold_credential, holdEpoch: row.hold_epoch, holdAt: row.hold_at,
      holdProof: Boolean(row.hold_proof), holdValid,
      material: row.material,
      certifiedBy: row.certified_by, certifiedAt: row.certified_at, certificationNote: row.certification_note,
    },
    decision: {
      decision: row.decision, decided: row.decided, reviewer: row.reviewer, note: row.review_note,
      resolution: row.resolution, resolvedArrival: row.resolved_arrival,
      openedBy: row.opened_by, opened: row.opened, openNote: row.open_note,
    },
    effective: { person: effectivePerson(db, arrival), counted: isCountedArrival(db, arrival) },
    counts: { recorded, effective: effectiveUsed(db, exhibit.id), capacity: exhibit.capacity },
  };
}

export function correctionList(db, ctx, raw) {
  fields(raw, ['room'], ['exhibit', 'state', 'after', 'limit']);
  const room = roomBy(db, raw.room);
  roomRole(db, ctx.actor, room.id, ['admin', 'reviewer', 'verifier', 'audit']);
  const after = raw.after === undefined ? '' : code(raw.after);
  const limit = integer(raw.limit ?? 25, 1, 60);
  const state = raw.state === undefined ? 'all' : one(raw.state, ['all', 'waiting', 'accepted', 'rejected']);
  const where = ['c.room=?'];
  const params = [room.id];
  if (raw.exhibit !== undefined) {
    where.push('c.exhibit=?');
    params.push(code(raw.exhibit));
  }
  if (state === 'waiting') where.push('c.decision IS NULL');
  if (state === 'accepted') where.push("c.decision='accept'");
  if (state === 'rejected') where.push("c.decision='reject'");
  const rows = db.all(`SELECT c.id,c.arrival,c.exhibit,c.claimant,c.opened_by,c.opened,c.decision,c.decided,
      c.reviewer,c.resolution,c.resolved_arrival,c.certified_by,c.certified_at,
      (c.hold_proof IS NOT NULL) AS proved FROM arrival_corrections c
      WHERE ${where.join(' AND ')} AND c.id>? ORDER BY c.id LIMIT ?`, ...params, after, limit + 1);
  const items = rows.slice(0, limit).map((row) => ({ ...row, proved: Boolean(row.proved), state: correctionState(row) }));
  return { room: room.id, items, next: rows.length > limit ? items.at(-1).id : null };
}

// 审计用：重验更正持有证明与所见凭证文档绑定，返回结构问题。
export function correctionAudit(db) {
  const problems = [];
  const rows = db.all('SELECT * FROM arrival_corrections');
  const site = db.get('SELECT site FROM settings WHERE singleton=1');
  for (const row of rows) {
    if (row.hold_proof) {
      try {
        const credential = db.get('SELECT pub FROM credentials WHERE id=?', row.hold_credential);
        expect(credential, 'correction_hold', '持有凭据不存在');
        const body = holdStatement({
          site: site.site, correction: row.id, arrival: row.arrival, exhibit: row.exhibit, room: row.room,
          claimant: row.claimant, credential: row.hold_credential, epoch: row.hold_epoch,
          nonce: row.nonce, expires: row.expires, material: row.material,
        });
        checkSignature(credential.pub, holdDomain, body, row.hold_proof);
      } catch {
        problems.push({ id: row.id, rule: 'correction-proof' });
      }
    }
    const seen = db.get('SELECT body,signature FROM certificates WHERE id=?', row.seen_certificate);
    if (seen && hash({ body: JSON.parse(seen.body), signature: seen.signature }) !== row.seen_document) {
      problems.push({ id: row.id, rule: 'correction-seen-document' });
    }
  }
  return problems;
}
