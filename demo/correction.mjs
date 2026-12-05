import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signBody } from '../src/trust/signatures.mjs';
import { hash } from '../src/trust/values.mjs';
import { at, declaration, issue, review, room, roster, setupIdentity, presence } from './fixture.mjs';

// 实际办理：一笔误记签到 → 具名归属更正（发起/持有证明/独立核证/独立决定）
// → 被错误记名者第一次真实签到；并在同台账上演示“真正到场者已在另一台柜合法签到”分支。
const cli = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const dataDir = join(root, 'data');
mkdirSync(dataDir, { recursive: true });
const db = process.env.CORRECTION_DB ?? join(dataDir, 'correction.sqlite');
for (const suffix of ['', '-wal', '-shm']) rmSync(db + suffix, { force: true });

const checks = [];
function check(name, condition, detail) {
  assert.ok(condition, name + (detail ? `：${detail}` : ''));
  checks.push({ name, ok: true, detail: detail ?? null });
}

const run = (args, document, exit = 0) => {
  const answer = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '-'],
    { input: JSON.stringify(document), encoding: 'utf8' });
  assert.equal(answer.status, exit, `CLI 退出码不符：${answer.stderr || answer.stdout}`);
  return JSON.parse(exit ? answer.stderr : answer.stdout);
};
const put = (id, who, seconds, raw) => run([db, 'submit', who, at(seconds), id], raw).result;
const view = (name, args, seconds, who = 'audit') => run([db, 'query', who, at(seconds)], { view: name, args });
const fail = (id, who, seconds, raw, code) => {
  const answer = run([db, 'submit', who, at(seconds), id], raw, 1);
  assert.equal(answer.code, code, `期望拒绝 ${code}，实际 ${answer.code}：${answer.message}`);
  rejections.push({ request: id, actor: who, at: at(seconds), code: answer.code, message: answer.message });
  return answer;
};
const rejections = [];

function practice(who, id, t0, seat, label, topic) {
  const identity = setupIdentity(put, who, 'east', t0);
  const session = presence(put, identity, seat, label, t0 + 6);
  const piece = declaration(label + '-piece', session, identity, { topic });
  const item = put(label + '-piece', who, t0 + 9, piece);
  review(put, item, t0 + 10);
  const packet = issue(put, item, t0 + 11);
  return { identity, session, item, packet };
}

const startDoc = (arrival, packet, claimant, note) =>
  ({ kind: 'correction-start', arrival, certificate: packet, claimant, note });
const evidenceDoc = (correction, material, note) =>
  ({ kind: 'correction-evidence', correction, material, note });
const decideDoc = (correction, material, decision, note) =>
  ({ kind: 'correction-decide', correction, decision, material, note });
const holdBody = (site, started, arrival, exhibit, claimant, identity, material) => ({
  site, correction: started.correction, arrival, exhibit, room: 'east', claimant,
  credential: identity.credential, epoch: 1, nonce: started.nonce, expires: started.expires, material,
});
const checkinDoc = (exhibit, desk, packet) =>
  ({ kind: 'exhibit-checkin', exhibit, desk, certificate: packet });

const report = { generatedAt: new Date().toISOString(), db, site: null, acts: {}, rejections, checks };

