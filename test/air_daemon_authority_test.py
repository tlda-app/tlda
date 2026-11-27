"""Portable fixtures for the read-only Air authority inspection; no owner or ACL changes."""
import errno
import hashlib
import importlib.util
import json
import os
import stat
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

src = Path(__file__).resolve().parents[1] / "cli/lib/air-daemon-authority.py"
spec = importlib.util.spec_from_file_location("air_authority", src)
air = importlib.util.module_from_spec(spec)
spec.loader.exec_module(air)

SKIP, ROOT, OTHER = (bytes([n]) * 16 for n in [1, 2, 3])
READ_ACL = [(SKIP, 1, air.READ_DATA)]


def inspect_entry(path, mode=None, *, uid=0, acl=None, readable=True, writable=False):
    directory = path in air.DIRECTORIES
    if mode is None:
        mode = (stat.S_IFDIR | 0o755) if directory else (stat.S_IFREG | (0o600 if path == air.SCHEDULE else 0o644))
    if acl is None:
        acl = READ_ACL if path == air.SCHEDULE else []
    air.check_entry(path, SimpleNamespace(st_mode=mode, st_uid=uid), acl, readable, writable, SKIP, ROOT)


class AirAuthority(unittest.TestCase):
    def setUp(self):
        self.files = dict.fromkeys(air.DIRECTORIES)
        self.files.update({air.HELPER: b"synthetic helper", air.SCHEDULE: b"synthetic schedule"})
        self.pins = {key: hashlib.sha256(self.files[path]).hexdigest()
                     for key, path in (("helperSha256", air.HELPER), ("scheduleSha256", air.SCHEDULE))}
        self.record(self.pins)

    def record(self, pins):
        self.files[air.PINS] = json.dumps({"teachingGuard": pins}).encode()

    def inspect(self, path):
        if path not in self.files:
            raise FileNotFoundError(path)
        inspect_entry(path)
        return self.files[path]

    def test_complete_read_only_snapshot(self):
        before = dict(self.files)
        self.assertEqual(air.audit(self.inspect), self.pins)
        self.assertEqual(before, self.files)

    def test_interrupted_snapshots_report_exact_present_and_missing_without_repair(self):
        contents = self.files.copy()
        installation = [p for p in self.files if p == air.ROOT or air.ROOT in p.parents]
        # Interrupt the synthetic writer after each directory/file publication.
        for position in range(len(installation)):
            with self.subTest(position=position):
                self.files = {p: v for p, v in contents.items() if p not in installation[position:]}
                before = self.files.copy()
                with self.assertRaisesRegex(ValueError, "authority incomplete") as error:
                    air.audit(self.inspect)
                message = str(error.exception)
                present, missing = message.split("; present under fixed root: ")[1].split("; missing: ")
                self.assertEqual(set(present.split(", ")) if present != "(none)" else set(),
                                 set(map(str, installation[:position])))
                self.assertEqual(set(missing.split(", ")), set(map(str, installation[position:])))
                self.assertEqual(self.files, before)

    def test_missing_ancestor_prevents_reads_of_stranded_children(self):
        del self.files[air.ROOT]
        inspect = Mock(side_effect=self.inspect)
        with self.assertRaisesRegex(ValueError, "authority incomplete"):
            air.audit(inspect)
        for path in air.FILES:
            self.assertNotIn((path,), [call.args for call in inspect.call_args_list])

    def test_link_or_wrong_ownership_refuses_before_descendant_reads(self):
        for change in ({"mode": stat.S_IFLNK | 0o777}, {"uid": 501}, {"mode": stat.S_IFDIR | 0o775},
                       {"acl": [(OTHER, 1, 4)]}, {"acl": [(SKIP, 1, 1 << 12)]}):
            with self.subTest(change=change):
                visited = []
                def inspect(path):
                    visited.append(path)
                    if path == air.ROOT.parent:
                        inspect_entry(path, **change)
                    return self.inspect(path)
                with self.assertRaises(ValueError):
                    air.audit(inspect)
                self.assertEqual(visited[-1], air.ROOT.parent)
                self.assertNotIn(air.HELPER, visited)

    def test_each_file_requires_regular_root_owned_readable_nonwritable_input(self):
        for path in air.FILES:
            for change in ({"uid": 501}, {"writable": True}, {"readable": False}, {"mode": stat.S_IFLNK | 0o777},
                           {"mode": stat.S_IFIFO | 0o644}, {"mode": stat.S_IFREG | 0o666}):
                with self.subTest(path=path, change=change), self.assertRaises(ValueError):
                    inspect_entry(path, **change)

    def test_schedule_requires_exact_mode_single_named_read_only_acl(self):
        for acl in ([], [(OTHER, 1, 2)], [(SKIP, 2, 2)], [(SKIP, 1, 6)], [(SKIP, 17, 2)],
                    READ_ACL * 2, READ_ACL + [(OTHER, 1, 2)]):
            with self.subTest(acl=acl), self.assertRaisesRegex(ValueError, "exactly a read-data grant"):
                inspect_entry(air.SCHEDULE, acl=acl)
        with self.assertRaisesRegex(ValueError, "0600"):
            inspect_entry(air.SCHEDULE, stat.S_IFREG | 0o640)
        inspect_entry(air.SCHEDULE)

    def test_reject_other_accounts_write_delete_or_unknown_acl_permissions(self):
        for rights in (4, 16, 32, 64, 256, 1024, 4096, 8192, 1 << 23, 1 << 31):
            with self.subTest(rights=rights), self.assertRaises(ValueError):
                inspect_entry(air.HELPER, acl=[(OTHER, 1, rights)])
        with self.assertRaises(ValueError):
            inspect_entry(air.HELPER, acl=[(OTHER, 3, 4)])
        inspect_entry(air.HELPER, acl=[(OTHER, 1, 2), (OTHER, 2, 4)])

    def test_external_acl_encoding_requires_exact_known_complete_representation(self):
        raw = air.ACL_HEADER.pack(0x012CC16D, 1, 0) + air.ACE.pack(SKIP, 1, air.READ_DATA)
        self.assertEqual(air.decode_acl(raw), READ_ACL)
        for bad in (raw[:-1], raw + b"x", raw[:10], bytes(air.ACL_HEADER.size),
                    air.ACL_HEADER.pack(0x012CC16D, 0, 1024), air.ACL_HEADER.pack(0x012CC16D, 129, 0)):
            with self.subTest(size=len(bad)), self.assertRaises(ValueError):
                air.decode_acl(bad)

    def test_acl_query_errors_are_not_empty_acls_and_access_errors_do_not_prove_denial(self):
        native = object.__new__(air.DarwinAccess)
        def fail(error, result):
            def call(*args):
                air.ctypes.set_errno(error)
                return result
            return call
        native.get_acl = fail(errno.EACCES, None)
        with self.assertRaises(PermissionError):
            native.entries(7)
        native.get_acl = fail(errno.ENOENT, None)
        self.assertEqual(native.entries(7), [])
        native.access = fail(errno.EIO, -1)
        with self.assertRaises(OSError):
            native.allows(air.SCHEDULE, os.W_OK)

    def test_pin_schema_digest_and_no_redirect_through_record_fields(self):
        for pins in ({}, None, {**self.pins, "helper": "../other"}, {**self.pins, "scheduleSha256": None},
                     {**self.pins, "helperSha256": self.pins["helperSha256"].upper()},
                     {**self.pins, "helperSha256": "0" * 64}, {**self.pins, "scheduleSha256": "0" * 64}):
            with self.subTest(pins=pins), self.assertRaises(ValueError):
                self.record(pins)
                air.audit(self.inspect)
        for raw in (b"{}", b"not json", b'{"teachingGuard":{},"teachingGuard":{}}',
                    b'{"teachingGuard":{"helperSha256":1,"helperSha256":2}}'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                self.files[air.PINS] = raw
                air.audit(self.inspect)


if __name__ == "__main__":
    unittest.main(verbosity=2)
