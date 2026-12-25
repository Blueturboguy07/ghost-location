"""Ghost iOS bridge: private JSONL stdin/stdout, one explicitly selected USB or Wi-Fi DVT session.

No request is acknowledged until the awaited upstream operation completes.
The DVT set selector expects a device reply; clear is an upstream no-reply selector.
"""
import asyncio
from contextlib import AsyncExitStack, aclosing, suppress
from contextvars import ContextVar
from datetime import datetime, timezone
import importlib.metadata
import json
import logging
import ipaddress
import math
import plistlib
import re
import sys

PROTOCOL_VERSION = 1
PINNED_VERSION = "11.82.0"
REFRESH_INTERVAL = 1.0
LOCATION_ACK_TIMEOUT = 5.0
# Up to four 2s Bonjour rounds plus lockdown handshakes; below the backend's 15s request limit.
WIFI_DISCOVERY_TIMEOUT = 12
# CoreDevice location simulation (what `devicectl device simulate location` uses) runs on
# the phone itself: a pin or route keeps going after the computer disconnects.
STANDALONE_SERVICE = "com.apple.coredevice.locationservice"
STANDALONE_FEATURE = "com.apple.coredevice.feature.simulatelocation"
STANDALONE_ACTIONS = {"pin": "setsimulatedlocation", "play": "startlocationsimulation", "unpin": "clearsimulatedlocation"}
# 3000 points (a ~180 KB XPC message) is the largest route verified on a phone.
MAX_PLAY_WAYPOINTS = 3000
MAX_REQUEST_BYTES = 1_000_000
PROTOCOL_OUT = sys.stdout
# Third-party prints must never corrupt the protocol stream.
sys.stdout = sys.stderr
logging.basicConfig(stream=sys.stderr, level=logging.WARNING)

from packaging.version import Version
from pymobiledevice3 import usbmux
from pymobiledevice3.bonjour import browse_mobdev2, browse_remotepairing
from pymobiledevice3.common import get_home_folder
from pymobiledevice3.exceptions import (AlreadyMountedError, ConnectionTerminatedError, NoSuchBuildIdentityError,
                                         RemotePairingCompletedError)
from pymobiledevice3.lockdown import create_using_tcp, create_using_usbmux
from pymobiledevice3.pair_records import get_remote_pairing_record_filename, iter_remote_paired_identifiers
from pymobiledevice3.remote import userspace_tunnel
from pymobiledevice3.remote.core_device.core_device_service import CoreDeviceService
from pymobiledevice3.remote.tunnel_service import (CoreDeviceTunnelProxy, RemotePairingLockdownService,
                                                   RemotePairingTunnelService)
from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
from pymobiledevice3.services.dvt.instruments.location_simulation import LocationSimulation
from pymobiledevice3.services.cryptexd import fetch_cryptex_ddi
from pymobiledevice3.services.mobile_image_mounter import (PersonalizedDdi, PersonalizedImageMounter,
                                                           auto_mount_personalized, fetch_personalized_ddi,
                                                           select_build_identity)


class WifiError(ConnectionError):
    """A Wi-Fi problem whose message already tells the user what to do."""


NOT_FOUND = "This trusted iPhone was not found on Wi-Fi. Unlock it, use the same network and enable Wi-Fi over USB first."
CABLE_ONLY = ("This iPhone answers only through the cable, not over Wi-Fi. On the iPhone, turn on Wi-Fi and join the "
              "same network as this computer (not a guest network), keep it unlocked, then try again.")
PAIRING_REJECTED = ("An iPhone answered on Wi-Fi but did not accept this computer's saved pairing. "
                    "Connect it by USB and choose Switch to Wi-Fi to pair again.")
# Last addresses that proved to be a given phone. Bonjour answers come and go while a
# phone sleeps, so reconnects try these first; identity is still verified every time.
KNOWN_LOCKDOWN = {}
KNOWN_TUNNEL = {}


def emit(value):
    PROTOCOL_OUT.write(json.dumps(value, ensure_ascii=True) + "\n")
    PROTOCOL_OUT.flush()