try {
  const init = run([db, 'init', 'admin', at(0), 'init'], roster).result;
  report.site = init.site;
  report.issuerPublicKey = init.publicKey;
  put('east', 'admin', 1, room());
  check('台账初始化并取得发行公钥', Boolean(init.publicKey), init.site);

  // 两位练习者各自具备登记身份、绑定公钥、会话、通过审核的展示凭证。
  const A = practice('student-a', 'student-a', 4, 'east-a', 'a-base', 'worksheet');
  const B = practice('student-b', 'student-b', 16, 'east-b', 'b-base', 'field-notes');
  check('A 与 B 是两个独立身份', A.identity.id !== B.identity.id && A.packet.body.alias !== B.packet.body.alias);

  // ============ 第一幕：误记 → 更正成立（reattributed）→ A 第一次真实签到 ============
  put('corr-fair', 'reviewer', 28, {
    kind: 'exhibit', room: 'east', label: '展评归属更正现场', starts: at(30), ends: at(260),
    capacity: 2, desks: ['desk-a', 'desk-b'],
  });
  put('corr-fair-approve', 'admin', 29, { kind: 'approve-exhibit', exhibit: 'corr-fair', note: '展评场次已独立核准' });

  // 原核验员 checker 在 desk-a 办理已接受签到，当时见到 A 的合法凭证，系统记成 A 的别名。
  const wrongArrival = put('wrong-arrival', 'checker', 30, checkinDoc('corr-fair', 'desk-a', A.packet));
  check('原签到被接受并记录 A 的别名', wrongArrival.alias === A.packet.body.alias,
    `${wrongArrival.checkin} alias=${wrongArrival.alias} seatsLeft=${wrongArrival.seatsLeft}`);

  // 发起前的职责与重复签到守卫。
  fail('start-wrong-room', 'west-checker', 31, startDoc('wrong-arrival', A.packet, 'student-b', 'x'), 'room_scope');
  fail('start-wrong-role', 'reviewer', 31, startDoc('wrong-arrival', A.packet, 'student-b', 'x'), 'role');
  fail('repeat-before-correction', 'checker', 31, checkinDoc('corr-fair', 'desk-b', A.packet), 'exhibit_duplicate');

  // 原核验员发起具名更正：登记错误记录与当时见到的凭证，指定实际练习者 B。
  const start1 = put('corr-start-1', 'checker', 32,
    startDoc('wrong-arrival', A.packet, 'student-b', '展评结束前发现 desk-a 到场者与所验凭证持有人不符'));
  check('更正单由原核验员发起', start1.correction === 'corr-start-1' && start1.originalAlias === A.packet.body.alias);

  // 等待期间不得提前变更归属。
  const pendingExhibit = view('exhibit', { exhibit: 'corr-fair' }, 32, 'checker');
  const pendingRow = pendingExhibit.items.find((i) => i.id === 'wrong-arrival');
  check('更正等待中有效归属仍是被记名的 A', pendingRow.effectivePerson === 'student-a' &&
    pendingRow.correction.state === 'pending' && pendingExhibit.attended === 1);
  fail('repeat-while-pending', 'checker', 32, checkinDoc('corr-fair', 'desk-b', A.packet), 'exhibit_duplicate');

  // B 用本人登记密钥对更正声明作新的现场持有证明，并绑定独立现场材料摘要。
  const material1 = hash({
    schema: 'independent-on-site-material', exhibit: 'corr-fair', desk: 'desk-a',
    ref: 'independent-field-note-001', observedAt: at(31),
    summary: '独立现场记录：desk-a 实际落座者为 student-b；原核验员所见 A 凭证的持有人不在该工位',
  });
  const body1 = holdBody(report.site, start1, 'wrong-arrival', 'corr-fair', 'student-b', B.identity, material1);
  fail('hold-proof-wrong-key', 'student-b', 33, {
    kind: 'correction-proof', correction: 'corr-start-1', credential: B.identity.credential,
    material: material1, signature: signBody(A.identity.key.privateKey, 'correction-hold', body1),
  }, 'signature');
  const proof1 = put('corr-proof-1', 'student-b', 33, {
    kind: 'correction-proof', correction: 'corr-start-1', credential: B.identity.credential, material: material1,
    signature: signBody(B.identity.key.privateKey, 'correction-hold', body1),
  });
  check('B 的新现场持有证明通过', proof1.status === 'proved');

  // 决定前的独立性与证据齐备守卫。
  fail('decide-before-evidence', 'reviewer', 34, decideDoc('corr-start-1', material1, 'accept', 'x'), 'correction_evidence');
  fail('certify-by-original-checker', 'checker', 34, evidenceDoc('corr-start-1', material1, 'x'), 'correction_independent');
  fail('certify-wrong-material', 'host', 34, evidenceDoc('corr-start-1', hash({ unrelated: true }), 'x'), 'correction_material');
  const cert1 = put('corr-evidence-1', 'host', 35,
    evidenceDoc('corr-start-1', material1, '独立现场材料经 host 当场核证，与 B 持有证明及所见工位一致'));
  check('独立现场材料由非原核验员核证', cert1.status === 'certified' && cert1.certifier === 'host');
  check('核证后、决定前状态为 waiting-decision',
    view('correction', { correction: 'corr-start-1' }, 35, 'audit').state === 'waiting-decision');
  fail('decide-wrong-material', 'reviewer', 35, decideDoc('corr-start-1', hash({ x: 1 }), 'accept', 'x'), 'correction_material');

  // 未办理原签到的审核员 reviewer 作出更正决定。
  const decision1 = put('corr-decide-1', 'reviewer', 36,
    decideDoc('corr-start-1', material1, 'accept', '时间落在场次内、同属 corr-fair、B 成员资格与持有凭据有效，更正成立'));
  check('更正决定为 accept 且 resolution=reattributed',
    decision1.decision === 'accept' && decision1.resolution === 'reattributed' &&
    decision1.effectivePerson === 'student-b', JSON.stringify(decision1.counts));
  check('更正后有效计数仍为 1（同一笔真实到场改归属，不新增到场）',
    decision1.counts.recorded === 1 && decision1.counts.effective === 1);

  const exhibitAfterCorrection = view('exhibit', { exhibit: 'corr-fair' }, 37, 'checker');
  const correctedRow = exhibitAfterCorrection.items.find((i) => i.id === 'wrong-arrival');
  check('展场视图显示原行有效归属 B 且原凭证行保留', correctedRow.effectivePerson === 'student-b' &&
    correctedRow.correction.resolution === 'reattributed' && correctedRow.certificate === A.packet.body.id);

  const dossier1 = view('correction', { correction: 'corr-start-1' }, 37, 'audit');
  check('更正档案：所见凭证签名与文档绑定均有效、原持有人为 A',
    dossier1.seenCredential.signatureValid && dossier1.seenCredential.documentMatches &&
    dossier1.seenCredential.owner === 'student-a' && dossier1.seenCredential.current === 'current');
  check('更正档案：B 持有证明重验有效、材料已由 host 核证、决定人为 reviewer',
    dossier1.evidence.holdValid && dossier1.evidence.certifiedBy === 'host' &&
    dossier1.decision.reviewer === 'reviewer' && dossier1.decision.openedBy === 'checker');
  check('更正档案：B 当前具备课堂成员与现行展示凭证资格',
    dossier1.claimant.membership.removed === null && dossier1.claimant.suspended === null &&
    dossier1.claimant.showcaseCertificates.some((c) => c.status === 'current'));

  // 被错误记名的 A 实际尚未到场：更正后用自己的有效凭证第一次签到。
  const aFirst = put('a-first-arrival', 'checker', 38, checkinDoc('corr-fair', 'desk-b', A.packet));
  check('A 第一次真实签到成功且席位按真实占用计为满',
    aFirst.checkin === 'a-first-arrival' && aFirst.alias === A.packet.body.alias && aFirst.seatsLeft === 0);
  fail('a-duplicate-after-first', 'checker', 39, checkinDoc('corr-fair', 'desk-a', A.packet), 'exhibit_duplicate');

  const exhibitFinal1 = view('exhibit', { exhibit: 'corr-fair' }, 40, 'checker');
  const finalById = Object.fromEntries(exhibitFinal1.items.map((i) => [i.id, i]));
  check('第一幕终态：记录 2 条、有效到场 2 人（B 经更正归属 + A 首次签到）',
    exhibitFinal1.recorded === 2 && exhibitFinal1.attended === 2 &&
    finalById['wrong-arrival'].effectivePerson === 'student-b' &&
    finalById['a-first-arrival'].effectivePerson === 'student-a');

  const personA = view('person', { person: 'student-a' }, 40, 'audit');
  const personB = view('person', { person: 'student-b' }, 40, 'audit');
  const verifyA = view('verify', { certificate: A.packet, audience: 'showcase' }, 40, 'checker');
  const chainA = view('certificate-chain', { certificate: A.packet.body.id, material: A.item.material }, 40, 'audit');
  const correctionsList = view('corrections', { room: 'east' }, 40, 'reviewer');
  const audit1 = view('audit', {}, 41, 'audit');
  check('A 当前资格：未暂停、成员有效、登记凭据未撤销、展示凭证 current、链证明有效',
    personA.suspended === null && personA.memberships[0].removed === null &&
    personA.credentials[0].revoked === null && verifyA.status === 'current' && chainA.proof.proofValid);
  check('B 当前资格：身份代次 1、未暂停', personB.epoch === 1 && personB.suspended === null);
  check('更正列表可见已受理更正且审计链 verified',
    correctionsList.items[0]?.state === 'accepted' && audit1.status === 'verified',
    `audit through=${audit1.through} problems=${audit1.problems.length}`);

  report.acts.actOne = {
    timeline: [
      { at: at(30), action: 'exhibit-checkin', request: 'wrong-arrival', actor: 'checker', desk: 'desk-a', alias: wrongArrival.alias },
      { at: at(32), action: 'correction-start', request: 'corr-start-1', actor: 'checker', claimant: 'student-b' },
      { at: at(33), action: 'correction-proof', request: 'corr-proof-1', actor: 'student-b' },
      { at: at(35), action: 'correction-evidence', request: 'corr-evidence-1', actor: 'host' },
      { at: at(36), action: 'correction-decide', request: 'corr-decide-1', actor: 'reviewer', resolution: 'reattributed' },
      { at: at(38), action: 'exhibit-checkin', request: 'a-first-arrival', actor: 'checker', desk: 'desk-b', alias: aFirst.alias },
    ],
    originalCheckin: wrongArrival,
    start: start1, proof: proof1, certification: cert1, decision: decision1,
    pendingExhibit, exhibitAfterCorrection, dossier: dossier1,
    followUpCheckin: aFirst, exhibitFinal: exhibitFinal1,
    affected: { studentA: { person: personA, verify: verifyA, certificateChain: { status: chainA.status, proofValid: chainA.proof.proofValid } },
      studentB: { person: personB, qualification: dossier1.claimant } },
    correctionsList, audit: audit1,
  };

  // ============ 第二幕：真正到场者已在另一台柜形成自己的合法签到 ============
  put('dup-fair', 'reviewer', 42, {
    kind: 'exhibit', room: 'east', label: '另一台柜同场复核', starts: at(44), ends: at(360),
    capacity: 3, desks: ['cab-a', 'cab-b', 'cab-c'],
  });
  put('dup-fair-approve', 'admin', 43, { kind: 'approve-exhibit', exhibit: 'dup-fair', note: '第二柜场次核准' });
  const bOwn = put('b-own-cab', 'checker', 44, checkinDoc('dup-fair', 'cab-b', B.packet));
  check('B 在另一台柜的合法签到先行成立', bOwn.alias === B.packet.body.alias && bOwn.seatsLeft === 2);
  const wrongCab = put('wrong-cab', 'checker', 45, checkinDoc('dup-fair', 'cab-a', A.packet));
  check('第二笔误记签到（A 别名）被接受', wrongCab.seatsLeft === 1);

  const start2 = put('corr-start-2', 'checker', 46,
    startDoc('wrong-cab', A.packet, 'student-b', '复核发现 B 已在 cab-b 为同场办理合法签到'));
  const material2 = hash({
    schema: 'independent-on-site-material', exhibit: 'dup-fair', desks: ['cab-a', 'cab-b'],
    ref: 'independent-field-note-002', summary: '两台柜同场记录互证：cab-a 实际到场者为 B，B 的合法签到在 cab-b',
  });
  const body2 = holdBody(report.site, start2, 'wrong-cab', 'dup-fair', 'student-b', B.identity, material2);
  put('corr-proof-2', 'student-b', 47, {
    kind: 'correction-proof', correction: 'corr-start-2', credential: B.identity.credential, material: material2,
    signature: signBody(B.identity.key.privateKey, 'correction-hold', body2),
  });
  put('corr-evidence-2', 'host', 48, evidenceDoc('corr-start-2', material2, '两台柜现场材料与既有签到相互印证'));
  const decision2 = put('corr-decide-2', 'reviewer', 49,
    decideDoc('corr-start-2', material2, 'accept', 'B 已在另一台柜合法到场：不重复记到场，保留两条原始记录与 B 的有效事实'));
  check('第二幕决定 resolution=already-arrived 并指向 B 的合法签到',
    decision2.resolution === 'already-arrived' && decision2.resolvedArrival === 'b-own-cab');
  check('第二幕计数：原始 2 条、有效 1 人（仅 B 的合法签到）',
    decision2.counts.recorded === 2 && decision2.counts.effective === 1);

  const exhibit2 = view('exhibit', { exhibit: 'dup-fair' }, 50, 'checker');
  const e2ById = Object.fromEntries(exhibit2.items.map((i) => [i.id, i]));
  check('第二幕视图：b-own-cab 计入 B，wrong-cab 保留但不计有效占用',
    exhibit2.recorded === 2 && exhibit2.attended === 1 &&
    e2ById['b-own-cab'].counted === true && e2ById['b-own-cab'].effectivePerson === 'student-b' &&
    e2ById['wrong-cab'].counted === false && e2ById['wrong-cab'].correction.resolution === 'already-arrived');
  const dossier2 = view('correction', { correction: 'corr-start-2' }, 50, 'audit');
  check('第二幕档案指向既有合法签到且持有证明有效',
    dossier2.state === 'accepted' && dossier2.decision.resolvedArrival === 'b-own-cab' && dossier2.evidence.holdValid);

  // 分支规则不阻止 A 之后用自己的凭证第一次到场；席位按真实占用重算。
  const aRealCab = put('a-real-cab', 'checker', 51, checkinDoc('dup-fair', 'cab-c', A.packet));
  check('A 在第二场首次签到成功，seatsLeft 按有效占用 1 计算为 1', aRealCab.seatsLeft === 1);
  const exhibit2Final = view('exhibit', { exhibit: 'dup-fair' }, 52, 'checker');
  check('第二幕终态：记录 3 条、有效到场 2 人（B 既有合法签到 + A 首次签到）',
    exhibit2Final.recorded === 3 && exhibit2Final.attended === 2);
  const audit2 = view('audit', {}, 53, 'audit');
  check('全台账审计链与当前关系一致', audit2.status === 'verified',
    `through=${audit2.through} problems=${audit2.problems.map((p) => p.rule).join(',') || 'none'}`);

  report.acts.actTwo = {
    decision: decision2, dossier: dossier2, exhibitBeforeFollowUp: exhibit2,
    followUpCheckin: aRealCab, exhibitFinal: exhibit2Final, audit: audit2,
  };
  report.audit = { actOne: audit1, actTwo: audit2 };
} catch (error) {
  report.fatal = { code: error.code ?? 'failed', message: error.message, stack: error.stack };
  writeFileSync(join(dataDir, 'correction-report.json'), JSON.stringify(report, null, 2));
  console.error(JSON.stringify({ ok: false, code: error.code ?? 'failed', message: error.message }, null, 2));
  process.exitCode = 1;
} finally {
  if (!report.fatal) {
    writeFileSync(join(dataDir, 'correction-report.json'), JSON.stringify(report, null, 2));
    writeFileSync(join(dataDir, 'correction-report.md'), renderMarkdown(report));
    console.log(JSON.stringify({
      ok: true, db,
      reportJson: join(dataDir, 'correction-report.json'),
      reportMarkdown: join(dataDir, 'correction-report.md'),
      checks: checks.length,
      rejections: rejections.map((r) => r.code),
      actOne: { decision: report.acts.actOne.decision.decision + '/' + report.acts.actOne.decision.resolution,
        finalCounts: report.acts.actOne.exhibitFinal },
      actTwo: { decision: report.acts.actTwo.decision.decision + '/' + report.acts.actTwo.decision.resolution,
        finalCounts: report.acts.actTwo.exhibitFinal },
      auditThrough: report.audit.actTwo.through,
    }, null, 2));
  }
}

