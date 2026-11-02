import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("texsync_url", Path(__file__).parents[1] / "scripts/texsync-url.py")
handler = importlib.util.module_from_spec(spec)
spec.loader.exec_module(handler)


class SourceEditorAddressTests(unittest.TestCase):
    def test_encoded_path_and_position(self):
        self.assertEqual(handler.source_address("texsync://file/work/a%20b%23c.qmd:42:7"), ("/work/a b#c.qmd", "42", "7"))
        self.assertEqual(handler.source_address("texsync://file/work/slides.qmd:42"), ("/work/slides.qmd", "42", None))
        for bad in ["https://file/work/a:3", "texsync://file/work/a:0", "texsync://file/work/a"]:
            with self.assertRaises(ValueError):
                handler.source_address(bad)

    def test_local_and_mounted_checkout(self):
        mounts = "example.invalid:/remote/home on /local/mount (nfs, nodev, nosuid)"
        source = "/remote/home/work/deck.qmd"
        self.assertEqual(handler.mounted_source(source, mounts, exists=lambda path: path == source), source)
        self.assertEqual(handler.mounted_source(source, mounts, "example.invalid", lambda path: path == "/local/mount/work/deck.qmd"), "/local/mount/work/deck.qmd")
        with self.assertRaises(ValueError):
            handler.mounted_source("/remote/home-other/work/deck.qmd", mounts, "example.invalid", lambda path: path.startswith("/local/"))
        with self.assertRaises(ValueError):
            handler.mounted_source(source, mounts, "example.invalid", lambda path: False)

    def test_wrong_host_same_path_and_missing_pin_do_not_resolve(self):
        mounts = "wrong.invalid:/remote on /wrong (nfs, nodev)"
        exists = lambda path: path in ["/remote/file.qmd", "/wrong/file.qmd"]
        with self.assertRaises(ValueError):
            handler.mounted_source("/remote/file.qmd", mounts, "owner.invalid", exists)
        with self.assertRaises(ValueError):
            handler.mounted_source("/remote/file.qmd", mounts, exists=lambda path: path == "/wrong/file.qmd")
        mounts += "\nowner.invalid:/remote on /right (nfs, nodev)"
        self.assertEqual(handler.mounted_source("/remote/file.qmd", mounts, "owner.invalid", lambda path: path in ["/remote/file.qmd", "/wrong/file.qmd", "/right/file.qmd"]), "/right/file.qmd")

    def test_ambiguous_mounts_are_not_guessed(self):
        mounts = "owner.invalid:/remote on /one (nfs, nodev)\nowner.invalid:/remote on /two (nfs, nodev)"
        with self.assertRaises(ValueError):
            handler.mounted_source("/remote/file.qmd", mounts, "owner.invalid", lambda path: path in ["/one/file.qmd", "/two/file.qmd"])

    def test_editor_receives_line_and_column_as_one_argument(self):
        self.assertEqual(handler.editor_arguments("/bin/zed", "/a b.qmd", "42", "7"), ["/bin/zed", "/a b.qmd:42:7"])
        self.assertEqual(handler.editor_arguments("/bin/code", "/a b.qmd", "42", "7"), ["/bin/code", "-g", "/a b.qmd:42:7"])
        self.assertEqual(handler.editor_arguments("nvim", "/a b.qmd", "42", "7"), ["nvim", "+call cursor(42,7)", "/a b.qmd"])


if __name__ == "__main__":
    unittest.main()
