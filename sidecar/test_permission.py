"""~/.pymobiledevice3 that belongs to root (somebody ran pymobiledevice3 with sudo).

A folder without write permission in a temporary HOME stands in for it. No phone access, no network:
the download functions fail when they make their cache folder, before the first request.
"""
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import ios_bridge as bridge_module
from pymobiledevice3 import common

from test_new_iphone import UDID, lockdown_for


@unittest.skipIf(os.name == "nt" or os.geteuid() == 0, "needs POSIX folder permissions and a normal user")
class RootOwnedFolderTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        environment = patch.dict(os.environ, {"HOME": str(self.home)})
        environment.start()
        self.addCleanup(environment.stop)

    def locked(self, locked, folder=None):
        """Make `locked` read-only and point the library's home folder at `folder` (or at it)."""
        locked.mkdir(parents=True)
        locked.chmod(0o500)
        self.addCleanup(locked.chmod, 0o700)
        patcher = patch.object(common, "_HOMEFOLDER", new=folder or locked)
        patcher.start()
        self.addCleanup(patcher.stop)

    async def failure(self, operation):
        with self.assertRaises(PermissionError) as raised:
            await operation
        return bridge_module.explain(raised.exception)

    def assert_repair(self, message, folder):
        self.assertIn(f'sudo chown -R "$(whoami)" "{folder}"', message)
        self.assertNotIn("PermissionError", message)

    async def test_personalized_image_download(self):
        folder = self.home / ".pymobiledevice3"
        self.locked(folder)
        lockdown, opened = lockdown_for({})
        mounter = bridge_module.PersonalizedImageMounter
        with patch.object(bridge_module, "connection_lockdown", new=AsyncMock(side_effect=lambda *a, **k: opened())), \
             patch.object(mounter, "connect", new=AsyncMock()), patch.object(mounter, "close", new=AsyncMock()), \
             patch.object(mounter, "is_image_mounted", new=AsyncMock(return_value=False)):
            message = await self.failure(bridge_module.Bridge().dispatch("prepare", {"udid": UDID}))
        self.assert_repair(message, folder)

    async def test_cryptex_image_download(self):
        folder = self.home / ".pymobiledevice3"
        self.locked(folder)
        mounter = bridge_module.PersonalizedImageMounter
        with patch.object(mounter, "connect", new=AsyncMock()), patch.object(mounter, "close", new=AsyncMock()), \
             patch.object(mounter, "is_image_mounted", new=AsyncMock(return_value=False)):
            message = await self.failure(bridge_module.Bridge().install_cryptex(SimpleNamespace()))
        self.assert_repair(message, folder)

    async def test_pair_record(self):
        folder = self.home / ".pymobiledevice3"
        self.locked(folder)
        record = folder / f"{UDID}.plist"

        async def save():
            record.write_bytes(b"x")

        self.assert_repair(await self.failure(save()), folder)

    async def test_fresh_install_below_a_root_owned_parent(self):
        # Without ~/.pymobiledevice3 the library uses ~/.local/share/pymobiledevice3.
        local = self.home / ".local"
        self.locked(local, folder=local / "share" / "pymobiledevice3")

        async def make():
            common.get_home_folder()

        self.assert_repair(await self.failure(make()), local)


class OtherPermissionTests(unittest.TestCase):
    def error(self, path):
        return PermissionError(13, "Permission denied", str(path))

    def test_windows_gets_no_unix_command(self):
        folder = Path.home() / ".pymobiledevice3"
        with patch.object(common, "_HOMEFOLDER", new=folder), patch.object(bridge_module.sys, "platform", "win32"):
            message = bridge_module.explain(self.error(folder / "Xcode_iOS_DDI_Personalized"))
        self.assertIn(str(folder), message)
        self.assertIn("Full control", message)
        self.assertNotIn("sudo", message)

    def test_another_path_keeps_the_original_words(self):
        folder = Path.home() / ".pymobiledevice3"
        with patch.object(common, "_HOMEFOLDER", new=folder):
            for path in ("/var/run/usbmuxd", Path.home()):
                self.assertTrue(bridge_module.explain(self.error(path)).startswith("PermissionError: "))
        self.assertTrue(bridge_module.explain(PermissionError("no path")).startswith("PermissionError: "))


if __name__ == "__main__":
    unittest.main()
