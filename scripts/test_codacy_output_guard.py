import io
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from codacy_output_guard import guard, stop_scanner, record_formatter_failure


DECODE = 'Exception in thread "main" java.nio.charset.MalformedInputException: Input length = 2\n'
READ_FRAME = '\tat java.nio.file.Files.readAllLines(Files.java:3205)\n'
SARIF_FRAME = '\tat com.codacy.analysis.cli.formatter.Sarif.$anonfun$createResults$3(Sarif.scala:149)\n'
PARSE_ERROR = '11/24 22:14:20 \033[1;31mERROR\033[0m \033[36mCodacyPlugins:11\033[0m - Failed to parse output: JsResultException\n'

ANALYZER_ERROR = '11/25 03:33:35 \033[1;31mERROR\033[0;39m \033[36mc.c.a.c.a.CodacyPluginsAnalyser:31\033[0;39m - Failed analysis for trivy \n'
FILE_ERROR = '11/25 03:28:22 \033[1;31mERROR\033[0;39m \033[36mc.c.a.core.files.FileCollector:102\033[0;39m - Could not read file /checkout/.claude/skills/langfuse, make sure it is readable by everybody. \n'


class CodacyOutputTest(unittest.TestCase):
    def check(self, lines, *, status, stops=0):
        output, diagnostics, stop = io.StringIO(), io.StringIO(), Mock()
        self.assertEqual(guard(lines, output, diagnostics, stop), status)
        self.assertEqual(stop.call_count, stops)
        self.assertEqual(output.getvalue(), ''.join(lines))
        return diagnostics.getvalue()

    def test_real_findings_and_quoted_messages_pass_through(self):
        self.check(['Found 9 PowerShell results\n', 'issue: Failed to parse output: example\n',
                    'file text: ' + DECODE, SARIF_FRAME], status=0)

    def test_hung_formatter_stops_once_on_its_own_stack(self):
        self.check([DECODE, READ_FRAME, SARIF_FRAME, SARIF_FRAME], status=1, stops=1)

    def test_unrelated_exception_and_later_frame_do_not_stop_scanner(self):
        self.check([DECODE, READ_FRAME, 'Starting the next analyzer\n', SARIF_FRAME], status=0)

    def test_rejected_records_fail_at_eof_even_on_normal_scanner_exit(self):
        evidence = self.check([PARSE_ERROR, 'Found 9 PowerShell results\n', PARSE_ERROR], status=1)
        self.assertIn('rejected 2 analyzer output record(s)', evidence)

    def test_analyzer_failure_alone_fails_even_on_normal_scanner_exit(self):
        evidence = self.check([ANALYZER_ERROR, 'Found 9 PowerShell results\n'], status=1)
        self.assertIn('1 analyzer failure(s)', evidence)

    def test_unreadable_source_alone_fails_even_on_normal_scanner_exit(self):
        evidence = self.check([FILE_ERROR], status=1)
        self.assertIn('1 unreadable file(s)', evidence)

    def test_multiple_failure_categories_are_reported_separately(self):
        evidence = self.check([ANALYZER_ERROR, FILE_ERROR, PARSE_ERROR, ANALYZER_ERROR], status=1)
        self.assertIn('2 analyzer failure(s)', evidence)
        self.assertIn('1 unreadable file(s)', evidence)
        self.assertIn('rejected 1 analyzer output record(s)', evidence)

    def test_quoted_analyzer_and_file_errors_are_not_runtime_errors(self):
        self.check(['issue text: ' + ANALYZER_ERROR, 'fixture text: ' + FILE_ERROR], status=0)

    def test_docker_stop_uses_only_the_full_id_from_the_cidfile(self):
        with TemporaryDirectory() as temp, patch('codacy_output_guard.subprocess.run') as docker:
            cidfile = Path(temp) / 'cli.cid'
            container_id = 'ba' * 32
            cidfile.write_text(container_id)
            stop_scanner(cidfile)
            docker.assert_called_once_with(['docker', 'kill', container_id], check=True, timeout=15)

    def test_only_exact_formatter_failure_records_diagnostic_marker(self):
        with TemporaryDirectory() as temp, patch('codacy_output_guard.stop_scanner') as stop:
            cidfile = Path(temp) / 'cli.cid'
            marker = Path(temp) / 'sarif-failure'
            callback = lambda: record_formatter_failure(cidfile, marker)
            output, diagnostics = io.StringIO(), io.StringIO()
            self.assertEqual(guard([ANALYZER_ERROR, PARSE_ERROR, FILE_ERROR], output, diagnostics, callback), 1)
            self.assertFalse(marker.exists())
            stop.assert_not_called()
            self.assertEqual(guard([DECODE, READ_FRAME, SARIF_FRAME, SARIF_FRAME], output, diagnostics, callback), 1)
            self.assertTrue(marker.is_file())
            stop.assert_called_once_with(cidfile)

    def test_marker_error_does_not_prevent_exact_scanner_stop(self):
        with TemporaryDirectory() as temp, patch('codacy_output_guard.stop_scanner') as stop:
            cidfile = Path(temp) / 'cli.cid'
            marker = Path(temp) / 'missing-parent' / 'sarif-failure'
            with patch('sys.stderr', new_callable=io.StringIO):
                record_formatter_failure(cidfile, marker)
            self.assertFalse(marker.exists())
            stop.assert_called_once_with(cidfile)

    def test_invalid_id_is_never_passed_to_docker(self):
        with TemporaryDirectory() as temp, patch('codacy_output_guard.subprocess.run') as docker:
            cidfile = Path(temp) / 'cli.cid'
            cidfile.write_text('another-container')
            with patch('sys.stderr', new_callable=io.StringIO) as diagnostic:
                stop_scanner(cidfile)
            docker.assert_not_called()
            self.assertIn('invalid container ID', diagnostic.getvalue())

    def test_configuration_skips_independently_fail_closed(self):
        eslint = 'engine: skipping "scripts/check-runtime-migrator.mjs": No ESLint configuration found in /src/scripts.\n'
        trivy = 'stderr: time="2026-12-08T07:29:20Z" level=error msg="Failed to run the tool: codacy-trivy/tool: Failed to configure Codacy Trivy: no patterns configured"\n'
        for lines, status, expected in (
            ([eslint], 1, ('1 ESLint configuration skip(s)',)),
            (['stderr: ' + eslint], 1, ('1 ESLint configuration skip(s)',)),
            ([trivy], 1, ('1 Trivy configuration failure(s)',)),
            ([eslint, trivy], 1, ('1 ESLint configuration skip(s)', '1 Trivy configuration failure(s)')),
            (['\x1b[31m' + eslint.rstrip() + '\x1b[0m\n'], 1, ('1 ESLint configuration skip(s)',)),
            (['issue: ' + eslint, 'fixture: ' + trivy], 0, ()),
            (['Found 9 PowerShell results\n'], 0, ()),
        ):
            with self.subTest(lines=lines):
                evidence = self.check(lines, status=status)
                for fragment in expected:
                    self.assertIn(fragment, evidence)

    def test_required_trivy_adapter_invocations_and_completions_are_paired(self):
        from codacy_output_guard import TRIVY_ADAPTER
        from codacy_trivy_diagnostic import IMAGE

        # Positive envelope is synthetic; the pinned CI adapter reported this
        # version but its repository analysis failed for lack of patterns.
        self.assertEqual(TRIVY_ADAPTER, IMAGE)
        invoked = ('12/20 00:35:04 INFO  CodacyPlugins:26 - Running docker image '
                   'codacy/codacy-trivy:2.0.51. took 727ms\n')
        completed = ('12/20 00:35:05 INFO  c.c.a.c.a.CodacyPluginsAnalyser:29 - '
                     'Completed analysis for trivy with 42 results\n')
        no_patterns = ('stderr: time="2026-12-20T00:35:04Z" level=error msg="Failed to run the tool: '
                       'codacy-trivy/tool: Failed to configure Codacy Trivy: no patterns configured"\n')
        for name, lines, status in (
            ('complete', [invoked, completed], 0),
            ('colourised', ['\x1b[34m' + invoked.rstrip() + '\x1b[0m\n', completed], 0),
            ('zero findings', [invoked, completed.replace('42 results', '0 results')], 0),
            ('sequential pairs', [invoked, completed] * 2, 0),
            ('parallel pairs', [invoked, invoked, completed, completed], 0),
            ('omitted adapter', [], 1),
            ('invoked only', [invoked], 1),
            ('completion only', [completed], 1),
            ('reversed', [completed, invoked], 1),
            ('unfinished second', [invoked, completed, invoked], 1),
            ('extra completion', [invoked, completed, completed], 1),
            ('unreviewed adapter', [invoked.replace('2.0.51', '2.0.52'), completed], 1),
            ('unreviewed adapter after valid pair',
             [invoked, completed, invoked.replace('2.0.51', '2.0.52'), completed], 1),
            ('quoted completion', [invoked, 'issue: ' + completed], 1),
            ('quoted invocation', ['issue: ' + invoked, completed], 1),
            ('configuration failed then complete', [invoked, no_patterns, completed], 1),
            ('analysis failed then complete', [invoked, ANALYZER_ERROR, completed], 1),
        ):
            with self.subTest(name=name):
                output, diagnostics, stop = io.StringIO(), io.StringIO(), Mock()
                self.assertEqual(guard(lines, output, diagnostics, stop, require_trivy=True), status)
                self.assertEqual(output.getvalue(), ''.join(lines))
                stop.assert_not_called()

        # Exercise the actual script entry point so omitting the required CLI
        # flag cannot silently reintroduce acceptance even if guard() passes.
        import subprocess
        import sys
        other = [
            '12/20 00:35:04 INFO  CodacyPlugins:26 - Running docker image '
            'codacy/codacy-tsqllint:1.3.13. took 3057ms\n',
            '12/20 00:35:05 INFO  c.c.a.c.a.CodacyPluginsAnalyser:29 - '
            'Completed analysis for tsqllint with 42 results\n',
            '12/20 00:35:05 INFO  CodacyPlugins:26 - Running docker image '
            'codacy/codacy-sqlfluff:0.0.19. took 8020ms\n',
            '12/20 00:35:06 INFO  c.c.a.c.a.CodacyPluginsAnalyser:29 - '
            'Completed analysis for sqlfluff with 0 results\n',
        ]
        for lines, expected in ((other, 1), (other + [invoked, completed], 0),
                                (other + [invoked, no_patterns, completed], 1)):
            with self.subTest(cli=True, expected=expected):
                result = subprocess.run(
                    [sys.executable, '-B', str(Path(__file__).with_name('codacy_output_guard.py')),
                     '/unused/codacy-test.cid'], input=''.join(lines), text=True,
                    capture_output=True, check=False, timeout=10)
                self.assertEqual(result.returncode, expected)
                self.assertEqual(result.stdout, ''.join(lines))


