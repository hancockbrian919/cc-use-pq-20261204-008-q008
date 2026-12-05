import { role } from '../identity/roster.mjs';
import { fields, hash, integer, sha } from '../trust/values.mjs';
import { correctionAudit } from '../work/corrections.mjs';

export const origin = '0'.repeat(64);

export function traceBody(row) {
  return { seq: row.seq, request: row.request, actor: row.actor, at: row.at, kind: row.kind,
    payload: row.payload, result: row.result, previous: row.previous };
}

function discrepancy(db) {
  const rules = [
    ['session-scope', 'SELECT s.id AS id FROM sessions s JOIN challenges c ON c.id=s.challenge ' +
      'JOIN credentials k ON k.id=s.credential WHERE s.person<>c.person OR s.seat<>c.seat OR s.room<>c.room OR s.epoch<>k.epoch ' +
      'OR s.credential<>c.credential OR s.opened<>c.closed OR s.expires>k.ends OR s.expires<=s.opened'],
    ['session-authority', 'SELECT s.id AS id FROM sessions s JOIN people p ON p.id=s.person ' +
      'JOIN memberships m ON s.person=m.person AND s.room=m.room ' +
      'JOIN rooms r ON r.id=s.room JOIN seats t ON t.id=s.seat JOIN credentials c ON c.id=s.credential ' +
      'WHERE s.ended IS NULL AND (p.suspended IS NOT NULL OR p.epoch<>s.epoch OR m.removed IS NOT NULL ' +
      'OR r.closed IS NOT NULL OR t.disabled IS NOT NULL OR c.revoked IS NOT NULL)'],
    ['double-session', 'SELECT a.id AS id FROM sessions a JOIN sessions b ON a.id<b.id AND (a.person=b.person OR a.seat=b.seat) ' +
      'WHERE a.opened<MIN(b.expires,COALESCE(b.ended,b.expires)) AND b.opened<MIN(a.expires,COALESCE(a.ended,a.expires))'],
    ['declaration-scope', 'SELECT d.id AS id FROM declarations d JOIN sessions s ON s.id=d.session ' +
      'WHERE d.person<>s.person OR d.room<>s.room OR d.counter>s.counter OR d.submitted<s.opened OR d.submitted>=s.expires'],
    ['certificate-review', "SELECT c.id AS id FROM certificates c JOIN declarations d ON d.id=c.declaration " +
      "WHERE d.reviewer<>c.reviewed_by OR d.decision IS NOT 'accept' OR c.issued<d.decided OR c.expires<=c.issued"],
    ['arrival-scope', 'SELECT a.id AS id FROM exhibit_arrivals a JOIN exhibits e ON a.exhibit=e.id ' +
      'JOIN certificates c ON a.certificate=c.id JOIN declarations d ON c.declaration=d.id ' +
      "WHERE d.room<>e.room OR c.audience<>'showcase' OR a.alias<>c.pseudonym OR a.checked<c.issued " +
      'OR a.checked>=c.expires OR a.checked<e.starts OR a.checked>=e.ends ' +
      'OR (e.closed IS NOT NULL AND a.checked>e.closed)'],
    ['exhibit-capacity', 'SELECT e.id AS id FROM exhibits e WHERE (SELECT COUNT(*) FROM exhibit_arrivals a ' +
      'WHERE a.exhibit=e.id AND NOT EXISTS (SELECT 1 FROM arrival_corrections c WHERE c.arrival=a.id ' +
      "AND c.decision='accept' AND c.resolution='already-arrived'))>e.capacity"],
    ['correction-link', 'SELECT c.id AS id FROM arrival_corrections c JOIN exhibit_arrivals a ON a.id=c.arrival ' +
      'JOIN exhibits e ON e.id=a.exhibit WHERE c.exhibit<>a.exhibit OR c.room<>e.room OR ' +
      'c.original_alias<>a.alias OR c.seen_certificate<>a.certificate OR c.opened_by<>a.verifier'],
    ['correction-decision', "SELECT c.id AS id FROM arrival_corrections c WHERE c.decision IS NOT NULL AND (" +
      'c.reviewer IS NULL OR c.decided IS NULL OR c.decided<c.opened OR c.reviewer=c.opened_by OR ' +
      'c.hold_proof IS NULL OR c.certified_by IS NULL OR c.decision NOT IN (\'accept\',\'reject\') OR ' +
      "(c.decision='accept' AND c.resolution NOT IN ('reattributed','already-arrived')) OR " +
      "(c.decision='reject' AND c.resolution IS NOT NULL))"],
    ['correction-timing', 'SELECT c.id AS id FROM arrival_corrections c JOIN exhibit_arrivals a ON a.id=c.arrival ' +
      'JOIN exhibits e ON e.id=a.exhibit WHERE c.opened<a.checked OR c.opened>=e.ends OR ' +
      '(c.hold_at IS NOT NULL AND (c.hold_at<c.opened OR c.hold_at>c.expires)) OR ' +
      '(c.certified_at IS NOT NULL AND c.certified_at<c.hold_at) OR ' +
      '(c.decided IS NOT NULL AND c.certified_at IS NULL) OR ' +
      '(c.decided IS NOT NULL AND c.decided<c.certified_at)'],
    ['effective-duplicate', 'SELECT x.effective AS id FROM ( ' +
      'SELECT CASE WHEN c.decision=\'accept\' AND c.resolution=\'reattributed\' THEN c.claimant ELSE d.person END AS effective, ' +
      'a.exhibit AS exhibit FROM exhibit_arrivals a JOIN certificates k ON k.id=a.certificate ' +
      'JOIN declarations d ON d.id=k.declaration LEFT JOIN arrival_corrections c ON c.arrival=a.id ' +
      "WHERE NOT (c.decision='accept' AND c.resolution='already-arrived') ) x " +
      'GROUP BY x.exhibit,x.effective HAVING COUNT(*)>1'],
    ['seat-repair', 'SELECT h.id AS id FROM seat_repairs h WHERE h.decision IS NOT NULL ' +
      'AND (h.reviewer IS NULL OR h.decided<h.opened OR h.reviewer=h.proposer OR h.opened<h.hindered)'],
    ['receipt-scope', 'SELECT v.id AS id FROM verifications v JOIN certificates c ON c.id=v.certificate ' +
      'WHERE v.audience<>c.audience OR v.checked<c.issued OR v.checked>=c.expires OR (c.revoked IS NOT NULL AND v.checked>c.revoked)'],
  ];
  return rules.flatMap(([rule, sql]) => db.all(sql + ' ORDER BY id LIMIT 100').map(({ id }) => ({ id, rule })));
}

