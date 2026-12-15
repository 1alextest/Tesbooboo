// FR-124 practice only. The fixed fixture is the sole source of passages and queries.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { PGlite } = require('@electric-sql/pglite');
const { ARTIFACT_DOMAINS, prepareCrossArtifactContext, bindCrossArtifactCitation } =
  require('../cross-artifact-calibration.cjs');

const validation = process.argv[3] === 'validation';
assert.ok(process.argv[2] && (!process.argv[3] || validation), 'Provide model directory and optional validation flag');
const fixture = readFileSync(join(__dirname, validation ? 'validation.json' : 'scenarios.json'));
const digest = value => createHash('sha256').update(value).digest('hex');
assert.equal(digest(fixture.toString().replaceAll('\r\n', '\n')),
  validation ? '7e177a38507bf0f12de17013d71de2879a51fb3b143ec3c6446337bdd7aa7e07' : '5bee7b0504636896840629eebc8768952ac65de9d34d4cf41d6ad6885eff420a');
const cases = JSON.parse(fixture);
const controls = validation ? require('./controls.json') : [
  {query: 'Rotate the warehouse barcode printer', context: 'Print shipping labels in landscape orientation.'},
  {query: 'Change default travel reimbursement currency', context: 'Show hotel allowances in local currency.'},
];
if (validation) assert.equal(digest(JSON.stringify(controls)), 'f3d788b02fa2520e1847983e1f2a06b8282199cf557f67374a41acb77de33d03');
const questions = [...cases, ...controls];
// Post-hoc sensitivity check. These are simulated reviewer selections.
const subjects = validation
  ? ['integrations', 'evidence', 'case_import', 'tasks', 'test_plans', 'evidence',
    'invoices', 'campaigns', 'sensors', 'seating']
  : ['skills', 'runs', 'defects', 'invitations', 'defects', 'release', 'specifications',
    'investigations', 'printing', 'expenses'];
const labels = require('./subjects.json');
assert.equal(subjects.length, questions.length);
const scopeRef = 'practice:review-search';
const domains = Object.fromEntries(ARTIFACT_DOMAINS.map(kind =>
  [kind, {availability: 'unavailable', reason: 'Outside this exercise.', records: []}]));
const passageId = text => digest(text).slice(0, 12);
for (const [index, item] of cases.entries()) {
  for (const [kind, excerpt] of [['user_manual', item.manual], ['policy', item.policy],
    [index % 2 ? 'policy' : 'user_manual', item.decoy]]) {
    const domain = domains[kind];
    domain.availability = 'supplied';
    domain.reason = 'Selected synthetic passages.';
    domain.records.push({id: passageId(excerpt), revision: 'v1', scopeRef, role: 'candidate',
      from: null, to: null, excerpt});
  }
}
const context = prepareCrossArtifactContext({purpose: 'SYNTHETIC_CROSS_ARTIFACT_CALIBRATION',
  scopeRef, asOf: '2026-12-12', changeRef: 'review-source-retrieval-v1', domains});
const corpus = Object.entries(JSON.parse(context).domains).flatMap(([domain, row]) =>
  row.records.map(({id, revision, excerpt}) => ({domain, id, revision, excerpt})))
  .sort((a, b) => a.id.localeCompare(b.id));
assert.equal(new Set(corpus.map(doc => doc.id)).size, cases.length * 3);
const ids = corpus.map(doc => doc.id);
assert.ok(ids.every(id => typeof labels[id] === 'string' && labels[id].length > 0));
const queries = questions.map(item => item.query);
const expanded = questions.map(item => item.query + ' ' + item.context);

async function lexical(db, title, description) {
  // The first arm mirrors the review_source predicate on the pre-scoped corpus.
  // The second unions English lexemes from the title and acceptance criterion.
  const result = await db.query(`
    WITH terms AS (
      SELECT plainto_tsquery('english', $1) AS strict,
        to_tsquery('english', array_to_string(tsvector_to_array(to_tsvector('english', $2)), ' | ')) AS broad
    )
    SELECT id, vector @@ strict OR title ILIKE '%' || $1 || '%' AS exact,
      vector @@ broad AS expanded, ts_rank(vector, strict) AS strict_score,
      ts_rank(vector, broad) AS broad_score FROM passages CROSS JOIN terms ORDER BY id`, [title, description]);
  const rank = (field, score) => result.rows.filter(row => row[field])
    .sort((a, b) => b[score] - a[score]).map(row => row.id);
  return {strict: rank('exact', 'strict_score'), broad: rank('expanded', 'broad_score')};
}

function rank(pool, scores) {
  assert.equal(scores.length, ids.length);
  assert.ok(scores.every(Number.isFinite));
  return [...pool].sort((a, b) => scores[ids.indexOf(b)] - scores[ids.indexOf(a)]);
}

