"""Fixture-only Trivy configuration transport probe; never admits SARIF."""
from enum import Enum
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from codacy_sarif_guard import unique_object, reject_constant

IMAGE = 'codacy/codacy-trivy:2.0.51'
PATTERNS = ('secret', 'vulnerability_critical', 'vulnerability_high',
            'vulnerability_medium', 'vulnerability_minor', 'malicious_packages')
FIXTURE = 'module example\n\ngo 1.22.0\n\nrequire golang.org/x/net v0.25.0\n'
SUM = 'golang.org/x/net v0.25.0/go.mod h1:JkAGAh7GEvH74S6FOH42FLoXpXbE/aqXSrIQjXgsiwM=\n'
FILES = ('go.mod', 'go.sum')


class Reason(Enum):
    IMAGE_UNAVAILABLE = 'IMAGE_UNAVAILABLE'
    NEGATIVE_STATUS = 'NEGATIVE_STATUS'
    NEGATIVE_MESSAGE = 'NEGATIVE_MESSAGE'
    POSITIVE_STATUS = 'POSITIVE_STATUS'
    RESULT_JSON = 'RESULT_JSON'
    RESULT_TYPE = 'RESULT_TYPE'
    SBOM_ENVELOPE = 'SBOM_ENVELOPE'
    SBOM_DEPENDENCY = 'SBOM_DEPENDENCY'
    FINDING_INVALID = 'FINDING_INVALID'
    SBOM_COUNT = 'SBOM_COUNT'
    VULNERABILITY_CONTROL = 'VULNERABILITY_CONTROL'
    SERIALIZATION_LOSS = 'SERIALIZATION_LOSS'


class ProbeFailure(ValueError):
    def __init__(self, reason):
        self.reason = reason
        super().__init__(reason.value)


def configuration(patterns):
    return {'files': list(FILES), 'tools': [{'name': 'trivy', 'patterns': [
        {'patternId': pattern, 'enabled': True} for pattern in patterns]}]}


def decode(text):
    try:
        return json.loads(text, object_pairs_hook=unique_object, parse_constant=reject_constant)
    except ValueError:
        raise ProbeFailure(Reason.RESULT_JSON) from None


def classify(output, status):
    if status != 0:
        raise ProbeFailure(Reason.POSITIVE_STATUS)
    sboms = findings = vulnerabilities = 0
    for line in output.splitlines():
        row = decode(line)
        if not isinstance(row, dict):
            raise ProbeFailure(Reason.RESULT_TYPE)
        if 'sbom' in row:
            if row.get('bomFormat') != 'CycloneDXJSON' or not isinstance(row['sbom'], str):
                raise ProbeFailure(Reason.SBOM_ENVELOPE)
            bom = decode(row['sbom'])
            if (not isinstance(bom, dict) or bom.get('bomFormat') != 'CycloneDX'
                    or bom.get('specVersion') != row.get('specVersion')
                    or not isinstance(bom.get('components'), list)
                    or not any(isinstance(c, dict) and c.get('purl') in ('pkg:golang/golang.org/x/net@v0.25.0',
                                                     'pkg:golang/golang.org/x/net@0.25.0')
                               for c in bom['components'])):
                raise ProbeFailure(Reason.SBOM_DEPENDENCY)
            sboms += 1
        else:
            if (row.get('filename') not in FILES or row.get('patternId') not in PATTERNS
                    or type(row.get('line')) is not int or row['line'] < 1
                    or not isinstance(row.get('message'), str) or not row['message']):
                raise ProbeFailure(Reason.FINDING_INVALID)
            findings += 1
            vulnerabilities += row['patternId'].startswith('vulnerability_')
    if sboms != 1:
        raise ProbeFailure(Reason.SBOM_COUNT)
    if vulnerabilities == 0:
        raise ProbeFailure(Reason.VULNERABILITY_CONTROL)
    return findings, sboms


def command(args):
    return subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          check=False, timeout=900)


def main():
    inspect = command(['docker', 'image', 'inspect', '--format', '{{.Id}}', IMAGE])
    image = inspect.stdout.decode('ascii').strip()
    if inspect.returncode or not re.fullmatch(r'sha256:[0-9a-f]{64}', image):
        raise ProbeFailure(Reason.IMAGE_UNAVAILABLE)
    with tempfile.TemporaryDirectory(prefix='codacy-trivy-') as temp:
        root = Path(temp)
        source = root / 'source'
        source.mkdir()
        (source / 'go.mod').write_text(FIXTURE, encoding='utf-8')
        (source / 'go.sum').write_text(SUM, encoding='utf-8')
        config = root / 'config.json'
        config.write_text(json.dumps(configuration(())), encoding='utf-8')
        # Separate disposable containers; only fixture and config are mounted.
        # The pinned image copies its cache as docker:docker (uid 2004), but
        # its CMD defaults to root. With all capabilities dropped, root cannot
        # write owner-only cache directories. Run as the cache owner instead.
        # Make only these synthetic fixture mounts readable by that UID; the
        # outer temporary directory remains private and both mounts read-only.
        source.chmod(0o755)
        for name in FILES:
            (source / name).chmod(0o644)
        config.chmod(0o644)
        base = ['docker', 'run', '--rm', '--pull=never', '--network=none',
                '--user', '2004:2004', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                '--mount', f'type=bind,source={source},target=/src,readonly',
                '--mount', f'type=bind,source={config},target=/.codacyrc,readonly', image]
        negative = command(base)
        if negative.returncode != 1:
            raise ProbeFailure(Reason.NEGATIVE_STATUS)
        if b'no patterns configured' not in negative.stderr:
            raise ProbeFailure(Reason.NEGATIVE_MESSAGE)
        config.write_text(json.dumps(configuration(PATTERNS)), encoding='utf-8')
        positive = command(base)
        findings, sboms = classify(positive.stdout, positive.returncode)
        if b'Failed to convert Result to JSON:' in positive.stderr:
            raise ProbeFailure(Reason.SERIALIZATION_LOSS)
        print(f'Trivy fixture transport: {image}; 6 patterns supplied; negative reproduced; '
              f'{findings} findings; {sboms} dependency SBOM. Not repository coverage.')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        # Never expose raw analyzer output, paths or arbitrary exception messages.
        reason = exc.reason.value if isinstance(exc, ProbeFailure) and isinstance(exc.reason, Reason) else 'EXECUTION_ERROR'
        print('Trivy fixture diagnostic refused: ' + reason, file=sys.stderr)
        sys.exit(1)
