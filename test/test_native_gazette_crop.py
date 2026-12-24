"""Exercise the strict older-page crop without requiring a downloaded PDF."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('stage', Path(__file__).resolve().parents[1] / 'scripts/stage-official-law.py')
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)
MASTHEAD = 'ΕΦΗΜΕΡΙΣ ΤΗΣ ΚΥΒΕΡΝΗΣΕΩΣ (ΤΕΥΧΟΣ ΠΡΩΤΟ)'


class Page:
    rotation = 0
    mediabox = cropbox = (0, 0, 595, 842)

    def __init__(self, fragments):
        self.fragments = fragments

    def get(self, name):
        return None

    def extract_text(self, visitor_text=None):
        if visitor_text:
            for text, y in self.fragments:
                visitor_text(text, (1, 0, 0, 1, 0, 0), (1, 0, 0, 1, 80, y), None, 10)
        return ''.join(text for text, _ in self.fragments)


class NativeGazetteCrop(unittest.TestCase):
    def test_exact_running_header_restores_article_and_body(self):
        page = Page([('Άρθρο 12\n', 760.82), ('Μεταβιβάσεις\n', 749), ('Συνέχεια\n', 760.84),
                     (MASTHEAD, 792.77), (' 5191', 792.77)])
        self.assertEqual(stage.recent.native_body_ceiling(page), 780)
        self.assertEqual(stage.native_page(page, widen=True), 'Άρθρο 12\nΜεταβιβάσεις\nΣυνέχεια')
        self.assertNotIn(MASTHEAD, stage.native_page(page, widen=True))
        self.assertEqual(stage.native_page(page), 'Μεταβιβάσεις')

    def test_header_only_and_unknown_header_stay_in_original_crop(self):
        for page in [Page([(MASTHEAD, 792.77), (' 5191', 792.77)]),
                     Page([('Άρθρο 12\n', 760.82), ('5191', 792.77)]),
                     Page([('Άρθρο 12\n', 760.82), (MASTHEAD, 771.7), (' 5191', 771.7)]),
                     Page([('Άρθρο 12\n', 760.82), (MASTHEAD, 792.77), (' 5191', 792.77), ('Extra', 780)])]:
            self.assertEqual(stage.recent.native_body_ceiling(page), 760)

    def test_wrong_page_geometry_stays_in_original_crop(self):
        page = Page([('Άρθρο 12\n', 760.82), (MASTHEAD, 792.77), (' 5191', 792.77)])
        page.mediabox = (0, 0, 612, 792)
        self.assertEqual(stage.recent.native_body_ceiling(page), 760)

    def test_column_validation_does_not_weaken_original_crop(self):
        body = [(0, 1, 80, 760.82, True), (1, 2, 80, 749, True)]
        self.assertFalse(stage.ordered_columns(body, 595))
        self.assertTrue(stage.ordered_columns(body, 595, 780))
        self.assertFalse(stage.ordered_columns(body + [(2, 3, 80, 792.77, True)], 595, 780))


if __name__ == '__main__':
    unittest.main()