class LegacyESLintCoverageTest(unittest.TestCase):
    def test_partial_lint_cannot_publish_a_successful_report(self):
        for event in (
            'engine: plugin "security" is not available, linting without it',
            'engine: skipping "src/example.ts" after a rule crashed: error',
            'engine: failed to stat "src/other file.js": ENOENT',
        ):
            for prefix in ('', 'stderr: '):
                with self.subTest(event=event, prefix=prefix):
                    output, diagnostics, stop = io.StringIO(), io.StringIO(), Mock()
                    line = prefix + event + '\n'
                    self.assertEqual(guard([line], output, diagnostics, stop), 1)
                    self.assertIn('1 ESLint coverage failure(s)', diagnostics.getvalue())
                    self.assertEqual(output.getvalue(), line)
                    stop.assert_not_called()

    def test_quoted_or_unrelated_output_is_not_a_runtime_error(self):
        lines = ['issue text: engine: failed to stat "mock.ts": test\n',
                 'engine: plugin "security" loaded\n']
        self.assertEqual(guard(lines, io.StringIO(), io.StringIO(), Mock()), 0)

    def test_legacy_js_and_ts_configuration_has_active_rules(self):
        import json
        config = json.loads((Path(__file__).resolve().parents[1] / '.eslintrc.json').read_text())
        self.assertTrue(config['root'])
        self.assertIn('eslint:recommended', config['extends'])
        self.assertIn('security', config['plugins'])
        self.assertEqual(config['rules']['security/detect-eval-with-expression'], 'error')
        self.assertNotIn('ignorePatterns', config)
        typescript = config['overrides'][0]
        self.assertEqual(typescript['parser'], '@typescript-eslint/parser')
        self.assertEqual(set(typescript['files']), {'**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'})
        self.assertIn('plugin:@typescript-eslint/recommended', typescript['extends'])


