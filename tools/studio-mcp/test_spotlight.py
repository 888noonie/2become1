import unittest

from spotlight import exchanges


class SpotlightTest(unittest.TestCase):
    def setUp(self):
        self.waves = {}
        for role, levels in [('bass', [.01, .5]), ('vocals', [.5, .01])]:
            self.waves[role] = dict(stem_set_id='s', role=role, duration_sec=10,
                                    bins=100, peaks=[[-v, v] for v in levels for _ in range(50)])

    def scan(self):
        return exchanges(self.waves, 's', 'bass', 'vocals')['candidates']

    def test_exchange(self):
        hit, = self.scan()
        self.assertAlmostEqual(hit['seconds'], 5, delta=1)
        self.assertEqual(hit['medianPeakDbBeforeAfter']['bass'], [-40, -6])

    def test_both_rise(self):
        self.waves['vocals']['peaks'].reverse()
        self.assertEqual(self.scan(), [])

    def test_missing_and_mismatched(self):
        for field, value in [('duration_sec', 12), ('role', 'other'), ('peaks', [])]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                original = self.waves['bass'][field]
                self.waves['bass'][field] = value
                try:
                    self.scan()
                finally:
                    self.waves['bass'][field] = original