def coordinate(lat, lon):
    if (isinstance(lat, bool) or isinstance(lon, bool) or
            not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)) or
            not math.isfinite(lat) or not math.isfinite(lon) or abs(lat) > 90 or abs(lon) > 180):
        raise ValueError("Invalid latitude or longitude.")
    # XPC encodes Python ints as int64; CoreDevice decodes doubles.
    return {"latitude": float(lat), "longitude": float(lon)}


def standalone_input(method, params):
    if method == "pin":
        return coordinate(params.get("latitude"), params.get("longitude"))
    if method == "play":
        waypoints, speed = params.get("waypoints"), params.get("speed")
        if not isinstance(waypoints, list) or not 2 <= len(waypoints) <= MAX_PLAY_WAYPOINTS:
            raise ValueError("A phone route needs between 2 and 3000 points.")
        if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not 0.1 <= speed <= 100:
            raise ValueError("Route speed must be between 0.1 and 100 metres per second.")
        points = [coordinate(*point) if isinstance(point, list) and len(point) == 2 else coordinate(None, None)
                  for point in waypoints]
        # Update once a second, like the live session; the phone interpolates between points.
        return {"pacing": {"interval": {"_0": 1.0}}, "speed": float(speed), "waypoints": points}
    return {}


def explain(error):
    if isinstance(error, WifiError):
        return str(error)
    name = type(error).__name__
    if "Usbmuxd" in name:
        return "Apple USB services are unavailable. On Windows, install iTunes and reconnect the cable."
    if any(word in name for word in ("Pair", "Passcode", "UserDenied", "Password")):
        return "Unlock the iPhone and accept Trust This Computer, then try again."
    if "DeveloperMode" in name:
        return "Enable Developer Mode in iPhone Settings → Privacy & Security, restart, and confirm it."
    return f"{name}: {str(error) or 'The iPhone did not complete the operation.'}"


async def usb_lockdown(udid, autopair=False):
    if not isinstance(udid, str) or not re.fullmatch(r"[A-Za-z0-9-]{8,80}", udid):
        raise ValueError("A specific iPhone identifier is required.")
    # Explicit connection_type is essential: a paired phone may also appear over Wi-Fi.
    return await create_using_usbmux(serial=udid, connection_type="USB", autopair=autopair, pair_timeout=20)


def address_rank(address):
    # Routable IPv4 first, then IPv6. Link-local addresses are unusable (rank 4):
    # a cabled phone also advertises them over its USB network interface, which
    # would confirm "Wi-Fi" only until the cable is unplugged.
    try:
        ip = ipaddress.ip_address(address.split("%", 1)[0])
    except ValueError:
        return 4
    if ip.is_loopback or ip.is_link_local:
        return 4
    return 0 if ip.version == 4 else 1


def wifi_addresses(answer):
    return [address for address in sorted((item.full_ip for item in answer.addresses), key=address_rank)
            if address_rank(address) < 4]


async def browse_wifi(*browsers, rounds=4, timeout=2):
    """Return {address: port} for routable addresses advertised on the network.

    A phone's advertisements often list only its USB-link addresses and omit the
    Wi-Fi one for a round, so browse a few short rounds until one appears. Each
    browser is asked concurrently; ports come from the first browser listing an address.
    Raises WifiError when a phone answered every round but only over its cable.
    """
    found, cable_only = {}, False
    for _ in range(rounds):
        for answers in await asyncio.gather(*(browse(timeout=timeout) for browse in browsers)):
            for answer in answers:
                addresses = wifi_addresses(answer)
                cable_only = cable_only or bool(answer.addresses and not addresses)
                for address in addresses:
                    found.setdefault(address, answer.port)
        if found:
            break
    if cable_only and not found:
        raise WifiError(CABLE_ONLY)
    return found


