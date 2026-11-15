import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HELPER = str(Path(__file__).with_name('foreground.py'))


class ForegroundTest(unittest.TestCase):
    def test_exited_orphan_reaped_while_primary_is_running(self):
        with tempfile.TemporaryDirectory() as directory:
            pids = Path(directory) / 'pids'
            code = '''import os,sys,time
pid=os.fork()
if pid == 0:
 pid=os.fork()
 if pid == 0:
  with open(sys.argv[1],'w') as f:f.write(str(os.getpid()))
  os._exit(0)
 os._exit(0)
os.waitpid(pid,0)
time.sleep(30)
'''
            process = subprocess.Popen([sys.executable, HELPER, sys.executable, '-c', code, str(pids)])
            try:
                deadline = time.monotonic() + 5
                while not pids.exists() and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertTrue(pids.exists())
                orphan = int(pids.read_text())
                while Path(f'/proc/{orphan}').exists() and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertFalse(Path(f'/proc/{orphan}').exists())
                self.assertIsNone(process.poll(), 'primary should still be running')
            finally:
                process.terminate()
                process.wait(timeout=8)

    def run_orphans(self, terminate=False):
        with tempfile.TemporaryDirectory() as directory:
            pids = Path(directory) / 'pids'
            # Real double fork: the grandchild survives its original parents.
            code = '''import os,sys,time,signal
path=sys.argv[1]
pid=os.fork()
if pid == 0:
 pid=os.fork()
 if pid == 0:
  signal.signal(signal.SIGTERM,signal.SIG_IGN)
  with open(path,'w') as f:f.write(str(os.getpid()))
  while True:time.sleep(.05)
 os._exit(0)
os.waitpid(pid,0)
while not os.path.exists(path):time.sleep(.01)
'''
            code += 'time.sleep(30)' if terminate else 'sys.exit(17)'
            process = subprocess.Popen([sys.executable, HELPER, sys.executable, '-c', code, str(pids)])
            try:
                deadline = time.monotonic() + 5
                while not pids.exists() and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertTrue(pids.exists())
                orphan = int(pids.read_text())
                if terminate:
                    process.send_signal(signal.SIGTERM)
                result = process.wait(timeout=8)
                self.assertEqual(result, 143 if terminate else 17)
                self.assertFalse(Path(f'/proc/{orphan}').exists(), 'adopted orphan was not reaped')
                self.assertFalse(Path(f'/proc/{process.pid}').exists(), 'supervisor was not reaped')
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()

    def test_abnormal_exit_reaps_stubborn_double_fork(self):
        self.run_orphans()

    def test_signal_reaps_stubborn_double_fork(self):
        self.run_orphans(terminate=True)


if __name__ == '__main__':
    unittest.main()
