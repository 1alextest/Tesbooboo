import { createHash } from 'node:crypto';
import { CurrentCacheGraphHistory } from './current-cache-graph.history';
import { GraphChangeReviewController } from './graph-change-review.controller';
import type { DatabaseService } from '../database/database.service';
import type { QaChangeReviewReceipt } from './qa-change-review-receipt';

const USER = '00000000-0000-4000-8000-000000000001';
const PROJECT = 'abcdef00-0000-4000-8000-000000000002';
const receipt: QaChangeReviewReceipt = {
  // Derive the expected ID from the fixed v1 wire bytes independently of the production encoder.
  id: createHash('sha256')
    .update('["tesbo-qa-review-receipt-v1","abcdef00-0000-4000-8000-000000000002","cache","s","old","new"]')
    .digest('hex'),
  projectId: PROJECT,
  source: { contractId: 'cache', scopeFingerprint: 's', fromRevision: 'old', toRevision: 'new' },
  status: 'needs_qa_triage',
  changed: { addedNodeIds: [], modifiedNodeIds: ['requirement'], removedNodeIds: [],
    addedEdgeIds: [], modifiedEdgeIds: [], removedEdgeIds: [] },
  candidates: [{ caseNodeId: 'case', reasons: ['requirement_reference'], requirementNodeIds: ['requirement'] }],
  unlinkedCaseNodeIds: [],
  evidence: { basis: 'cached_source_reference_only', upstreamFreshness: 'unverified',
    coverageAssertion: 'none', executionAssertion: 'none', verification: 'not_performed' }
};

const metadata = { id: '42', contractId: 'cache', scopeFingerprint: 's', revision: 'new' };
const predecessor = { ...metadata, id: '39', revision: 'old' };

function context(authorized: boolean, value: QaChangeReviewReceipt | null = receipt,
  selected: unknown = metadata, latest: unknown = metadata, prior: unknown = predecessor) {
  const query = jest.fn(async (_sql: string, _params: unknown[]) => ({ rows: [{
    authorized, authorized_project_id: authorized ? PROJECT : null,
    receipt: value, selected_metadata: selected, latest_metadata: latest, predecessor_metadata: prior
  }] }));
  const history = new CurrentCacheGraphHistory({ query } as unknown as DatabaseService, {} as never);
  return { query, history };
}

