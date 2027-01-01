import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import subprocess

from codacy_input_diagnostics import (assert_clean_checkout, checkout_fingerprint, classify,
                                      correlate_issues, diagnose, index_entries, verify_fingerprint,
                                      verify_tracked_aliases)


class CodacyInputDiagnosticsTest(unittest.TestCase):
    def git(self, root, *args):
        return subprocess.check_output(["git", "-C", str(root), *args], stderr=subprocess.DEVNULL).decode().strip()

    def clean_repo(self, root):
        self.git(root, "init", "-q")
        (root / "source.txt").write_text("original", encoding="utf-8")
        (root / ".gitignore").write_text("ignored.txt\n", encoding="utf-8")
        self.git(root, "add", ".")
        self.git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
        return self.git(root, "rev-parse", "HEAD")

    def test_clean_checkout_requires_exact_commit(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            head = self.clean_repo(root)
            self.assertEqual(assert_clean_checkout(root, head), head)
            with self.assertRaisesRegex(ValueError, "event commit"):
                assert_clean_checkout(root, "0" * 40)

    def test_checkout_rejects_worktree_index_and_untracked_or_ignored_files(self):
        for kind in ("modified", "staged", "untracked", "ignored"):
            with self.subTest(kind=kind), TemporaryDirectory() as directory:
                root = Path(directory)
                head = self.clean_repo(root)
                if kind in ("modified", "staged"):
                    (root / "source.txt").write_text("changed", encoding="utf-8")
                    if kind == "staged":
                        self.git(root, "add", "source.txt")
                else:
                    name = "ignored.txt" if kind == "ignored" else "new.txt"
                    (root / name).write_text("extra", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "checkout contains"):
                    assert_clean_checkout(root, head)

    def test_checkout_rejects_flags_that_hide_tracked_changes(self):
        for flag in ("--assume-unchanged", "--skip-worktree"):
            with self.subTest(flag=flag), TemporaryDirectory() as directory:
                root = Path(directory)
                head = self.clean_repo(root)
                self.assertEqual(assert_clean_checkout(root, head), head)
                self.git(root, "update-index", flag, "source.txt")
                (root / "source.txt").write_text("changed", encoding="utf-8")
                self.assertEqual(self.git(root, "status", "--porcelain=v1",
                                          "--untracked-files=all", "--ignored=matching",
                                          "--ignore-submodules=none"), "")
                with self.assertRaisesRegex(ValueError, "concealing index flags"):
                    assert_clean_checkout(root, head)

    def test_fingerprint_detects_changes_hidden_by_git_stat_cache(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            self.git(root, "init", "-q")
            self.git(root, "config", "core.trustctime", "false")
            self.git(root, "config", "core.checkStat", "minimal")
            source = root / "source.txt"
            source.write_bytes(b"original")
            # Avoid Git's racy-index timestamp window deterministically.
            os.utime(source, (1000000000, 1000000000))
            self.git(root, "add", ".")
            self.git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                     "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
            head = self.git(root, "rev-parse", "HEAD")
            baseline = checkout_fingerprint(root)
            verify_fingerprint(root, baseline)
            saved = source.stat()
            source.write_bytes(b"modified")
            os.utime(source, ns=(saved.st_atime_ns, saved.st_mtime_ns))
            self.assertEqual(assert_clean_checkout(root, head), head)
            with self.assertRaisesRegex(ValueError, "identity changed"):
                verify_fingerprint(root, baseline)
            source.write_bytes(b"original")
            os.utime(source, ns=(saved.st_atime_ns, saved.st_mtime_ns))
            verify_fingerprint(root, baseline)
            source.chmod(0o755)
            with self.assertRaisesRegex(ValueError, "identity changed"):
                verify_fingerprint(root, baseline)

    def test_fingerprint_accepts_legitimate_crlf_checkout(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            self.git(root, "init", "-q")
            self.git(root, "config", "core.autocrlf", "true")
            source = root / "source.txt"
            source.write_bytes(b"line\n")
            self.git(root, "add", ".")
            self.git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                     "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
            source.unlink()
            self.git(root, "checkout", "--", "source.txt")
            self.assertEqual(source.read_bytes(), b"line\r\n")
            self.assertEqual(assert_clean_checkout(root, self.git(root, "rev-parse", "HEAD")),
                             self.git(root, "rev-parse", "HEAD"))
            verify_fingerprint(root, checkout_fingerprint(root))

    def test_strict_utf8_stream_handles_split_codepoint_and_rejects_truncated_tail(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "valid").write_bytes(b"a" * 65535 + "é".encode("utf-8"))
            (root / "invalid").write_bytes(b"secret-marker" + b"\xc3")
            self.assertEqual(classify(root, b"100644", "valid"), "utf8")
            self.assertEqual(classify(root, b"100644", "invalid"), "non-utf8")
            output = io.StringIO()
            counts = diagnose(root, [(b"100644", "invalid")], output)
            self.assertEqual(counts, {"non-utf8": 1})
            self.assertNotIn("secret-marker", output.getvalue())

    def test_tracked_alias_inventory_and_fingerprint(self):
        for kind in ("directory", "file", "outside", "absolute", "dangling", "cycle", "chain",
                     "changed", "unreadable", "metadata", "empty", "file-parent", "file-trailing-slash"):
            with self.subTest(kind=kind), TemporaryDirectory() as directory:
                root = Path(directory)
                self.git(root, "init", "-q")
                (root / "canonical").mkdir()
                (root / "canonical/a").write_text("a", encoding="utf-8")
                (root / "canonical/b").write_text("b", encoding="utf-8")
                (root / "links").mkdir()
                (root / "empty").mkdir()
                link = {
                    "directory": "../canonical", "file": "../canonical/a",
                    "outside": "../../outside", "absolute": str(root / "canonical"),
                    "dangling": "../missing", "cycle": "alias", "chain": "../other",
                    "changed": "../canonical", "unreadable": "../canonical",
                    "metadata": "../.git", "empty": "../empty",
                    "file-parent": "../canonical/a/..", "file-trailing-slash": "../canonical/a/",
                }[kind]
                if kind == "chain":
                    (root / "other").symlink_to("canonical")
                alias = root / "links/alias"
                alias.symlink_to(link)
                self.git(root, "add", ".")
                raw = subprocess.check_output(["git", "ls-files", "--stage", "-z"], cwd=root)
                if kind == "changed":
                    alias.unlink()
                    alias.symlink_to("../canonical/a")
                if kind == "unreadable":
                    (root / "canonical/b").chmod(0o600)
                if kind in ("directory", "file"):
                    expected = ["canonical/a", "canonical/b"] if kind == "directory" else ["canonical/a"]
                    self.assertEqual(verify_tracked_aliases(root, raw), {"links/alias": expected})
                    self.assertEqual(len(checkout_fingerprint(root)), 64)
                else:
                    with self.assertRaises((ValueError, OSError)):
                        verify_tracked_aliases(root, raw)
                    with self.assertRaises((ValueError, OSError)):
                        checkout_fingerprint(root)

    def test_symlink_is_never_read_or_followed(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "alias").symlink_to(root / "missing")
            self.assertEqual(classify(root, b"120000", "alias"), "tracked-symlink")
            self.assertEqual(classify(root, b"100644", "alias"), "not-regular-checkout-file")
            self.assertEqual(classify(root, b"100644", "missing"), "unreadable")
            self.assertEqual(classify(root, b"160000", "submodule"), "tracked-gitlink")

    def test_nul_delimited_index_and_escaped_filename_diagnostics(self):
        raw = b"100644 abc 0\tname\n::error::unsafe\0"
        entries = list(index_entries(raw))
        self.assertEqual(entries, [(b"100644", "name\n::error::unsafe")])
        with TemporaryDirectory() as directory:
            output = io.StringIO()
            diagnose(Path(directory), entries, output)
            lines = output.getvalue().splitlines()
            self.assertEqual(len(lines), 2)
            self.assertEqual(json.loads(lines[0].split(": ", 1)[1])["path"], entries[0][1])

    def test_unmerged_index_refuses_ambiguous_inventory(self):
        with self.assertRaises(ValueError):
            list(index_entries(b"100644 abc 2\tconflict\0"))

    def test_issue_correlation_uses_only_tracked_paths_and_prints_no_source_or_messages(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "valid").write_text("ordinary", encoding="utf-8")
            (root / "binary").write_bytes(b"private-source" + b"\xff")
            output = io.StringIO()
            results = [
                {"Issue": {"filename": "valid", "message": "private-message"}},
                {"Issue": {"filename": str(root / "binary")}},
                {"Issue": {"filename": "./binary"}},
                {"Issue": {"filename": "../private-outside"}},
                {"FileMetrics": {"filename": "binary"}},
            ]
            counts = correlate_issues(root, [(b"100644", "valid"), (b"100644", "binary")], results, output)
            self.assertEqual(counts, {"issues": 4, "unmatched": 1, "non-issue-records": 1,
                                      "distinct-tracked-paths": 2, "encoding-or-access-candidates": 1})
            self.assertIn('"path": "binary"', output.getvalue())
            self.assertNotIn("private-", output.getvalue())

    def test_correlation_cli_rejects_ambiguous_json(self):
        scripts = Path(__file__).resolve().parent
        with TemporaryDirectory() as directory:
            snapshot = Path(directory) / "snapshot"
            snapshot.mkdir()
            script = snapshot / "verify_checkout.py"
            script.write_bytes((scripts / "codacy_input_diagnostics.py").read_bytes())
            (snapshot / "codacy_sarif_guard.py").write_bytes(
                (scripts / "codacy_sarif_guard.py").read_bytes())
            root = Path(directory) / "repo"
            root.mkdir()
            head = self.clean_repo(root)
            report = Path(directory) / "report.json"
            cases = (
                ('[{"Issue":{"filename":"source.txt","message":"private-marker"}}]', True),
                ('[{"Issue":{"filename":"missing","filename":"source.txt"}}]', False),
                ('[{"Issue":{"filename":"missing"},"Issue":{"filename":"source.txt"}}]', False),
                ('[{"Issue":{"filename":"source.txt","patternId":"one","patternId":"two"}}]', False),
                ('[{"Issue":{"filename":"source.txt","message":NaN}}]', False),
                ('[{"Issue":{"filename":"source.txt","message":Infinity}}]', False),
                ('[{"Issue":{"filename":"source.txt","message":-Infinity}}]', False),
                ('[{"Issue":', False),
            )
            for raw, valid in cases:
                with self.subTest(raw=raw):
                    report.write_text(raw, encoding="utf-8")
                    result = subprocess.run(
                        ["python3", "-B", str(script), "--correlate", str(report)],
                        cwd=root, env={**os.environ, "GITHUB_SHA": head},
                        capture_output=True, text=True, check=False)
                    if valid:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertIn('"distinct-tracked-paths": 1', result.stdout)
                    else:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn("no correlation established", result.stderr)
                        self.assertNotIn("Codacy issue correlation", result.stdout)
                    self.assertNotIn("private-marker", result.stdout + result.stderr)

    def test_issue_correlation_rejects_wrong_report_shape(self):
        with self.assertRaises(ValueError):
            correlate_issues(Path("."), [], {"issues": []}, io.StringIO())


class SqlDiagnosticTest(unittest.TestCase):
    def test_rule_counts_use_only_tracked_sql_and_no_raw_findings(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "query.sql").write_text("fixture")
            output = io.StringIO()
            records = [{"Issue": {"filename": path, "patternId": rule, "message": "private"}}
                       for path, rule in [("query.sql", "set-ansi"), ("./query.sql", "set-nocount"),
                                          ("untracked.sql", "set-ansi"), ("query.sql", ["bad"]),
                                          ("query.sql", "private-pattern")]]
            correlate_issues(root, [(b"100644", "query.sql")], records, output)
            self.assertIn('"set-ansi": 1', output.getvalue())
            self.assertIn('"set-nocount": 1', output.getvalue())
            self.assertIn('"set-transaction-isolation-level": 0', output.getvalue())
            self.assertNotIn("private", output.getvalue())
