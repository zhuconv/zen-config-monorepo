#!/usr/bin/env python3
"""Checks after each Zen update that the mods still work.

install.sh copies this file to ~/Library/Application Support/arc-like-cmdT/.
A LaunchAgent starts it at login, every hour and when Zen.app's
application.ini changes, but a start does nothing unless the installed Zen
build differs from the last one checked: while the build stays the same, the
hourly start runs no test. For a new build it checks that the loader files
are still in Zen.app and the mods in the profile, then runs each mod's
end-to-end test through the real loader in a throwaway profile. The tests run
on a copy of Zen.app with an identity of its own, so your own Zen opens as
usual while they run. It shows a macOS notification only when something is
broken, once per Zen build.

    healthcheck.py              # what the LaunchAgent runs
    healthcheck.py --force      # check now, even if this build was checked before
    healthcheck.py --notify-test

Standard library only; runs on the system Python (/usr/bin/python3).
"""

import argparse
import configparser
import datetime
import fcntl
import hashlib
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
CONFIG = HERE / "config.json"  # written by install.sh: {"app": ..., "profile": ...}
# Other mods' checks, one JSON file each, written by their installers:
# {"name": ..., "script": <file in chrome/JS>, "test": <run_test.py>}. The test
# takes --zen <binary>, the Zen to start (the copy below), and --via-loader
# <the profile's chrome folder>, from which it copies the loader's profile part
# and the mod into its throwaway profile.
CHECKS = HERE / "checks.d"
STATE = HERE / "state.json"
TEST = HERE / "test" / "run_test.py"
SCRIPT_NAME = "tab-autofill.uc.js"
LOADER_FILES = ["config.js", "defaults/pref/config-prefs.js"]
TITLE = "Zen Tab Autofill"

# The tests run on a copy of Zen.app, never on Zen.app itself. To macOS, a Zen
# started from /Applications/Zen.app is your own Zen: while one runs, even
# headless, opening Zen from the Dock only brings it forward (after Zen
# updated itself to 1.25b, your Zen didn't appear for about three minutes,
# while the tests ran). So the copy, like zenius's dev copy of Zen.app
# (ensure_dev_app in zenius/scripts/zen-dev.sh), is an app of its own:
# - its own bundle id and name, and no claim on web links or files, so macOS
#   never takes it for your Zen or offers it as a browser;
# - Zen.app's loader files, which the tests go through, and app updates
#   turned off by policy;
# - an ad hoc signature on its top level only: the code inside keeps Zen's
#   own signatures.
# It is an APFS clone, which shares Zen.app's blocks, so it takes a few MB.
# Each Zen build gets its own copy, in a folder Spotlight leaves out
# (*.noindex). At each check the other builds' copies go, unless a process
# still runs from one.
APPS = HERE / "app.noindex"
APP_NAME = "Zen Healthcheck"
APP_ID = "local.arc-like-cmdT.zen-test"
# Raise it when make_test_app makes the copy differently, so that the next
# check makes it again.
APP_RECIPE = 1
# How an app claims web links, files and services.
CLAIMS = ["CFBundleURLTypes", "CFBundleDocumentTypes", "UTExportedTypeDeclarations", "UTImportedTypeDeclarations", "NSServices"]
LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"


def log(message):
    print(f"{datetime.datetime.now():%Y-%m-%d %H:%M:%S} {message}", flush=True)


def notify(message):
    # Pass the text as arguments so no AppleScript quoting is needed.
    subprocess.run(
        [
            "osascript",
            "-e", "on run argv",
            "-e", 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Basso"',
            "-e", "end run",
            TITLE,
            message,
        ],
        check=False,
    )


def zen_build(app):
    ini = configparser.ConfigParser()
    ini.read(app / "Contents" / "Resources" / "application.ini")
    return ini["App"]["Version"], ini["App"]["BuildID"]


class CopyError(Exception):
    """The tests' copy of Zen.app couldn't be made, or doesn't check out."""


def tool(*cmd):
    """Runs a command and returns its output; CopyError if it fails."""
    result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
    if result.returncode != 0:
        raise CopyError(f"{' '.join(cmd)} failed: {result.stdout.strip()}")
    return result.stdout


def quiet(*cmd):
    """Runs a command whose failure doesn't matter, or that a later step catches."""
    return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode


