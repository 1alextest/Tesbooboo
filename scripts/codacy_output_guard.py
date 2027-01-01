"""Stream CLI 7.10.4 output and fail on confirmed loss of analyzer results."""

import re
import subprocess
import sys
from pathlib import Path

ANSI_COLOR = re.compile(r"\x1b\[[0-9;]*m")
REJECTED_OUTPUT = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d ERROR\s+CodacyPlugins:\d+ - Failed to parse output:"
)
ANALYZER_FAILURE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d ERROR\s+c\.c\.a\.c\.a\.CodacyPluginsAnalyser:\d+ - Failed analysis for \S+"
)
UNREADABLE_FILE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d ERROR\s+c\.c\.a\.core\.files\.FileCollector:\d+ - Could not read file "
)
UNCLASSIFIED_JS_TS = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+c\.c\.a\.c\.utils\.LanguagesHelper:\d+ - No language found for .+\.(?:[cm]?js|jsx|[cm]?ts|tsx)\s*$",
    re.IGNORECASE,
)
ESLINT_CONFIG_SKIP = re.compile(
    r'^(?:stderr: )?engine: skipping "[^"\r\n]+": No ESLint configuration found in .+$'
)
# The ESLint adapter can recover from partial analysis and return other results.
# Treat missing plugins, per-file rule crashes and inaccessible inputs as incomplete.
ESLINT_COVERAGE_FAILURE = re.compile(
    r'^(?:stderr: )?engine: (?:plugin ".+" is not available, linting without it'
    r'|skipping ".+" after a rule crashed: .*|failed to stat ".+": .*)$'
)
TRIVY_CONFIG_FAILURE = re.compile(
    r'^(?:stderr: )?time="[^"\r\n]+" level=error msg="Failed to run the tool: codacy-trivy/tool: Failed to configure Codacy Trivy: no patterns configured"$'
)
# A zero exit or absence of Trivy errors does not establish that the required
# adapter ran. Keep the reviewed fixture adapter version and require paired
# invocation/completion receipts in the full CLI guard. These are minimum
# execution signals, not proof of pattern, source, or SARIF coverage.
TRIVY_ADAPTER = "codacy/codacy-trivy:2.0.51"
TRIVY_ANY_IMAGE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+CodacyPlugins:\d+ - Running docker image "
    r"(codacy/codacy-trivy:\S+)\. took "
)
TRIVY_COMPLETE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+c\.c\.a\.c\.a\.CodacyPluginsAnalyser:\d+ - "
    r"Completed analysis for trivy with \d+ results?\s*$"
)
# The repository TSQLLint config mirrors the complete catalog in this adapter.
# Require fresh review of its rule set if the CLI starts selecting another image.
TSQLLINT_IMAGE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+CodacyPlugins:\d+ - Running docker image "
    r"codacy/codacy-tsqllint:1\.3\.13\. took "
)
TSQLLINT_ANY_IMAGE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+CodacyPlugins:\d+ - Running docker image "
    r"codacy/codacy-tsqllint:\S+\. took "
)
TSQLLINT_COMPLETE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+c\.c\.a\.c\.a\.CodacyPluginsAnalyser:\d+ - "
    r"Completed analysis for tsqllint with \d+ results?\s*$"
)
# In file-config mode codacy-sqlfluff 0.0.19 can turn empty stdout or a
# JSON decoding error into zero findings. Require the invocation and its
# completion separately, and retain explicit errors even after completion.
SQLFLUFF_IMAGE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+CodacyPlugins:\d+ - Running docker image "
    r"codacy/codacy-sqlfluff:0\.0\.19\. took "
)
SQLFLUFF_ANY_IMAGE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+CodacyPlugins:\d+ - Running docker image "
    r"codacy/codacy-sqlfluff:\S+\. took "
)
SQLFLUFF_COMPLETE = re.compile(
    r"^\d\d/\d\d \d\d:\d\d:\d\d INFO\s+c\.c\.a\.c\.a\.CodacyPluginsAnalyser:\d+ - "
    r"Completed analysis for sqlfluff with \d+ results?\s*$"
)
SQLFLUFF_FAILURE = re.compile(
    r"^(?:stderr: )?(?:(?:User Error: )?No dialect was specified\.|"
    r"Error decoding JSON from sqlfluff output:|\[FATAL\] SQLFluff reached the )"
)
DECODE_ERROR = re.compile(
    r'^Exception in thread "main" java\.nio\.charset\.MalformedInputException: Input length = \d+$'
)
SARIF_FRAME = re.compile(r"^\s+at com\.codacy\.analysis\.cli\.formatter\.Sarif\.[^\s(]+\(Sarif\.scala:\d+\)$")


def stop_scanner(cidfile):
    # Docker creates this file before starting the scanner. Never select a
    # container by image or process name on a shared Docker daemon.
    try:
        container_id = cidfile.read_text().strip()
        if not re.fullmatch(r"[0-9a-f]{64}", container_id):
            raise ValueError("invalid container ID")
        subprocess.run(["docker", "kill", container_id], check=True, timeout=15)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Could not stop the Codacy container: {error}", file=sys.stderr)