function renderMarkdown(r) {
  const a1 = r.acts.actOne;
  const a2 = r.acts.actTwo;
  const line = (label, value) => `| ${label} | ${value} |`;
  return `# 签到归属更正 · 现场办理核查报告

- 生成时间：${r.generatedAt}
- 台账文件：\`${r.db}\`
- 站点：${r.site}
- 自动化断言：${r.checks.length} 项全部通过；被拒材料 ${r.rejections.length} 次（${r.rejections.map((x) => x.code).join('、')}）

## 一、第一幕：误记更正与被记名者首次签到（correction-start-1）

### 原记录（最初签到与当时凭证均保留）
${line('原签到请求', a1.originalCheckin.checkin)}
${line('场次 / 工位', `corr-fair / ${a1.originalCheckin.desk}`)}
${line('原记录别名', a1.dossier.originalRecord.alias)}
${line('原凭证', `${a1.dossier.originalRecord.certificate}（持有人 ${a1.dossier.seenCredential.owner}，当前状态 ${a1.dossier.seenCredential.current}）`)}
${line('原核验员 / 时间', `${a1.dossier.originalRecord.verifier} / ${new Date(a1.dossier.originalRecord.checked).toISOString()}`)}
${line('所见凭证核验', `签名有效=${a1.dossier.seenCredential.signatureValid}，文档绑定=${a1.dossier.seenCredential.documentMatches}`)}

### 更正证据链
1. **发起**：原核验员 \`checker\` 于 ${new Date(a1.dossier.decision.opened).toISOString()} 发起 \`corr-start-1\`，锁定 \`wrong-arrival\` 与当时见到的 A 凭证，具名实际练习者 \`student-b\`。
2. **新的现场持有证明**：\`student-b\` 用本人登记密钥对 \`correction-hold\` 声明签名（请求 \`corr-proof-1\`），档案重验 \`holdValid=${a1.dossier.evidence.holdValid}\`，绑定独立材料摘要 \`${a1.dossier.evidence.material}\`。
3. **经核证的独立现场材料**：独立现场人员 \`${a1.dossier.evidence.certifiedBy}\`（非原核验员）于 ${new Date(a1.dossier.evidence.certifiedAt).toISOString()} 核证同一摘要：“${a1.dossier.evidence.certificationNote}”。
4. **独立决定**：未办理原签到的审核员 \`${a1.dossier.decision.reviewer}\` 于 ${new Date(a1.dossier.decision.decided).toISOString()} 决定 **${a1.decision.decision} / ${a1.decision.resolution}**：${a1.dossier.decision.note}

等待期间查询显示有效归属仍为 \`student-a\`（pending），且 A 的重复签到被 \`exhibit_duplicate\` 拒绝——更正未提前生效。

### 有效计数（按真实占用）
| 时点 | 原始记录 recorded | 有效到场 effective | 容量 |
| --- | --- | --- | --- |
| 更正决定时 | ${a1.decision.counts.recorded} | ${a1.decision.counts.effective} | ${a1.decision.counts.capacity} |
| A 首次签到后 | ${a1.exhibitFinal.recorded} | ${a1.exhibitFinal.attended} | ${a1.exhibitFinal.capacity} |

- 更正只把 \`wrong-arrival\` 的有效归属改为 \`student-b\`，不新增到场行；原行的 alias/certificate/verifier/desk 原样保留。
- 被错误记名的 \`student-a\` 实际尚未到场，随后以自己的现行展示凭证在 \`desk-b\` 办理 \`a-first-arrival\`，返回 \`seatsLeft=${a1.followUpCheckin.seatsLeft}\`；再次签到被拒。

### 受影响者当前资格
- **student-a（被错误记名者）**：未暂停；east 成员资格未移除；登记凭据未撤销；展示凭证 \`verify=${r.acts.actOne.affected.studentA.verify.status}\`；证书链证明 \`proofValid=${r.acts.actOne.affected.studentA.certificateChain.proofValid}\`。
- **student-b（实际到场者）**：身份代次 ${r.acts.actOne.affected.studentB.person.epoch}，未暂停；成员资格有效；现行展示凭证 ${r.acts.actOne.affected.studentB.qualification.showcaseCertificates.map((c) => `${c.id}:${c.status}`).join('，')}；持有证明凭据 ${a1.dossier.evidence.holdCredential} 重验有效。
- 两人始终是独立身份：没有合并档案，也没有换发凭证充当更正。

### 审计
第一幕结束审计：status=**${r.audit.actOne.status}**，through=${r.audit.actOne.through}，hash=${r.audit.actOne.hash.slice(0, 16)}…

## 二、第二幕：真正到场者已在另一台柜合法签到（corr-start-2）

- B 先在 \`dup-fair / cab-b\` 凭自己的凭证形成合法签到 \`b-own-cab\`；随后 \`cab-a\` 的 \`wrong-cab\` 仍误记 A 的别名。
- 更正证据齐备后，审核员决定 **${a2.decision.decision} / ${a2.decision.resolution}**，指向既有合法签到 \`${a2.decision.resolvedArrival}\`：更正没有再记一次 B 的到场，也没有抹去 \`b-own-cab\`。
- 计数：更正时 recorded=${a2.decision.counts.recorded}、effective=${a2.decision.counts.effective}（冗余误记行保留但不计占用）；A 随后在 \`cab-c\` 首次签到 \`a-real-cab\`（seatsLeft=${a2.followUpCheckin.seatsLeft}），终态 recorded=${a2.exhibitFinal.recorded}、effective=${a2.exhibitFinal.attended}。
- 全台账最终审计：status=**${r.audit.actTwo.status}**，through=${r.audit.actTwo.through}，problems=${r.audit.actTwo.problems.length}。

## 三、被拒绝的材料与守卫

${r.rejections.map((x) => `- \`${x.request}\`（${x.actor} @ ${x.at}）→ \`${x.code}\`：${x.message}`).join('\n')}

## 四、复现

\`\`\`bash
npm run correction
# 或指定台账：CORRECTION_DB=/path/to/ledger.sqlite npm run correction
\`\`\`
`;
}
