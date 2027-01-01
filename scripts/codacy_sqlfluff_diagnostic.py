"""No-upload SQLFluff diagnostic, separate from legacy Codacy admission."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from codacy_sarif_guard import unique_object, reject_constant


IMAGE = 'codacy/codacy-sqlfluff:0.0.19'
VERSION = 'sqlfluff, version 4.3.0'


def classify(expected, output, status):
    """Reconcile native lint records, including files without violations."""
    if status not in (0, 1):
        raise ValueError('native SQLFluff did not complete (exit %s)' % status)
    records = json.loads(output, object_pairs_hook=unique_object, parse_constant=reject_constant)
    if not isinstance(records, list):
        raise ValueError('native SQLFluff output is not a list')
    seen = set()
    findings = errors = nonwarning = 0
    for record in records:
        if not isinstance(record, dict):
            raise ValueError('invalid file record')
        path = record.get('filepath')
        if not isinstance(path, str) or path not in expected or path in seen:
            raise ValueError('duplicate or unexpected file record')
        seen.add(path)
        violations = record.get('violations')
        stats = record.get('statistics')
        if not isinstance(violations, list) or not isinstance(stats, dict):
            raise ValueError('missing native violations or statistics')
        for field in ('source_chars', 'templated_chars', 'segments', 'raw_segments'):
            if type(stats.get(field)) is not int or stats[field] < 0:
                raise ValueError('invalid native file statistics')
        for violation in violations:
            if not isinstance(violation, dict) or not isinstance(violation.get('code'), str) or type(violation.get('warning')) is not bool:
                raise ValueError('invalid native violation')
            findings += 1
            errors += violation['code'] in ('PRS', 'LXR', 'TMP')
            nonwarning += not violation['warning']
    if seen != expected:
        raise ValueError('incomplete native inventory (%d/%d)' % (len(seen), len(expected)))
    if bool(nonwarning) != bool(status):
        raise ValueError('native exit status disagrees with violations')
    return len(seen), findings, errors


def command(args, **kwargs):
    return subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          check=False, timeout=900, **kwargs)


def main():
    root = Path.cwd().resolve()
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    if commit != os.environ.get('GITHUB_SHA'):
        raise ValueError('checkout does not match event commit')
    tree = subprocess.check_output(['git', 'ls-tree', '-rz', 'HEAD'])
    expected = set()
    for entry in tree.split(b'\0'):
        if not entry:
            continue
        meta, raw_path = entry.split(b'\t', 1)
        path = raw_path.decode('utf-8')
        if not path.lower().endswith('.sql'):
            continue
        source = root / path
        if (meta.split()[0] not in (b'100644', b'100755') or not source.is_file()
                or source.resolve() != source):
            raise ValueError('noncanonical tracked SQL input')
        expected.add(path)
    if not expected:
        raise ValueError('no tracked SQL input')
    # Reuse the adapter image already pulled by the legacy scan; never pull a
    # new tag for this diagnostic. The image ID is evidence, not a trust grant.
    inspect = command(['docker', 'image', 'inspect', '--format', '{{.Id}}', IMAGE])
    image = inspect.stdout.decode('ascii').strip()
    if inspect.returncode or not re.fullmatch(r'sha256:[0-9a-f]{64}', image):
        raise ValueError('reviewed adapter image unavailable locally')
    base = ['docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
            '--tmpfs', '/tmp:rw,nosuid,nodev', '--cap-drop=ALL',
            '--security-opt=no-new-privileges', '--env', 'HOME=/tmp',
            '--mount', f'type=bind,source={root},target=/src,readonly',
            '--workdir', '/src', '--entrypoint', 'sqlfluff', image]
    version = command(base + ['--version'])
    if version.returncode or version.stdout.decode('utf-8').strip() != VERSION:
        raise ValueError('native SQLFluff version mismatch')
    print(f'Native SQLFluff diagnostic: {commit} {image} {VERSION}; {len(expected)} tracked SQL paths')
    result = command(base + ['lint', '--format', 'json', '--processes', '2',
                            '--ignore-local-config', '--config', '/src/.sqlfluff',
                            '--disable-noqa', '--disregard-sqlfluffignores', '--',
                            *sorted(expected)])
    # Never print analyzer messages or raw report contents. This is an unfiltered
    # PostgreSQL diagnostic, not proof of parity with every legacy analyzer.
    files, findings, errors = classify(expected, result.stdout, result.returncode)
    print(f'Native SQLFluff records: {files}/{len(expected)}; findings: {findings}; parse/lex/template errors: {errors}')
    return 1 if errors else 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        # Do not expose raw malformed JSON or process arguments in logs.
        print('Native SQLFluff diagnostic refused: ' + type(exc).__name__, file=sys.stderr)
        sys.exit(1)