def replace(path, data):
    new = path.with_name(path.name + ".new")
    new.write_bytes(data)
    os.replace(new, path)


def free_kb(path):
    st = os.statvfs(path)
    return st.f_bavail * st.f_frsize // 1024


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def app_key(app, build):
    """The copy's folder name: the build, and a hash of the rest that goes into
    the copy (this recipe and Zen.app's loader files), so that a new build,
    recipe or loader gets a new copy."""
    digest = hashlib.sha256(f"{APP_RECIPE}\n{APP_ID}\n{APP_NAME}\n".encode())
    for name in LOADER_FILES:
        digest.update((app / "Contents" / "Resources" / name).read_bytes())
    return f"{build}-{digest.hexdigest()[:12]}"


def test_app(app, build):
    """The tests' copy of Zen.app for this build, made now unless it is there
    and checks out. The other builds' copies go, unless a process runs from one."""
    folder = APPS / app_key(app, build)
    copy = folder / (APP_NAME + ".app")
    if os.path.lexists(folder):
        try:
            check_test_app(copy, build)
        except CopyError as e:
            if in_use(folder):
                raise CopyError(f"{e}, and a process runs from it") from None
            log(f"  making the copy again: {e}")
            remove_test_app(folder)
    if not os.path.lexists(folder):
        make_test_app(app, folder)
        check_test_app(copy, build)
    remove_test_apps(keep=folder)
    return copy


def make_test_app(app, folder):
    """Makes the copy in a folder of its own beside the others, which takes
    the copy's folder name only once the copy is whole."""
    src = app.resolve()
    APPS.mkdir(mode=0o700, exist_ok=True)
    made = Path(tempfile.mkdtemp(prefix=f".make.{os.getpid()}.", dir=APPS))
    try:
        copy = made / (APP_NAME + ".app")
        log(f"  making the tests' copy of {src} in {folder}")
        before = free_kb(APPS)
        tool("/bin/cp", "-cR", str(src), str(copy))
        # A clone takes next to no space; a real copy takes all of Zen.app's,
        # about 0.6 GB, again for each build.
        used = (before - free_kb(APPS)) // 1024
        if used > 200:
            raise CopyError(f"the copy took {used} MB, so it isn't an APFS clone (another volume, or not APFS)")

        # Every write below lands in the copy: nothing on the way to what it
        # writes or removes is a link, which could lead back into Zen.app.
        # (APFS may still update the change time, ctime, of the Zen.app file
        # whose clone is replaced or removed; its content stays as it was.)
        contents = copy / "Contents"
        res = contents / "Resources"
        if copy.resolve() != made.resolve() / copy.name:
            raise CopyError(f"{copy} isn't a folder of its own")
        written = [
            contents,
            contents / "Info.plist",
            contents / "embedded.provisionprofile",
            contents / "_CodeSignature",
            contents / "_CodeSignature" / "CodeResources",
            contents / "MacOS",
            contents / "MacOS" / "zen",
            res,
            res / "distribution",
            res / "distribution" / "policies.json",
        ]
        for path in written + sorted(res.glob("*.lproj")):
            if path.is_symlink():
                raise CopyError(f"{path.relative_to(copy)} in {src} is a link, so a write in the copy could reach what it points to")

        # Gatekeeper checks an app that carries the quarantine attribute, and
        # would refuse the ad hoc copy. -s: on a link itself, never on what it
        # points to.
        quiet("/usr/bin/xattr", "-drs", "com.apple.quarantine", str(copy))
        if quiet("/usr/bin/xattr", "-p", "com.apple.quarantine", str(copy)) == 0:
            raise CopyError(f"can't take the quarantine attribute off {copy}")

        # Its own identity, and a name that says what it is in any list or
        # prompt. A localized name would stand in for it.
        plist = contents / "Info.plist"
        info = plistlib.loads(plist.read_bytes())
        info.update(CFBundleIdentifier=APP_ID, CFBundleName=APP_NAME, CFBundleDisplayName=APP_NAME)
        for key in CLAIMS:
            info.pop(key, None)
        replace(plist, plistlib.dumps(info))
        for strings in res.glob("*.lproj/InfoPlist.strings"):
            strings.unlink()
        # Zen's provisioning profile backs an entitlement of Zen's own; the ad
        # hoc copy claims none.
        (contents / "embedded.provisionprofile").unlink(missing_ok=True)

        # No app updates, besides any policy Zen ships. The copy's update
        # folder is its own anyway: Gecko names it after the app's path.
        policies_file = res / "distribution" / "policies.json"
        try:
            policies = json.loads(policies_file.read_text())
        except (OSError, ValueError):
            policies = {}
        if not isinstance(policies, dict):
            policies = {}
        if not isinstance(policies.get("policies"), dict):
            policies["policies"] = {}
        policies["policies"]["DisableAppUpdate"] = True
        policies_file.parent.mkdir(exist_ok=True)
        replace(policies_file, (json.dumps(policies, indent=2) + "\n").encode())

        # codesign refuses a bundle that carries Finder information or a
        # resource fork, as the clone of Zen.app's folder and of its Icon\r
        # file do. Each goes from those by name first, then from the whole copy.
        for attr in ("com.apple.FinderInfo", "com.apple.ResourceFork"):
            quiet("/usr/bin/xattr", "-ds", attr, str(copy))
            if os.path.lexists(copy / "Icon\r"):
                quiet("/usr/bin/xattr", "-ds", attr, str(copy / "Icon\r"))
            quiet("/usr/bin/xattr", "-drs", attr, str(copy))
        tool("/usr/bin/codesign", "--force", "--sign", "-", str(copy))
        # Time Machine would back up each build's copy as a whole app.
        quiet("/usr/bin/tmutil", "addexclusion", str(APPS))
        os.rename(made, folder)
        log(f"  made it; the disk's free space went down {(before - free_kb(APPS)) // 1024} MB meanwhile")
    finally:
        if made.exists():
            shutil.rmtree(made, ignore_errors=True)


