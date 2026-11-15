import hashlib
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch
from runtime import fetch


class DownloadsTest(unittest.TestCase):
    def test_verified_archive_is_published_atomically_and_cache_is_reused(self):
        body = b'archive bytes'
        digest = hashlib.sha256(body).hexdigest()
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'archive'
            def curl(command):
                self.assertFalse(target.exists())
                self.assertIn('--proto-redir', command)
                Path(command[-1]).write_bytes(body)
                return SimpleNamespace(returncode=0)
            with patch('runtime.subprocess.run', side_effect=curl) as download:
                fetch(['https://example.invalid/official'], target, digest)
                fetch(['https://example.invalid/official'], target, digest)
                self.assertEqual(download.call_count, 1)
            self.assertEqual(target.read_bytes(), body)
            self.assertEqual(list(Path(directory).iterdir()), [target])

    def test_interrupted_download_leaves_no_final_or_temporary_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'archive'
            def interrupted(command):
                Path(command[-1]).write_bytes(b'partial')
                return SimpleNamespace(returncode=28)
            with patch('runtime.subprocess.run', side_effect=interrupted):
                with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                    fetch(['https://example.invalid/official'], target, '0' * 64)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_wrong_hash_never_reaches_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'archive'
            def wrong(command):
                Path(command[-1]).write_bytes(b'wrong bytes')
                return SimpleNamespace(returncode=0)
            with patch('runtime.subprocess.run', side_effect=wrong):
                with self.assertRaisesRegex(RuntimeError, 'Checksum mismatch'):
                    fetch(['https://example.invalid/official'], target, '0' * 64)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_existing_corrupt_cache_fails_without_overwriting(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'archive'
            target.write_bytes(b'preserve')
            with patch('runtime.subprocess.run') as download:
                with self.assertRaisesRegex(RuntimeError, 'existing cache'):
                    fetch(['https://example.invalid/official'], target, '0' * 64)
                download.assert_not_called()
            self.assertEqual(target.read_bytes(), b'preserve')


if __name__ == '__main__':
    unittest.main()