class TsqlLintCoverageTest(unittest.TestCase):
    # codacy/codacy-tsqllint 1.3.13 docs/patterns.json. In default mode the
    # constructor registers every listed ID at error, including optional rules.
    rules = """
        case-sensitive-variables conditional-begin-end count-star cross-database-transaction
        data-compression data-type-length delete-where disallow-cursors duplicate-empty-line
        duplicate-go full-text information-schema keyword-capitalization linked-server
        multi-table-alias named-constraint non-sargable object-property print-statement
        schema-qualify select-star semicolon-termination set-ansi set-nocount set-quoted-identifier
        set-transaction-isolation-level set-variable unicode-string update-where upper-lower
    """.split()
    image = ('12/15 15:12:31 INFO  CodacyPlugins:26 - Running docker image '
             'codacy/codacy-tsqllint:1.3.13. took 3057ms \n')
    complete = ('12/15 15:12:31 INFO  c.c.a.c.a.CodacyPluginsAnalyser:29 - '
                'Completed analysis for tsqllint with 42 results \n')

    def test_actual_local_config_enables_every_distinct_catalog_rule(self):
        import json

        def unique(pairs):
            self.assertEqual(len(pairs), len(dict(pairs)), 'Duplicate TSQLLint key')
            return dict(pairs)

        config = Path(__file__).resolve().parents[1] / '.tsqllintrc'
        self.assertTrue(config.is_file() and not config.is_symlink())
        self.assertEqual(len(set(self.rules)), 30)
        self.assertEqual(json.loads(config.read_text(), object_pairs_hook=unique),
                         {'rules': dict.fromkeys(self.rules, 'error')})

    def test_full_scan_requires_reviewed_adapter_and_completion(self):
        for lines, expected in [
            ([self.image, self.complete], 0),
            ([self.image, self.complete.replace('42 results', '0 results')], 0),
            ([], 1), ([self.image], 1), ([self.complete], 1),
            ([self.image.replace('1.3.13', '1.3.14'), self.complete], 1),
            ([self.image, 'issue text: ' + self.complete], 1),
            ([self.image, self.complete, ANALYZER_ERROR], 1),
        ]:
            with self.subTest(lines=lines):
                out, diagnostics, stop = io.StringIO(), io.StringIO(), Mock()
                self.assertEqual(guard(lines, out, diagnostics, stop, require_tsqllint=True), expected)
                self.assertEqual(out.getvalue(), ''.join(lines))
                stop.assert_not_called()

    def test_reviewed_adapter_invocations_and_completions_are_paired(self):
        for name, lines, expected in [
            ('valid', [self.image, self.complete], 0),
            ('zero findings', [self.image, self.complete.replace('42 results', '0 results')], 0),
            ('two valid', [self.image, self.complete] * 2, 0),
            ('reversed', [self.complete, self.image], 1),
            ('unfinished second', [self.image, self.complete, self.image], 1),
            ('duplicate image', [self.image, self.image, self.complete], 1),
            ('duplicate completion', [self.image, self.complete, self.complete], 1),
            ('unreviewed image after valid pair',
             [self.image, self.complete, self.image.replace('1.3.13', '1.3.14')], 1),
            ('unreviewed image before valid pair',
             [self.image.replace('1.3.13', '1.3.14'), self.image, self.complete], 1),
        ]:
            with self.subTest(name=name):
                out, diagnostics, stop = io.StringIO(), io.StringIO(), Mock()
                self.assertEqual(guard(lines, out, diagnostics, stop, require_tsqllint=True), expected)
                self.assertEqual(out.getvalue(), ''.join(lines))
                stop.assert_not_called()