def check_test_app(copy, build):
    """CopyError unless the copy is of this build, has an identity of its own,
    and its signature holds."""
    try:
        info = plistlib.loads((copy / "Contents" / "Info.plist").read_bytes())
        _, copy_build = zen_build(copy)
    except (OSError, ValueError, KeyError, configparser.Error) as e:
        raise CopyError(f"can't read the copy at {copy}: {e!r}") from None
    if info.get("CFBundleIdentifier") != APP_ID or any(key in info for key in CLAIMS):
        raise CopyError(f"the copy at {copy} doesn't have an identity of its own")
    if copy_build != build:
        raise CopyError(f"the copy at {copy} is of build {copy_build}, not {build}")
    tool("/usr/bin/codesign", "--verify", "--deep", "--strict", str(copy))
    if f"Identifier={APP_ID}" not in tool("/usr/bin/codesign", "-dv", str(copy)).splitlines():
        raise CopyError(f"the copy at {copy} isn't signed as {APP_ID}")


def in_use(folder):
    """Whether a process runs from the copy in folder, as a test's Zen and its
    content processes do. When ps can't tell, it counts as in use."""
    ps = subprocess.run(
        ["/bin/ps", "-axo", "args="],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        universal_newlines=True,
        errors="replace",
    )
    if ps.returncode != 0:
        return True
    prefixes = (f"{folder}/", f"{folder.resolve()}/")
    return any(line.lstrip().startswith(prefixes) for line in ps.stdout.splitlines())


def remove_test_app(folder):
    """Removes a copy, with LaunchServices's records of it and Gecko's update
    folder for it."""
    if folder.is_symlink():
        folder.unlink()
    else:
        # LaunchServices keeps a record of the copy, and one of each app inside
        # it that has run (plugin-container.app, once content processes
        # start). Each goes by its own path, while the files are there.
        for root, dirs, _ in os.walk(folder):
            for name in dirs:
                if name.endswith(".app"):
                    quiet(LSREGISTER, "-u", os.path.join(root, name))
        shutil.rmtree(folder)
    # Gecko makes an update folder for each install it runs from, even with
    # updates off: ~/Library/Caches/<vendor>/updates/ plus the app's real
    # path, cut at ".app". It goes, then the folders above it left empty.
    real = str(APPS.resolve()).lstrip("/")
    for top in (Path.home() / "Library" / "Caches").glob("*/updates"):
        updates = top / real / folder.name
        if updates.is_symlink() or not updates.is_dir():
            continue
        shutil.rmtree(updates)
        parent = updates.parent
        while parent != top:
            try:
                parent.rmdir()
            except OSError:
                break
            parent = parent.parent


