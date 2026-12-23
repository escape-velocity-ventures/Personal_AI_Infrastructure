import os
import tempfile
import unittest

from voice_refs import REPO_REFS_DIR, ref_for


def add(d, name, text):
    open(os.path.join(d, f"{name}.wav"), "wb").close()
    with open(os.path.join(d, f"{name}.txt"), "w") as fh:
        fh.write(text)


class RefFor(unittest.TestCase):
    def test_private_wins_then_repo_then_none(self):
        with tempfile.TemporaryDirectory() as private, tempfile.TemporaryDirectory() as repo:
            add(repo, "a", "repo a")
            add(repo, "b", "repo b")
            add(private, "a", "private a\n")
            dirs = (private, repo)
            self.assertEqual(ref_for("A", dirs), (os.path.join(private, "a.wav"), "private a"))
            self.assertEqual(ref_for("b", dirs), (os.path.join(repo, "b.wav"), "repo b"))
            self.assertIsNone(ref_for("c", dirs))

    def test_recording_without_transcript_is_ignored(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "a.wav"), "wb").close()
            self.assertIsNone(ref_for("a", (d,)))

    def test_aurelia_is_not_in_the_repository(self):
        self.assertIsNotNone(ref_for("tinkerbelle", (REPO_REFS_DIR,)))  # control
        self.assertIsNone(ref_for("aurelia", (REPO_REFS_DIR,)))


if __name__ == "__main__":
    unittest.main()