describe('authorized, exact native QA consequence receipt read', () => {
  it('returns the existing exact receipt from one membership-scoped SELECT, no writes', async () => {
    const { query, history } = context(true);
    expect(await history.readReceiptForUser(USER, PROJECT, '42')).toEqual(receipt);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('JOIN project_members');
    expect(sql).toContain('JOIN organization_members');
    expect(sql).toContain('graph_capture_history');
    expect(sql).toContain('h.review_receipt_json IS NOT NULL');
    expect(sql).toContain('(SELECT id::text FROM allowed) AS authorized_project_id');
    expect(sql).toContain("'is_archived'");
    expect(params).toEqual([PROJECT, USER, '42', null]);
  });

  it('binds the exact authenticated credential at the receipt query and refuses stale authority', async () => {
    const tokenId = '00000000-0000-4000-8000-000000000003';
    const allowed = context(true);
    expect(await allowed.history.readReceiptForUser(USER, PROJECT, '42', tokenId)).toEqual(receipt);
    expect(allowed.query).toHaveBeenCalledTimes(1);
    const [sql, params] = allowed.query.mock.calls[0];
    expect(params).toEqual([PROJECT, USER, '42', tokenId]);
    expect(sql).toContain('t.id=$4::uuid');
    expect(sql).toContain('t.project_id=p.id AND t.user_id=$2::uuid');
    expect(sql).toContain("btrim(scope.value)='read'");
    expect(sql).toContain('pm.id = t.project_membership_id');
    expect(sql).toContain('om.id = t.organization_membership_id');
    expect(sql).toContain('u.active_organization_id=p.organization_id');
    const denied = context(false);
    await expect(denied.history.readReceiptWithCaptureBasisForUser(USER, PROJECT, '42', tokenId))
      .rejects.toMatchObject({ status: 403 });
    expect(denied.query).toHaveBeenCalledTimes(1);
    expect(denied.query.mock.calls[0][1]).toEqual([PROJECT, USER, '42', tokenId]);
  });

  it('checks user identity before any query and denies revoked membership', async () => {
    const { query, history } = context(true);
    await expect(history.readReceiptForUser(null, PROJECT, '42')).rejects.toMatchObject({ status: 403 });
    expect(query).not.toHaveBeenCalled();
    const removed = context(false);
    await expect(removed.history.readReceiptForUser(USER, PROJECT, '42')).rejects.toMatchObject({ status: 403 });
    expect(removed.query).toHaveBeenCalledTimes(1);
  });

  it('does not leak a foreign-project receipt or treat a missing receipt as empty', async () => {
    const foreign = context(true, { ...receipt, projectId: 'another-project' });
    await expect(foreign.history.readReceiptForUser(USER, PROJECT, '42')).rejects.toMatchObject({ status: 404 });
    const absent = context(true, null);
    await expect(absent.history.readReceiptForUser(USER, PROJECT, '42')).rejects.toMatchObject({ status: 404 });
  });

  it('uses the authorized identity from the same statement rather than the request spelling', async () => {
    const alias = PROJECT.toUpperCase();
    expect(alias).not.toBe(PROJECT);
    const { query, history } = context(true);
    expect(await history.readReceiptWithCaptureBasisForUser(USER, alias, '42'))
      .toEqual({ receipt, captureBasis: 'latest_recorded' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([alias, USER, '42', null]);
    // Do not silently normalize inconsistent stored provenance.
    await expect(context(true, { ...receipt, projectId: alias }).history
      .readReceiptForUser(USER, alias, '42')).rejects.toMatchObject({ status: 404 });
    await expect(context(false).history.readReceiptForUser(USER, alias, '42'))
      .rejects.toMatchObject({ status: 403 });
  });

  it('rejects unsafe history ids and object coercion before querying', async () => {
    const { query, history } = context(true);
    const toString = jest.fn(() => '42');
    for (const id of ['', '0', '-1', '01', '1e2', '1.0', ' 42', '42 ', '9223372036854775808',
      ['42'], { toString }, null, 42]) {
      await expect(history.readReceiptForUser(USER, PROJECT, id)).rejects.toMatchObject({ status: 404 });
    }
    expect(query).not.toHaveBeenCalled();
    expect(toString).not.toHaveBeenCalled();
  });

  it('exposes review-only candidate, preserves uncertainty and refuses invention through controller', async () => {
    const { history } = context(true);
    const controller = new GraphChangeReviewController(history, {} as never, {} as never, {} as never, {} as never);
    const value = await controller.analyzeReceipt({ userId: USER } as never, PROJECT, '42');
    expect(value.candidateEffects).toEqual([{
      caseNodeId: 'case', requirementNodeIds: ['requirement'], observedReasons: ['requirement_reference'],
      consequence: 'review_existing_case_expectations', confidence: 'candidate_only',
      condition: 'independent_expectation_and_applicability_review_required'
    }]);
    expect(value.unsupportedClaims).toEqual(expect.arrayContaining([
      'approved_policy_consequences', 'user_manual_consequences', 'deployment_impact'
    ]));
    expect(value.coverageAssertion).toBe('none');
    expect(value.executionAssertion).toBe('none');
    expect(value.captureBasis).toBe('latest_recorded');
  });

  it('refuses malformed retained nominations only after authorized read and preserves the stored representation', async () => {
    const malformed = { ...receipt, candidates: [{ ...receipt.candidates[0], reasons: "case_changed" }] } as unknown as QaChangeReviewReceipt;
    const before = JSON.stringify(malformed);
    const { query, history } = context(true, malformed);
    const controller = new GraphChangeReviewController(history, {} as never, {} as never, {} as never, {} as never);
    await expect(controller.analyzeReceipt({ userId: USER } as never, PROJECT, '42'))
      .rejects.toMatchObject({ status: 500, response: { error: "Recorded QA review receipt is incomplete or malformed; impact explanation unavailable." } });
    expect(query).toHaveBeenCalledTimes(1);
    expect(await history.readReceiptForUser(USER, PROJECT, '42')).toEqual(malformed);
    expect(JSON.stringify(malformed)).toBe(before);
    const denied = context(false, malformed);
    const deniedController = new GraphChangeReviewController(denied.history, {} as never, {} as never, {} as never, {} as never);
    await expect(deniedController.analyzeReceipt({ userId: USER } as never, PROJECT, '42'))
      .rejects.toMatchObject({ status: 403 });
  });

  it('reports a later recorded capture without rewriting the historical receipt or claiming freshness', async () => {
    const next = context(true, receipt, metadata, { ...metadata, id: '43', revision: 'newer' });
    const controller = new GraphChangeReviewController(next.history, {} as never, {} as never, {} as never, {} as never);
    const value = await controller.analyzeReceipt({ userId: USER } as never, PROJECT, '42');
    expect(value.captureBasis).toBe('historical_later_same_scope');
    expect(value.source).toEqual(receipt.source);
    expect(value.sourceFreshness).toBe('unverified');
    expect(value.coverageAssertion).toBe('none');
    expect(next.query).toHaveBeenCalledTimes(1);
    const [sql, params] = next.query.mock.calls[0];
    expect(sql).toContain('WHERE EXISTS (SELECT 1 FROM selected)');
    expect(sql).toContain('JOIN selected s ON h.id<s.id');
    expect(sql).toContain('FROM predecessor) AS predecessor_metadata');
    expect(sql).toContain('ORDER BY h.id DESC LIMIT 1');
    expect(params).toEqual([PROJECT, USER, '42', null]);
    const original = await next.history.readReceiptForUser(USER, PROJECT, '42');
    expect(original).toEqual(receipt);
    expect(original).not.toHaveProperty('captureBasis');
  });

  it.each([
    ['later identical revision', metadata, { ...metadata, id: '43' }, 'historical_later_same_scope'],
    ['different scope', metadata, { ...metadata, id: '43', scopeFingerprint: 'other' }, 'historical_later_other_scope'],
    ['different contract', metadata, { ...metadata, id: '43', contractId: 'other' }, 'historical_later_other_scope'],
    ['missing latest', metadata, null, 'unknown'],
    ['invalid latest id', metadata, { ...metadata, id: '4e3' }, 'unknown'],
    ['latest predates selected', metadata, { ...metadata, id: '41' }, 'unknown'],
    ['inconsistent selected revision', { ...metadata, revision: 'other' }, metadata, 'unknown'],
    ['inconsistent same row', metadata, { ...metadata, revision: 'other' }, 'unknown'],
    ['inconsistent selected id', { ...metadata, id: '41' }, metadata, 'unknown']
  ])('keeps relative capture evidence conservative: %s', async (_label, selected, latest, expected) => {
    const { history } = context(true, receipt, selected, latest);
    expect(await history.readReceiptWithCaptureBasisForUser(USER, PROJECT, '42'))
      .toEqual({ receipt, captureBasis: expected });
  });

  it.each([
    ['missing predecessor', null],
    ['malformed predecessor', { ...predecessor, id: '3e1' }],
    ['same occurrence', { ...predecessor, id: metadata.id }],
    ['later occurrence', { ...predecessor, id: '43' }],
    ['different predecessor revision', { ...predecessor, revision: 'intervening' }],
    ['different predecessor scope', { ...predecessor, scopeFingerprint: 'other' }],
    ['different predecessor contract', { ...predecessor, contractId: 'other' }]
  ])('does not certify the capture basis for %s', async (_label, prior) => {
    const { history } = context(true, receipt, metadata, metadata, prior);
    expect(await history.readReceiptWithCaptureBasisForUser(USER, PROJECT, '42'))
      .toEqual({ receipt, captureBasis: 'unknown' });
  });

  it.each(['', 'receipt-1', '0'.repeat(64)])('does not certify a mismatched retained identity (%s)', async id => {
    const inconsistent = { ...receipt, id };
    for (const latest of [metadata, { ...metadata, id: '43' }, { ...metadata, id: '43', scopeFingerprint: 'other' }]) {
      const { history, query } = context(true, inconsistent, metadata, latest);
      expect(await history.readReceiptWithCaptureBasisForUser(USER, PROJECT, '42'))
        .toEqual({ receipt: inconsistent, captureBasis: 'unknown' });
      expect(query).toHaveBeenCalledTimes(1);
    }
  });

  it('does not classify a same-revision pair as a recorded change', async () => {
    const repeated = { ...receipt, source: { ...receipt.source, fromRevision: metadata.revision } };
    const { history } = context(true, repeated, metadata, metadata, { ...predecessor, revision: metadata.revision });
    expect(await history.readReceiptWithCaptureBasisForUser(USER, PROJECT, '42'))
      .toEqual({ receipt: repeated, captureBasis: 'unknown' });
  });

  it('does not return relative capture information after denied access or a missing receipt', async () => {
    const latest = { ...metadata, id: '43', scopeFingerprint: 'private-scope' };
    await expect(context(false, receipt, metadata, latest).history
      .readReceiptWithCaptureBasisForUser(USER, PROJECT, '42')).rejects.toMatchObject({ status: 403 });
    await expect(context(true, null, null, latest).history
      .readReceiptWithCaptureBasisForUser(USER, PROJECT, '42')).rejects.toMatchObject({ status: 404 });
  });
});
