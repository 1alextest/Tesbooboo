"""Supplemental DevSkim result metadata; never a native alert/disposition ledger.

Every SARIF result keeps its ordinal, including invalid/unmapped records. Gaps
are retained as fixed codes and make the export fail. No report prose, snippets,
URLs, fixes, fingerprints, environment dumps or raw SARIF are exported.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from urllib.parse import unquote_to_bytes, urlsplit

REPOSITORY = '1alextest/Tesbooboo'
WORKFLOW = '.github/workflows/devskim.yml'
EXPORTER = 'scripts/devskim_finding_inventory.py'
ACTION_SHA = '734c6ed89671b1c7a5211ed334c79db261e3f221'
RULE = re.compile(r'DS[0-9]{6}\Z')
LEVELS = {'error', 'warning', 'note', 'none'}

class Gap(ValueError):
    """Only fixed, non-input-derived error codes cross this boundary."""

def digest(value):
    return hashlib.sha256(value).hexdigest()

def git(root, *args):
    return subprocess.check_output(['git', '-C', str(root), *args], stderr=subprocess.DEVNULL)

def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Gap('ambiguous_json')
        result[key] = value
    return result

def reject_constant(_value):
    raise Gap('nonstandard_json')

def integer(value, minimum=0):
    return type(value) is int and minimum <= value <= 2147483647

def safe_path(value):
    if not isinstance(value, str) or not value or '\\' in value:
        raise Gap('unsafe_source_path')
    try:
        value.encode('utf-8', errors='strict')
    except UnicodeError:
        raise Gap('invalid_utf8_path') from None
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise Gap('unsafe_source_path')
    if any(part in {'', '.', '..'} for part in value.split('/')):
        raise Gap('unsafe_source_path')
    return value

class Source:
    def __init__(self, root, expected_sha):
        self.root = Path(root).resolve()
        self.sha = git(self.root, 'rev-parse', 'HEAD').decode('ascii').strip()
        if not isinstance(expected_sha, str) or not re.fullmatch('[0-9a-f]{40}', expected_sha) or self.sha != expected_sha:
            raise Gap('source_revision_mismatch')
        self.tree = git(self.root, 'rev-parse', 'HEAD^{tree}').decode('ascii').strip()
        self.paths, self.cache = {}, {}
        for record in git(self.root, 'ls-tree', '-r', '-z', '--full-tree', 'HEAD').split(b'\0'):
            if record:
                meta, path = record.split(b'\t', 1)
                mode, kind, blob = meta.split()
                self.paths[safe_path(path.decode('utf-8', errors='strict'))] = (mode, kind, blob.decode('ascii'))

    def file(self, path):
        path = safe_path(path)
        if path not in self.paths:
            raise Gap('untracked_source_location')
        mode, kind, blob = self.paths[path]
        if mode not in {b'100644', b'100755'} or kind != b'blob':
            raise Gap('unsupported_source_entry')
        if path in self.cache:
            return self.cache[path]
        candidate = self.root / path
        if any(p.is_symlink() for p in candidate.parents if p != self.root and self.root in p.parents):
            raise Gap('source_symlink_parent')
        try:
            with os.fdopen(os.open(candidate, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
                metadata = os.fstat(stream.fileno())
                if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > 32 * 1024 * 1024:
                    raise Gap('unsupported_source_file')
                data = stream.read(32 * 1024 * 1024 + 1)
        except OSError:
            raise Gap('source_unreadable') from None
        actual = subprocess.check_output(['git', 'hash-object', '--stdin'], input=data, stderr=subprocess.DEVNULL).decode('ascii').strip()
        if actual != blob:
            raise Gap('source_bytes_mismatch')
        result = {'path': path, 'git_blob_sha': blob, 'checkout_sha256': digest(data)}
        self.cache[path] = (result, data)
        return result, data

    def identity(self):
        workflow, _ = self.file(WORKFLOW)
        exporter, _ = self.file(EXPORTER)
        return {'commit_sha': self.sha, 'tree_sha': self.tree, 'workflow': workflow, 'exporter': exporter}

def relative_uri(uri, base_id, run, source):
    if not isinstance(uri, str) or not uri or re.search(r'%(?![0-9a-fA-F]{2})', uri):
        raise Gap('invalid_location_uri')
    try:
        parsed = urlsplit(uri)
        decoded = unquote_to_bytes(parsed.path).decode('utf-8', errors='strict')
    except (ValueError, UnicodeError):
        raise Gap('invalid_location_uri') from None
    if parsed.query or parsed.fragment or parsed.netloc or parsed.scheme not in {'', 'file'}:
        raise Gap('unsafe_location_uri')
    roots = list(dict.fromkeys([str(source.root), '/github/workspace']))
    if base_id is not None:
        bases = run.get('originalUriBaseIds', {})
        base = bases.get(base_id) if isinstance(bases, dict) and isinstance(base_id, str) else None
        if not isinstance(base, dict) or set(base) != {'uri'} or not isinstance(base['uri'], str) or base['uri'] not in {'file://' + r + '/' for r in roots}:
            raise Gap('unmapped_uri_base')
    if decoded.startswith('/'):
        matched = [decoded[len(r) + 1:] for r in roots if decoded.startswith(r + '/')]
        if len(matched) != 1:
            raise Gap('outside_source_location')
        decoded = matched[0]
    elif parsed.scheme:
        raise Gap('unsafe_location_uri')
    elif decoded.startswith('./'):
        decoded = decoded[2:]
    return safe_path(decoded)

def artifact_path(location, run, source):
    if not isinstance(location, dict):
        raise Gap('invalid_artifact_location')
    direct = relative_uri(location['uri'], location.get('uriBaseId'), run, source) if 'uri' in location else None
    if 'index' in location:
        index, artifacts = location['index'], run.get('artifacts')
        if not integer(index) or not isinstance(artifacts, list) or index >= len(artifacts):
            raise Gap('invalid_artifact_reference')
        artifact = artifacts[index]
        indirect = artifact.get('location') if isinstance(artifact, dict) else None
        if not isinstance(indirect, dict) or 'index' in indirect or 'uri' not in indirect:
            raise Gap('invalid_artifact_reference')
        resolved = relative_uri(indirect['uri'], indirect.get('uriBaseId'), run, source)
        if direct is not None and direct != resolved:
            raise Gap('inconsistent_artifact_reference')
        direct = resolved
    if direct is None:
        raise Gap('missing_source_location')
    return direct

def region_metadata(region, contents, column_kind=None):
    if column_kind != 'utf16CodeUnits':
        raise Gap('unsupported_column_kind')
    if not isinstance(region, dict) or not integer(region.get('startLine'), 1):
        raise Gap('invalid_region')
    if set(region) - {'startLine', 'startColumn', 'endLine', 'endColumn', 'charOffset', 'charLength', 'snippet', 'message', 'sourceLanguage'}:
        raise Gap('unsupported_region_coordinates')
    result = {k: region[k] for k in ('startLine', 'startColumn', 'endLine', 'endColumn') if k in region}
    if any(not integer(v, 1) for v in result.values()):
        raise Gap('invalid_region')
    start, end = result['startLine'], result.get('endLine', result['startLine'])
    if end < start or (end == start and 'endColumn' in result and result['endColumn'] < result.get('startColumn', 1)):
        raise Gap('invalid_region_range')
    try:
        text = contents.decode('utf-8', errors='strict')
    except UnicodeError:
        raise Gap('non_utf8_source_region') from None
    lines = re.split(r'\r\n|\r|\n', text)
    units = lambda value: len(value.encode('utf-16-le')) // 2
    if end > len(lines):
        raise Gap('region_outside_source')
    for key, line in (('startColumn', start), ('endColumn', end)):
        if key in result and result[key] > units(lines[line - 1]) + 1:
            raise Gap('region_outside_source')
    for key in ('charOffset', 'charLength'):
        if key in region:
            if not integer(region[key]):
                raise Gap('invalid_region_coordinates')
            if region[key] > units(text):
                raise Gap('region_outside_source')
            result[key] = region[key]
    if 'charOffset' in result and 'charLength' in result and result['charOffset'] + result['charLength'] > units(text):
        raise Gap('region_outside_source')
    return result

def add_gap(errors, code, **ordinals):
    errors.append({'code': code, **ordinals})

def inventory(report, source, metadata, report_sha256, expected_count=None):
    output = {
        'schema_version': 1, 'kind': 'devskim-source-finding-metadata', 'status': 'partial',
        'native_alert_authority': False, 'source': None, 'report_sha256': report_sha256,
        'execution': metadata, 'scanner_action_sha': ACTION_SHA,
        'input_result_count': None, 'emitted_result_count': 0,
        'runs': [], 'results': [], 'gaps': [],
        'scope': 'All result ordinals and primary source locations; excludes prose, snippets, fixes, fingerprints and native alert decisions.',
    }
    errors = output['gaps']
    try:
        if source is None:
            raise Gap('source_binding_unavailable')
        output['source'] = source.identity()
    except (Gap, OSError, ValueError, subprocess.SubprocessError) as error:
        add_gap(errors, str(error) if isinstance(error, Gap) else 'source_binding_unavailable')
    if metadata.get('scanner_outcome') != 'success':
        add_gap(errors, 'scanner_execution_unqualified')
    if not isinstance(report, dict) or report.get('version') != '2.1.0' or not isinstance(report.get('runs'), list) or not report['runs']:
        add_gap(errors, 'invalid_sarif_report')
        return output
    total, count_known = 0, True
    for run_index, run in enumerate(report['runs'], 1):
        run_meta = {'ordinal': run_index, 'producer': None, 'version': None, 'input_result_count': None, 'report_execution': 'unknown'}
        output['runs'].append(run_meta)
        if not isinstance(run, dict):
            add_gap(errors, 'invalid_sarif_run', run=run_index)
            count_known = False
            continue
        driver = run.get('tool', {}).get('driver') if isinstance(run.get('tool'), dict) else None
        rules = []
        if isinstance(driver, dict) and driver.get('name') == 'devskim':
            run_meta['producer'] = 'devskim'
            version = driver.get('semanticVersion', driver.get('version'))
            if isinstance(version, str) and version in {'1.0.90', '1.0.90.0', '1.0.90+fb2d676ce4', '1.0.90+fb2d676ce475a47c0338966bebd97a47ae566572'}:
                run_meta['version'] = '1.0.90'
            else:
                add_gap(errors, 'unqualified_tool_version', run=run_index)
            if isinstance(driver.get('rules'), list):
                rules = driver['rules']
            else:
                add_gap(errors, 'missing_rule_inventory', run=run_index)
        else:
            add_gap(errors, 'unqualified_tool_producer', run=run_index)
        rule_ids = []
        for rule in rules:
            rid = rule.get('id') if isinstance(rule, dict) else None
            rule_ids.append(rid if isinstance(rid, str) and RULE.fullmatch(rid) else None)
        if any(rid is None for rid in rule_ids) or len(set(rule_ids)) != len(rule_ids):
            add_gap(errors, 'invalid_declared_rule_inventory', run=run_index)
        if 'invocations' in run:
            invocations = run['invocations']
            if not isinstance(invocations, list) or not invocations or any(not isinstance(i, dict) or i.get('executionSuccessful') is not True for i in invocations):
                add_gap(errors, 'sarif_execution_unqualified', run=run_index)
            else:
                run_meta['report_execution'] = 'successful'
        run_meta['report_source_revision'] = 'unknown'
        if 'versionControlProvenance' in run:
            provenance = run['versionControlProvenance']
            if not isinstance(provenance, list) or len(provenance) != 1 or not isinstance(provenance[0], dict) or source is None or provenance[0].get('revisionId') != source.sha:
                add_gap(errors, 'report_source_revision_mismatch', run=run_index)
            else:
                run_meta['report_source_revision'] = source.sha
        results = run.get('results')
        if not isinstance(results, list):
            add_gap(errors, 'invalid_result_collection', run=run_index)
            count_known = False
            continue
        run_meta['input_result_count'] = len(results)
        total += len(results)
        append_results(output, results, run, run_index, rule_ids, rules, source)
    output['input_result_count'] = total if count_known else None
    output['emitted_result_count'] = len(output['results'])
    if not count_known or total != len(output['results']) or expected_count is not None and expected_count != total:
        add_gap(errors, 'result_count_unqualified')
    output['status'] = 'complete' if not errors else 'partial'
    return output

def append_results(output, results, run, run_index, rule_ids, rules, source):
    errors = output['gaps']
    for result_index, result in enumerate(results, 1):
        coordinates = {'run': run_index, 'result': result_index}
        entry = {'ordinal': len(output['results']) + 1, **coordinates, 'rule_id': None, 'level': None, 'locations': []}
        output['results'].append(entry)
        if not isinstance(result, dict):
            add_gap(errors, 'invalid_result', **coordinates)
            continue
        rid, index = result.get('ruleId'), result.get('ruleIndex')
        if rid is None and integer(index) and index < len(rule_ids):
            rid = rule_ids[index]
        if not isinstance(rid, str) or not RULE.fullmatch(rid) or rid not in rule_ids:
            add_gap(errors, 'unmapped_result_rule', **coordinates)
        elif index is not None and (not integer(index) or index >= len(rule_ids) or rule_ids[index] != rid):
            add_gap(errors, 'inconsistent_result_rule', **coordinates)
        else:
            entry['rule_id'] = rid
        invocations = run.get('invocations', [])
        overrides = isinstance(invocations, list) and any(
            isinstance(i, dict) and i.get('ruleConfigurationOverrides') not in (None, []) for i in invocations)
        kind = result.get('kind', 'fail')
        if overrides:
            add_gap(errors, 'unsupported_rule_configuration_overrides', **coordinates)
        elif kind not in ('fail', 'pass', 'notApplicable', 'informational', 'open', 'review'):
            add_gap(errors, 'invalid_result_kind', **coordinates)
        elif kind != 'fail':
            if 'level' not in result or result['level'] == 'none':
                entry['level'] = 'none'
            else:
                add_gap(errors, 'invalid_nonfail_level', **coordinates)
        else:
            level = result.get('level')
            if 'level' not in result:
                declared = rules[rule_ids.index(rid)] if rid in rule_ids else {}
                configuration = declared.get('defaultConfiguration', {}) if isinstance(declared, dict) else None
                level = configuration.get('level', 'warning') if isinstance(configuration, dict) else None
            if isinstance(level, str) and level in LEVELS:
                entry['level'] = level
            else:
                add_gap(errors, 'invalid_result_level', **coordinates)
        if any(key in result for key in ('rule', 'codeFlows', 'stacks', 'graphs', 'graphTraversals', 'relatedLocations')):
            add_gap(errors, 'additional_evidence_not_exported', **coordinates)
        locations = result.get('locations')
        if not isinstance(locations, list) or not locations:
            add_gap(errors, 'missing_result_locations', **coordinates)
            continue
        for location_index, location in enumerate(locations, 1):
            item = {'ordinal': location_index, 'source': None, 'region': None}
            entry['locations'].append(item)
            try:
                if source is None:
                    raise Gap('source_binding_unavailable')
                physical = location.get('physicalLocation') if isinstance(location, dict) else None
                if not isinstance(physical, dict):
                    raise Gap('unmapped_physical_location')
                if set(physical) - {'artifactLocation', 'region', 'contextRegion', 'address'} or 'address' in physical:
                    raise Gap('unsupported_physical_location')
                path = artifact_path(physical.get('artifactLocation'), run, source)
                file_metadata, contents = source.file(path)
                item['source'] = file_metadata
                item['region'] = region_metadata(physical.get('region'), contents, run.get('columnKind'))
            except (Gap, OSError, ValueError) as error:
                add_gap(errors, str(error) if isinstance(error, Gap) else 'unmapped_source_location', **coordinates, location=location_index)

def execution_metadata(environment):
    metadata, errors = {'repository': REPOSITORY}, []
    if environment.get('GITHUB_REPOSITORY_VISIBILITY') == 'public' and environment.get('GITHUB_REPOSITORY_PRIVATE') == 'false':
        metadata['repository_visibility'] = 'public'
    else:
        metadata['repository_visibility'] = 'unqualified'
        errors.append('repository_visibility_unqualified')
    if environment.get('GITHUB_REPOSITORY') != REPOSITORY:
        errors.append('repository_identity_unqualified')
    for key, env_key in (('run_id', 'GITHUB_RUN_ID'), ('run_attempt', 'GITHUB_RUN_ATTEMPT')):
        value = environment.get(env_key, '')
        if re.fullmatch(r'[1-9][0-9]{0,19}', value):
            metadata[key] = value
        else:
            errors.append('execution_identity_unqualified')
    event = environment.get('GITHUB_EVENT_NAME')
    if event in {'push', 'pull_request', 'schedule', 'workflow_dispatch'}:
        metadata['event'] = event
    else:
        errors.append('execution_event_unqualified')
    ref = environment.get('GITHUB_REF')
    try:
        if not isinstance(ref, str) or not ref.startswith('refs/'):
            raise ValueError()
        metadata['ref_sha256'] = digest(ref.encode('utf-8', errors='strict'))
    except (ValueError, UnicodeError):
        errors.append('execution_ref_unqualified')
    for key, env_key in (('scanner_outcome', 'DEVSKIM_SCANNER_OUTCOME'), ('upload_outcome', 'DEVSKIM_UPLOAD_OUTCOME')):
        value = environment.get(env_key)
        metadata[key] = value if value in {'success', 'failure', 'cancelled', 'skipped'} else 'unknown'
    return metadata, errors

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    metadata, metadata_errors = execution_metadata(os.environ)
    report, report_hash, report_errors = None, None, []
    try:
        if args.report.is_symlink() or not args.report.is_file() or args.report.stat().st_size > 64 * 1024 * 1024:
            raise Gap('report_input_unavailable')
        raw = args.report.read_bytes()
        report_hash = digest(raw)
        report = json.loads(raw.decode('utf-8', errors='strict'), object_pairs_hook=unique_object, parse_constant=reject_constant)
    except (OSError, ValueError, RecursionError):
        report_errors.append('report_input_unqualified')
    try:
        if metadata['repository_visibility'] != 'public':
            raise Gap('repository_visibility_unqualified')
        source = Source(Path.cwd(), os.environ.get('GITHUB_SHA'))
    except (Gap, OSError, ValueError, subprocess.SubprocessError):
        source = None
    output = inventory(report, source, metadata, report_hash)
    for code in metadata_errors + report_errors:
        add_gap(output['gaps'], code)
    if output['gaps']:
        output['status'] = 'partial'
    try:
        with args.output.open('x', encoding='utf-8') as stream:
            json.dump(output, stream, ensure_ascii=True, indent=2, sort_keys=True)
            stream.write('\n')
    except OSError:
        print('DevSkim inventory could not be retained; review remains blocked.')
        return 1
    print('DevSkim finding inventory: ' + output['status'] + '; ' + str(output['emitted_result_count']) + ' result entries retained.')
    return 0 if output['status'] == 'complete' else 1

if __name__ == '__main__':
    raise SystemExit(main())
