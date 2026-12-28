import json
import unittest
from codacy_sqlfluff_diagnostic import classify


class NativeSQLFluffDiagnosticTest(unittest.TestCase):
    def test_native_inventory_and_completion(self):
        def row(path, violations=()):
            return {'filepath': path, 'violations': list(violations), 'statistics': {
                'source_chars': 8, 'templated_chars': 8, 'segments': 5, 'raw_segments': 3}}

        a, b = row('a.sql'), row('b.sql')
        finding = row('b.sql', [{'code': 'LT01', 'warning': False}])
        warning = row('b.sql', [{'code': 'LT01', 'warning': True}])
        parse = row('b.sql', [{'code': 'PRS', 'warning': False}])
        cases = [
            ('clean', [a, b], 0, (2, 0, 0)),
            ('finding', [a, finding], 1, (2, 1, 0)),
            ('warning', [a, warning], 0, (2, 1, 0)),
            ('parse', [a, parse], 1, (2, 1, 1)),
            ('missing clean file', [finding], 1, None),
            ('duplicate', [a, a, b], 0, None),
            ('foreign', [a, row('c.sql')], 0, None),
            ('failure', [a, b], 2, None),
            ('false success', [a, finding], 0, None),
            ('false failure', [a, b], 1, None),
            ('missing stats', [a, {'filepath': 'b.sql', 'violations': []}], 0, None),
            ('invalid warning', [a, row('b.sql', [{'code': 'LT01'}])], 1, None),
        ]
        for name, records, status, expected in cases:
            with self.subTest(name=name):
                if expected is None:
                    with self.assertRaises(ValueError):
                        classify({'a.sql', 'b.sql'}, json.dumps(records), status)
                else:
                    self.assertEqual(expected, classify({'a.sql', 'b.sql'}, json.dumps(records), status))


    def test_rejects_ambiguous_native_json(self):
        stats = '"statistics":{"source_chars":8,"templated_chars":8,"segments":5,"raw_segments":3}'
        clean = '{"filepath":"a.sql","violations":[],' + stats + '}'
        cases = [
            ('duplicate violations', clean.replace('"violations":[]', '"violations":[{"code":"PRS","warning":false}],"violations":[]'), 0),
            ('duplicate filepath', clean.replace('"filepath":"a.sql"', '"filepath":"foreign.sql","filepath":"a.sql"'), 0),
            ('duplicate code', clean.replace('[]', '[{"code":"PRS","code":"LT01","warning":false}]'), 1),
            ('duplicate warning', clean.replace('[]', '[{"code":"LT01","warning":false,"warning":true}]'), 0),
            ('duplicate statistics', clean.replace(stats, '"statistics":{"source_chars":-1},' + stats), 0),
            ('nonstandard constant', clean[:-1] + ',"metadata":NaN}', 0),
        ]
        for name, record, status in cases:
            with self.subTest(name=name):
                with self.assertRaises(ValueError):
                    classify({'a.sql'}, '[' + record + ']', status)


if __name__ == '__main__':
    unittest.main()