async def get_mobdev2_lockdowns(only_paired=True, timeout=2):
    """Yield (address, lockdown) for trusted phones on Wi-Fi.

    Upstream matches pair records to Bonjour names by Wi-Fi MAC, but iOS
    advertises its Private Wi-Fi Address there while the record keeps the
    hardware MAC, so a trusted phone is never found. Try each trusted record
    instead; the lockdown session itself proves identity (callers check udid).
    Lockdown listens on its fixed port, so a RemotePairing advertisement's
    address serves as well as a mobdev2 one.
    """
    records = [plistlib.loads(file.read_bytes()) for file in get_home_folder().glob("*.plist")
               if not file.name.startswith("remote_")]
    if only_paired and not records:
        return
    yielded = set()

    async def addresses():
        known = list(dict.fromkeys(KNOWN_LOCKDOWN.values()))
        for address in known:
            yield address
        for address in await browse_wifi(browse_mobdev2, browse_remotepairing, timeout=timeout):
            if address not in known:
                yield address

    async for address in addresses():
        for record in records or [None]:
            try:
                lockdown = await asyncio.wait_for(
                    create_using_tcp(hostname=address, autopair=False, pair_record=record), 3)
            except Exception:
                continue
            if lockdown.udid in yielded:
                # One working address per phone is enough.
                await lockdown.close()
                break
            if only_paired and not lockdown.paired:
                await lockdown.close()
                continue
            yielded.add(lockdown.udid)
            KNOWN_LOCKDOWN[lockdown.udid] = address
            yield address, lockdown
            break


# A request chooses its transport explicitly. Child tunnel tasks inherit this
# context, while concurrent discovery and refresh tasks keep their own context.
CONNECTION = ContextVar("ghost_connection", default="usb")


async def connection_lockdown(udid, autopair=False):
    if CONNECTION.get() == "usb":
        return await usb_lockdown(udid, autopair=autopair)
    if not isinstance(udid, str) or not re.fullmatch(r"[A-Za-z0-9-]{8,80}", udid):
        raise ValueError("A specific iPhone identifier is required.")
    async with asyncio.timeout(WIFI_DISCOVERY_TIMEOUT):
        async with aclosing(get_mobdev2_lockdowns(only_paired=True, timeout=2)) as devices:
            async for _address, lockdown in devices:
                # Bonjour names and pairing records alone do not establish identity.
                if lockdown.udid == udid and lockdown.paired:
                    return lockdown
                await lockdown.close()
    raise WifiError(NOT_FOUND)


async def mount_developer_image(provider):
    """Mount the DMG image. Returns False for an iPhone the DMG does not list.

    The DMG lists only the iPhones known when it was built. A newer one takes the
    device-agnostic Cryptex1 image instead (Bridge.install_cryptex).
    """
    async with PersonalizedImageMounter(provider) as mounter:
        if await mounter.is_image_mounted("Personalized"):
            return True
        # Keep potentially slow first-run download off the session event loop.
        image, manifest, trustcache = await asyncio.to_thread(fetch_personalized_ddi)
        try:
            select_build_identity(plistlib.loads(manifest.read_bytes()),
                                  await mounter.query_personalization_identifiers())
        except NoSuchBuildIdentityError:
            return False
    async with PersonalizedImageMounter(provider) as mounter:
        with suppress(AlreadyMountedError):
            await mounter.mount(image, manifest, trustcache)
    return True


async def wifi_tunnel_service(udid):
    """RemotePairing tunnel over Bonjour, authenticated by the record enable-wifi saved.

    iOS resets CoreDeviceProxy over a network lockdown connection, so Wi-Fi cannot
    reuse the USB tunnel provider. Pair-verify proves this host; connect() still
    checks the tunnel's udid.
    """
    if udid not in set(iter_remote_paired_identifiers()):
        raise WifiError("This iPhone is not set up for Wi-Fi yet. Connect it by USB and choose Switch to Wi-Fi.")
    async def attempt(address, port):
        service = RemotePairingTunnelService(udid, address, port)
        try:
            await asyncio.wait_for(service.connect(autopair=False), 5)
        except BaseException:
            await service.close()
            raise
        KNOWN_TUNNEL[udid] = (address, port)
        return service

    if known := KNOWN_TUNNEL.get(udid):
        with suppress(Exception):
            return await attempt(*known)
        KNOWN_TUNNEL.pop(udid, None)
    rejected = False
    for address, port in (await browse_wifi(browse_remotepairing)).items():
        try:
            return await attempt(address, port)
        except ConnectionTerminatedError:
            rejected = True  # Pair-verify was refused, unlike an unreachable host.
        except Exception:
            continue
    raise WifiError(PAIRING_REJECTED if rejected else NOT_FOUND)


