"""Read-only Darwin inspection for the fixed Air testing daemon authority.

Run only from the unprivileged app. Nothing here provisions a directory,
loads the teaching evaluator, or changes ACLs or file contents.
"""
import ctypes
import errno
import hashlib
import json
import os
import pwd
import re
import stat
import struct
import sys
from pathlib import Path

ROOT = Path("/Library/Application Support/tlda/air-daemon/testing")
HELPER = ROOT / "bin/teaching-window.mjs"
SCHEDULE = ROOT / "config/teaching-windows.json"
PINS = ROOT / "config/deploy.json"
FILES = (HELPER, SCHEDULE, PINS)
DIRECTORIES = (*reversed(ROOT.parents), ROOT, HELPER.parent, PINS.parent)
# Darwin sys/acl.h and sys/kauth.h. acl_copy_ext() produces big-endian fields.
ACL_HEADER = struct.Struct(">I32xII")
ACE = struct.Struct(">16sII")
READ_DATA = 1 << 1
READ_ONLY = READ_DATA | (1 << 3) | (1 << 7) | (1 << 9) | (1 << 11) | (1 << 20)


def decode_acl(raw):
    if len(raw) < ACL_HEADER.size:
        raise ValueError("incomplete Darwin ACL header")
    magic, count, flags = ACL_HEADER.unpack_from(raw)
    if magic != 0x012CC16D or flags not in (0, 1 << 17) or count > 128:
        raise ValueError("unsupported Darwin ACL header")
    if len(raw) != ACL_HEADER.size + ACE.size * count:
        raise ValueError("incomplete Darwin ACL entries")
    return list(ACE.iter_unpack(raw[ACL_HEADER.size:]))


class DarwinAccess:
    def __init__(self):
        libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)

        def bind(name, result, *args):
            fn = getattr(libc, name)
            fn.restype, fn.argtypes = result, args
            return fn

        ptr, integer, size = ctypes.c_void_p, ctypes.c_int, ctypes.c_ssize_t
        self.get_acl = bind("acl_get_fd", ptr, integer)
        self.free = bind("acl_free", integer, ptr)
        self.size = bind("acl_size", size, ptr)
        self.copy = bind("acl_copy_ext", size, ptr, ptr, size)
        self.access = bind("access", integer, ctypes.c_char_p, integer)
        uid_to_uuid = bind("mbr_uid_to_uuid", integer, ctypes.c_uint32, ptr)
        self.skip_uuid = self.uid_uuid(uid_to_uuid, 501)
        self.root_uuid = self.uid_uuid(uid_to_uuid, 0)

    @staticmethod
    def uid_uuid(convert, uid):
        buf = ctypes.create_string_buffer(16)
        if convert(uid, buf) != 0:
            raise ValueError(f"could not resolve ACL identity for UID {uid}")
        return buf.raw

    def entries(self, fd):
        ctypes.set_errno(0)
        acl = self.get_acl(fd)
        if acl is None:
            # acl_get_fd works on an already-open descriptor. Darwin's
            # filesec_get_property reports ENOENT for an absent ACL property.
            error = ctypes.get_errno()
            if error == errno.ENOENT:
                return []
            raise OSError(error, "could not read Darwin ACL")
        try:
            size = self.size(acl)
            if not ACL_HEADER.size <= size <= ACL_HEADER.size + 128 * ACE.size:
                raise ValueError("unreadable Darwin ACL size")
            buf = ctypes.create_string_buffer(size)
            if self.copy(buf, acl, size) != size:
                raise ValueError("could not read complete Darwin ACL")
            return decode_acl(buf.raw)
        finally:
            self.free(acl)

    def allows(self, path, mode):
        if self.access(os.fsencode(path), mode) == 0:
            return True
        error = ctypes.get_errno()
        if error in (errno.EACCES, errno.EROFS):
            return False
        raise OSError(error, f"cannot establish access for {path}")


