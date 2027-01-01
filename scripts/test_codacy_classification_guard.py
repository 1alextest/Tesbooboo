"""Regression controls for actual legacy CLI language-classification diagnostics."""
import io
import json
from pathlib import Path
import unittest
from unittest.mock import Mock

from codacy_output_guard import guard


PREFIX = '11/27 23:10:18 \033[34mINFO \033[0;39m \033[36mc.c.a.c.utils.LanguagesHelper:16\033[0;39m - No language found for '


class CodacyClassificationGuardTest(unittest.TestCase):
    def check(self, lines, status):
        output, diagnostics, stop = io.StringIO(), io.StringIO(), Mock()
        self.assertEqual(guard(lines, output, diagnostics, stop), status)
        self.assertEqual(output.getvalue(), ''.join(lines))
        stop.assert_not_called()
        return diagnostics.getvalue()

    def test_missing_extensions_have_additive_local_configuration(self):
        # The document uses the JSON subset of YAML after the document marker,
        # allowing this contract to run with only the Python standard library.
        # This verifies requested scope, not execution by any analyzer.
        config = Path(__file__).resolve().parents[1] / '.codacy.yml'
        self.assertTrue(config.is_file(), 'Missing Codacy language extension configuration')
        marker, body = config.read_text(encoding='utf-8').split('\n', 1)
        self.assertEqual(marker, '---')
        self.assertEqual(json.loads(body), {
            'languages': {
                'javascript': {'extensions': ['.cjs']},
                'typescript': {'extensions': ['.cts', '.mts']},
            },
        })

    def test_actual_commonjs_source_diagnostic(self):
        evidence = self.check([PREFIX + 'Tesbo-Backend-Nest/scripts/ci/check-db-integrity.cjs \n'], 1)
        self.assertIn('1 unclassified JS/TS source record(s)', evidence)

    def test_actual_cts_declaration_diagnostic(self):
        self.check([PREFIX + 'sdk/playwright-reporter/test-support/reporter.d.cts \n'], 1)

    def test_actual_mts_source_diagnostic(self):
        self.check([PREFIX + 'sdk/playwright-reporter/test-support/consumer/consumer.mts \n'], 1)

    def test_supported_extension_variants(self):
        for suffix in ('js', 'jsx', 'mjs', 'ts', 'tsx', 'CJS'):
            with self.subTest(suffix=suffix):
                self.check([PREFIX + 'path with spaces/source.' + suffix + '\n'], 1)

    def test_multiple_events_count_without_repeating_paths(self):
        line = PREFIX + 'private-path.cjs \n'
        evidence = self.check([line, line], 1)
        self.assertIn('2 unclassified JS/TS source record(s)', evidence)
        self.assertNotIn('private-path', evidence)

    def test_unrelated_extensions_are_not_classified_as_js_ts(self):
        for path in ('README.md', 'logo.png', 'source.cjs.txt'):
            with self.subTest(path=path):
                self.check([PREFIX + path + '\n'], 0)

    def test_quoted_diagnostic_is_not_a_runtime_event(self):
        self.check(['issue text: ' + PREFIX + 'source.cjs\n'], 0)

    def test_normal_analyzer_output(self):
        self.check(['Found 9 PowerShell results\n'], 0)
