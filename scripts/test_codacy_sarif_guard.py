import copy
import unittest

from codacy_sarif_guard import validate


def report():
    return {'version': '2.1.0', 'runs': [{
        'tool': {'driver': {'name': 'Test (reported by Codacy)',
                            'rules': [{'id': 'SEC-1'}, {'id': 'STYLE-1'}]}},
        'invocations': [{'executionSuccessful': True}],
        'results': [{'ruleId': 'SEC-1', 'ruleIndex': 0},
                    {'ruleId': 'STYLE-1', 'ruleIndex': 1}]}]}


class SarifGuardTest(unittest.TestCase):
    def test_valid_mixed_categories(self):
        validate(report())

    def test_valid_zero_findings(self):
        r = report()
        r['runs'][0]['tool']['driver']['rules'] = []
        r['runs'][0]['results'] = []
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
