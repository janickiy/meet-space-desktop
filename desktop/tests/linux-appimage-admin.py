"""Non-privileged tests. All writes and the mock policy loader stay under a temporary root."""

import hashlib
import pathlib
import runpy
import tempfile
import unittest
from unittest.mock import patch

Path = pathlib.Path
admin = runpy.run_path(str(Path(__file__).parents[1] / 'scripts/install-linux-appimage.py'))
api = admin['install'].__globals__


class PolicyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name).resolve()
        (base / 'opt').mkdir()
        (base / 'etc/apparmor.d').mkdir(parents=True)
        for directory in ('etc', 'etc/apparmor.d', 'opt'):
            (base / directory).chmod(0o755)
        self.directory = base / 'opt/meetspace-desktop-image'
        self.image = self.directory / 'MeetSpace.AppImage'
        self.profile = base / 'etc/apparmor.d/meetspace-desktop-image'
        self.source = base / 'input.AppImage'
        self.source.write_bytes(b'\x7fELF\x02\x01\x01\0AI\x02' + bytes(7) + b'\xb7\x00' + bytes(64))
        self.source.chmod(0o600)
        self.digest = hashlib.sha256(self.source.read_bytes()).hexdigest()
        self.base = base
        self.actions = []
        self.table = base / 'sys/kernel/security/apparmor'
        self.entries = self.table / 'policy/profiles'
        self.entries.mkdir(parents=True)
        self.params = base / 'sys/module/apparmor/parameters'
        self.params.mkdir(parents=True)
        for flag in ('hash_policy', 'export_binary'):
            (self.params / flag).write_text('Y\n')
        self.reference = self.entries / 'reference.1/raw_sha256'
        self.reference.parent.mkdir()
        self.reference.write_text('a' * 64 + '\n')
        self.active = self.entries / 'meetspace-desktop-image.153'
        self.active_names = self.table / 'profiles'
        self.active_names.write_text('')
        mock = patch.dict(
            api, ROOT=base, OWNER=base.stat().st_uid, MACHINE='aarch64', parser=self.parser
        )
        mock.start()
        self.addCleanup(mock.stop)

    def parser(self, action):
        self.assertEqual(self.profile.read_bytes(), api['PROFILE'])
        if action == '-S':
            return b'compiled-policy'
        self.actions.append(action)
        if action == '-a':
            self.active.mkdir()
            (self.active / 'name').write_text('meetspace-desktop-image\n')
            (self.active / 'mode').write_text('unconfined\n')
            (self.active / 'raw_sha256').write_text(
                hashlib.sha256(b'compiled-policy').hexdigest() + '\n'
            )
            self.active_names.write_text('meetspace-desktop-image (unconfined)\n')
        else:
            self.assertEqual(action, '-R')
            for entry in self.active.iterdir():
                entry.unlink()
            self.active.rmdir()
            self.active_names.write_text('')

    def test_kernel_preflight(self):
        for f, invalid in (
            (self.params / 'hash_policy', 'N'),
            (self.params / 'export_binary', 'N'),
            (self.reference, 'not a sha256'),
        ):
            with self.subTest(field=f.name):
                original = f.read_bytes()
                f.write_text(invalid)
                with self.assertRaises((ValueError, OSError)):
                    api['install'](self.source, self.digest)
                self.assertEqual(self.actions, [])
                self.assertFalse(self.profile.exists() or self.directory.exists())
                f.write_bytes(original)

    def test_unknown_after_add_keeps_closed_directory(self):
        def unclear(action):
            data = self.parser(action)
            if action == '-a':
                (self.active / 'raw_sha256').unlink()
            return data

        with patch.dict(api, parser=unclear):
            with self.assertRaisesRegex(OSError, '0700'):
                api['install'](self.source, self.digest)
        self.assertEqual(self.actions, ['-a'])
        self.assertEqual(self.directory.stat().st_mode & 0o7777, 0o700)
        self.assertEqual(self.image.read_bytes(), self.source.read_bytes())
        self.assertEqual(self.profile.read_bytes(), api['PROFILE'])

    def test_failed_directory_publish_does_not_unload_or_discard(self):
        original = Path.chmod

        def refused(path, mode):
            if path == self.directory:
                raise PermissionError("synthetic")
            return original(path, mode)

        with patch.object(Path, 'chmod', refused):
            with self.assertRaisesRegex(OSError, '0700'):
                api['install'](self.source, self.digest)
        self.assertEqual(self.actions, ['-a'])
        self.assertTrue(api['loaded']())
        self.assertEqual(self.directory.stat().st_mode & 0o7777, 0o700)
        self.assertEqual(self.image.read_bytes(), self.source.read_bytes())
        self.assertEqual(self.profile.read_bytes(), api['PROFILE'])

    def test_kernel_identity(self):
        api['install'](self.source, self.digest)
        self.assertTrue(api['loaded']())
        entry = self.active / 'raw_sha256'
        for f, foreign in [
            (entry, '0' * 64),
            (self.active / 'name', 'another'),
            (self.active / 'mode', 'enforce'),
            (self.active_names, ''),
        ]:
            with self.subTest(field=f.name):
                original = f.read_bytes()
                f.write_text(foreign)
                with self.assertRaises((ValueError, OSError)):
                    api['remove'](self.digest)
                self.assertEqual(self.image.read_bytes(), self.source.read_bytes())
                self.assertEqual(self.actions, ['-a'])
                f.write_bytes(original)
        self.parser('-R')
        with self.assertRaises((ValueError, OSError)):
            api['remove'](self.digest)
        self.assertTrue(self.image.exists())
        self.assertEqual(self.actions, ['-a', '-R'])

    def test_rollback_on_removal_failure(self):
        api['install'](self.source, self.digest)
        for failed, method in [
            (self.image, 'unlink'),
            (self.directory, 'rmdir'),
            (self.profile, 'unlink'),
        ]:
            with self.subTest(method=method, path=failed.name):
                orig = getattr(Path, method)

                def refused(item):
                    if item == failed:
                        raise PermissionError('synthetic removal failure')
                    return orig(item)

                with patch.object(Path, method, refused), self.assertRaisesRegex(
                    PermissionError, 'synthetic'
                ):
                    api['remove'](self.digest)
                self.assertTrue(api['loaded']())
                self.assertEqual(self.image.read_bytes(), self.source.read_bytes())
                self.assertEqual(self.image.stat().st_mode & 0o7777, 0o755)
                self.assertEqual(self.profile.read_bytes(), api['PROFILE'])
        api['remove'](self.digest)
        self.assertFalse(api['loaded']() or self.directory.exists() or self.profile.exists())

    def test_kernel_unload_must_take_effect(self):
        api['install'](self.source, self.digest)
        with patch.dict(api, parser=lambda op: b'' if op == '-R' else self.parser(op)):
            with self.assertRaises((OSError, ValueError)):
                api['remove'](self.digest)
        self.assertTrue(api['loaded']() and self.image.exists())
        self.assertEqual(self.image.read_bytes(), self.source.read_bytes())
        api['remove'](self.digest)

    def test_kernel_load_must_take_effect(self):
        with patch.dict(api, parser=lambda op: b''):
            with self.assertRaises((OSError, ValueError)):
                api['install'](self.source, self.digest)
        self.assertFalse(self.directory.exists() or self.profile.exists())

    def test_no_cache(self):
        import subprocess

        with patch.object(subprocess, 'run') as invoke:
            admin['parser']('-S')
        args = invoke.call_args.args[0]
        self.assertEqual(args, ['/usr/sbin/apparmor_parser', '-K', '-S', str(self.profile)])
        self.assertTrue(invoke.call_args.kwargs['check'])

    def test_scoped_profile(self):
        self.assertIn(b'/opt/meetspace-desktop-image/MeetSpace.AppImage ', api['PROFILE'])
        self.assertNotRegex(api['PROFILE'], rb'[*?]|/home/|/tmp/|capability|include ')
        self.assertEqual(api['PROFILE'].count(b'userns,'), 1)
        self.assertNotIn(b'--no-sandbox', api['PROFILE'])

    def test_reversible(self):
        api['install'](self.source, self.digest)
        self.assertEqual(self.image.read_bytes(), self.source.read_bytes())
        self.assertEqual(self.image.stat().st_mode & 0o7777, 0o755)
        self.assertEqual(self.profile.read_bytes(), api['PROFILE'])
        with self.assertRaises(FileExistsError):
            api['install'](self.source, self.digest)
        with self.assertRaises(ValueError):
            api['remove']('0' * 64)
        self.assertEqual(self.actions, ['-a'])
        api['remove'](self.digest)
        self.assertEqual(self.actions, ['-a', '-R'])
        self.assertFalse(self.directory.exists() or self.profile.exists())

    def test_reject_tampering(self):
        for invalid in ('', '0' * 64, 'A' * 64):
            with self.assertRaises(ValueError):
                api['install'](self.source, invalid)
            self.assertFalse(self.directory.exists() or self.profile.exists())
        with patch.dict(api, MACHINE='x86_64'):
            with self.assertRaises(ValueError):
                api['install'](self.source, self.digest)
        api['install'](self.source, self.digest)
        self.profile.write_text('foreign')
        with self.assertRaises(ValueError):
            api['remove'](self.digest)
        self.assertTrue(self.image.exists())
        self.assertEqual(self.profile.read_text(), 'foreign')

    def test_unsafe_input_and_destinations(self):
        link = self.source.with_suffix('.link')
        link.symlink_to(self.source)
        with self.assertRaises(OSError):
            api['install'](link, self.digest)
        self.directory.parent.chmod(0o777)
        with self.assertRaises(ValueError):
            api['install'](self.source, self.digest)
        self.directory.parent.chmod(0o755)
        for link in (self.directory, self.profile):
            link.symlink_to(self.source)
            with self.assertRaises(FileExistsError):
                api['install'](self.source, self.digest)
            self.assertTrue(link.is_symlink())
            link.unlink()
        self.assertFalse(self.directory.exists() or self.profile.exists())
        self.assertEqual(self.actions, [])
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).hexdigest(), self.digest)

    def test_refused_policy_rolls_back(self):
        with patch.dict(api, parser=lambda action: self.fail('mock loader')):
            with self.assertRaisesRegex(AssertionError, 'mock loader'):
                api['install'](self.source, self.digest)
        self.assertFalse(self.directory.exists() or self.profile.exists())


if __name__ == '__main__':
    unittest.main()
