from pathlib import Path
import tempfile
import unittest

from recall import remember, search


class Recall(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.path = Path(d.name) / "test.db"
        self.revision = 1
        self.rows = []
        for key, bpm, label in [('a', 140, 'Shaker'), ('b', 70, 'Kit'),
                                ('c', 90, 'Brushes'), ('d', None, 'Unknown')]:
            stem = dict(stem_set_id=key, role='drums', method='imported',
                        track_name='Same recording label', display_name=label, available=True)
            self.rows.append(dict(bpm=bpm, match=dict(stems=[stem])))

    def read(self, path, **kwargs):
        if path == 'tracks':
            rows = self.rows if kwargs['q'] == 'drums' else []
            i = kwargs['offset']
            return dict(total=len(rows), items=rows[i:i+1])
        return dict(stem_set_id=path.split('/')[1], role='drums', source=[self.revision],
                    duration_sec=20, bins=40, peaks=[[-.2, .3]] * 40)

    def find(self, **kwargs):
        return search(self.path, self.read, role='drums', **kwargs)

    def test_half_double_paging_and_reference(self):
        r = self.find(bpm=70)
        self.assertEqual(r['missing_tempo'], 1)
        self.assertEqual({m['tempo_factor'] for m in r['matches']}, {.5, 1})
        a = self.find(query='little percussionist', bpm=140)['matches'][0]
        self.assertEqual(a['label'], 'Shaker')
        b, = self.find(reference=a['passage_id'], bpm=140)['matches']
        self.assertEqual((b['label'], b['tempo_factor'], b['profile_cosine']), ('Kit', 2, 1))

    def test_memory_rename_remove_replace(self):
        pid = self.find(query='shaker')['matches'][0]['passage_id']
        remember(self.path, pid, 'gentle swish')
        stem = self.rows[0]['match']['stems'][0]
        stem['display_name'] = 'New name'
        self.assertEqual(self.find(query='swish')['matches'][0]['label'], 'New name')
        stem['available'] = False
        self.assertFalse(self.find(query='swish')['matches'])
        stem['available'] = True
        self.revision += 1
        self.assertFalse(self.find(query='swish')['matches'])
        remember(self.path, pid, 'gentle swish')
        remember(self.path, pid, '')
        self.assertFalse(self.find(query='swish')['matches'])

    def test_missing_reference_and_bad_bounds(self):
        for args in [dict(reference='missing'), dict(bpm=0), dict(tolerance=-1), dict(limit=100)]:
            with self.assertRaises(ValueError):
                self.find(**args)
