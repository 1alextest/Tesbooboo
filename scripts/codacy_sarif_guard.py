"""Reject inconsistent references and lossy counts in the pinned Codacy 7.10.4 SARIF format.

This checks references and GitHub publication counts, not full schema,
compressed size, ingestion or coverage.
The pinned formatter emits driver-local ruleId/ruleIndex pairs and one
physical location with an exact run-local artifact index/URI for every result.
"""

import json
import sys
from pathlib import Path


def optional_list(obj, key):
    if not isinstance(obj, dict):
        raise ValueError('invalid SARIF object')
    value = obj.get(key, [])
    if not isinstance(value, list):
        raise ValueError('invalid SARIF collection')
    return value


def validate_rule_tags(rules):
    for rule in rules:
        if not isinstance(rule, dict):
            raise ValueError('invalid SARIF rule descriptor')
        properties = rule.get('properties', {})
        if len(optional_list(properties, 'tags')) > 10:
            raise ValueError('GitHub SARIF rule tag retention limit exceeded')


def validate(report):
    if not isinstance(report, dict) or report.get('version') != '2.1.0':
        raise ValueError('invalid SARIF version')
    runs = report.get('runs')
    if not isinstance(runs, list) or not runs:
        raise ValueError('no SARIF runs')
    # GitHub rejects reports above 20 runs and 25,000 rules per run,
    # and retains only 5,000 results per run. Refuse instead of losing findings.
    if len(runs) > 20:
        raise ValueError('GitHub SARIF run limit exceeded')
    for run_number, run in enumerate(runs):
        try:
            rules = run['tool']['driver']['rules']
            results = run['results']
            invocations = run['invocations']
            artifacts = run['artifacts']
            if not all(isinstance(collection, list) for collection in (rules, results, artifacts)):
                raise ValueError('invalid rules, results or artifacts collection')
            extensions = optional_list(run['tool'], 'extensions')
            if len(extensions) > 100:
                raise ValueError('GitHub SARIF tool extension limit exceeded')
            extension_rules = [rule for extension in extensions
                               for rule in optional_list(extension, 'rules')]
            validate_rule_tags(rules + extension_rules)
            if len(rules) + len(extension_rules) > 25000:
                raise ValueError('GitHub SARIF rule limit exceeded')
            if len(results) > 5000:
                raise ValueError('GitHub SARIF result retention limit exceeded')
            if not isinstance(invocations, list) or not invocations or any(
                i['executionSuccessful'] is not True for i in invocations
            ):
                raise ValueError('unsuccessful or absent invocation')
            ids = [rule['id'] for rule in rules]
            if any(not isinstance(i, str) or not i for i in ids) or len(set(ids)) != len(ids):
                raise ValueError('invalid or duplicate rule descriptor')
            uris = []
            for artifact in artifacts:
                location = artifact['location']
                uri = location['uri']
                # The pinned producer emits only a URI, not an alias or base ID.
                if not isinstance(uri, str) or not uri or 'uriBaseId' in location or 'index' in location:
                    raise ValueError('invalid artifact identity')
                uris.append(uri)
            if len(set(uris)) != len(uris):
                raise ValueError('duplicate artifact identity')
            for result_number, result in enumerate(results):
                flow_locations = sum(
                    len(optional_list(thread_flow, 'locations'))
                    for code_flow in optional_list(result, 'codeFlows')
                    for thread_flow in optional_list(code_flow, 'threadFlows')
                )
                if flow_locations > 1000:
                    raise ValueError('GitHub SARIF thread flow retention limit exceeded')
                if 'rule' in result:
                    raise ValueError('alternate rule reference outside pinned profile')
                index = result['ruleIndex']
                rule_id = result['ruleId']
                if type(index) is not int or not 0 <= index < len(ids) or ids[index] != rule_id:
                    raise ValueError(f'inconsistent rule reference at result {result_number}')
                locations = result['locations']
                if not isinstance(locations, list) or len(locations) != 1:
                    raise ValueError('expected one physical location in pinned profile')
                location = locations[0]['physicalLocation']['artifactLocation']
                artifact_index = location['index']
                if (type(artifact_index) is not int or not 0 <= artifact_index < len(uris)
                        or location['uri'] != uris[artifact_index] or 'uriBaseId' in location):
                    raise ValueError(f'inconsistent artifact reference at result {result_number}')
        except (KeyError, TypeError) as error:
            raise ValueError(f'malformed Codacy run {run_number}') from error
        except ValueError as error:
            raise ValueError(f'Codacy run {run_number}: {error}') from error


def unique_object(pairs):
    """Reject ambiguous JSON members before semantic reference validation."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate JSON member')
        result[key] = value
    return result


def reject_constant(_value):
    raise ValueError('nonstandard JSON constant')


def main():
    if len(sys.argv) != 2:
        raise SystemExit('Expected the Codacy SARIF report path')
    try:
        validate(json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'),
                            object_pairs_hook=unique_object, parse_constant=reject_constant))
    except (OSError, UnicodeError, ValueError):
        # Never print report content, rule identifiers, or arbitrary paths.
        print('Codacy SARIF reference or count validation failed; refusing upload.', file=sys.stderr)
        return 1
    print('Codacy SARIF reference and count validation passed (not coverage evidence).')
    return 0


if __name__ == '__main__':
    sys.exit(main())