def check_entry(path, st, acl, readable, writable, skip_uuid, root_uuid):
    directory = path in DIRECTORIES
    if not (stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode)):
        raise ValueError(f"{path}: wrong file type")
    if st.st_uid != 0 or st.st_mode & 0o022 or writable or not readable:
        raise ValueError(f"{path}: requires root ownership, owner access and no non-root writes")
    if path == SCHEDULE:
        if stat.S_IMODE(st.st_mode) != 0o600 or acl != [(skip_uuid, 1, READ_DATA)]:
            raise ValueError(f"{path}: expected 0600 and exactly a read-data grant to UID 501")
        return
    for principal, flags, rights in acl:
        # Denies confer no rights. A grant to any other principal must contain
        # only known read/search rights. Reject unknown ACE types and flags.
        kind = flags & 0xF
        if flags & ~0x1FF or kind not in (1, 2):
            raise ValueError(f"{path}: unsupported ACL entry")
        if kind == 1 and principal != root_uuid and rights & ~READ_ONLY:
            raise ValueError(f"{path}: ACL grants non-root write or unknown rights")


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate deployment JSON field")
        result[key] = value
    return result


def audit(inspect):
    present, missing, contents = [], [], {}
    # Inspect each ancestor before any descendant. Never open a child through
    # a missing, linked or untrusted parent. Missing siblings remain reportable.
    for path in (*DIRECTORIES, *FILES):
        if path.parent in missing:
            missing.append(path)
            continue
        try:
            contents[path] = inspect(path)
        except FileNotFoundError:
            missing.append(path)
            continue
        present.append(path)
    if missing:
        found = ", ".join(str(p) for p in present if p == ROOT or ROOT in p.parents)
        absent = ", ".join(map(str, missing))
        raise ValueError(f"authority incomplete; present under fixed root: {found or '(none)'}; missing: {absent}")
    record = json.loads(contents[PINS], object_pairs_hook=unique_fields)
    pins = record.get("teachingGuard") if isinstance(record, dict) else None
    if not isinstance(pins, dict) or pins.keys() != {"helperSha256", "scheduleSha256"}:
        raise ValueError("deployment teachingGuard must contain exactly the two SHA-256 pins")
    for name, path in (("helperSha256", HELPER), ("scheduleSha256", SCHEDULE)):
        if not isinstance(pins[name], str) or not re.fullmatch("[0-9a-f]{64}", pins[name]):
            raise ValueError(f"invalid deployment pin {name}")
        if hashlib.sha256(contents[path]).hexdigest() != pins[name]:
            raise ValueError(f"{path}: bytes differ from the installed deployment pin")
    return pins


def installed_pins():
    if (sys.platform != "darwin" or os.getuid() != 501 or os.geteuid() != 501
            or os.getgid() != os.getegid() or pwd.getpwuid(501).pw_name != "skip"):
        raise ValueError("inspection requires the unprivileged Air owner (Skip, UID 501) on Darwin")
    native = DarwinAccess()

    def inspect(path):
        st = path.lstat()
        directory = path in DIRECTORIES
        if stat.S_ISLNK(st.st_mode) or not (stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode)):
            raise ValueError(f"{path}: refused symlink or wrong file type")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            opened = os.fstat(fd)
            if not os.path.samestat(st, opened):
                raise ValueError(f"{path}: replaced during inspection")
            # sys/unistd.h: require extended security on a non-opaque volume
            # and the effective right to read permissions (_RPERM_OK).
            if os.fpathconf(fd, 13) != 1 or os.fpathconf(fd, 14) != 0 or not native.allows(path, 1 << 19):
                raise ValueError(f"{path}: cannot establish native ACL visibility")
            check_entry(path, opened, native.entries(fd),
                        native.allows(path, os.R_OK | (os.X_OK if directory else 0)),
                        native.allows(path, os.W_OK), native.skip_uuid, native.root_uuid)
            if not directory:
                with os.fdopen(fd, "rb", closefd=False) as stream:
                    return stream.read()
        finally:
            os.close(fd)

    return audit(inspect)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 1:
            raise ValueError("the authority location is fixed")
        print(json.dumps(installed_pins()))
    except (OSError, ValueError, KeyError, AttributeError) as error:
        sys.exit(f"Air authority inspection refused: {error}")
