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
            def curl(command, **kwargs):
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
            def interrupted(command, **kwargs):
                Path(command[-1]).write_bytes(b'partial')
                return SimpleNamespace(returncode=28)
            with patch('runtime.subprocess.run', side_effect=interrupted), patch('runtime.time.sleep'):
                with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                    fetch(['https://example.invalid/official'], target, '0' * 64)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_wrong_hash_never_reaches_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'archive'
            def wrong(command, **kwargs):
                Path(command[-1]).write_bytes(b'wrong bytes')
                return SimpleNamespace(returncode=0)
            with patch('runtime.subprocess.run', side_effect=wrong):
                with self.assertRaisesRegex(RuntimeError, 'Checksum mismatch'):
                    fetch(['https://example.invalid/official'], target, '0' * 64)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_transient_http_and_reset_retry_with_backoff_then_verify(self):
        body = b'complete verified archive'
        for failures in [[(22, '503'), (22, '502')], [(56, '000'), (18, '200')], [(22, '408'), (22, '429')]]:
            with self.subTest(failures=failures), tempfile.TemporaryDirectory() as directory:
                target = Path(directory) / 'archive'
                replies = iter(failures + [(0, '200')])
                def curl(command, **kwargs):
                    code, status = next(replies)
                    Path(command[-1]).write_bytes(body if code == 0 else b'partial')
                    return SimpleNamespace(returncode=code, stdout=status)
                with patch('runtime.subprocess.run', side_effect=curl) as download, patch('runtime.time.sleep') as sleep:
                    fetch(['https://example.invalid/official'], target, hashlib.sha256(body).hexdigest())
                    self.assertEqual(download.call_count, 3)
                    self.assertEqual([call.args[0] for call in sleep.call_args_list], [1, 2])
                self.assertEqual(target.read_bytes(), body)

    def test_persistent_503_stops_after_three_attempts_without_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'archive'
            with patch('runtime.subprocess.run', return_value=SimpleNamespace(returncode=22, stdout='503')) as download, patch('runtime.time.sleep') as sleep:
                with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                    fetch(['https://example.invalid/official'], target, '0' * 64)
                self.assertEqual(download.call_count, 3)
                self.assertEqual(sleep.call_count, 2)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_404_uses_fallback_without_retry_and_bad_hash_never_retries(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'archive'
            def curl(command, **kwargs):
                Path(command[-1]).write_bytes(b'bad hash')
                return SimpleNamespace(returncode=22 if 'missing' in command[-3] else 0, stdout='404')
            with patch('runtime.subprocess.run', side_effect=curl) as download, patch('runtime.time.sleep') as sleep:
                with self.assertRaisesRegex(RuntimeError, 'Checksum mismatch'):
                    fetch(['https://example.invalid/missing', 'https://example.invalid/fallback'], target, '0' * 64)
                self.assertEqual(download.call_count, 2)
                sleep.assert_not_called()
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
