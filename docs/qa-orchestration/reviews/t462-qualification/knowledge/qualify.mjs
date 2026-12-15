/**
 * Offline T-462 source-intake comparison. Run from a Tesbo checkout with Node 24+.
 * Optional first argument: the pinned markdownPaste.ts from that checkout.
 * Add --reversion-control to check what happens when source content returns from B to A.
 * All project permissions, source identities and files below are controlled fixtures.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const args = process.argv.slice(2);
const runReversionControl = args.includes('--reversion-control');
const detectorPath = resolve(args.find(arg => arg !== '--reversion-control') ?? 'Tesbo-Frontend/components/knowledge-base/markdownPaste.ts');
const detectorHash = hash(await readFile(detectorPath));
assert.equal(detectorHash, '7279e4236a2722f5dbfe2d869dfac8da1ce0b3c3f94e70f73b02bb52839adbe9');
const { looksLikeMarkdown } = await import(pathToFileURL(detectorPath));
const selected = Object.freeze({ project: 'fixture-project', vault: 'fixture-vault', note: 'decisions/session.md' });
const body1 = '# Session rule\r\n\r\n- Expire after **15 minutes**.\r\n- See [[private-note]].\r\n';
const body2 = body1.replace('15 minutes', '10 minutes');
const tests = [];
function record(name) { tests.push(name); }

// Manual positive control. An operator can preserve the exact input in two separate,
// labelled local files and explicitly record the source, project and draft reference.
const folder = await mkdtemp(join(tmpdir(), 'tesbo-source-comparison-'));
try {
  const draft = { id: 'fixture-login-case', expectedMinutes: 15 };
  for (const [name, body] of [['source-r1.md', body1], ['source-r2.md', body2]]) {
    assert.equal(looksLikeMarkdown(body), true);
    await writeFile(join(folder, name), body);
  }
  await writeFile(join(folder, 'manual.json'), JSON.stringify({
    ...selected, draft, basedOn: 'source-r1.md', current: 'source-r2.md',
  }));
  const manual = JSON.parse(await readFile(join(folder, 'manual.json')));
  assert.deepEqual(await readFile(join(folder, manual.basedOn)), Buffer.from(body1));
  assert.deepEqual(await readFile(join(folder, manual.current)), Buffer.from(body2));
  assert.equal(manual.draft.expectedMinutes, 15);
  record('Manual archive reopens exact original and revised bytes and records which version supported the case');

  // A permit lists every allowed binding; the reader exposes the selected file only.
  // These are probe objects, not an operating-system sandbox or real Tesbo accounts.
  const belongs = (a, b) => ['project', 'vault', 'note'].every(k => a[k] === b[k]);
  const readAudit = [];
  const activePath = join(folder, 'vault-a', 'decisions', 'session.md');
  const twinPath = join(folder, 'vault-b', 'decisions', 'session.md');
  await mkdir(join(folder, 'vault-a', 'decisions'), { recursive: true });
  await mkdir(join(folder, 'vault-b', 'decisions'), { recursive: true });
  await writeFile(activePath, body1);
  await writeFile(twinPath, body1);
  await writeFile(join(folder, 'vault-a', 'private-note.md'), 'Synthetic unselected note.\n');
  const fixtureTwinDigest = hash(await readFile(twinPath)); // experiment setup, outside capture

  const source = {
    read(binding) {
      assert(belongs(binding, selected), 'fixture source does not grant this binding');
      readAudit.push({ ...binding });
      return readFileSync(activePath);
    },
  };
  function preview(binding) {
    assert(belongs(binding, selected), 'unselected');
    const bytes = source.read(binding);
    return { ...binding, digest: hash(bytes) };
  }
  const snapshots = new Map();
  function confirm(review) {
    assert(belongs(review, selected), 'unselected');
    const bytes = source.read(review);
    assert.equal(hash(bytes), review.digest, 'source changed since preview');
    const id = JSON.stringify([review.project, review.vault, review.note, review.digest]);
    snapshots.set(id, bytes.toString('base64'));
    return id;
  }

  const first = preview(selected);
  const original = confirm(first);
  assert.equal(confirm(first), original);
  assert.equal(snapshots.size, 1);
  record('Retry of the same reviewed bytes yields the same scoped version');
  await writeFile(activePath, body2);
  assert.throws(() => confirm(first), /source changed since preview/);
  assert.equal(snapshots.size, 1);
  record('Change between preview and confirmation refuses the old preview');
  const next = confirm(preview(selected));
  assert.notEqual(next, original);
  assert.equal(snapshots.size, 2);
  let reversionControl;
  if (runReversionControl) {
    // Restore A after B. The original preview still carries A's path, scope and digest.
    await writeFile(activePath, body1);
    const returned = confirm(preview(selected));
    const confirmedFromFirstPreview = confirm(first);
    assert.equal(returned, original);
    assert.equal(confirmedFromFirstPreview, original);
    assert.equal(snapshots.size, 2);
    reversionControl = {
      observedStates: ['A', 'B', 'A'],
      finalContentReusesOriginalIdentity: returned === original,
      originalPreviewAcceptedAfterReversion: confirmedFromFirstPreview === original,
      distinctContentIdentities: snapshots.size,
    };
  }

  for (const wrong of [
    { ...selected, project: 'unselected-project' },
    { ...selected, vault: 'other-vault' }, // same filename, even if same bytes
    { ...selected, note: 'private-note.md' },
  ]) {
    const n = readAudit.length;
    assert.throws(() => preview(wrong), /unselected/);
    assert.throws(() => confirm({ ...first, ...wrong }), /unselected/);
    assert.equal(readAudit.length, n);
  }
  assert(readAudit.every(binding => belongs(binding, selected)));
  record('Unselected project, same-path other vault and linked private note refused before source reads');
  assert.equal(hash(Buffer.from(body1)) === hash(Buffer.from(body1.replaceAll('\r\n','\n'))), false);
  record('Raw-byte digest distinguishes two Markdown inputs with the same visible text');
  await writeFile(join(folder, 'candidate.json'), JSON.stringify({
    basedOn: original, latest: next, draft, snapshots: Object.fromEntries(snapshots),
  }));
  snapshots.clear();
  const stored = JSON.parse(await readFile(join(folder, 'candidate.json')));
  const reopen = (id, permitsRead) => {
    const [project, vault, note, digest] = JSON.parse(id);
    assert(permitsRead && belongs({ project, vault, note }, selected), 'read unavailable');
    const bytes = Buffer.from(stored.snapshots[id], 'base64');
    assert.equal(hash(bytes), digest, 'corrupt retained snapshot');
    return bytes;
  };
  assert.deepEqual(reopen(stored.basedOn, true), Buffer.from(body1));
  assert.deepEqual(reopen(stored.latest, true), Buffer.from(body2));
  assert.notEqual(stored.basedOn, stored.latest);
  assert.equal(stored.draft.expectedMinutes, 15);
  record('Retained bytes reopen without a source call; changed basis is visible and draft remains as recorded');
  assert.throws(() => reopen(stored.basedOn, false), /read unavailable/);
  stored.snapshots[stored.basedOn] = stored.snapshots[stored.latest];
  assert.throws(() => reopen(stored.basedOn, true), /corrupt retained snapshot/);
  record('Fixture read denial and swapped retained bytes both refuse historical readback');
  // Text-only manual intake cannot establish which of two identically worded notes supplied the paste.
  assert.equal(fixtureTwinDigest, first.digest);
  assert.notEqual(activePath, twinPath);
  record('Byte identity alone leaves originating vault ambiguous');

  console.log(JSON.stringify({ scope: 'offline-fixtures', detectorHash,
    ...(reversionControl ? { reversionControl } : {}),
    firstDigest: hash(body1), secondDigest: hash(body2), retainedRevisions: Object.keys(stored.snapshots).length,
    unselectedReads: readAudit.filter(binding => !belongs(binding, selected)).length, checks: tests,
  }, null, 2));
} finally {
  await rm(folder, { recursive: true, force: true });
}