def remember_host_identity(udid, identifier):
    """Keep the identity the phone paired with inside its pairing record.

    Upstream recomputes it from the current hostname, which macOS changes between
    networks. The phone then sees an unknown computer and refuses the tunnel.
    """
    path = get_home_folder() / f"{get_remote_pairing_record_filename(udid)}.plist"
    if not path.exists():
        return
    record = plistlib.loads(path.read_bytes())
    if record.get("host_identifier") != identifier:
        record["host_identifier"] = identifier
        path.write_bytes(plistlib.dumps(record))


async def strict_usb_provider(serial, autopair, remotepairing_fallback=False):
    """Use only the requested transport; retain the pinned rootless tunnel lifecycle."""
    if CONNECTION.get() == "wifi":
        return userspace_tunnel.TunnelProvider(await wifi_tunnel_service(serial), None)
    lockdown = await connection_lockdown(serial, autopair=False)
    try:
        if not lockdown.paired:
            raise RuntimeError("Unlock the iPhone and trust this computer first.")
        return userspace_tunnel.TunnelProvider(await CoreDeviceTunnelProxy.create(lockdown), lockdown)
    except BaseException:
        await lockdown.close()
        raise


userspace_tunnel._create_no_root_tunnel_provider = strict_usb_provider


class Bridge:
    def __init__(self, refresh_interval=REFRESH_INTERVAL, acknowledgement_timeout=LOCATION_ACK_TIMEOUT):
        self.session = None
        self.lock = asyncio.Lock()
        self.refresh_interval = refresh_interval
        self.acknowledgement_timeout = acknowledgement_timeout
        self.target_sequence = 0
        self.transport_error = None

    async def describe(self, lockdown, connection):
        item = {"id": f"ios:{lockdown.udid}", "serial": lockdown.udid,
                "platform": "ios", "name": lockdown.all_values.get("DeviceName") or lockdown.product_type or "iPhone",
                "osVersion": lockdown.product_version, "connection": connection,
                "state": "unauthorized", "detail": "Unlock your iPhone and trust this computer over USB."}
        if not lockdown.paired:
            pass
        elif Version(lockdown.product_version) < Version("17.4"):
            item.update(state="setup-required", detail="This version supports iOS 17.4 or later.")
        elif not await lockdown.get_developer_mode_status():
            item.update(state="setup-required", detail="Enable Developer Mode in Settings → Privacy & Security.")
        else:
            item.update(state="ready", detail=f"{'Wi-Fi' if connection == 'wifi' else 'USB'} connected. Developer Mode enabled.")
        return item

    async def discover(self):
        result = []
        if CONNECTION.get() == "wifi":
            seen = set()
            # Bound Bonjour discovery so an unreachable paired phone cannot hang a scan.
            try:
                async with asyncio.timeout(WIFI_DISCOVERY_TIMEOUT):
                    async with aclosing(get_mobdev2_lockdowns(only_paired=True, timeout=2)) as devices:
                        async for _address, lockdown in devices:
                            async with lockdown:
                                if lockdown.udid not in seen and lockdown.paired:
                                    result.append(await self.describe(lockdown, "wifi"))
                                    seen.add(lockdown.udid)
            except (TimeoutError, WifiError):
                pass
            return result
        for device in await usbmux.list_devices():
            if device.connection_type != "USB":
                continue
            try:
                async with await usb_lockdown(device.serial) as lockdown:
                    result.append(await self.describe(lockdown, "usb"))
            except Exception as error:
                result.append({"id": f"ios:{device.serial}", "serial": device.serial,
                               "platform": "ios", "name": "iPhone", "osVersion": "",
                               "connection": "usb", "state": "unauthorized", "detail": explain(error)})
        return result

    async def enable_wifi(self, udid):
        if self.session and (self.session["udid"] != udid or self.session.get("connection", "usb") != "usb"):
            raise RuntimeError("Select the iPhone that owns the USB session.")
        async with await usb_lockdown(udid, autopair=True) as lockdown:
            if not lockdown.paired:
                raise RuntimeError("Unlock the iPhone and trust this computer first.")
            # Cache the existing trusted record for authenticated Bonjour discovery.
            await lockdown.save_pair_record()
            await lockdown.set_enable_wifi_connections(True)
            # The Wi-Fi tunnel needs a RemotePairing record. Pairing over trusted
            # USB lockdown is promptless; completion means the record was saved.
            pairing = await RemotePairingLockdownService.create(lockdown)
            try:
                await pairing.connect(autopair=True)
            except RemotePairingCompletedError:
                pass
            finally:
                await pairing.close()
            remember_host_identity(udid, pairing.identifier)
        return {"enabled": True, "message": "Wi-Fi enabled. Keep both devices on the same network, then choose Wi-Fi in Ghost."}

    async def verify_wifi(self, udid):
        """Prove both Wi-Fi channels work before the caller gives up its USB stream."""
        async with await connection_lockdown(udid) as lockdown:
            device = await self.describe(lockdown, "wifi")
        await (await wifi_tunnel_service(udid)).close()
        return device

    async def prepare(self, udid, mount=True):
        async with await connection_lockdown(udid, autopair=True) as lockdown:
            if not lockdown.paired:
                raise RuntimeError("Unlock the iPhone and trust this computer.")
            if Version(lockdown.product_version) < Version("17.4"):
                raise RuntimeError("This version requires iOS 17.4 or later.")
            if not await lockdown.get_developer_mode_status():
                raise RuntimeError("Enable Developer Mode in Settings → Privacy & Security, restart, and confirm it.")
            if CONNECTION.get() == "usb":
                if not await mount_developer_image(lockdown):
                    # The Cryptex1 image needs the RSD tunnel: install_cryptex() runs once it opens.
                    return {"ready": True, "developerImage": "cryptex",
                            "message": "iPhone developer services are ready."}
                return {"ready": True, "message": "iPhone developer services are ready."}
        # iOS refuses the image mounter over a Wi-Fi lockdown; mount through the
        # tunnel instead. An existing session already holds the one-per-process
        # tunnel, and a session for this phone proves the image is mounted.
        if mount and not self.session:
            tunnel = userspace_tunnel.UserspaceRsdTunnel(serial=udid, autopair=False, remotepairing_fallback=False)
            rsd = await tunnel.aopen()
            try:
                if rsd.udid != udid:
                    raise RuntimeError("Connected iPhone does not match the selected device.")
                await self.mount_through_tunnel(rsd)
            finally:
                try:
                    await asyncio.wait_for(tunnel.aclose(), 8)
                except BaseException as error:
                    self.transport_error = error
                    raise
        return {"ready": True, "message": "iPhone developer services are ready."}

    async def mount_through_tunnel(self, rsd, prepared=None):
        """Finish the developer image over an open tunnel; USB has normally mounted it already."""
        if CONNECTION.get() == "wifi":
            if not await mount_developer_image(rsd):
                await self.install_cryptex(rsd)
        elif prepared and prepared.get("developerImage") == "cryptex":
            await self.install_cryptex(rsd)

    async def install_cryptex(self, rsd):
        """Install the Cryptex1 developer image over the tunnel (iPhones the DMG does not list)."""
        async with PersonalizedImageMounter(rsd) as mounter:
            if await mounter.is_image_mounted("Personalized"):
                return
        # Keep the first-run download off the session event loop; the install reads this cache.
        await asyncio.to_thread(fetch_cryptex_ddi)
        with suppress(AlreadyMountedError):
            await auto_mount_personalized(rsd, image=PersonalizedDdi.CRYPTEX)

    async def connect(self, udid):
        if self.transport_error:
            raise RuntimeError("The previous iPhone transport did not close completely. Reset the connection to retry.")
        if self.session:
            if self.session["udid"] == udid and self.session.get("connection", "usb") == CONNECTION.get():
                # A new lockdown connection after replug says nothing about the old
                # DVT stream. Check its lifetime both before and after the USB probe.
                session = self.session
                if self.session_usable(session):
                    try:
                        async with await connection_lockdown(udid):
                            if self.session_usable(session):
                                return session
                    except BaseException:
                        await self.fail_session(session, "iPhone connection ended. Location state is unknown.")
                        raise
                await self.fail_session(session, "iPhone developer connection ended. Location state is unknown.")
            else:
                raise RuntimeError("Restore the active iPhone location before switching devices.")
        prepared = await self.prepare(udid, mount=False)
        stack = AsyncExitStack()
        try:
            tunnel = userspace_tunnel.UserspaceRsdTunnel(serial=udid, autopair=False, remotepairing_fallback=False)
            rsd = await stack.enter_async_context(tunnel)
            if rsd.udid != udid:
                raise RuntimeError("Connected iPhone does not match the selected device.")
            await self.mount_through_tunnel(rsd, prepared)
            dvt = await stack.enter_async_context(DvtProvider(rsd))
            location = await stack.enter_async_context(LocationSimulation(dvt))
        except BaseException:
            try:
                await asyncio.wait_for(stack.aclose(), 8)
            except BaseException as error:
                self.transport_error = error
                raise
            raise
        session = {"udid": udid, "connection": CONNECTION.get(), "stack": stack, "dvt": dvt, "tunnel": tunnel,
                   "location": location, "active": False, "valid": True, "target": None}
        self.session = session
        session["watcher"] = asyncio.create_task(self.watch_session(session))
        return session

    async def standalone(self, udid, method, payload):
        """Run one CoreDevice location command over a short-lived tunnel, then disconnect."""
        if self.session:
            if self.session["udid"] != udid:
                raise RuntimeError("Restore the active iPhone location before switching devices.")
            # The tunnel is one per process. Hand the location over from the live DVT stream.
            await self.close_session(clear=False)
        if self.transport_error:
            raise RuntimeError("The previous iPhone transport did not close completely. Reset the connection to retry.")
        prepared = await self.prepare(udid, mount=CONNECTION.get() == "usb")
        stack = AsyncExitStack()
        try:
            tunnel = userspace_tunnel.UserspaceRsdTunnel(serial=udid, autopair=False, remotepairing_fallback=False)
            rsd = await stack.enter_async_context(tunnel)
            if rsd.udid != udid:
                raise RuntimeError("Connected iPhone does not match the selected device.")
            await self.mount_through_tunnel(rsd, prepared)
            if STANDALONE_SERVICE not in rsd.peer_info.get("Services", {}):
                raise RuntimeError("This iPhone cannot keep a location by itself. Update iOS, or keep the phone connected.")
            service = await stack.enter_async_context(CoreDeviceService(rsd, STANDALONE_SERVICE))
            await asyncio.wait_for(service.invoke(STANDALONE_FEATURE, payload,
                                                  action_identifier=f"com.apple.coredevice.action.{STANDALONE_ACTIONS[method]}"), 20)
        finally:
            try:
                await asyncio.wait_for(stack.aclose(), 8)
            except BaseException as error:
                self.transport_error = error
                raise

    def session_usable(self, session):
        # _closed is the pinned DTXConnection's immediate close flag; wait_disconnected()
        # only completes after socket/channel cleanup, which can take seconds.
        return (self.session is session and session.get("valid", True) and
                not getattr(getattr(session.get("dvt"), "dtx", None), "_closed", False) and
                (not session.get("tunnel") or session["tunnel"].rsd is not None))

    def session_event(self, session, error):
        event = {"event": "session-ended", "deviceId": f"ios:{session['udid']}", "error": error}
        target = session.get("target")
        if target:
            event.update(sessionId=target["sessionId"], generation=target["generation"])
        return event

    async def fail_session(self, session, error):
        if self.session is not session:
            return
        event = self.session_event(session, error)
        report = session.get("active") or session.get("target") is not None
        try:
            await self.close_session(clear=False)
        finally:
            if report:
                emit(event)

    async def watch_session(self, session):
        await session["dvt"].dtx.wait_disconnected()
        # Invalidate before waiting for an in-flight request's lock. Replugging
        # must never make this dead stream eligible for reuse.
        session["valid"] = False
        async with self.lock:
            await self.fail_session(session, "iPhone connection ended. Location state is unknown; reconnect to restore it.")

    async def apply_target(self, session, target):
        # The pinned selector has only latitude/longitude, no timestamp argument.
        # The time below records the awaited reply, never a measured GPS fix.
        await asyncio.wait_for(session["location"].set(target["latitude"], target["longitude"]),
                               timeout=self.acknowledgement_timeout)
        if not self.session_usable(session) or session.get("target") is not target:
            raise ConnectionError("iPhone connection ended before the location acknowledgement was accepted.")
        target["refreshCount"] += 1
        target["refreshedAt"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        return {"deviceId": f"ios:{session['udid']}", "sessionId": target["sessionId"],
                "generation": target["generation"], "latitude": target["latitude"], "longitude": target["longitude"],
                "refreshedAt": target["refreshedAt"], "refreshCount": target["refreshCount"],
                "refreshIntervalMs": round(self.refresh_interval * 1000)}

    async def refresh_session(self, session):
        while True:
            await asyncio.sleep(self.refresh_interval)
            async with self.lock:
                if self.session is not session or not session.get("active"):
                    return
                try:
                    if not self.session_usable(session):
                        raise ConnectionError("iPhone developer transport is closed.")
                    acknowledged = await self.apply_target(session, session["target"])
                    emit({"event": "location-refreshed", **acknowledged})
                except Exception as error:
                    await self.fail_session(session, f"iPhone location refresh failed ({explain(error)}). Location state is unknown; reconnect to retry.")
                    return

    async def close_session(self, clear):
        session, self.session = self.session, None
        if not session:
            return
        session["valid"] = False
        tasks = [session[name] for name in ("watcher", "refresher")
                 if session.get(name) and session[name] is not asyncio.current_task()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        try:
            if clear and session["active"]:
                await asyncio.wait_for(session["location"].clear(), self.acknowledgement_timeout)
                session["active"] = False
        finally:
            try:
                await asyncio.wait_for(session["stack"].aclose(), 8)
            except BaseException as error:
                # Upstream owns a process-global tunnel singleton. If its cleanup
                # fails, a fresh process is required before any reconnect attempt.
                self.transport_error = error
                raise

    async def dispatch(self, method, params):
        connection = params.get("connection", "usb")
        if connection not in ("usb", "wifi"):
            raise ValueError("Choose USB or Wi-Fi.")
        token = CONNECTION.set(connection)
        try:
            return await self._dispatch(method, params)
        finally:
            CONNECTION.reset(token)

    async def _dispatch(self, method, params):
        if method == "status":
            version = importlib.metadata.version("pymobiledevice3")
            return {"available": version == PINNED_VERSION, "message": f"iPhone support {version}; iOS 17.4+ over USB or paired Wi-Fi.",
                    "protocolVersion": PROTOCOL_VERSION}
        # Discovery opens independent lockdown connections. It
        # must not pause the persistent DVT refresh loop behind slow trust probes.
        if method == "discover":
            return await self.discover()
        if method == "verify-wifi":
            return await self.verify_wifi(params.get("udid"))
        async with self.lock:
            if method == "enable-wifi":
                return await self.enable_wifi(params.get("udid"))
            if method == "prepare":
                return await self.prepare(params.get("udid"))
            if method == "set":
                lat, lon = params.get("latitude"), params.get("longitude")
                coordinate(lat, lon)
                session_id = params.get("sessionId")
                if session_id is not None and (not isinstance(session_id, str) or len(session_id) > 200):
                    raise ValueError("Invalid location session identifier.")
                session = await self.connect(params.get("udid"))
                self.target_sequence += 1
                target = {"latitude": lat, "longitude": lon, "sessionId": session_id,
                          "generation": params.get("generation", self.target_sequence), "refreshCount": 0}
                # Replace the whole intent while holding the same lock as refresh.
                # A prior coordinate can never be sent after this update begins.
                session["target"] = target
                try:
                    acknowledged = await self.apply_target(session, target)
                    session["active"] = True
                    if not session.get("refresher") or session["refresher"].done():
                        session["refresher"] = asyncio.create_task(self.refresh_session(session))
                    return {"applied": True, **acknowledged}
                except BaseException:
                    await self.fail_session(session, "Location update failed. Location state is unknown; reconnect to restore it.")
                    raise
            if method in STANDALONE_ACTIONS:
                await self.standalone(params.get("udid"), method, standalone_input(method, params))
                messages = {"pin": "The iPhone holds this location by itself. You can unplug it.",
                            "play": "The iPhone is playing the route by itself. You can unplug it.",
                            "unpin": "Restore command sent to the iPhone."}
                return {"applied": method != "unpin", "cleared": method == "unpin", "message": messages[method]}
            if method == "clear":
                session = await self.connect(params.get("udid"))
                try:
                    await asyncio.wait_for(session["location"].clear(), self.acknowledgement_timeout)
                    session["active"] = False
                except BaseException:
                    emit(self.session_event(session, "Restore command failed. Location state is unknown; reconnect to restore it."))
                    raise
                finally:
                    await self.close_session(clear=False)
                return {"cleared": True, "message": "Restore command sent to the iPhone."}
            if method == "reset":
                if self.session and self.session["udid"] != params.get("udid"):
                    raise ValueError("The selected iPhone does not own the current session.")
                await self.close_session(clear=False)
                if self.transport_error:
                    raise RuntimeError("iPhone transport cleanup failed; restart the sidecar before reconnecting.")
                return {"reset": True, "message": "Developer transport closed; the next request creates a fresh connection."}
            if method == "shutdown":
                # A normal quit may explicitly preserve an unresolved session journal
                # without sending another restore command. Closing the transport does
                # not guarantee the OS will retain (or clear) the simulated location.
                await self.close_session(clear=params.get("restore", True) is not False)
                return {"stopped": True}
            raise ValueError("Unknown iPhone operation.")


async def main():
    bridge = Bridge()
    try:
        while True:
            line = await asyncio.to_thread(sys.stdin.readline)
            if not line:
                break
            request = {}
            try:
                # A phone-played route carries up to 20000 points (about 1 MB).
                if len(line) > MAX_REQUEST_BYTES:
                    raise ValueError("Request is too large.")
                request = json.loads(line)
                if not isinstance(request, dict) or not isinstance(request.get("params", {}), dict):
                    request = {}
                    raise ValueError("Invalid request.")
                method = request.get("method")
                result = await bridge.dispatch(method, request.get("params", {}))
                emit({"id": request.get("id"), "ok": True, "result": result})
                if method == "shutdown":
                    break
            except Exception as error:
                emit({"id": request.get("id"), "ok": False, "error": explain(error)})
    finally:
        with suppress(Exception):
            await asyncio.wait_for(bridge.close_session(clear=True), 8)


if __name__ == "__main__":
    if sys.version_info < (3, 13):
        raise RuntimeError("This bridge requires Python 3.13+ for the Wi-Fi TLS-PSK tunnel.")
    if importlib.metadata.version("pymobiledevice3") != PINNED_VERSION:
        raise RuntimeError(f"This bridge requires pymobiledevice3 {PINNED_VERSION}.")
    asyncio.run(main())
