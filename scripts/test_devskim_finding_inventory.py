import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from devskim_finding_inventory import (Source, Gap, inventory, execution_metadata,
                                       unique_object, reject_constant, main)

ROOT = Path(__file__).resolve().parents[1]
CANARY = 'DO_NOT_EXPORT_PRIVATE_CANARY'
META = {'scanner_outcome': 'success', 'upload_outcome': 'success'}

def report(count=1, path='src/source.txt'):
    return {'version': '2.1.0', 'runs': [{'columnKind': 'utf16CodeUnits',
        'tool': {'driver': {'name': 'devskim', 'version': '1.0.90', 'rules': [{'id': 'DS137138'}]}},
        'results': [{'ruleId': 'DS137138', 'ruleIndex': 0, 'level': 'error',
                     'message': {'text': CANARY}, 'partialFingerprints': {'x': CANARY},
                     'locations': [{'physicalLocation': {'artifactLocation': {'uri': path},
                         'region': {'startLine': 1, 'startColumn': 1, 'endColumn': 4,
                                    'snippet': {'text': CANARY}}}}]} for _ in range(count)]}]}

class DevSkimFindingInventoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for path, content in [('src/source.txt', b'one\ntwo\n'), ('src/unicode.txt', 'A😀é\n'.encode('utf-8')), ('src/caf\u00e9.txt', b'one\ntwo\n'),
                              ('.github/workflows/devskim.yml', (ROOT / '.github/workflows/devskim.yml').read_bytes()),
                              ('scripts/devskim_finding_inventory.py', (ROOT / 'scripts/devskim_finding_inventory.py').read_bytes())]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        (self.root / 'src/alias.txt').symlink_to('/tmp/private-outside')
        self.git('init', '-q')
        self.git('add', '.')
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                 '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
        self.sha = self.git('rev-parse', 'HEAD').decode().strip()
        self.source = Source(self.root, self.sha)

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.root), *args], stderr=subprocess.DEVNULL)

    def build(self, data=None, source=None, **kwargs):
        data = report() if data is None else data
        return inventory(data, self.source if source is None else source, META,
                         hashlib.sha256(json.dumps(data).encode()).hexdigest(), **kwargs)

    def assert_gap(self, result, code, count=1):
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['emitted_result_count'], count)
        self.assertIn(code, {gap['code'] for gap in result['gaps']})
        self.assertNotIn(CANARY, json.dumps(result))

    def test_more_than_api_page_all_results_retained_with_exact_source(self):
        result = self.build(report(137))
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['input_result_count'], 137)
        self.assertEqual(result['emitted_result_count'], 137)
        self.assertEqual([r['ordinal'] for r in result['results']], list(range(1, 138)))
        self.assertEqual(result['source']['commit_sha'], self.sha)
        location = result['results'][0]['locations'][0]['source']
        self.assertEqual(location['git_blob_sha'], self.git('rev-parse', 'HEAD:src/source.txt').decode().strip())
        self.assertEqual(location['checkout_sha256'], hashlib.sha256(b'one\ntwo\n').hexdigest())
        self.assertFalse(result['native_alert_authority'])
        self.assertNotIn(CANARY, json.dumps(result))

    def test_multiple_locations_preserved_not_first_only(self):
        data = report()
        locations = data['runs'][0]['results'][0]['locations']
        locations.append(copy.deepcopy(locations[0]))
        locations[1]['physicalLocation']['region']['startLine'] = 2
        result = self.build(data)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(len(result['results'][0]['locations']), 2)
        self.assertEqual(result['results'][0]['locations'][1]['region']['startLine'], 2)

    def test_unlocated_and_invalid_entries_keep_ordinals(self):
        data = report(3)
        data['runs'][0]['results'][1]['locations'] = []
        data['runs'][0]['results'][2] = CANARY
        result = self.build(data)
        self.assert_gap(result, 'missing_result_locations', 3)
        self.assertEqual(result['input_result_count'], 3)
        self.assertIn('invalid_result', {g['code'] for g in result['gaps']})
        self.assertEqual([r['ordinal'] for r in result['results']], [1, 2, 3])

    def test_unsafe_unmapped_and_symlink_paths_remain_gaps(self):
        for path in ('../private', '%2e%2e/private', 'file:///etc/passwd',
                     'https://example.invalid/' + CANARY, 'src/%00bad', 'src/alias.txt',
                     'src/missing.txt', 'src/./source.txt', 'src%ZZfile'):
            with self.subTest(path=path):
                result = self.build(report(path=path))
                self.assertEqual(result['status'], 'partial')
                self.assertEqual(result['emitted_result_count'], 1)
                self.assertIsNone(result['results'][0]['locations'][0]['source'])
                self.assertNotIn(CANARY, json.dumps(result))

    def test_utf8_uri_and_source_bytes_preserved(self):
        result = self.build(report(path='src/caf%C3%A9.txt'))
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['results'][0]['locations'][0]['source']['path'], 'src/caf\u00e9.txt')
        self.assert_gap(self.build(report(path='src/%FF.txt')), 'invalid_location_uri')

    def test_docker_absolute_and_declared_base_supported(self):
        self.assertEqual(self.build(report(path='file:///github/workspace/src/source.txt'))['status'], 'complete')
        data = report()
        data['runs'][0]['originalUriBaseIds'] = {'SRCROOT': {'uri': 'file:///github/workspace/'}}
        data['runs'][0]['results'][0]['locations'][0]['physicalLocation']['artifactLocation']['uriBaseId'] = 'SRCROOT'
        self.assertEqual(self.build(data)['status'], 'complete')
        data['runs'][0]['originalUriBaseIds']['SRCROOT']['uri'] = 'file:///tmp/' + CANARY
        self.assert_gap(self.build(data), 'unmapped_uri_base')

    def test_artifact_reference_consistency(self):
        data = report()
        run = data['runs'][0]
        run['artifacts'] = [{'location': {'uri': 'src/source.txt'}}]
        loc = run['results'][0]['locations'][0]['physicalLocation']['artifactLocation']
        loc['index'] = 0
        self.assertEqual(self.build(data)['status'], 'complete')
        loc['index'] = 1
        self.assert_gap(self.build(data), 'invalid_artifact_reference')
        loc['index'] = 0
        loc['uri'] = 'src/caf%C3%A9.txt'
        self.assert_gap(self.build(data), 'inconsistent_artifact_reference')

    def test_bad_regions_never_hide_result(self):
        for region in ({}, {'startLine': 0}, {'startLine': True}, {'startLine': 99},
                       {'startLine': 2, 'endLine': 1}, {'startLine': 1, 'byteOffset': 8},
                       {'startLine': 1, 'startColumn': 5, 'endColumn': 2}):
            data = report()
            data['runs'][0]['results'][0]['locations'][0]['physicalLocation']['region'] = region
            result = self.build(data)
            self.assertEqual(result['status'], 'partial')
            self.assertEqual(result['emitted_result_count'], 1)
            self.assertIsNone(result['results'][0]['locations'][0]['region'])

    def test_source_change_and_wrong_revision_not_certified(self):
        with self.assertRaises(Gap):
            Source(self.root, '0' * 40)
        (self.root / 'src/source.txt').write_text('changed\n')
        self.assert_gap(self.build(), 'source_bytes_mismatch')

    def test_malformed_uri_base_retains_result(self):
        for value in ([], {}, 1, None, True):
            data = report()
            data['runs'][0]['originalUriBaseIds'] = {'ROOT': {'uri': value}}
            data['runs'][0]['results'][0]['locations'][0]['physicalLocation']['artifactLocation']['uriBaseId'] = 'ROOT'
            self.assert_gap(self.build(data), 'unmapped_uri_base')

    def test_arbitrary_rule_producer_level_version_fingerprints_not_exported(self):
        for target in ('rule', 'producer', 'level', 'version', 'fingerprint'):
            data = report()
            driver, item = data['runs'][0]['tool']['driver'], data['runs'][0]['results'][0]
            if target == 'rule':
                driver['rules'][0]['id'] = item['ruleId'] = CANARY
            elif target == 'producer':
                driver['name'] = CANARY
            elif target == 'version':
                driver['version'] = '1.0.90-' + CANARY
            elif target == 'level':
                item['level'] = CANARY
            else:
                item['fingerprints'] = {CANARY: CANARY}
            result = self.build(data)
            self.assertNotIn(CANARY, json.dumps(result))
            self.assertEqual(result['emitted_result_count'], 1)
            self.assertEqual(result['status'], 'complete' if target == 'fingerprint' else 'partial')

    def test_unknown_rule_and_rule_index_mismatch(self):
        data = report()
        data['runs'][0]['results'][0]['ruleId'] = 'DS999999'
        self.assert_gap(self.build(data), 'unmapped_result_rule')
        data = report()
        data['runs'][0]['results'][0]['ruleIndex'] = True
        self.assert_gap(self.build(data), 'inconsistent_result_rule')

    def test_count_mismatch_unknown_collection_and_source_binding(self):
        data = report(2)
        self.assert_gap(inventory(data, None, META, 'a' * 64), 'source_binding_unavailable', 2)
        self.assert_gap(self.build(data, expected_count=3), 'result_count_unqualified', 2)
        data['runs'].append({'tool': {}, 'results': CANARY})
        result = self.build(data)
        self.assert_gap(result, 'invalid_result_collection', 2)
        self.assertIsNone(result['input_result_count'])

    def test_execution_unknown_is_separate_from_export_completion(self):
        self.assertEqual(self.build()['runs'][0]['report_execution'], 'unknown')
        result = inventory(report(), self.source, {'scanner_outcome': 'success', 'upload_outcome': 'skipped'}, 'a' * 64)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['execution']['upload_outcome'], 'skipped')
        data = report()
        data['runs'][0]['invocations'] = [{'executionSuccessful': False}]
        self.assert_gap(self.build(data), 'sarif_execution_unqualified')
        data = report()
        data['runs'][0]['results'][0]['codeFlows'] = [{'message': {'text': CANARY}}]
        self.assert_gap(self.build(data), 'additional_evidence_not_exported')

    def test_ref_hash_metadata_allowlist_and_strict_json(self):
        env = {'GITHUB_REPOSITORY': '1alextest/Tesbooboo', 'GITHUB_RUN_ID': '123',
               'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_EVENT_NAME': 'pull_request',
               'GITHUB_REF': 'refs/heads/' + CANARY, 'SECRET': CANARY,
               'GITHUB_REPOSITORY_VISIBILITY': 'public', 'GITHUB_REPOSITORY_PRIVATE': 'false',
               'DEVSKIM_SCANNER_OUTCOME': 'success', 'DEVSKIM_UPLOAD_OUTCOME': 'success'}
        metadata, errors = execution_metadata(env)
        self.assertEqual(errors, [])
        self.assertNotIn(CANARY, json.dumps(metadata))
        self.assertEqual(metadata['ref_sha256'], hashlib.sha256(env['GITHUB_REF'].encode()).hexdigest())
        for raw in ('{"runs":[],"runs":[]}', '{"runs":NaN}'):
            with self.assertRaises(ValueError):
                json.loads(raw, object_pairs_hook=unique_object, parse_constant=reject_constant)

    def test_cli_failure_retains_sanitized_artifact_and_primary_report(self):
        data = report(2)
        data['runs'][0]['results'][1]['ruleId'] = CANARY
        raw = json.dumps(data).encode()
        src, dest = self.root / 'raw.sarif', self.root / 'inventory.json'
        src.write_bytes(raw)
        env = {'GITHUB_REPOSITORY': '1alextest/Tesbooboo', 'GITHUB_SHA': self.sha,
               'GITHUB_RUN_ID': '12', 'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_EVENT_NAME': 'push',
               'GITHUB_REF': 'refs/heads/test', 'DEVSKIM_SCANNER_OUTCOME': 'success',
               'DEVSKIM_UPLOAD_OUTCOME': 'success', 'GITHUB_REPOSITORY_VISIBILITY': 'public',
               'GITHUB_REPOSITORY_PRIVATE': 'false'}
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            with patch.dict(os.environ, env), patch('sys.argv', ['inventory', str(src), str(dest)]):
                self.assertEqual(main(), 1)
            self.assertEqual(src.read_bytes(), raw)
            self.assert_gap(json.loads(dest.read_text()), 'unmapped_result_rule', 2)
            before = dest.read_bytes()
            with patch.dict(os.environ, env), patch('sys.argv', ['inventory', str(src), str(dest)]):
                self.assertEqual(main(), 1)
            self.assertEqual(dest.read_bytes(), before)
        finally:
            os.chdir(previous)

    def test_existing_workflow_retains_only_sanitized_inventory(self):
        workflow = (ROOT / '.github/workflows/devskim.yml').read_text()
        self.assertIn('scripts/devskim_finding_inventory.py', workflow)
        self.assertIn('if-no-files-found: error', workflow)
        self.assertIn('retention-days: 7', workflow)
        self.assertIn('path: ${{ runner.temp }}/devskim-finding-inventory.json', workflow)
        self.assertIn('sarif_file: devskim-results.sarif', workflow)
        self.assertNotIn('continue-on-error', workflow)

    def test_scanner_source_pin_binds_actual_workflow_bytes(self):
        actual = subprocess.check_output(['git', 'hash-object', '.github/workflows/devskim.yml'], cwd=ROOT).decode().strip()
        self.assertIn("sha:'" + actual + "'", (ROOT / 'scripts/branch-rulesets.mjs').read_text())

    def test_private_and_unknown_visibility_fail_closed(self):
        for env in ({}, {'GITHUB_REPOSITORY_VISIBILITY': 'private', 'GITHUB_REPOSITORY_PRIVATE': 'true'}):
            metadata, errors = execution_metadata(env)
            self.assertEqual(metadata['repository_visibility'], 'unqualified')
            self.assertIn('repository_visibility_unqualified', errors)
        workflow = (ROOT / '.github/workflows/devskim.yml').read_text()
        self.assertIn("github.event.repository.visibility == 'public'", workflow)
        self.assertIn('github.event.repository.private == false', workflow)

    def test_observed_pinned_producer_version_and_source_binding(self):
        data = report()
        data['runs'][0]['tool']['driver']['version'] = '1.0.90+fb2d676ce4'
        data['runs'][0]['versionControlProvenance'] = [{'revisionId': self.sha}]
        result = self.build(data)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['runs'][0]['version'], '1.0.90')
        self.assertEqual(result['runs'][0]['report_source_revision'], self.sha)
        data['runs'][0]['versionControlProvenance'][0]['revisionId'] = CANARY
        self.assert_gap(self.build(data), 'report_source_revision_mismatch')

    def test_arbitrary_nested_report_payloads_are_not_metadata(self):
        data = report()
        run = data['runs'][0]
        run['tool']['driver']['informationUri'] = CANARY
        run['tool']['driver']['rules'][0].update({'helpUri': CANARY, 'name': CANARY,
                                                'help': {'text': CANARY}})
        item = run['results'][0]
        item['fixes'] = [{'description': {'text': CANARY}, 'artifactChanges': [{'insertedContent': {'text': CANARY}}]}]
        item['properties'] = {CANARY: CANARY}
        item['fingerprints'] = {CANARY: CANARY}
        result = self.build(data)
        self.assertEqual(result['status'], 'complete')
        self.assertNotIn(CANARY, json.dumps(result))

    def test_omitted_level_uses_rule_default_and_nonfail_kind_none(self):
        data = report()
        del data['runs'][0]['results'][0]['level']
        data['runs'][0]['tool']['driver']['rules'][0]['defaultConfiguration'] = {'level': 'error'}
        result = self.build(data)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['results'][0]['level'], 'error')
        data['runs'][0]['results'][0]['kind'] = 'pass'
        result = self.build(data)
        self.assertEqual(result['results'][0]['level'], 'none')
        data['runs'][0]['invocations'] = [{'executionSuccessful': True, 'ruleConfigurationOverrides': [{'configuration': {'level': 'note'}}]}]
        self.assert_gap(self.build(data), 'unsupported_rule_configuration_overrides')

    def test_columns_and_standalone_character_coordinates_bound_source(self):
        for field, value in [('startColumn', 1000000), ('endColumn', 1000000), ('charOffset', 1000000), ('charLength', 1000000)]:
            data = report()
            region = data['runs'][0]['results'][0]['locations'][0]['physicalLocation']['region']
            region.pop('endColumn', None)
            region[field] = value
            result = self.build(data)
            self.assert_gap(result, 'region_outside_source')
            self.assertIsNone(result['results'][0]['locations'][0]['region'])
            self.assertNotIn('1000000', json.dumps(result))

    def test_unicode_utf16_end_exclusive_column_and_other_kind_gap(self):
        data = report(path='src/unicode.txt')
        region = data['runs'][0]['results'][0]['locations'][0]['physicalLocation']['region']
        region.update({'startColumn': 2, 'endColumn': 5, 'charOffset': 1, 'charLength': 3})
        result = self.build(data)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['results'][0]['locations'][0]['region']['endColumn'], 5)
        data['runs'][0]['columnKind'] = 'unicodeCodePoints'
        self.assert_gap(self.build(data), 'unsupported_column_kind')

    def test_nonfail_contradictory_explicit_level_is_a_gap(self):
        for level in ('error', CANARY):
            data = report()
            item = data['runs'][0]['results'][0]
            item.update({'kind': 'pass', 'level': level})
            result = self.build(data)
            self.assert_gap(result, 'invalid_nonfail_level')
            self.assertIsNone(result['results'][0]['level'])
        for kind in ('pass', 'notApplicable', 'informational', 'open', 'review'):
            data = report()
            item = data['runs'][0]['results'][0]
            item.update({'kind': kind, 'level': 'none'})
            self.assertEqual(self.build(data)['status'], 'complete')
            del item['level']
            self.assertEqual(self.build(data)['results'][0]['level'], 'none')

    def test_missing_column_kind_is_not_assumed(self):
        data = report()
        del data['runs'][0]['columnKind']
        result = self.build(data)
        self.assert_gap(result, 'unsupported_column_kind')
        self.assertIsNone(result['results'][0]['locations'][0]['region'])

    def test_numeric_version_canary_is_not_echoed(self):
        data = report()
        data['runs'][0]['tool']['driver']['version'] = '9999888877776666.0'
        result = self.build(data)
        self.assert_gap(result, 'unqualified_tool_version')
        self.assertNotIn('9999888877776666', json.dumps(result))

    def test_actual_writer_character_offsets_and_unknown_language_prose(self):
        data = report()
        region = data['runs'][0]['results'][0]['locations'][0]['physicalLocation']['region']
        region.update({'charOffset': 0, 'charLength': 3, 'sourceLanguage': CANARY})
        result = self.build(data)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['results'][0]['locations'][0]['region']['charLength'], 3)
        self.assertNotIn(CANARY, json.dumps(result))
        region['charLength'] = 99
        self.assert_gap(self.build(data), 'region_outside_source')

if __name__ == '__main__':
    unittest.main()
