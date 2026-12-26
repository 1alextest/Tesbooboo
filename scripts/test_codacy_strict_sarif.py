import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

GUARD = Path(__file__).with_name('codacy_sarif_guard.py')
VALID = '{"version":"2.1.0","runs":[{"tool":{"driver":{"rules":[]}},"results":[],"artifacts":[],"invocations":[{"executionSuccessful":true}]}]}'

class StrictSarifInputTest(unittest.TestCase):
    def run_guard(self, report):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'report.sarif'
            path.write_text(report, encoding='utf-8')
            return subprocess.run([sys.executable, str(GUARD), str(path)], capture_output=True, text=True)

    def test_valid_unique_keys(self):
        self.assertEqual(self.run_guard(VALID).returncode, 0)

    def test_duplicate_runs_cannot_hide_findings(self):
        result = self.run_guard(VALID.replace('"runs":', '"runs": [{"results":[{"ruleId":"untrusted"}]}], "runs":', 1))
        self.assertEqual(result.returncode, 1)
        self.assertNotIn('untrusted', result.stderr)

    def test_duplicate_invocation_status_cannot_hide_failure(self):
        self.assertEqual(self.run_guard(VALID.replace('"executionSuccessful":true', '"executionSuccessful":false,"executionSuccessful":true')).returncode, 1)

    def test_nonstandard_json_constants_rejected(self):
        for value in ('NaN', 'Infinity', '-Infinity'):
            with self.subTest(value=value):
                self.assertEqual(self.run_guard(VALID.replace('"version":', '"properties":{"x":'+value+'},"version":', 1)).returncode, 1)

    def test_run_count_publication_boundary(self):
        for count, expected in ((20, 0), (21, 1)):
            with self.subTest(count=count):
                r = json.loads(VALID)
                r['runs'] *= count
                self.assertEqual(self.run_guard(json.dumps(r)).returncode, expected)

    def test_rule_count_publication_boundary(self):
        for count, expected in ((25000, 0), (25001, 1)):
            with self.subTest(count=count):
                r = json.loads(VALID)
                r['runs'][0]['tool']['driver']['rules'] = [{'id': f'RULE-{i}'} for i in range(count)]
                self.assertEqual(self.run_guard(json.dumps(r)).returncode, expected)

    def test_result_count_retention_boundary(self):
        for count, expected in ((5000, 0), (5001, 1), (25001, 1), (37114, 1)):
            with self.subTest(count=count):
                r = json.loads(VALID)
                run = r['runs'][0]
                run['tool']['driver']['rules'] = [{'id': 'RULE-1'}]
                run['artifacts'] = [{'location': {'uri': 'src/a.ts'}}]
                run['results'] = [{'ruleId': 'RULE-1', 'ruleIndex': 0,
                                   'locations': [{'physicalLocation': {'artifactLocation': {
                                       'index': 0, 'uri': 'src/a.ts'}}}]}] * count
                self.assertEqual(self.run_guard(json.dumps(r)).returncode, expected)

    def test_rule_tag_retention_boundary(self):
        for component in ('driver', 'extension'):
            for count, expected in ((10, 0), (11, 1)):
                with self.subTest(component=component, count=count):
                    r = json.loads(VALID)
                    tool = r['runs'][0]['tool']
                    rules = [{'id': 'RULE-1', 'properties': {'tags': [str(i) for i in range(count)]}}]
                    if component == 'driver':
                        tool['driver']['rules'] = rules
                    else:
                        tool['extensions'] = [{'name': 'extension', 'rules': rules}]
                    self.assertEqual(self.run_guard(json.dumps(r)).returncode, expected)

    def test_tool_extension_publication_boundary(self):
        for count, expected in ((100, 0), (101, 1)):
            with self.subTest(count=count):
                r = json.loads(VALID)
                r['runs'][0]['tool']['extensions'] = [{'name': str(i)} for i in range(count)]
                self.assertEqual(self.run_guard(json.dumps(r)).returncode, expected)

    def test_combined_rule_count_publication_boundary(self):
        for count, expected in ((25000, 0), (25001, 1)):
            with self.subTest(count=count):
                r = json.loads(VALID)
                tool = r['runs'][0]['tool']
                tool['driver']['rules'] = [{'id': 'DRIVER-1'}]
                tool['extensions'] = [{'name': 'extension', 'rules': [{'id': f'RULE-{i}'} for i in range(count - 1)]}]
                self.assertEqual(self.run_guard(json.dumps(r)).returncode, expected)

    def test_thread_flow_retention_boundary_across_code_flows(self):
        for count, expected in ((1000, 0), (1001, 1)):
            with self.subTest(count=count):
                r = json.loads(VALID)
                run = r['runs'][0]
                run['tool']['driver']['rules'] = [{'id': 'RULE-1'}]
                run['artifacts'] = [{'location': {'uri': 'src/a.ts'}}]
                location = {'physicalLocation': {'artifactLocation': {'index': 0, 'uri': 'src/a.ts'}}}
                item = {'location': location}
                run['results'] = [{'ruleId': 'RULE-1', 'ruleIndex': 0, 'locations': [location],
                                   'codeFlows': [{'threadFlows': [{'locations': [item] * 500}]},
                                                 {'threadFlows': [{'locations': [item] * (count - 500)}]}]}]
                self.assertEqual(self.run_guard(json.dumps(r)).returncode, expected)

    def test_malformed_optional_publication_collections(self):
        for key in ('tags', 'extensions', 'codeFlows'):
            with self.subTest(key=key):
                r = json.loads(VALID)
                run = r['runs'][0]
                run['tool']['driver']['rules'] = [{'id': 'RULE-1'}]
                run['artifacts'] = [{'location': {'uri': 'src/a.ts'}}]
                run['results'] = [{'ruleId': 'RULE-1', 'ruleIndex': 0,
                                   'locations': [{'physicalLocation': {'artifactLocation': {
                                       'index': 0, 'uri': 'src/a.ts'}}}]}]
                if key == 'tags':
                    run['tool']['driver']['rules'][0]['properties'] = {'tags': 'invalid'}
                elif key == 'extensions':
                    run['tool']['extensions'] = 'invalid'
                else:
                    run['results'][0]['codeFlows'] = 'invalid'
                self.assertEqual(self.run_guard(json.dumps(r)).returncode, 1)
