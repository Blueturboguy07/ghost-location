"""Protocol behavior tests; all USB and location calls are replaced, no phone access."""
import asyncio
from contextlib import AsyncExitStack
from pathlib import Path
import plistlib
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import ios_bridge as bridge_module


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        bridge_module.KNOWN_LOCKDOWN.clear()
        bridge_module.KNOWN_TUNNEL.clear()
        # Tests must never rewrite this computer's real pairing records.
        remember = patch.object(bridge_module, "remember_host_identity")
        self.remember = remember.start()
        self.addCleanup(remember.stop)

    async def wait_until(self, predicate):
        # Windows timers can have a 15 ms granularity. Assert completion, not
        # how many 5 ms sleeps a loaded CI host happens to fit into 40 ms.
        async with asyncio.timeout(2):
            while not predicate():
                await asyncio.sleep(0.005)

    def connected_bridge(self, **kwargs):
        bridge = bridge_module.Bridge(**kwargs)
        disconnected = asyncio.Event()
        session = {"udid": "phone", "stack": AsyncExitStack(), "active": False, "valid": True,
                   "dvt": SimpleNamespace(dtx=SimpleNamespace(_closed=False, wait_disconnected=disconnected.wait)),
                   "location": SimpleNamespace(set=AsyncMock(), clear=AsyncMock()), "target": None}
        bridge.session = session
        bridge.connect = AsyncMock(return_value=session)
        self.addAsyncCleanup(bridge.close_session, False)
        return bridge, session, disconnected

    async def test_factory_forces_usb_exact_udid_and_no_autopair(self):
        lockdown = SimpleNamespace(paired=True, close=AsyncMock())
        with patch.object(bridge_module, "create_using_usbmux", new=AsyncMock(return_value=lockdown)) as create:
            with patch.object(bridge_module.CoreDeviceTunnelProxy, "create", new=AsyncMock(return_value="proxy")):
                result = await bridge_module.strict_usb_provider("00008030-0000000000000001", True, True)
        self.assertEqual(result, ("proxy", lockdown))
        self.assertEqual(create.await_args.kwargs["connection_type"], "USB")
        self.assertEqual(create.await_args.kwargs["serial"], "00008030-0000000000000001")
        self.assertFalse(create.await_args.kwargs["autopair"])

    async def test_set_does_not_ack_before_device_reply(self):
        bridge, session, _ = self.connected_bridge()
        reply = asyncio.Event()
        async def set_location(_lat, _lon):
            await reply.wait()
        session["location"].set = set_location
        task = asyncio.create_task(bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2}))
        await asyncio.sleep(0)
        self.assertFalse(task.done())
        self.assertFalse(session["active"])
        reply.set()
        self.assertEqual((await task)["applied"], True)
        self.assertTrue(session["active"])

    async def test_set_error_closes_session_and_reports_unknown(self):
        bridge = bridge_module.Bridge()
        closed = []
        stack = AsyncExitStack()
        stack.callback(lambda: closed.append(True))
        session = {"udid": "phone", "stack": stack, "active": False,
                   "location": SimpleNamespace(set=AsyncMock(side_effect=ConnectionError("USB lost")))}
        bridge.session = session
        bridge.connect = AsyncMock(return_value=session)
        with patch.object(bridge_module, "emit") as emit:
            with self.assertRaises(ConnectionError):
                await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
        self.assertIsNone(bridge.session)
        self.assertEqual(closed, [True])
        self.assertEqual(emit.call_args.args[0]["event"], "session-ended")

    async def test_shutdown_clears_before_closing(self):
        bridge = bridge_module.Bridge()
        calls = []
        async def clear():
            calls.append("clear")
        stack = AsyncExitStack()
        stack.callback(lambda: calls.append("close"))
        bridge.session = {"udid": "phone", "stack": stack, "active": True,
                          "location": SimpleNamespace(clear=clear)}
        await bridge.dispatch("shutdown", {})
        self.assertEqual(calls, ["clear", "close"])

    async def test_shutdown_without_restore_only_closes_transport(self):
        bridge = bridge_module.Bridge()
        calls = []
        async def clear():
            calls.append("clear")
        stack = AsyncExitStack()
        stack.callback(lambda: calls.append("close"))
        bridge.session = {"udid": "phone", "stack": stack, "active": True,
                          "location": SimpleNamespace(clear=clear)}
        await bridge.dispatch("shutdown", {"restore": False})
        self.assertEqual(calls, ["close"])
        # EOF's final best-effort cleanup cannot clear the already-closed session.
        await bridge.close_session(clear=True)
        self.assertEqual(calls, ["close"])

    async def test_invalid_coordinates_do_not_connect(self):
        bridge = bridge_module.Bridge()
        bridge.connect = AsyncMock()
        for latitude in [True, float("nan"), 100, "1"]:
            with self.assertRaises(ValueError):
                await bridge.dispatch("set", {"udid": "phone", "latitude": latitude, "longitude": 0})
        bridge.connect.assert_not_awaited()

    async def test_discovery_excludes_network_devices_before_opening(self):
        bridge = bridge_module.Bridge()
        with patch.object(bridge_module.usbmux, "list_devices", new=AsyncMock(return_value=[
            SimpleNamespace(serial="network-phone", connection_type="Network")])):
            with patch.object(bridge_module, "usb_lockdown", new=AsyncMock()) as connect:
                self.assertEqual(await bridge.discover(), [])
                connect.assert_not_awaited()

    async def test_periodic_refresh_acknowledges_only_after_reply(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        started, reply = asyncio.Event(), asyncio.Event()
        calls = []
        async def set_location(lat, lon):
            calls.append((lat, lon))
            if len(calls) == 2:
                started.set()
                await reply.wait()
        session["location"].set = set_location
        with patch.object(bridge_module, "emit") as emit:
            initial = await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2, "sessionId": "intent-1"})
            self.assertEqual(initial["refreshCount"], 1)
            await asyncio.wait_for(started.wait(), 0.5)
            emit.assert_not_called()
            reply.set()
            for _ in range(100):
                if emit.called:
                    break
                await asyncio.sleep(0.001)
            event = emit.call_args.args[0]
            self.assertEqual(event["event"], "location-refreshed")
            self.assertEqual(event["sessionId"], "intent-1")
            self.assertEqual(event["refreshCount"], 2)
            self.assertTrue(event["refreshedAt"].endswith("Z"))
            await bridge.close_session(False)

    async def test_update_waits_for_refresh_and_never_sends_old_target_after_update(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        started, reply = asyncio.Event(), asyncio.Event()
        calls, concurrent = [], 0
        async def set_location(lat, lon):
            nonlocal concurrent
            concurrent += 1
            self.assertEqual(concurrent, 1)
            calls.append((lat, lon))
            if len(calls) == 2:
                started.set()
                await reply.wait()
            concurrent -= 1
        session["location"].set = set_location
        with patch.object(bridge_module, "emit") as emit:
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2, "sessionId": "old"})
            await asyncio.wait_for(started.wait(), 0.5)
            update = asyncio.create_task(bridge.dispatch("set", {"udid": "phone", "latitude": 3, "longitude": 4, "sessionId": "new"}))
            await asyncio.sleep(0)
            self.assertFalse(update.done())
            reply.set()
            result = await update
            self.assertEqual(result["sessionId"], "new")
            self.assertEqual(result["refreshCount"], 1)
            emit.reset_mock()
            await self.wait_until(lambda: len(emit.call_args_list) >= 2)
            await bridge.close_session(False)
            self.assertTrue(emit.called)
            self.assertTrue(all(call.args[0]["sessionId"] == "new" for call in emit.call_args_list))
        self.assertEqual(calls[:3], [(1, 2), (1, 2), (3, 4)])
        self.assertTrue(all(point == (3, 4) for point in calls[3:]))

    async def test_clear_serializes_with_inflight_refresh_and_stops_loop(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        started, reply = asyncio.Event(), asyncio.Event()
        calls = []
        async def set_location(_lat, _lon):
            calls.append("set")
            if len(calls) == 2:
                started.set()
                await reply.wait()
        async def clear_location():
            calls.append("clear")
        session["location"] = SimpleNamespace(set=set_location, clear=clear_location)
        with patch.object(bridge_module, "emit"):
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
            await asyncio.wait_for(started.wait(), 0.5)
            clearing = asyncio.create_task(bridge.dispatch("clear", {"udid": "phone"}))
            await asyncio.sleep(0)
            self.assertFalse(clearing.done())
            reply.set()
            self.assertTrue((await clearing)["cleared"])
            await asyncio.sleep(0.03)
        self.assertEqual(calls, ["set", "set", "clear"])
        self.assertIsNone(bridge.session)
        self.assertTrue(session["refresher"].done())

    async def test_refresh_timeout_closes_session_and_reports_matching_intent_once(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01, acknowledgement_timeout=0.02)
        calls = 0
        cancelled = asyncio.Event()
        async def set_location(_lat, _lon):
            nonlocal calls
            calls += 1
            if calls > 1:
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
        session["location"].set = set_location
        with patch.object(bridge_module, "emit") as emit:
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2, "sessionId": "stalled"})
            await asyncio.wait_for(cancelled.wait(), 0.5)
            await asyncio.wait_for(session["refresher"], 0.5)
            events = [call.args[0] for call in emit.call_args_list]
        self.assertIsNone(bridge.session)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["event"], "session-ended")
        self.assertEqual(events[0]["sessionId"], "stalled")
        self.assertEqual(calls, 2)

    async def test_disconnect_invalidates_before_lock_and_cannot_be_reused_after_replug(self):
        bridge, session, disconnected = self.connected_bridge()
        session["watcher"] = asyncio.create_task(bridge.watch_session(session))
        async with bridge.lock:
            disconnected.set()
            await asyncio.sleep(0)
            self.assertFalse(session["valid"])
            # Simulate a new USB phone while the old DVT close watcher waits.
            bridge.prepare = AsyncMock(side_effect=RuntimeError("fresh preparation reached"))
            with patch.object(bridge_module, "usb_lockdown", new=AsyncMock()) as usb_probe:
                with self.assertRaisesRegex(RuntimeError, "fresh preparation reached"):
                    await bridge_module.Bridge.connect(bridge, "phone")
                usb_probe.assert_not_awaited()
        self.assertIsNone(bridge.session)

    async def test_closed_dvt_flag_is_checked_without_waiting_for_disconnected_event(self):
        bridge, session, _ = self.connected_bridge()
        session["dvt"].dtx._closed = True
        bridge.prepare = AsyncMock(side_effect=RuntimeError("fresh preparation reached"))
        with self.assertRaisesRegex(RuntimeError, "fresh preparation reached"):
            await bridge_module.Bridge.connect(bridge, "phone")
        self.assertIsNone(bridge.session)

    async def test_reset_stops_refresh_and_closes_transport_without_clear(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
        self.assertTrue((await bridge.dispatch("reset", {"udid": "phone"}))["reset"])
        await asyncio.sleep(0.03)
        session["location"].set.assert_awaited_once()
        session["location"].clear.assert_not_awaited()
        self.assertTrue(session["refresher"].done())
        self.assertIsNone(bridge.session)

    async def test_discovery_does_not_hold_refresh_lock(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        discovery_started, discovery_reply = asyncio.Event(), asyncio.Event()
        async def discover():
            discovery_started.set()
            await discovery_reply.wait()
            return []
        bridge.discover = discover
        with patch.object(bridge_module, "emit"):
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
            listing = asyncio.create_task(bridge.dispatch("discover", {}))
            await discovery_started.wait()
            await self.wait_until(lambda: session["location"].set.await_count > 1)
            self.assertGreater(session["location"].set.await_count, 1)
            self.assertFalse(listing.done())
            discovery_reply.set()
            await listing
            await bridge.close_session(False)

    async def test_failed_tunnel_cleanup_requires_process_restart_before_reuse(self):
        bridge, session, _ = self.connected_bridge()
        session["stack"] = SimpleNamespace(aclose=AsyncMock(side_effect=TimeoutError("stuck tunnel")))
        with self.assertRaises(TimeoutError):
            await bridge.close_session(False)
        self.assertIsNone(bridge.session)
        with self.assertRaisesRegex(RuntimeError, "restart the sidecar"):
            await bridge.dispatch("reset", {"udid": "phone"})
        with self.assertRaisesRegex(RuntimeError, "did not close completely"):
            await bridge_module.Bridge.connect(bridge, "phone")

    async def test_wifi_lockdown_uses_only_paired_exact_identity_and_closes_other_phones(self):
        wanted = "00008030-0000000000000001"
        other = SimpleNamespace(udid="00008030-0000000000000002", paired=True, close=AsyncMock())
        selected = SimpleNamespace(udid=wanted, paired=True, close=AsyncMock())
        options = []
        async def network_devices(**kwargs):
            options.append(kwargs)
            yield "192.168.1.21", other
            yield "192.168.1.20", selected
        token = bridge_module.CONNECTION.set("wifi")
        try:
            with patch.object(bridge_module, "get_mobdev2_lockdowns", network_devices), patch.object(bridge_module, "usb_lockdown", AsyncMock()) as usb:
                self.assertIs(await bridge_module.connection_lockdown(wanted), selected)
                usb.assert_not_awaited()
            self.assertTrue(options[0]["only_paired"])
            other.close.assert_awaited_once()
            selected.close.assert_not_awaited()
        finally:
            bridge_module.CONNECTION.reset(token)

    async def test_wifi_missing_phone_never_falls_back_to_usb(self):
        async def network_devices(**kwargs):
            if False:
                yield None
        token = bridge_module.CONNECTION.set("wifi")
        try:
            with patch.object(bridge_module, "get_mobdev2_lockdowns", network_devices), patch.object(bridge_module, "usb_lockdown", AsyncMock()) as usb:
                with self.assertRaisesRegex(ConnectionError, "not found on Wi-Fi"):
                    await bridge_module.connection_lockdown("00008030-0000000000000001")
                usb.assert_not_awaited()
        finally:
            bridge_module.CONNECTION.reset(token)

    async def test_wifi_requests_keep_streaming_and_clear_the_session(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.005)
        with patch.object(bridge_module, "emit"):
            await bridge.dispatch("set", {"udid": "phone", "connection": "wifi", "latitude": 1, "longitude": 2})
            await self.wait_until(lambda: session["location"].set.await_count >= 4)
            self.assertGreaterEqual(session["location"].set.await_count, 4)
            await bridge.dispatch("set", {"udid": "phone", "connection": "wifi", "latitude": 3, "longitude": 4})
            await asyncio.sleep(0.02)
            self.assertEqual(session["location"].set.await_args.args, (3, 4))
            await bridge.dispatch("clear", {"udid": "phone", "connection": "wifi"})
            self.assertIsNone(bridge.session)
            session["location"].clear.assert_awaited_once()
        self.assertEqual(bridge_module.CONNECTION.get(), "usb")

    async def test_enabling_wifi_uses_usb_trust_and_caches_pair_record(self):
        bridge = bridge_module.Bridge()
        lockdown = AsyncMock()
        lockdown.paired = True
        lockdown.__aenter__.return_value = lockdown
        pairing = AsyncMock()
        # Completing a fresh pairing closes the channel; the record is already saved.
        pairing.connect.side_effect = bridge_module.RemotePairingCompletedError()
        with patch.object(bridge_module, "usb_lockdown", AsyncMock(return_value=lockdown)) as usb, \
                patch.object(bridge_module.RemotePairingLockdownService, "create", AsyncMock(return_value=pairing)) as create:
            result = await bridge.dispatch("enable-wifi", {"udid": "00008030-0000000000000001"})
            self.assertTrue(result["enabled"])
            usb.assert_awaited_once_with("00008030-0000000000000001", autopair=True)
            lockdown.save_pair_record.assert_awaited_once()
            lockdown.set_enable_wifi_connections.assert_awaited_once_with(True)
            create.assert_awaited_once_with(lockdown)
            pairing.connect.assert_awaited_once_with(autopair=True)
            pairing.close.assert_awaited_once()
            self.remember.assert_called_once_with("00008030-0000000000000001", pairing.identifier)

    async def test_wifi_tunnel_requires_remote_pairing_record(self):
        with patch.object(bridge_module, "iter_remote_paired_identifiers", return_value=iter(["other-phone"])), \
                patch.object(bridge_module, "browse_remotepairing", AsyncMock()) as browse:
            with self.assertRaisesRegex(ConnectionError, "Switch to Wi-Fi"):
                await bridge_module.wifi_tunnel_service("00008030-0000000000000001")
            browse.assert_not_awaited()

    async def test_wifi_tunnel_uses_remote_pairing_on_routable_address_only(self):
        udid = "00008030-0000000000000001"
        answer = SimpleNamespace(port=49152, addresses=[SimpleNamespace(full_ip=address) for address in
                                 ("169.254.119.20", "fe80::1%anri0", "192.168.4.37")])
        services = []

        def service(identifier, hostname, port):
            item = SimpleNamespace(hostname=hostname, connect=AsyncMock(), close=AsyncMock())
            services.append(item)
            return item
        with patch.object(bridge_module, "iter_remote_paired_identifiers", return_value=iter([udid])), \
                patch.object(bridge_module, "browse_remotepairing", AsyncMock(return_value=[answer])), \
                patch.object(bridge_module, "RemotePairingTunnelService", side_effect=service):
            token = bridge_module.CONNECTION.set("wifi")
            try:
                provider, lockdown = await bridge_module.strict_usb_provider(udid, autopair=False)
            finally:
                bridge_module.CONNECTION.reset(token)
        # Link-local addresses also reach a cabled phone over USB, so never use them for Wi-Fi.
        self.assertEqual([item.hostname for item in services], ["192.168.4.37"])
        self.assertIs(provider, services[0])
        self.assertIsNone(lockdown)
        provider.connect.assert_awaited_once_with(autopair=False)

    async def test_wifi_prepare_mounts_through_tunnel_not_network_lockdown(self):
        bridge = bridge_module.Bridge()
        lockdown = AsyncMock(paired=True, product_version="26.0")
        lockdown.__aenter__.return_value = lockdown
        lockdown.get_developer_mode_status.return_value = True
        rsd = SimpleNamespace(udid="phone")
        tunnel = SimpleNamespace(aopen=AsyncMock(return_value=rsd), aclose=AsyncMock())
        with patch.object(bridge_module, "connection_lockdown", AsyncMock(return_value=lockdown)), \
                patch.object(bridge_module.userspace_tunnel, "UserspaceRsdTunnel", return_value=tunnel), \
                patch.object(bridge_module, "mount_developer_image", AsyncMock()) as mount:
            result = await bridge.dispatch("prepare", {"udid": "phone", "connection": "wifi"})
        self.assertTrue(result["ready"])
        mount.assert_awaited_once_with(rsd)
        tunnel.aclose.assert_awaited_once()

    def standalone_patches(self, services=("com.apple.coredevice.locationservice",)):
        rsd = SimpleNamespace(udid="phone", peer_info={"Services": {name: {} for name in services}})
        tunnel = AsyncMock()
        tunnel.__aenter__.return_value = rsd
        service = AsyncMock()
        service.__aenter__.return_value = service
        return rsd, tunnel, service

    async def test_pin_hands_over_from_live_stream_and_disconnects(self):
        bridge, session, _ = self.connected_bridge()
        rsd, tunnel, service = self.standalone_patches()
        with patch.object(bridge, "prepare", AsyncMock()) as prepare, \
                patch.object(bridge_module.userspace_tunnel, "UserspaceRsdTunnel", return_value=tunnel), \
                patch.object(bridge_module, "CoreDeviceService", return_value=service):
            result = await bridge.dispatch("pin", {"udid": "phone", "latitude": 42, "longitude": -71.5})
        self.assertTrue(result["applied"])
        self.assertIsNone(bridge.session)
        session["location"].clear.assert_not_awaited()
        prepare.assert_awaited_once_with("phone", mount=True)
        feature, payload = service.invoke.await_args.args
        self.assertEqual(payload, {"latitude": 42.0, "longitude": -71.5})
        self.assertIsInstance(payload["latitude"], float)
        self.assertEqual(service.invoke.await_args.kwargs["action_identifier"], "com.apple.coredevice.action.setsimulatedlocation")
        tunnel.__aexit__.assert_awaited_once()

    async def test_play_sends_route_and_validates_points(self):
        bridge = bridge_module.Bridge()
        rsd, tunnel, service = self.standalone_patches()
        with patch.object(bridge, "prepare", AsyncMock()), \
                patch.object(bridge_module.userspace_tunnel, "UserspaceRsdTunnel", return_value=tunnel), \
                patch.object(bridge_module, "CoreDeviceService", return_value=service):
            with self.assertRaises(ValueError):
                await bridge.dispatch("play", {"udid": "phone", "waypoints": [[1, 2], [91, 2]], "speed": 5})
            with self.assertRaises(ValueError):
                await bridge.dispatch("play", {"udid": "phone", "waypoints": [[1, 2], [1, 3]], "speed": 0})
            service.invoke.assert_not_awaited()
            await bridge.dispatch("play", {"udid": "phone", "waypoints": [[1, 2], [1.5, 2.5]], "speed": 15.6})
        payload = service.invoke.await_args.args[1]
        self.assertEqual(payload["pacing"], {"interval": {"_0": 1.0}})
        self.assertEqual(payload["waypoints"][1], {"latitude": 1.5, "longitude": 2.5})
        self.assertEqual(service.invoke.await_args.kwargs["action_identifier"], "com.apple.coredevice.action.startlocationsimulation")

    async def test_unpin_without_location_service_explains_and_closes_tunnel(self):
        bridge = bridge_module.Bridge()
        rsd, tunnel, service = self.standalone_patches(services=())
        with patch.object(bridge, "prepare", AsyncMock()), \
                patch.object(bridge_module.userspace_tunnel, "UserspaceRsdTunnel", return_value=tunnel), \
                patch.object(bridge_module, "CoreDeviceService", return_value=service):
            with self.assertRaisesRegex(RuntimeError, "cannot keep a location"):
                await bridge.dispatch("unpin", {"udid": "phone"})
        tunnel.__aexit__.assert_awaited_once()
        self.assertIsNone(bridge.transport_error)

    async def test_large_xpc_messages_are_split_into_16k_frames(self):
        written = []
        connection = SimpleNamespace(next_message_id={bridge_module.remotexpc.ROOT_CHANNEL: 7},
                                     writer=SimpleNamespace(write=written.append, drain=AsyncMock()))
        waypoints = [{"latitude": 1.0, "longitude": 2.0}] * 600
        await bridge_module.remotexpc.RemoteXPCConnection.send_request(connection, {"waypoints": waypoints})
        self.assertGreater(len(written), 1)
        expected = bridge_module.remotexpc.create_xpc_wrapper({"waypoints": waypoints}, message_id=7, wanting_reply=False)
        # 9-byte HTTP/2 frame headers carry at most 16 KB each and rejoin to the original message.
        self.assertTrue(all(len(raw) - 9 <= 16384 for raw in written))
        self.assertEqual(b"".join(raw[9:] for raw in written), expected)
        self.assertEqual(connection.next_message_id[bridge_module.remotexpc.ROOT_CHANNEL], 8)

    async def test_enabling_wifi_preserves_same_phone_usb_stream(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.005)
        lockdown = AsyncMock()
        lockdown.paired = True
        lockdown.__aenter__.return_value = lockdown
        with patch.object(bridge_module, "emit"), patch.object(bridge_module, "usb_lockdown", AsyncMock(return_value=lockdown)), \
                patch.object(bridge_module.RemotePairingLockdownService, "create", AsyncMock()):
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
            await bridge.dispatch("enable-wifi", {"udid": "phone"})
            await self.wait_until(lambda: session["location"].set.await_count >= 3)
            self.assertIs(bridge.session, session)
            self.assertGreaterEqual(session["location"].set.await_count, 3)
            session["location"].clear.assert_not_awaited()
            with self.assertRaisesRegex(RuntimeError, "owns the USB session"):
                await bridge.dispatch("enable-wifi", {"udid": "another-phone"})

    async def test_wifi_finds_trusted_phone_advertising_private_address(self):
        # Bonjour carries the Private Wi-Fi Address, never the record's hardware MAC.
        record = {"WiFiMACAddress": "74:42:18:c4:cb:96"}
        answer = SimpleNamespace(instance="82:9e:43:6d:18:41@fe80::1-supportsRP-24", port=32498, addresses=[
            SimpleNamespace(full_ip="fe80::1%en0"), SimpleNamespace(full_ip="192.168.4.22")])
        lockdown = SimpleNamespace(udid="00008030-0000000000000001", paired=True, close=AsyncMock())
        home = SimpleNamespace(glob=lambda _pattern: [SimpleNamespace(name="phone.plist", read_bytes=lambda: b"")])
        with patch.object(bridge_module, "get_home_folder", return_value=home), \
                patch.object(bridge_module.plistlib, "loads", return_value=record), \
                patch.object(bridge_module, "browse_mobdev2", AsyncMock(return_value=[answer])), \
                patch.object(bridge_module, "browse_remotepairing", AsyncMock(return_value=[])), \
                patch.object(bridge_module, "create_using_tcp", AsyncMock(return_value=lockdown)) as tcp:
            found = [item async for item in bridge_module.get_mobdev2_lockdowns(only_paired=True, timeout=1)]
        self.assertEqual(found, [("192.168.4.22", lockdown)])
        tcp.assert_awaited_once_with(hostname="192.168.4.22", autopair=False, pair_record=record)

    async def test_wifi_browse_retries_until_phone_advertises_its_lan_address(self):
        # Rounds often list only USB-link addresses; the LAN one arrives later,
        # sometimes only in the RemotePairing advertisement.
        usb_only = SimpleNamespace(port=32498, addresses=[SimpleNamespace(full_ip="169.254.119.20"),
                                                          SimpleNamespace(full_ip="fe80::1%anri0")])
        lan = SimpleNamespace(port=49152, addresses=[SimpleNamespace(full_ip="192.168.4.37")])
        mobdev2 = AsyncMock(return_value=[usb_only])
        remotepairing = AsyncMock(side_effect=[[usb_only], [usb_only], [lan]])
        found = await bridge_module.browse_wifi(mobdev2, remotepairing, rounds=4, timeout=0)
        self.assertEqual(found, {"192.168.4.37": 49152})
        self.assertEqual(remotepairing.await_count, 3)

    async def test_wifi_discovery_deduplicates_and_closes_connections(self):
        bridge = bridge_module.Bridge()
        lockdown = AsyncMock()
        lockdown.udid = "00008030-0000000000000001"
        lockdown.paired = True
        lockdown.__aenter__.return_value = lockdown
        async def devices(**kwargs):
            yield "192.168.1.20", lockdown
            yield "fe80::1", lockdown
        bridge.describe = AsyncMock(return_value={"id": "phone", "connection": "wifi"})
        with patch.object(bridge_module, "get_mobdev2_lockdowns", devices):
            result = await bridge.dispatch("discover", {"connection": "wifi"})
        self.assertEqual(len(result), 1)
        self.assertEqual(lockdown.__aexit__.await_count, 2)

    async def test_wifi_reports_a_phone_that_answers_only_over_its_cable(self):
        usb_only = SimpleNamespace(port=49152, addresses=[SimpleNamespace(full_ip="169.254.92.184")])
        with self.assertRaisesRegex(bridge_module.WifiError, "only through the cable") as caught:
            await bridge_module.browse_wifi(AsyncMock(return_value=[usb_only]), rounds=2, timeout=0)
        self.assertEqual(bridge_module.explain(caught.exception), bridge_module.CABLE_ONLY)
        self.assertEqual(await bridge_module.browse_wifi(AsyncMock(return_value=[]), rounds=2, timeout=0), {})

    async def test_wifi_tunnel_separates_rejected_pairing_from_unreachable_and_remembers_address(self):
        udid = "00008030-0000000000000001"
        lan = SimpleNamespace(port=49152, addresses=[SimpleNamespace(full_ip="192.168.4.37")])
        service = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())
        with patch.object(bridge_module, "iter_remote_paired_identifiers", side_effect=lambda: iter([udid])), \
                patch.object(bridge_module, "browse_remotepairing", AsyncMock(return_value=[lan])) as browse, \
                patch.object(bridge_module, "RemotePairingTunnelService", return_value=service):
            for error, message in ((bridge_module.ConnectionTerminatedError(), "saved pairing"), (OSError(), "not found")):
                service.connect.side_effect = error
                with self.assertRaisesRegex(bridge_module.WifiError, message):
                    await bridge_module.wifi_tunnel_service(udid)
            self.assertEqual(service.close.await_count, 2)
            service.connect.side_effect = None
            await bridge_module.wifi_tunnel_service(udid)
            browses = browse.await_count
            await bridge_module.wifi_tunnel_service(udid)
            self.assertEqual(browse.await_count, browses)
            # A stale address falls back to browsing.
            service.connect.side_effect = [OSError(), None]
            await bridge_module.wifi_tunnel_service(udid)
            self.assertEqual(browse.await_count, browses + 1)

    async def test_wifi_verification_checks_identity_and_tunnel_without_touching_usb_stream(self):
        bridge, session, _ = self.connected_bridge()
        lockdown, tunnel = AsyncMock(), AsyncMock()
        lockdown.__aenter__.return_value = lockdown
        bridge.describe = AsyncMock(return_value={"id": "ios:phone", "connection": "wifi", "state": "ready"})
        with patch.object(bridge_module, "connection_lockdown", AsyncMock(return_value=lockdown)), \
                patch.object(bridge_module, "wifi_tunnel_service", AsyncMock(return_value=tunnel)):
            async with bridge.lock:  # A location refresh must not be held up by this check.
                result = await asyncio.wait_for(bridge.dispatch("verify-wifi", {"udid": "phone", "connection": "wifi"}), 1)
        self.assertEqual(result["state"], "ready")
        tunnel.close.assert_awaited_once()
        self.assertIs(bridge.session, session)


class HostIdentityTests(unittest.TestCase):
    def test_pairing_identity_survives_a_hostname_change(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            path = home / f"{bridge_module.get_remote_pairing_record_filename('phone')}.plist"
            with patch.object(bridge_module, "get_home_folder", return_value=home):
                bridge_module.remember_host_identity("phone", "HOST-A")
                self.assertFalse(path.exists())
                path.write_bytes(plistlib.dumps({"private_key": b"k"}))
                bridge_module.remember_host_identity("phone", "HOST-A")
            self.assertEqual(plistlib.loads(path.read_bytes()), {"private_key": b"k", "host_identifier": "HOST-A"})


if __name__ == "__main__":
    unittest.main()
