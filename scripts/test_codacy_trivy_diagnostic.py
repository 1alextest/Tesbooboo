from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import runpy
import subprocess
import unittest
from unittest.mock import patch

from codacy_trivy_diagnostic import classify, configuration, PATTERNS


class TrivyDiagnosticTest(unittest.TestCase):
    def test_fixture_transport_envelope(self):
        self.assertEqual(configuration(PATTERNS), {'files': ['go.mod', 'go.sum'], 'tools': [{
            'name': 'trivy', 'patterns': [{'patternId': p, 'enabled': True} for p in (
                'secret', 'vulnerability_critical', 'vulnerability_high',
                'vulnerability_medium', 'vulnerability_minor', 'malicious_packages')]}]})
        self.assertEqual(configuration(())['tools'][0]['patterns'], [])
        bom = {'bomFormat': 'CycloneDX', 'specVersion': '1.6', 'components': [
            {'purl': 'pkg:golang/golang.org/x/net@v0.25.0'}]}
        sbom = {'bomFormat': 'CycloneDXJSON', 'specVersion': '1.6', 'sbom': json.dumps(bom)}
        issue = {'filename': 'go.mod', 'patternId': 'vulnerability_high', 'line': 5, 'message': 'fixture'}
        for label, rows, status, accepted in (
            ('complete', [issue, sbom], 0, True),
            ('no findings', [sbom], 0, False),
            ('no SBOM', [issue], 0, False),
            ('duplicate SBOM', [issue, sbom, sbom], 0, False),
            ('wrong dependency', [issue, dict(sbom, sbom=json.dumps(dict(bom, components=[])))], 0, False),
            ('file error', [issue, sbom, {'filename': 'go.mod', 'message': 'error'}], 0, False),
            ('foreign path', [dict(issue, filename='other'), sbom], 0, False),
            ('foreign pattern', [dict(issue, patternId='other'), sbom], 0, False),
            ('zero line', [dict(issue, line=0), sbom], 0, False),
            ('adapter failure', [issue, sbom], 1, False),
            ('invalid SBOM', [issue, dict(sbom, sbom='{}')], 0, False),
            ('not a vulnerability', [dict(issue, patternId='secret'), sbom], 0, False),
        ):
            with self.subTest(label=label):
                output = '\n'.join(map(json.dumps, rows)).encode()
                if accepted:
                    self.assertEqual(classify(output, status), (1, 1))
                else:
                    with self.assertRaises(ValueError):
                        classify(output, status)
        with self.assertRaises(ValueError):
            classify(b'{"filename":"go.mod","filename":"other"}', 0)


    def test_cli_refuses_with_safe_distinct_reason_codes(self):
        def response(status, stdout=b'', stderr=b''):
            return subprocess.CompletedProcess([], status, stdout, stderr)

        image = response(0, b'sha256:' + b'a' * 64)
        negative = response(1, stderr=b'no patterns configured')
        bom = {'bomFormat': 'CycloneDX', 'specVersion': '1.6', 'components': [
            {'purl': 'pkg:golang/golang.org/x/net@v0.25.0'}]}
        sbom = {'bomFormat': 'CycloneDXJSON', 'specVersion': '1.6', 'sbom': json.dumps(bom)}
        issue = {'filename': 'go.mod', 'patternId': 'vulnerability_high', 'line': 5, 'message': 'fixture'}
        valid = '\n'.join(map(json.dumps, [issue, sbom])).encode()
        for code, responses in (
            ('IMAGE_UNAVAILABLE', [response(1)]),
            ('NEGATIVE_STATUS', [image, response(0, stderr=b'no patterns configured')]),
            ('NEGATIVE_MESSAGE', [image, response(1, stderr=b'UNTRUSTED_PAYLOAD')]),
            ('POSITIVE_STATUS', [image, negative, response(1, stderr=b'UNTRUSTED_PAYLOAD')]),
            ('RESULT_JSON', [image, negative, response(0, b'UNTRUSTED_PAYLOAD')]),
            ('SBOM_COUNT', [image, negative, response(0, json.dumps(issue).encode())]),
            ('VULNERABILITY_CONTROL', [image, negative, response(0, json.dumps(sbom).encode())]),
            ('SERIALIZATION_LOSS', [image, negative, response(0, valid, b'Failed to convert Result to JSON: UNTRUSTED_PAYLOAD')]),
        ):
            with self.subTest(code=code):
                stdout, stderr = io.StringIO(), io.StringIO()
                with patch('subprocess.run', side_effect=responses), redirect_stdout(stdout), redirect_stderr(stderr):
                    with self.assertRaises(SystemExit) as raised:
                        runpy.run_path(str(Path(__file__).with_name('codacy_trivy_diagnostic.py')), run_name='__main__')
                self.assertEqual(raised.exception.code, 1)
                self.assertEqual(stderr.getvalue(), f'Trivy fixture diagnostic refused: {code}\n')
                self.assertNotIn('UNTRUSTED_PAYLOAD', stdout.getvalue() + stderr.getvalue())

if __name__ == '__main__':
    unittest.main()