def remove_test_apps(keep):
    """Removes the copies but keep that no process runs from, and the
    half-made copies of checks that were stopped."""
    for folder in sorted(APPS.iterdir()):
        if folder == keep:
            continue
        if folder.name.startswith(".make."):
            pid = folder.name.split(".")[2]
            if not (pid.isdigit() and int(pid) != os.getpid() and alive(int(pid))):
                shutil.rmtree(folder, ignore_errors=True)
        elif folder.name.startswith(".") or not folder.is_dir():
            continue
        elif in_use(folder):
            log(f"  keeping the copy {folder.name} while a process runs from it")
        else:
            log(f"  removing the copy {folder.name}")
            remove_test_app(folder)


def other_checks():
    checks = []
    for path in sorted(CHECKS.glob("*.json")):
        try:
            spec = json.loads(path.read_text())
            checks.append((spec["name"], spec["script"], Path(spec["test"])))
        except (OSError, ValueError, KeyError) as e:
            log(f"  skipping {path.name}: {e}")
    return checks


def passes(name, test, chrome, zen):
    """Runs one mod's end-to-end test through the real loader, on the copy."""
    # A real breakage fails every time; a one-off timing hiccup does not, so a
    # failed run gets one retry before it counts.
    for attempt in (1, 2):
        result = subprocess.run(
            [sys.executable, str(test), "--via-loader", str(chrome), "--zen", str(zen)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            universal_newlines=True,
            timeout=900,
        )
        if result.returncode == 0:
            log(f"  {name}: passed" + (" on the second run" if attempt > 1 else ""))
            return True
        log(f"  {name}: test run {attempt} failed:")
        for line in result.stdout.strip().splitlines():
            if not line.startswith("  PASS"):
                log("    " + line.rstrip())
    return False


def find_problems(app, chrome, build):
    problems = []
    resources = app / "Contents" / "Resources"
    for name in LOADER_FILES:
        if not (resources / name).exists():
            problems.append(f"Zen.app 里的加载器文件 {name} 不见了")
    checks = [("Tab Autofill", SCRIPT_NAME, TEST)] + other_checks()
    for path in [chrome / "utils" / "boot.sys.mjs"] + [chrome / "JS" / script for _, script, _ in checks]:
        if not path.exists():
            problems.append(f"profile 里的 {path.relative_to(chrome.parent)} 不见了")
    if problems:
        return problems

    # Without the copy no test runs: never on Zen.app itself.
    try:
        zen = test_app(app, build) / "Contents" / "MacOS" / "zen"
    except Exception as e:
        log(f"  no copy of Zen.app to test on: {e}")
        return ["测试用的 Zen.app 副本没做成，详情见 ~/Library/Logs/arc-like-cmdT.log"]
    log(f"  testing on {zen}")
    for name, _, test in checks:
        if not passes(name, test, chrome, zen):
            problems.append(f"{name} 的自动测试没通过，详情见 ~/Library/Logs/arc-like-cmdT.log")
    return problems


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--force", action="store_true", help="check even if this Zen build was checked before")
    parser.add_argument("--notify-test", action="store_true", help="show a sample notification and exit")
    args = parser.parse_args()

    if args.notify_test:
        notify("这是一条测试通知：以后只有 mod 出问题时才会弹出这样的通知。")
        return 0

    # One check at a time (the LaunchAgent can fire for several reasons at once).
    lock = open(HERE / ".lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return 0

    config = json.loads(CONFIG.read_text())
    app = Path(config["app"])
    chrome = Path(config["profile"]) / "chrome"
    state = json.loads(STATE.read_text()) if STATE.exists() else {}

    version, build = zen_build(app)
    if not args.force and state.get("build") == build:
        return 0

    # Zen may be in the middle of applying an update; let it settle.
    ini = app / "Contents" / "Resources" / "application.ini"
    while time.time() - ini.stat().st_mtime < 120:
        time.sleep(15)
    version, build = zen_build(app)

    log(f"checking Zen {version} ({build})")
    problems = find_problems(app, chrome, build)
    state = {
        "build": build,
        "version": version,
        "checked": datetime.datetime.now().isoformat(timespec="seconds"),
        "ok": not problems,
        "problems": problems,
    }
    STATE.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n")

    if problems:
        for problem in problems:
            log("problem: " + problem)
        notify(f"Zen {version} 更新后 mod 出问题了：{problems[0]}。找 Claude 修一下。")
        return 1
    log(f"Zen {version}: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
