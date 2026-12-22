"""Optional, explicit administrator integration for a trusted MeetSpace test image on Ubuntu 24.04.

No part of this script runs from the AppImage, package builder or app. The administrator
must authenticate the input, digest and script independently. No in-place updates.
"""
import hashlib
import os
import re
import stat
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path

ROOT = Path("/")
OWNER = 0
MACHINE = os.uname().machine
DIRECTORY = "opt/meetspace-desktop-image"
IMAGE = "MeetSpace.AppImage"
POLICY = "etc/apparmor.d/meetspace-desktop-image"
# Ubuntu's named profile pattern. The only grant is userns for this exact
# root-managed image. Never target a FUSE mount or a user writable directory.
PROFILE = b"""abi <abi/4.0>,
profile meetspace-desktop-image /opt/meetspace-desktop-image/MeetSpace.AppImage flags=(unconfined) {
  userns,
}
"""


def parser(action):
    return subprocess.run(
        ["/usr/sbin/apparmor_parser", "-K", action, str(ROOT / POLICY)],
        cwd="/", env={"PATH": "/usr/sbin:/usr/bin"}, stdout=subprocess.PIPE, check=True,
    ).stdout


def require_hash_support():
    """Do not add a profile without a means to authenticate the compiled result."""
    params = ROOT / "sys/module/apparmor/parameters"
    for flag in ("hash_policy", "export_binary"):
        if (params / flag).read_text().strip() != "Y":
            raise OSError("AppArmor policy export and hashing must already be available")
    for profile in (ROOT / "sys/kernel/security/apparmor/policy/profiles").iterdir():
        try:
            digest = (profile / "raw_sha256").read_text().strip()
        except (FileNotFoundError, PermissionError):
            continue
        if re.fullmatch(r"[a-f0-9]{64}", digest):
            return
    raise OSError("No readable raw_sha256 under AppArmor securityfs; cannot verify a new profile")


def loaded():
    """Trust only the expected active Ubuntu policy, not a matching filename."""
    table = ROOT / "sys/kernel/security/apparmor"
    name = Path(POLICY).name
    rows = [line for line in (table / "profiles").read_text().splitlines()
            if line.startswith(name + " (")]
    matches = [p for p in (table / "policy/profiles").iterdir()
               if re.fullmatch(re.escape(name) + r"\.[0-9]+", p.name)]
    if not rows and not matches:
        return False
    if len(matches) != 1 or rows != [name + " (unconfined)"]:
        raise ValueError("Ambiguous AppArmor profile")
    p = matches[0]
    if ((p / "name").read_text().strip() != name
            or (p / "mode").read_text().strip() != "unconfined"
            or (p / "raw_sha256").read_text().strip() != hashlib.sha256(parser("-S")).hexdigest()):
        raise ValueError("AppArmor profile differs from this installation")
    return True


def load(action):
    parser(action)
    if loaded() != (action == "-a"):
        raise OSError("AppArmor did not apply the requested profile change")


def protected(path, directory=False):
    """Refuse writable parents and symlinks, including dangling links."""
    current = ROOT
    for component in ("", *path.relative_to(ROOT).parts):
        if component == "..":
            raise ValueError("Parent traversal is forbidden")
        current /= component
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise OSError("Symbolic links are forbidden")
        if info.st_uid != OWNER or info.st_mode & 0o022:
            raise ValueError("Use administrator-owned files and directories without group or public write access")
        if directory or current != path:
            if not stat.S_ISDIR(info.st_mode):
                raise OSError("Expected an ordinary directory")
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise OSError("Expected an ordinary file without links")


def verify(path, expected):
    protected(path)
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        header = stream.read(20)
        machine = int.from_bytes(header[18:20], "little")
        if (header[:6] != b"\x7fELF\x02\x01" or header[8:11] != b"AI\x02"
                or machine != {"aarch64": 183, "x86_64": 62}.get(MACHINE)):
            raise ValueError("Expected a native type 2 AppImage")
        digest.update(header)
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if not re.fullmatch("[a-f0-9]{64}", expected) or digest.hexdigest() != expected:
        raise ValueError("AppImage SHA-256 mismatch")