class SqlFluffCoverageTest(unittest.TestCase):
    image = ('12/15 17:38:58 INFO  CodacyPlugins:26 - Running docker image '
             'codacy/codacy-sqlfluff:0.0.19. took 8020ms \n')
    complete = ('12/15 17:38:58 INFO  c.c.a.c.a.CodacyPluginsAnalyser:29 - '
                'Completed analysis for sqlfluff with 0 results \n')

    def test_postgres_dialect_all_rules_and_no_size_skips(self):
        import configparser
        config = Path(__file__).resolve().parents[1] / '.sqlfluff'
        self.assertTrue(config.is_file() and not config.is_symlink())
        parsed = configparser.ConfigParser(interpolation=None)
        parsed.read_string(config.read_text(encoding='utf-8'))
        self.assertEqual(parsed.sections(), ['sqlfluff'])
        self.assertEqual(dict(parsed['sqlfluff']), {
            'dialect': 'postgres', 'rules': 'all', 'large_file_skip_byte_limit': '0',
            'large_file_skip_char_limit': '0', 'large_file_skip_fail': 'True',
        })

    def check_scan(self, lines, expected):
        out, diagnostics, stop = io.StringIO(), io.StringIO(), Mock()
        self.assertEqual(guard(lines, out, diagnostics, stop, require_sqlfluff=True), expected)
        self.assertEqual(out.getvalue(), ''.join(lines))
        stop.assert_not_called()

    def test_reviewed_adapter_must_finish_in_order(self):
        for lines, status in [
            ([self.image, self.complete], 0),
            ([self.image, self.complete.replace('0 results', '1 result')], 0),
            ([], 1), ([self.image], 1), ([self.complete], 1),
            ([self.complete, self.image], 1),
            ([self.image.replace('0.0.19', '0.0.20'), self.complete], 1),
            ([self.image, 'fixture: ' + self.complete], 1),
            ([self.image, self.complete] * 2, 0),
            ([self.image, self.complete, self.image], 1),
            ([self.image, self.image, self.complete], 1),
            ([self.image, self.complete, PARSE_ERROR], 1),
        ]:
            with self.subTest(lines=lines):
                self.check_scan(lines, status)

    def test_reviewed_adapter_inventory_cannot_hide_unreviewed_execution(self):
        other = self.image.replace('0.0.19', '0.0.20')
        for name, lines, expected in [
            ('valid', [self.image, self.complete], 0),
            ('valid repeated', [self.image, self.complete] * 2, 0),
            ('unreviewed only', [other, self.complete], 1),
            ('unreviewed before valid pair', [other, self.image, self.complete], 1),
            ('unreviewed after valid pair', [self.image, self.complete, other], 1),
            ('unreviewed between image and completion', [self.image, other, self.complete], 1),
            ('two reviewed images', [self.image, self.image, self.complete], 1),
            ('duplicate completion', [self.image, self.complete, self.complete], 1),
            ('unfinished second', [self.image, self.complete, self.image], 1),
            ('quoted finding', [self.image, self.complete, 'issue text: ' + other], 0),
        ]:
            with self.subTest(name=name):
                self.check_scan(lines, expected)

    def test_tool_failure_cannot_be_hidden_by_empty_completion(self):
        for error in [
            'stderr: User Error: No dialect was specified. You must configure a dialect or specify one',
            'Error decoding JSON from sqlfluff output: invalid',
            'stderr: [FATAL] SQLFluff reached the 900s timeout limit.',
        ]:
            with self.subTest(error=error):
                self.check_scan([self.image, error + '\n', self.complete], 1)
        self.check_scan([self.image, 'issue text: Error decoding JSON from sqlfluff output: example\n',
                         self.complete], 0)
