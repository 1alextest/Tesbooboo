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