export function audit(db, ctx, args) {
  fields(args, [], ['through', 'expected']);
  role(db, ctx.actor, ['audit']);
  const head = db.get('SELECT seq,hash,at FROM events ORDER BY seq DESC LIMIT 1');
  const bound = args.through === undefined ? head.seq : integer(args.through, 1, head.seq);
  const expected = args.expected === undefined ? null : sha(args.expected);
  const problems = [];
  let digest = origin;
  let position = 0;
  let lastAt = Number.MIN_SAFE_INTEGER;
  for (const row of db.iterate('SELECT * FROM events WHERE seq<=? ORDER BY seq', bound)) {
    if (row.seq !== position + 1 || row.previous !== digest || row.hash !== hash(traceBody(row)) || row.at < lastAt) {
      problems.push({ id: row.request, rule: 'event-chain' });
      break;
    }
    digest = row.hash;
    position = row.seq;
    lastAt = row.at;
  }
  if (expected && expected !== digest) problems.push({ id: String(bound), rule: 'trusted-head' });
  const current = bound === head.seq;
  if (current) {
    problems.push(...discrepancy(db));
    problems.push(...correctionAudit(db));
    const store = db.get('SELECT clock FROM settings');
    if (head.at !== store.clock) problems.push({ id: String(head.seq), rule: 'ledger-clock' });
  }
  return { through: position, hash: digest, checkedCurrentState: current,
    status: problems.length ? 'inconsistent' : 'verified', problems };
}

export function timeline(db, ctx, args) {
  fields(args, [], ['after', 'limit']);
  role(db, ctx.actor, ['audit']);
  const after = integer(args.after ?? 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = integer(args.limit ?? 25, 1, 100);
  const rows = db.all('SELECT seq,request,actor,at,kind,previous,hash FROM events WHERE seq>? ORDER BY seq LIMIT ?', after, limit + 1);
  const items = rows.slice(0, limit);
  return { items, next: rows.length > limit ? items.at(-1).seq : null };
}
