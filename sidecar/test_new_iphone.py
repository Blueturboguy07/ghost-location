"""Developer image for iPhones newer than the PersonalizedDMG (user report, Dec 22 2026).

A new iPhone on iOS 27.2.1 failed with KeyError: 'ApBoardID'. The DMG build manifest lists
only the boards known when it was built, and its last build identity is the device-agnostic
Cryptex1 entry, which has no ApBoardID. pymobiledevice3 11.12.4 reads ApBoardID on every
entry, so a phone that is not in the list reaches that last entry and raises KeyError.
No phone access: every device call is replaced.
"""
import asyncio
from contextlib import asynccontextmanager
import plistlib
import tempfile
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import ios_bridge as bridge_module
from pymobiledevice3.exceptions import MissingManifestError
from pymobiledevice3.restore.tss import TSSRequest
from pymobiledevice3.services import mobile_image_mounter

UDID = "00008160-0000000000000001"
LISTED = {"BoardId": 0x0C, "ChipID": 0x8150}    # an older iPhone the DMG lists
UNLISTED = {"BoardId": 0x04, "ChipID": 0x8160}  # a new iPhone the DMG does not list


def identity(board, chip):
    return {"ApBoardID": hex(board), "ApChipID": hex(chip), "Info": {"Variant": "Customer iOS Developer PDI"},
            "Manifest": {"PersonalizedDMG": {"Info": {"Path": "Image.dmg"}, "Trusted": True, "Digest": b"d"},
                         "LoadableTrustCache": {"Info": {"Path": "Image.trustcache"}, "Trusted": True, "Digest": b"t"}}}


CRYPTEX = {"Ap,TargetType": "ioscryptexap", "Cryptex1,ChipID": 0, "Info": {"Variant": "iOS Customer Developer Disk Image Cryptex"},
           "Manifest": {}}
# Same order as the published DDI 27C47 manifest: device entries, then the Cryptex1 entry last.
DMG_MANIFEST = {"ProductBuildVersion": "27C47", "BuildIdentities": [identity(0x08, 0x8150), identity(0x0C, 0x8150), CRYPTEX]}


def lockdown_for(ids):
    lockdown = SimpleNamespace(paired=True, product_version="27.2.1", ecid=1, udid=UDID,
                               get_developer_mode_status=AsyncMock(return_value=True),
                               start_lockdown_service=AsyncMock(return_value=None))

    @asynccontextmanager
    async def opened():
        yield lockdown

    return lockdown, opened


class NewIphoneTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = Path(tempfile.mkdtemp())
        for name in ("Image.dmg", "Image.trustcache"):
            (folder / name).write_bytes(b"x")
        (folder / "BuildManifest.plist").write_bytes(plistlib.dumps(DMG_MANIFEST))
        self.ddi = (folder / "Image.dmg", folder / "BuildManifest.plist", folder / "Image.trustcache")

    def device(self, ids):
        """Replace the phone: the image mounter answers like a device with `ids`, no image mounted."""
        mounter = mobile_image_mounter.PersonalizedImageMounter
        self.mount_image = AsyncMock()
        for name, value in [("connect", AsyncMock()), ("close", AsyncMock()), ("raise_if_cannot_mount", AsyncMock()),
                            ("is_image_mounted", AsyncMock(return_value=False)),
                            ("query_personalization_manifest", AsyncMock(side_effect=MissingManifestError())),
                            ("query_personalization_identifiers", AsyncMock(return_value=dict(ids))),
                            ("query_nonce", AsyncMock(return_value=b"n")), ("upload_image", AsyncMock()),
                            ("mount_image", self.mount_image)]:
            patcher = patch.object(mounter, name, new=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for target, value in [(TSSRequest, {"send_receive": AsyncMock(return_value={"ApImg4Ticket": b"ticket"})})]:
            for name, item in value.items():
                patcher = patch.object(target, name, new=item)
                patcher.start()
                self.addCleanup(patcher.stop)
        patcher = patch.object(bridge_module, "fetch_personalized_ddi", new=lambda: self.ddi)
        patcher.start()
        self.addCleanup(patcher.stop)
        lockdown, opened = lockdown_for(ids)
        patcher = patch.object(bridge_module, "connection_lockdown", new=AsyncMock(side_effect=lambda *a, **k: opened()))
        patcher.start()
        self.addCleanup(patcher.stop)
        return lockdown

    async def test_dmg_personalization_skips_an_identity_without_board_id(self):
        # The case named in the report: an entry without ApBoardID before the matching entry.
        manifest = {"BuildIdentities": [CRYPTEX, identity(LISTED["BoardId"], LISTED["ChipID"])]}
        with patch.object(TSSRequest, "send_receive", new=AsyncMock(return_value={"ApImg4Ticket": b"ticket"})):
            ticket = await mobile_image_mounter.request_personalization_manifest(manifest, dict(LISTED), 1, b"n")
        self.assertEqual(ticket, b"ticket")

    async def test_prepare_new_iphone_does_not_use_the_dmg(self):
        # Ghost's own call path, as in the report: prepare runs before every first location set.
        self.device(UNLISTED)
        result = await bridge_module.Bridge().prepare(UDID)
        self.assertTrue(result["ready"])
        self.assertEqual(result.get("developerImage"), "cryptex")
        self.mount_image.assert_not_awaited()

    async def test_prepare_listed_iphone_still_mounts_the_dmg(self):
        # Older phones keep the path that works for them today.
        self.device(LISTED)
        result = await bridge_module.Bridge().prepare(UDID)
        self.assertTrue(result["ready"])
        self.assertNotEqual(result.get("developerImage"), "cryptex")
        self.mount_image.assert_awaited_once()

    async def test_connect_installs_the_cryptex_image_over_the_tunnel(self):
        self.device(UNLISTED)
        rsd = SimpleNamespace(udid=UDID, product_version="27.2.1")

        class Tunnel:
            def __init__(self, **kwargs):
                self.rsd = rsd

            async def __aenter__(self):
                return rsd

            async def __aexit__(self, *args):
                return False

        class Context:
            def __init__(self, *args):
                self.dtx = SimpleNamespace(_closed=False, wait_disconnected=asyncio.Event().wait)

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

        mount = AsyncMock()
        fetch = patch.object(bridge_module, "fetch_cryptex_ddi", new=lambda: None, create=True)
        with patch.object(bridge_module.userspace_tunnel, "UserspaceRsdTunnel", new=Tunnel), \
             patch.object(bridge_module, "DvtProvider", new=Context), \
             patch.object(bridge_module, "LocationSimulation", new=Context), \
             patch.object(bridge_module, "auto_mount_personalized", new=mount, create=True), fetch:
            bridge = bridge_module.Bridge()
            session = await bridge.connect(UDID)
            await bridge.close_session(clear=False)
        self.assertEqual(session["udid"], UDID)
        mount.assert_awaited_once()
        self.assertIs(mount.await_args.args[0], rsd)
        self.assertEqual(mount.await_args.kwargs["image"], mobile_image_mounter.PersonalizedDdi.CRYPTEX)
        self.mount_image.assert_not_awaited()

    async def test_usb_tunnel_provider_has_the_upstream_shape(self):
        lockdown = SimpleNamespace(paired=True, close=AsyncMock())
        with patch.object(bridge_module, "create_using_usbmux", new=AsyncMock(return_value=lockdown)), \
             patch.object(bridge_module.CoreDeviceTunnelProxy, "create", new=AsyncMock(return_value="proxy")):
            provider = await bridge_module.strict_usb_provider(UDID, True, False)
        # The tunnel reads provider.service and provider.lockdown.
        self.assertEqual((provider.service, provider.lockdown), ("proxy", lockdown))


if __name__ == "__main__":
    unittest.main()