def write_image(stream, image, expected):
    with ExitStack() as cleanup:
        with image.open("xb") as target:
            cleanup.callback(image.unlink)
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                target.write(chunk)
        verify(image, expected)
        image.chmod(0o755)
        cleanup.pop_all()


def install(source, expected):
    directory, policy = ROOT / DIRECTORY, ROOT / POLICY
    image = directory / IMAGE
    protected(directory.parent, directory=True)
    protected(policy.parent, directory=True)
    verify(source, expected)
    require_hash_support()
    # Exclusive creation only. A racing or pre-existing installation, foreign
    # profile or failed parser must never cause us to overwrite an existing file.
    with ExitStack() as rollback:
        directory.mkdir(mode=0o700)
        rollback.callback(directory.rmdir)
        with source.open("rb") as stream:
            write_image(stream, image, expected)
            rollback.callback(image.unlink)
        with policy.open("xb") as stream:
            rollback.callback(policy.unlink)
            stream.write(PROFILE)
        policy.chmod(0o644)
        if loaded():
            raise FileExistsError("An AppArmor profile is already active")
        parser("-a")
        # A successful parser exit alone is insufficient proof of identity.
        # Do not unload an ambiguous profile or discard evidence for recovery.
        try:
            active = loaded()
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            rollback.pop_all()
            raise OSError(
                f"AppArmor accepted the profile but identity verification failed ({error}). "
                f"Preserved {directory} (0700) and {policy} for administrator review. "
                "No profile was unloaded."
            ) from error
        if not active:
            raise OSError("AppArmor did not load the profile")
        try:
            directory.chmod(0o755)
        except OSError as error:
            rollback.pop_all()
            raise OSError(
                f"Profile active but {directory} is still private (0700). "
                f"Inspect the installation and {policy} as administrator."
            ) from error
        rollback.pop_all()


def remove(expected):
    directory, policy = ROOT / DIRECTORY, ROOT / POLICY
    image = directory / IMAGE
    protected(policy)
    verify(image, expected)
    if (policy.read_bytes() != PROFILE or list(directory.iterdir()) != [image]
            or stat.S_IMODE(policy.stat().st_mode) != 0o644
            or stat.S_IMODE(image.stat().st_mode) != 0o755
            or stat.S_IMODE(directory.stat().st_mode) != 0o755):
        raise ValueError("Unexpected installation contents")
    if not loaded():
        raise ValueError("Expected AppArmor profile is not active")
    # Keep the verified inode open for rollback. Never drop the profile when
    # unlinking the image itself fails. No process may write to this directory.
    with image.open("rb") as backup:
        image.unlink()
        removed = False
        try:
            directory.rmdir()
            removed = True
            load("-R")
            policy.unlink()
        except (OSError, ValueError, subprocess.CalledProcessError):
            if removed:
                directory.mkdir(mode=0o700)
            protected(directory, directory=True)
            write_image(backup, image, expected)
            protected(policy)
            if policy.read_bytes() != PROFILE:
                raise ValueError("Unexpected AppArmor profile during recovery")
            if not loaded():
                load("-a")
            if removed:
                directory.chmod(0o755)
            raise


def main(args):
    if (sys.platform != "linux" or os.geteuid() != 0 or os.getegid() != 0
            or not sys.flags.isolated or not sys.flags.no_site):
        raise SystemExit("Run as administrator with /usr/bin/python3 -I -S")
    os.umask(0o077)
    if len(args) == 3 and args[0] == "install":
        install(Path(args[1]), args[2])
    elif len(args) == 2 and args[0] == "remove":
        remove(args[1])
    else:
        raise SystemExit("Usage: install /absolute/path/to/MeetSpace.AppImage SHA256 | remove SHA256")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from error