def guard(lines, output, diagnostics, stop, *, require_tsqllint=False, require_sqlfluff=False,
          require_trivy=False):
    trivy_pending = 0
    trivy_complete = 0
    trivy_receipt_failure = False
    sqlfluff_running = False
    sqlfluff_complete = False
    sqlfluff_failure = False
    tsql_running = False
    tsql_complete = False
    tsql_failure = False
    rejected = 0
    analyzer_failures = 0
    unreadable_files = 0
    unclassified_sources = 0
    eslint_config_skips = 0
    eslint_coverage_failures = 0
    trivy_config_failures = 0
    decoding_stack = False
    formatter_failed = False

    for line in lines:
        output.write(line)
        message = ANSI_COLOR.sub("", line).rstrip("\r\n")
        trivy_image = TRIVY_ANY_IMAGE.match(message)
        if trivy_image:
            if trivy_image.group(1) != TRIVY_ADAPTER:
                trivy_receipt_failure = True
            trivy_pending += 1
        if TRIVY_COMPLETE.fullmatch(message):
            if trivy_pending == 0:
                trivy_receipt_failure = True
            else:
                trivy_pending -= 1
                trivy_complete += 1
        if SQLFLUFF_ANY_IMAGE.match(message):
            if not SQLFLUFF_IMAGE.match(message) or sqlfluff_running:
                sqlfluff_failure = True
            sqlfluff_running = True
        if SQLFLUFF_COMPLETE.fullmatch(message):
            if not sqlfluff_running:
                sqlfluff_failure = True
            sqlfluff_running = False
            sqlfluff_complete = True
        if SQLFLUFF_FAILURE.match(message):
            sqlfluff_failure = True
        if TSQLLINT_ANY_IMAGE.match(message):
            if not TSQLLINT_IMAGE.match(message) or tsql_running:
                tsql_failure = True
            tsql_running = True
        if TSQLLINT_COMPLETE.fullmatch(message):
            if not tsql_running:
                tsql_failure = True
            tsql_running = False
            tsql_complete = True
        if REJECTED_OUTPUT.match(message):
            rejected += 1
        if ANALYZER_FAILURE.match(message):
            analyzer_failures += 1
        if UNREADABLE_FILE.match(message):
            unreadable_files += 1
        if UNCLASSIFIED_JS_TS.fullmatch(message):
            unclassified_sources += 1
        if ESLINT_CONFIG_SKIP.fullmatch(message):
            eslint_config_skips += 1
        if ESLINT_COVERAGE_FAILURE.fullmatch(message):
            eslint_coverage_failures += 1
        if TRIVY_CONFIG_FAILURE.fullmatch(message):
            trivy_config_failures += 1

        if DECODE_ERROR.fullmatch(message):
            decoding_stack = True
        elif decoding_stack:
            if SARIF_FRAME.fullmatch(message) and not formatter_failed:
                formatter_failed = True
                print(
                    "Codacy's main thread failed while encoding SARIF. Stopping the scanner.",
                    file=diagnostics,
                    flush=True,
                )
                stop()
            if not message.lstrip().startswith("at "):
                decoding_stack = False

    if rejected:
        print(f"Codacy rejected {rejected} analyzer output record(s). Analysis is incomplete.", file=diagnostics)
    if analyzer_failures:
        print(f"Codacy reported {analyzer_failures} analyzer failure(s). Analysis is incomplete.", file=diagnostics)
    if unreadable_files:
        print(f"Codacy reported {unreadable_files} unreadable file(s). Analysis is incomplete.", file=diagnostics)
    if unclassified_sources:
        print(f"Codacy reported {unclassified_sources} unclassified JS/TS source record(s). Coverage is unqualified.", file=diagnostics)
    if eslint_config_skips:
        print(f"Codacy reported {eslint_config_skips} ESLint configuration skip(s). Coverage is unqualified.", file=diagnostics)
    if eslint_coverage_failures:
        print(f"Codacy reported {eslint_coverage_failures} ESLint coverage failure(s). Analysis is incomplete.", file=diagnostics)
    if trivy_config_failures:
        print(f"Codacy reported {trivy_config_failures} Trivy configuration failure(s). Coverage is unqualified.", file=diagnostics)
    if trivy_receipt_failure or (require_trivy and (trivy_pending or not trivy_complete)):
        print("Codacy Trivy lacks the reviewed 2.0.51 invocation/completion receipt.", file=diagnostics)
        return 1
    if sqlfluff_failure or (require_sqlfluff and (sqlfluff_running or not sqlfluff_complete)):
        print("Codacy SQLFluff failed or lacks a complete reviewed 0.0.19 run.", file=diagnostics)
        return 1
    if tsql_failure or (require_tsqllint and (tsql_running or not tsql_complete)):
        print("Codacy lacks the reviewed TSQLLint 1.3.13 execution or completion record.", file=diagnostics)
        return 1
    return 1 if (rejected or formatter_failed or analyzer_failures or unreadable_files
                 or unclassified_sources or eslint_config_skips or eslint_coverage_failures or trivy_config_failures) else 0


def record_formatter_failure(cidfile, marker=None):
    """Record the guard's exact formatter diagnosis, then stop only its scanner."""
    if marker is not None:
        try:
            marker.touch(exist_ok=False)
        except OSError:
            # Diagnostics must never interfere with stopping a failed scanner.
            print("Could not record Codacy formatter diagnostic marker.", file=sys.stderr)
    stop_scanner(cidfile)


if __name__ == "__main__":
    # A diagnostic may itself contain non-UTF-8 source bytes. Preserve those
    # bytes in the streamed log without letting them interrupt the guard.
    sys.stdin.reconfigure(errors="surrogateescape")
    sys.stdout.reconfigure(errors="surrogateescape")
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Expected scanner CID file and optional formatter diagnostic marker")
    marker = Path(sys.argv[2]) if len(sys.argv) == 3 else None
    sys.exit(guard(sys.stdin, sys.stdout, sys.stderr,
                   lambda: record_formatter_failure(Path(sys.argv[1]), marker),
                   require_tsqllint=True, require_sqlfluff=True, require_trivy=True))
