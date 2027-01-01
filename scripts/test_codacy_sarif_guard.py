import copy
import unittest

from codacy_sarif_guard import validate


def location(index, uri):
    return {'physicalLocation': {'artifactLocation': {'index': index, 'uri': uri},
                                 'region': {'startLine': 1, 'startColumn': 1}}}


def report():
    return {'version': '2.1.0', 'runs': [{
        'tool': {'driver': {'name': 'Test (reported by Codacy)',
                            'rules': [{'id': 'SEC-1'}, {'id': 'STYLE-1'}]}},
        'invocations': [{'executionSuccessful': True}],
        'artifacts': [{'location': {'uri': 'src/a.ts'}}, {'location': {'uri': 'src/b.ts'}}],
        'results': [{'ruleId': 'SEC-1', 'ruleIndex': 0, 'locations': [location(0, 'src/a.ts')]},
                    {'ruleId': 'STYLE-1', 'ruleIndex': 1, 'locations': [location(1, 'src/b.ts')]}]}]}


class SarifGuardTest(unittest.TestCase):
    def test_valid_mixed_categories(self):
        validate(report())

    def test_valid_zero_findings(self):
        r = report()
        r['runs'][0]['tool']['driver']['rules'] = []
        r['runs'][0]['results'] = []
        r['runs'][0]['artifacts'] = []
        validate(r)

    def test_misindexed_nonsecurity_rule(self):
        r = report()
        r['runs'][0]['results'][1]['ruleIndex'] = 0
        with self.assertRaises(ValueError):
            validate(r)

    def test_invalid_index(self):
        for value in (-1, 2, True, 0.0, None):
            with self.subTest(value=value):
                r = report()
                r['runs'][0]['results'][0]['ruleIndex'] = value
                with self.assertRaises(ValueError):
                    validate(r)

    def test_missing_or_unknown_rule(self):
        for value in (None, '', 'UNKNOWN'):
            with self.subTest(value=value):
                r = report()
                r['runs'][0]['results'][0]['ruleId'] = value
                with self.assertRaises(ValueError):
                    validate(r)

    def test_duplicate_descriptor(self):
        r = report()
        r['runs'][0]['tool']['driver']['rules'][1]['id'] = 'SEC-1'
        with self.assertRaises(ValueError):
            validate(r)

    def test_incomplete_run(self):
        r = report()
        r['runs'][0]['invocations'][0]['executionSuccessful'] = False
        with self.assertRaises(ValueError):
            validate(r)

    def test_empty_runs(self):
        with self.assertRaises(ValueError):
            validate({'version': '2.1.0', 'runs': []})

    def test_run_local_indices(self):
        r = report()
        second = copy.deepcopy(r['runs'][0])
        second['tool']['driver']['rules'][0]['id'] = 'OTHER'
        second['results'][0]['ruleId'] = 'OTHER'
        r['runs'].append(second)
        validate(r)


    def test_mismatched_artifact_uri(self):
        r = report()
        r['runs'][0]['results'][0]['locations'] = [location(0, 'src/b.ts')]
        with self.assertRaises(ValueError):
            validate(r)

    def test_invalid_artifact_index(self):
        for value in (-1, 2, True, 0.0, None):
            with self.subTest(value=value):
                r = report()
                r['runs'][0]['results'][0]['locations'] = [location(value, 'src/a.ts')]
                with self.assertRaises(ValueError):
                    validate(r)

    def test_missing_artifact_table_or_locations(self):
        for key in ('artifacts', 'locations'):
            with self.subTest(key=key):
                r = report()
                target = r['runs'][0] if key == 'artifacts' else r['runs'][0]['results'][0]
                del target[key]
                with self.assertRaises(ValueError):
                    validate(r)

    def test_empty_locations(self):
        r = report()
        r['runs'][0]['results'][0]['locations'] = []
        with self.assertRaises(ValueError):
            validate(r)

    def test_duplicate_artifact_uri(self):
        r = report()
        r['runs'][0]['artifacts'].append({'location': {'uri': 'src/a.ts'}})
        with self.assertRaises(ValueError):
            validate(r)

    def test_artifact_base_override_not_in_pinned_profile(self):
        r = report()
        r['runs'][0]['results'][0]['locations'][0]['physicalLocation']['artifactLocation']['uriBaseId'] = 'OTHER'
        with self.assertRaises(ValueError):
            validate(r)

    def test_alternate_rule_reference_not_in_pinned_profile(self):
        r = report()
        r['runs'][0]['results'][0]['rule'] = {'id': 'STYLE-1', 'index': 1}
        with self.assertRaises(ValueError):
            validate(r)

    def test_run_local_artifact_indices(self):
        r = report()
        second = copy.deepcopy(r['runs'][0])
        second['artifacts'][0]['location']['uri'] = 'other/a.ts'
        second['results'][0]['locations'] = [location(0, 'other/a.ts')]
        r['runs'].append(second)
        validate(r)