function score(results, depth) {
  let found = 0, complete = 0, unrelated = 0, controlHits = 0, noisyControls = 0;
  const misses = [];
  const reviewed = results.map((ranking, index) => {
    const selected = ranking.slice(0, depth);
    assert.equal(new Set(ranking).size, ranking.length);
    for (const id of selected) bindCrossArtifactCitation(context, corpus[ids.indexOf(id)]);
    const item = cases[index];
    if (!item) {
      controlHits += selected.length;
      if (selected.length) noisyControls++;
    } else {
      const missing = ['manual', 'policy'].filter(kind => !selected.includes(passageId(item[kind])));
      found += 2 - missing.length;
      unrelated += selected.length - (2 - missing.length);
      if (missing.length === 0) complete++;
      else misses.push([index + 1, ...missing]);
    }
    return selected;
  });
  return {found, complete, unrelated, controlHits, noisyControls, misses, reviewed};
}

async function main() {
  const db = new PGlite();
  const arms = {};
  const stress = validation
    ? {subject: 'evidence', query: 'Set a maximum file size for screenshot attachments on a test result'}
    : {subject: 'skills', query: 'Sort library skills alphabetically by display name'};
  const sensitivity = {};
  function record(name, ranking) {
    (arms[name] ??= []).push(ranking);
  }
  try {
    await db.exec('CREATE TEMP TABLE passages (id text PRIMARY KEY, title text, vector tsvector)');
    for (const doc of corpus) {
      const title = doc.excerpt.split(/\s+/).slice(0, 5).join(' ');
      await db.query(`INSERT INTO passages VALUES ($1, $2,
        setweight(to_tsvector('english', $2), 'A') || setweight(to_tsvector('english', $3), 'B'))`,
        [doc.id, title, doc.excerpt]);
    }
    const input = {queries: [...queries, ...expanded, stress.query], passages: corpus.map(doc => doc.excerpt)};
    const scores = JSON.parse(execFileSync('python', [join(__dirname, 'models.py'), process.argv[2]],
      {input: JSON.stringify(input), encoding: 'utf8'}));
    assert.equal(scores.length, questions.length * 2 + 1);
    const challenge = scores.at(-1);
    const eligible = ids.filter(id => labels[id] === stress.subject);
    const ranked = rank(rank(eligible, challenge.dense).slice(0, 6), challenge.cross);
    sensitivity.sameSubjectControl = {...stress, returned: ranked.slice(0, 3),
      gated: challenge.cross[ids.indexOf(ranked[0])] > 0 ? ranked.slice(0, 3) : []};
    for (const [i, title] of queries.entries()) {
      const {strict, broad} = await lexical(db, title, expanded[i]);
      const full = scores[i + questions.length];
      const dense = rank(ids, full.dense);
      record('current', strict);
      record('expanded', broad);
      record('denseTitle', rank(ids, scores[i].dense));
      record('denseContext', dense);
      record('expandedReranked', rank(broad.slice(0, 6), full.cross));
      const shortlist = rank(dense.slice(0, 6), full.cross);
      record('denseReranked', shortlist);
      // Test query-level abstention. A positive logit is an experimental cutoff only.
      const best = full.cross[ids.indexOf(shortlist[0])];
      record('gated', best > 0 ? shortlist : []);
      record('direct', rank(ids, full.cross));
      const sameSubject = ids.filter(id => labels[id] === subjects[i]);
      record('subjectOnly', sameSubject);
      record('subjectReranked', rank(rank(sameSubject, full.dense).slice(0, 6), full.cross));
      // Uniform fault injection across every question, including no-match controls.
      const partial = corpus.map(doc => doc.domain === 'user_manual' ? null : labels[doc.id]);
      const tagged = ids.filter((id, j) => partial[j] === subjects[i]);
      const inclusive = ids.filter((id, j) => partial[j] === null || partial[j] === subjects[i]);
      record('missingTag', rank(rank(tagged, full.dense).slice(0, 6), full.cross));
      const fallback = rank(rank(inclusive, full.dense).slice(0, 6), full.cross);
      const accepted = fallback.length && full.cross[ids.indexOf(fallback[0])] > 0;
      record('includeUnknown', accepted ? fallback : []);
      record('expandedPool', broad.slice(0, 6));
      record('densePool', dense.slice(0, 6));
    }
  } finally {
    await db.close();
  }
  const report = {};
  for (const [name, results] of Object.entries(arms)) {
    assert.equal(results.length, questions.length);
    report[name] = name.endsWith('Pool') ? {6: score(results, 6)} :
      {2: score(results, 2), 3: score(results, 3)};
  }
  console.log(JSON.stringify({corpus, report, sensitivity}, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
