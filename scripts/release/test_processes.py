"""Release supervisors must reap stopped daemons while their command is running."""
import os
import subprocess
import sys
import unittest

import capture
import signing


# Model CCM: a short-lived launcher starts a daemon, then a later command
# signals it and waits for its PID to disappear before continuing.
STOP_DAEMON = r'''
import os, signal, subprocess, sys, time
launcher = ''' + repr('''
import subprocess, sys
daemon = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],
                          start_new_session=True,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL)
print(daemon.pid)
''') + r'''
pid = int(subprocess.check_output([sys.executable, '-c', launcher], text=True))
mode = sys.argv[1] if len(sys.argv) > 1 else ''
if mode == 'leave-running':
    print(pid, flush=True)
    sys.exit(7)
if mode == 'close-output':
    os.close(1)
    os.close(2)
os.kill(pid, signal.SIGTERM)
deadline = time.monotonic() + 3
while time.monotonic() < deadline:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        if mode != 'close-output':
            print('daemon reaped', flush=True)
        sys.exit(7)
    time.sleep(0.01)
if mode != 'close-output':
    print('stopped daemon still has a PID', flush=True)
sys.exit(19)
'''


@unittest.skipUnless(sys.platform == 'linux', 'Linux process supervision')
class ProcessTests(unittest.TestCase):
    def test_capture_reaps_daemon_before_command_exits(self):
        for mode in ('', 'close-output'):
            with self.subTest(mode=mode), subprocess.Popen(
                    [sys.executable, '-c', 'raise SystemExit(23)']) as unrelated:
                status, streams = capture.capture([sys.executable, '-c', STOP_DAEMON, mode],
                                                  dict(os.environ), [])
                self.assertEqual(status, 7, streams)
                expected = b'' if mode == 'close-output' else b'daemon reaped\n'
                self.assertEqual(streams['stdout'], expected)
                self.assertEqual(unrelated.wait(), 23)

    def test_execute_reaps_daemon_before_command_exits(self):
        with subprocess.Popen([sys.executable, '-c', 'raise SystemExit(23)']) as unrelated:
            status = signing.execute([sys.executable, '-c', STOP_DAEMON], dict(os.environ))
            self.assertEqual(status, 7)
            self.assertEqual(unrelated.wait(), 23)

    def test_capture_still_cleans_daemon_after_command_exits(self):
        status, streams = capture.capture([sys.executable, '-c', STOP_DAEMON, 'leave-running'],
                                          dict(os.environ), [])
        self.assertEqual(status, 7, streams)
        pid = int(streams['stdout'])
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)


if __name__ == '__main__':
    unittest.main()
