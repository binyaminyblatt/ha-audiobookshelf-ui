"""Audiobookshelf UI companion integration for Home Assistant."""

from __future__ import annotations

import base64
import hmac
import logging
import re
import time
from pathlib import Path
from typing import Any

import aiohttp
from aiohttp import web
import voluptuous as vol
from homeassistant.components import websocket_api
from homeassistant.components.http import HomeAssistantView, StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import (
    AbsApiError,
    UserContext,
    abs_request,
    async_get_or_create_secret,
    get_absorb_config,
    get_explicit_policy,
    resolve_user_context,
    resolve_user_contexts,
    resolve_voice_user_context,
    sign_absorb_token,
    sign_author_url,
    sign_cover_url,
    sign_stream_url,
    sign_unlock_token,
    verify_absorb_token,
    verify_signed_params,
    verify_unlock_token,
)
from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

_VIEWS_KEY = f"{DOMAIN}_views_registered"
_WS_KEY = f"{DOMAIN}_ws_registered"
_STATIC_KEY = f"{DOMAIN}_static_registered"
_CARD_URL_BASE = "/audiobookshelf_ui_static/audiobookshelf-player-card.js"
_CARD_URL = f"{_CARD_URL_BASE}?v=0.7.0"
_SVC_KEY = f"{DOMAIN}_svc_registered"
_PENDING_CMD_KEY = f"{DOMAIN}_pending_cmd"


async def _async_register_lovelace_resource(hass: HomeAssistant) -> None:
    """Auto-register the bundled Lovelace card JS module in storage mode."""
    lovelace = hass.data.get("lovelace")
    resources = getattr(lovelace, "resources", None)
    if resources is None or not hasattr(resources, "async_items"):
        return

    try:
        if hasattr(resources, "loaded") and not resources.loaded:
            await resources.async_load()
        for item in resources.async_items():
            url = item.get("url", "")
            if url == _CARD_URL:
                return
            if url.startswith(_CARD_URL_BASE):
                await resources.async_update_item(
                    item["id"], {"res_type": "module", "url": _CARD_URL}
                )
                return
        await resources.async_create_item({"res_type": "module", "url": _CARD_URL})
    except Exception as err:  # noqa: BLE001
        _LOGGER.debug("Could not auto-register Lovelace resource: %s", err)


async def _ensure_absorb_web_bundle(hass: HomeAssistant) -> None:
    """Download and extract the static Absorb Web bundle if not yet present."""
    absorb_dir = Path(__file__).parent / "frontend" / "absorb"
    if (absorb_dir / "index.html").is_file():
        return
    fallback_url = "https://github.com/pounat/absorb/releases/download/v1.15.1-319/absorb-1.15.1-319-pre-web.zip"
    url = fallback_url
    try:
        session = async_get_clientsession(hass)
        try:
            async with session.get(
                "https://api.github.com/repos/pounat/absorb/releases?per_page=5",
                timeout=aiohttp.ClientTimeout(total=20),
            ) as rel_resp:
                if rel_resp.status == 200:
                    releases = await rel_resp.json()
                    for rel in releases or []:
                        for asset in rel.get("assets") or []:
                            dl = str(asset.get("browser_download_url") or "")
                            if dl.endswith("-web.zip"):
                                url = dl
                                break
                        if url != fallback_url:
                            break
        except Exception:  # noqa: BLE001
            pass

        timeout = aiohttp.ClientTimeout(total=180)
        async with session.get(url, timeout=timeout) as resp:
            if resp.status >= 400:
                _LOGGER.warning("Could not download Absorb Web bundle (%s): HTTP %s", url, resp.status)
                return
            data = await resp.read()

        def _extract() -> None:
            import io
            import zipfile

            absorb_dir.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                zf.extractall(absorb_dir)

        await hass.async_add_executor_job(_extract)
        _LOGGER.info("Installed static Absorb Web bundle to %s", absorb_dir)
    except Exception as err:  # noqa: BLE001
        _LOGGER.warning("Failed to install Absorb Web bundle: %s", err)


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Audiobookshelf UI from a config entry."""
    await async_get_or_create_secret(hass)
    hass.async_create_task(_ensure_absorb_web_bundle(hass))

    if not hass.data.get(_STATIC_KEY):
        frontend_dir = Path(__file__).parent / "frontend"
        await hass.http.async_register_static_paths(
            [StaticPathConfig("/audiobookshelf_ui_static", str(frontend_dir), False)]
        )
        hass.data[_STATIC_KEY] = True

    await _async_register_lovelace_resource(hass)

    if not hass.data.get(_VIEWS_KEY):
        hass.http.register_view(AudiobookshelfCoverProxyView(hass))
        hass.http.register_view(AudiobookshelfAuthorProxyView(hass))
        hass.http.register_view(AudiobookshelfStreamProxyView(hass))
        hass.http.register_view(AudiobookshelfAbsorbProxyView(hass))
        hass.http.register_view(AudiobookshelfAbsProxyView(hass))
        hass.data[_VIEWS_KEY] = True

    if not hass.data.get(_WS_KEY):
        websocket_api.async_register_command(hass, ws_me)
        websocket_api.async_register_command(hass, ws_absorb_auth)
        websocket_api.async_register_command(hass, ws_unlock_explicit)
        websocket_api.async_register_command(hass, ws_home)
        websocket_api.async_register_command(hass, ws_continue_listening)
        websocket_api.async_register_command(hass, ws_library_items)
        websocket_api.async_register_command(hass, ws_item)
        websocket_api.async_register_command(hass, ws_author)
        websocket_api.async_register_command(hass, ws_series)
        websocket_api.async_register_command(hass, ws_collection)
        websocket_api.async_register_command(hass, ws_create_bookmark)
        websocket_api.async_register_command(hass, ws_delete_bookmark)
        websocket_api.async_register_command(hass, ws_play)
        websocket_api.async_register_command(hass, ws_sync)
        websocket_api.async_register_command(hass, ws_remove_continue)
        websocket_api.async_register_command(hass, ws_close_session)
        websocket_api.async_register_command(hass, ws_consume_command)
        websocket_api.async_register_command(hass, ws_subscribe_commands)
        hass.data[_WS_KEY] = True

    if not hass.data.get(_SVC_KEY):
        async def _svc_search(call: ServiceCall) -> dict[str, Any]:
            return await async_handle_search(hass, call)

        async def _svc_search_and_play(call: ServiceCall) -> dict[str, Any]:
            return await async_handle_search_and_play(hass, call)

        async def _svc_open_page(call: ServiceCall) -> dict[str, Any]:
            return await async_handle_open_page(hass, call)

        async def _svc_player_control(call: ServiceCall) -> dict[str, Any]:
            return await async_handle_player_control(hass, call)

        hass.services.async_register(
            DOMAIN,
            "search",
            _svc_search,
            schema=vol.Schema(
                {
                    vol.Optional("query", default=""): str,
                    vol.Optional("limit", default=6): vol.All(
                        vol.Coerce(int), vol.Range(min=1, max=20)
                    ),
                    vol.Optional("include_continue", default=False): bool,
                    vol.Optional("user"): vol.Any(str, None),
                }
            ),
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "search_and_play",
            _svc_search_and_play,
            schema=vol.Schema(
                {
                    vol.Optional("query", default=""): str,
                    vol.Optional("item_id"): vol.Any(str, None),
                    vol.Optional("episode_id"): vol.Any(str, None),
                    vol.Optional("play", default=True): bool,
                    vol.Optional("user"): vol.Any(str, None),
                }
            ),
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "open_page",
            _svc_open_page,
            schema=vol.Schema(
                {
                    vol.Optional("query", default=""): str,
                    vol.Optional("kind", default="auto"): vol.In(
                        ["auto", "author", "series", "book", "home", "library", "player"]
                    ),
                    vol.Optional("user"): vol.Any(str, None),
                }
            ),
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.services.async_register(
            DOMAIN,
            "player_control",
            _svc_player_control,
            schema=vol.Schema(
                {
                    vol.Required("command"): vol.In(
                        [
                            "play",
                            "pause",
                            "toggle",
                            "skip_forward",
                            "skip_backward",
                            "next_chapter",
                            "prev_chapter",
                            "set_speed",
                            "sleep_timer",
                            "bookmark",
                        ]
                    ),
                    vol.Optional("value"): vol.Any(int, float, str, None),
                }
            ),
            supports_response=SupportsResponse.OPTIONAL,
        )
        hass.data[_SVC_KEY] = True

    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a config entry."""
    return True


def _require_context(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg_id: int,
    abs_user_id: str | None = None,
) -> UserContext | None:
    """Resolve UserContext or send an explicit unmapped_user error."""
    user = connection.user
    ctx = resolve_user_context(hass, user.id if user else None, abs_user_id)
    if ctx is None:
        connection.send_error(
            msg_id,
            "unmapped_user",
            "This Home Assistant user is not mapped to an Audiobookshelf account. "
            "Open Settings → Devices & Services → Audiobookshelf Plus → Configure "
            "or Audiobookshelf UI → Configure to map this user.",
        )
        return None
    return ctx


async def _should_filter_explicit(
    hass: HomeAssistant, ha_user_id: str | None, unlock_token: str | None
) -> tuple[bool, bool, bool]:
    """Return (hide_explicit_active, policy_enabled, can_unlock)."""
    policy_enabled, pin = get_explicit_policy(hass, ha_user_id)
    if not policy_enabled:
        return False, False, False
    if unlock_token:
        secret = await async_get_or_create_secret(hass)
        if verify_unlock_token(secret, ha_user_id, unlock_token):
            return False, True, bool(pin)
    return True, True, bool(pin)


def _is_explicit_item(raw: dict[str, Any]) -> bool:
    """Return True if an Audiobookshelf libraryItem is marked explicit."""
    media = raw.get("media") or {}
    meta = media.get("metadata") or {}
    return bool(meta.get("explicit"))


def _extract_progress_map(me_data: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Build itemId -> progress dict from /api/me payload."""
    out: dict[str, dict[str, Any]] = {}
    for mp in me_data.get("mediaProgress") or []:
        if not isinstance(mp, dict):
            continue
        item_id = mp.get("libraryItemId")
        if not item_id:
            continue
        ep_id = mp.get("episodeId")
        key = f"{item_id}:{ep_id}" if ep_id else item_id
        out[key] = {
            "progress": float(mp.get("progress") or 0),
            "current_time": float(mp.get("currentTime") or 0),
            "duration": float(mp.get("duration") or 0),
            "is_finished": bool(mp.get("isFinished", False)),
            "last_update": mp.get("lastUpdate"),
        }
    return out


def _normalize_item(
    raw: dict[str, Any],
    secret: bytes,
    ctx: UserContext,
    progress_map: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Normalize an Audiobookshelf libraryItem (or in-progress item) for the UI."""
    item_id = raw.get("id", "")
    media = raw.get("media") or {}
    meta = media.get("metadata") or {}
    ep = raw.get("recentEpisode") or raw.get("episode")

    title = meta.get("title") or "Untitled"
    author = meta.get("authorName") or ""
    if not author and isinstance(meta.get("authors"), list):
        author = ", ".join(a.get("name", "") for a in meta["authors"] if a.get("name"))

    duration = float(media.get("duration") or 0)
    episode_id = None
    episode_title = None
    if isinstance(ep, dict):
        episode_id = ep.get("id")
        episode_title = ep.get("title")
        if ep.get("duration"):
            duration = float(ep["duration"])

    prog_key = f"{item_id}:{episode_id}" if episode_id else item_id
    prog = (progress_map or {}).get(prog_key) or (progress_map or {}).get(item_id) or {}
    if not prog and isinstance(raw.get("userMediaProgress"), dict):
        ump = raw["userMediaProgress"]
        prog = {
            "progress": float(ump.get("progress") or 0),
            "current_time": float(ump.get("currentTime") or 0),
            "duration": float(ump.get("duration") or duration),
            "is_finished": bool(ump.get("isFinished", False)),
        }

    series_id = None
    series_title = None
    if isinstance(meta.get("series"), list) and meta["series"]:
        first_ser = meta["series"][0]
        if isinstance(first_ser, dict):
            series_id = first_ser.get("id")
            series_title = first_ser.get("name")

    return {
        "id": item_id,
        "library_id": raw.get("libraryId"),
        "media_type": raw.get("mediaType") or "book",
        "title": title,
        "author": author,
        "series_id": series_id,
        "series_title": series_title,
        "explicit": bool(meta.get("explicit")),
        "episode_id": episode_id,
        "episode_title": episode_title,
        "duration": duration,
        "current_time": float(prog.get("current_time") or 0),
        "progress": float(prog.get("progress") or 0),
        "is_finished": bool(prog.get("is_finished", False)),
        "added_at": raw.get("addedAt") or 0,
        "cover_url": sign_cover_url(secret, item_id, ctx.ha_user_id, ctx.abs_user_id)
        if item_id
        else None,
    }


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/unlock_explicit",
        vol.Required("pin"): str,
    }
)
@websocket_api.async_response
async def ws_unlock_explicit(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Verify the predefined PIN and return a session-scoped explicit-unlock token."""
    user = connection.user
    ha_user_id = user.id if user else None
    _, configured_pin = get_explicit_policy(hass, ha_user_id)
    submitted_pin = str(msg.get("pin") or "").strip()

    if not configured_pin:
        connection.send_error(
            msg["id"],
            "pin_not_configured",
            "No unlock PIN is configured in Audiobookshelf UI settings.",
        )
        return

    if not hmac.compare_digest(submitted_pin, configured_pin):
        connection.send_error(msg["id"], "invalid_pin", "Incorrect unlock code.")
        return

    secret = await async_get_or_create_secret(hass)
    token = sign_unlock_token(secret, ha_user_id or "")
    connection.send_result(msg["id"], {"unlock_token": token})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/me",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
    }
)
@websocket_api.async_response
async def ws_me(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return mapping status, available profiles, and visible libraries."""
    user = connection.user
    ha_user_id = user.id if user else None
    contexts = resolve_user_contexts(hass, ha_user_id)
    if not contexts:
        connection.send_result(
            msg["id"],
            {
                "mapped": False,
                "ha_user_id": ha_user_id,
                "ha_user_name": user.name if user else "Unknown",
                "available_users": [],
            },
        )
        return

    requested_aid = msg.get("abs_user_id")
    ctx = next((c for c in contexts if c.abs_user_id == requested_aid), contexts[0])
    hide_explicit, policy_enabled, can_unlock = await _should_filter_explicit(
        hass, ha_user_id, msg.get("unlock_token")
    )

    try:
        libs_resp = await abs_request(hass, ctx, "GET", "/api/libraries")
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", f"Failed to connect to Audiobookshelf: {err}")
        return

    libraries = []
    for lib in libs_resp.get("libraries") or []:
        lib_id = lib.get("id")
        if not lib_id:
            continue
        if hide_explicit:
            try:
                sample = await abs_request(
                    hass,
                    ctx,
                    "GET",
                    f"/api/libraries/{lib_id}/items",
                    params={"limit": 50, "page": 0},
                )
                results = (sample or {}).get("results") or []
                if not any(not _is_explicit_item(it) for it in results):
                    continue
            except Exception:  # noqa: BLE001
                pass
        libraries.append(
            {
                "id": lib_id,
                "name": lib.get("name"),
                "media_type": lib.get("mediaType"),
                "icon": lib.get("icon"),
            }
        )

    default_ui, absorb_url = get_absorb_config(hass)
    local_absorb = (Path(__file__).parent / "frontend" / "absorb" / "index.html").is_file()
    absorb_enabled = bool(absorb_url) or local_absorb
    connection.send_result(
        msg["id"],
        {
            "mapped": True,
            "ha_user_id": ctx.ha_user_id,
            "ha_user_name": user.name if user else ctx.username,
            "abs_username": ctx.username,
            "abs_user_id": ctx.abs_user_id,
            "explicit_locked": hide_explicit,
            "explicit_policy": policy_enabled,
            "can_unlock_explicit": can_unlock,
            "default_ui": default_ui,
            "absorb_enabled": absorb_enabled,
            "absorb_proxy_url": f"/api/{DOMAIN}/absorb/index.html" if absorb_enabled else "",
            "available_users": [
                {"abs_user_id": c.abs_user_id, "username": c.username} for c in contexts
            ],
            "libraries": libraries,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/absorb_auth",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
    }
)
@websocket_api.async_response
async def ws_absorb_auth(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return a short-lived signed proxy token for auto-logging into Absorb Web."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    _, absorb_url = get_absorb_config(hass)
    local_absorb = (Path(__file__).parent / "frontend" / "absorb" / "index.html").is_file()
    if not absorb_url and not local_absorb:
        connection.send_error(
            msg["id"],
            "absorb_not_configured",
            "Absorb Web bundle is not installed and no external Absorb URL is configured.",
        )
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    connection.send_result(
        msg["id"],
        {
            "username": ctx.username,
            "abs_user_id": ctx.abs_user_id,
            "token": sign_absorb_token(
                secret, ctx.ha_user_id, ctx.abs_user_id, unlocked=not hide_explicit
            ),
            "abs_proxy_path": f"/api/{DOMAIN}/abs_proxy",
            "absorb_proxy_url": f"/api/{DOMAIN}/absorb/index.html",
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/home",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
        vol.Optional("library_ids", default=[]): [str],
    }
)
@websocket_api.async_response
async def ws_home(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return Audiobookshelf homepage shelves (Continue, Next in Series, Recent, Authors, etc.)."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    try:
        in_prog = await abs_request(hass, ctx, "GET", "/api/me/items-in-progress")
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
        stats_data = await abs_request(hass, ctx, "GET", "/api/me/listening-stats")
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    progress_map = _extract_progress_map(me_data or {})
    raw_in_prog = (in_prog or {}).get("libraryItems") or []
    if hide_explicit:
        raw_in_prog = [it for it in raw_in_prog if not _is_explicit_item(it)]
    continue_items = [_normalize_item(it, secret, ctx, progress_map) for it in raw_in_prog]

    shelves: list[dict[str, Any]] = []
    shelf_by_key: dict[str, dict[str, Any]] = {}

    for lib_id in (msg.get("library_ids") or [])[:5]:
        try:
            pers = await abs_request(
                hass, ctx, "GET", f"/api/libraries/{lib_id}/personalized"
            )
        except Exception:  # noqa: BLE001
            continue
        if not isinstance(pers, list):
            continue

        for shelf in pers:
            if not isinstance(shelf, dict):
                continue
            sid = str(shelf.get("id") or "")
            stype = str(shelf.get("type") or "")
            label = str(shelf.get("label") or sid)
            if sid == "continue-listening":
                continue

            entities = shelf.get("entities") or []
            norm_entities: list[dict[str, Any]] = []

            if stype == "authors":
                for au in entities:
                    if not isinstance(au, dict) or not au.get("id"):
                        continue
                    au_id = str(au["id"])
                    norm_entities.append(
                        {
                            "id": au_id,
                            "library_id": lib_id,
                            "name": str(au.get("name") or "Unknown"),
                            "num_books": int(au.get("numBooks") or 0),
                            "image_url": sign_author_url(
                                secret, au_id, ctx.ha_user_id, ctx.abs_user_id
                            )
                            if au.get("imagePath")
                            else None,
                        }
                    )
            elif stype == "series":
                for ser in entities:
                    if not isinstance(ser, dict):
                        continue
                    books = ser.get("books") or []
                    if hide_explicit:
                        books = [b for b in books if not _is_explicit_item(b)]
                    if not books:
                        continue
                    # Pick the next unread/in-progress book in the series if available
                    target_book = next(
                        (
                            b
                            for b in books
                            if not (progress_map.get(b.get("id", "")) or {}).get("is_finished")
                        ),
                        books[0],
                    )
                    norm = _normalize_item(target_book, secret, ctx, progress_map)
                    norm["series_id"] = ser.get("id") or norm.get("series_id")
                    norm["series_name"] = ser.get("name") or norm["title"]
                    norm["series_count"] = len(books)
                    norm_entities.append(norm)
            else:
                for it in entities:
                    if not isinstance(it, dict) or not it.get("id"):
                        continue
                    if hide_explicit and _is_explicit_item(it):
                        continue
                    norm_entities.append(_normalize_item(it, secret, ctx, progress_map))

            if not norm_entities:
                continue

            key = f"{sid}:{stype}"
            if key in shelf_by_key:
                existing_ids = {e.get("id") for e in shelf_by_key[key]["entities"]}
                for ne in norm_entities:
                    if ne.get("id") not in existing_ids:
                        shelf_by_key[key]["entities"].append(ne)
                        existing_ids.add(ne.get("id"))
            else:
                entry = {
                    "id": sid,
                    "label": label,
                    "type": stype,
                    "entities": norm_entities,
                }
                shelf_by_key[key] = entry
                shelves.append(entry)

    for sh in shelves:
        sh["entities"] = sh["entities"][:12]

    stats = {
        "today": float((stats_data or {}).get("today") or 0),
        "total_time": float((stats_data or {}).get("totalTime") or 0),
    }

    connection.send_result(
        msg["id"],
        {
            "continue_listening": continue_items,
            "shelves": shelves,
            "stats": stats,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/continue_listening",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
    }
)
@websocket_api.async_response
async def ws_continue_listening(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the selected user's in-progress items across all libraries."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    try:
        in_prog = await abs_request(hass, ctx, "GET", "/api/me/items-in-progress")
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    progress_map = _extract_progress_map(me_data or {})
    raw_items = (in_prog or {}).get("libraryItems") or []
    if hide_explicit:
        raw_items = [it for it in raw_items if not _is_explicit_item(it)]
    items = [_normalize_item(it, secret, ctx, progress_map) for it in raw_items]
    connection.send_result(msg["id"], {"items": items})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/library_items",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
        vol.Required("library_id"): str,
        vol.Optional("search", default=""): str,
        vol.Optional("author_id"): vol.Any(str, None),
        vol.Optional("view", default="items"): vol.In(["items", "series", "collections"]),
        vol.Optional("sort", default="addedAt"): vol.In(["addedAt", "title", "author", "duration"]),
        vol.Optional("desc", default=True): bool,
        vol.Optional("progress_filter", default="all"): vol.In(
            ["all", "in_progress", "unread", "finished"]
        ),
        vol.Optional("limit", default=30): int,
        vol.Optional("page", default=0): int,
    }
)
@websocket_api.async_response
async def ws_library_items(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Browse or search items, series, or collections in a specific Audiobookshelf library."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    library_id = msg["library_id"]
    search = (msg.get("search") or "").strip()
    author_id = (msg.get("author_id") or "").strip() or None
    view = msg.get("view") or "items"
    sort_key = msg.get("sort") or "addedAt"
    desc_flag = 1 if msg.get("desc", True) else 0
    progress_filter = msg.get("progress_filter") or "all"
    limit = max(1, min(100, msg["limit"]))
    page = max(0, msg["page"])

    sort_map = {
        "addedAt": "addedAt",
        "title": "media.metadata.title",
        "author": "media.metadata.authorName",
        "duration": "media.duration",
    }
    if sort_key in ("title", "author"):
        desc_flag = 0 if msg.get("desc") is None else desc_flag

    try:
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
        if view == "series" and not search and not author_id:
            data = await abs_request(
                hass,
                ctx,
                "GET",
                f"/api/libraries/{library_id}/series",
                params={"limit": limit, "page": page},
            )
            groups = []
            for ser in (data or {}).get("results") or []:
                if not isinstance(ser, dict) or not ser.get("id"):
                    continue
                books = ser.get("books") or []
                if hide_explicit:
                    books = [b for b in books if not _is_explicit_item(b)]
                if not books:
                    continue
                first_id = books[0].get("id")
                groups.append(
                    {
                        "id": str(ser["id"]),
                        "library_id": library_id,
                        "kind": "series",
                        "name": str(ser.get("name") or "Series"),
                        "num_books": len(books),
                        "cover_url": sign_cover_url(
                            secret, first_id, ctx.ha_user_id, ctx.abs_user_id
                        )
                        if first_id
                        else None,
                    }
                )
            total = int((data or {}).get("total") or len(groups))
            connection.send_result(
                msg["id"], {"items": groups, "total": total, "page": page, "view": "series"}
            )
            return

        if view == "collections" and not search and not author_id:
            data = await abs_request(
                hass,
                ctx,
                "GET",
                f"/api/libraries/{library_id}/collections",
                params={"limit": limit, "page": page},
            )
            groups = []
            for col in (data or {}).get("results") or []:
                if not isinstance(col, dict) or not col.get("id"):
                    continue
                books = col.get("books") or []
                if hide_explicit:
                    books = [b for b in books if not _is_explicit_item(b)]
                first_id = books[0].get("id") if books else None
                groups.append(
                    {
                        "id": str(col["id"]),
                        "library_id": library_id,
                        "kind": "collection",
                        "name": str(col.get("name") or "Collection"),
                        "num_books": len(books),
                        "cover_url": sign_cover_url(
                            secret, first_id, ctx.ha_user_id, ctx.abs_user_id
                        )
                        if first_id
                        else None,
                    }
                )
            total = int((data or {}).get("total") or len(groups))
            connection.send_result(
                msg["id"], {"items": groups, "total": total, "page": page, "view": "collections"}
            )
            return

        if author_id:
            au_data = await abs_request(
                hass,
                ctx,
                "GET",
                f"/api/authors/{author_id}",
                params={"include": "items"},
            )
            raw_items = [
                it
                for it in (au_data or {}).get("libraryItems") or []
                if isinstance(it, dict) and it.get("id")
            ]
            if hide_explicit:
                raw_items = [it for it in raw_items if not _is_explicit_item(it)]
            total = len(raw_items)
        elif search:
            data = await abs_request(
                hass,
                ctx,
                "GET",
                f"/api/libraries/{library_id}/search",
                params={"q": search, "limit": limit},
            )
            raw_items: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            for entry in (data.get("book") or []) + (data.get("podcast") or []):
                it = entry.get("libraryItem") if isinstance(entry, dict) else None
                if isinstance(it, dict) and it.get("id") and it["id"] not in seen_ids:
                    raw_items.append(it)
                    seen_ids.add(it["id"])
            for au_entry in (data.get("authors") or [])[:3]:
                au_id = au_entry.get("id") if isinstance(au_entry, dict) else None
                if not au_id:
                    continue
                try:
                    au_data = await abs_request(
                        hass,
                        ctx,
                        "GET",
                        f"/api/authors/{au_id}",
                        params={"include": "items"},
                    )
                    for it in (au_data or {}).get("libraryItems") or []:
                        if isinstance(it, dict) and it.get("id") and it["id"] not in seen_ids:
                            raw_items.append(it)
                            seen_ids.add(it["id"])
                except Exception:  # noqa: BLE001
                    pass
            for ser_entry in (data.get("series") or [])[:3]:
                for it in (ser_entry.get("books") if isinstance(ser_entry, dict) else None) or []:
                    if isinstance(it, dict) and it.get("id") and it["id"] not in seen_ids:
                        raw_items.append(it)
                        seen_ids.add(it["id"])
            if hide_explicit:
                raw_items = [it for it in raw_items if not _is_explicit_item(it)]
            total = len(raw_items)
        else:
            data = await abs_request(
                hass,
                ctx,
                "GET",
                f"/api/libraries/{library_id}/items",
                params={
                    "limit": limit,
                    "page": page,
                    "sort": sort_map.get(sort_key, "addedAt"),
                    "desc": desc_flag,
                },
            )
            raw_items = (data or {}).get("results") or []
            total = int((data or {}).get("total") or len(raw_items))
            if hide_explicit:
                raw_items = [it for it in raw_items if not _is_explicit_item(it)]
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    progress_map = _extract_progress_map(me_data or {})
    items = [_normalize_item(it, secret, ctx, progress_map) for it in raw_items]
    if progress_filter == "in_progress":
        items = [it for it in items if not it["is_finished"] and it["progress"] > 0]
    elif progress_filter == "unread":
        items = [it for it in items if not it["is_finished"] and it["progress"] == 0]
    elif progress_filter == "finished":
        items = [it for it in items if it["is_finished"]]
    connection.send_result(msg["id"], {"items": items, "total": total, "page": page, "view": "items"})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/item",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
        vol.Required("item_id"): str,
    }
)
@websocket_api.async_response
async def ws_item(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Get expanded item details (including podcast episodes and chapters)."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    try:
        raw = await abs_request(
            hass,
            ctx,
            "GET",
            f"/api/items/{msg['item_id']}",
            params={"expanded": 1, "include": "progress"},
        )
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    if hide_explicit and _is_explicit_item(raw):
        connection.send_error(msg["id"], "explicit_blocked", "Explicit content is hidden on this display.")
        return

    item = _normalize_item(raw, secret, ctx)
    media = raw.get("media") or {}
    meta = media.get("metadata") or {}
    narrators = meta.get("narrators") or []
    series_list = meta.get("series") or []
    series_parts = []
    structured_series = []
    for s in series_list:
        if isinstance(s, dict) and s.get("name"):
            seq = s.get("sequence")
            seq_str = str(seq) if seq not in (None, "") else None
            series_parts.append(f"{s['name']} #{seq_str}" if seq_str else str(s["name"]))
            structured_series.append(
                {
                    "id": str(s.get("id") or ""),
                    "name": str(s["name"]),
                    "sequence": seq_str,
                }
            )
    structured_authors = [
        {"id": str(a.get("id") or ""), "name": str(a["name"])}
        for a in (meta.get("authors") or [])
        if isinstance(a, dict) and a.get("name")
    ]
    if not structured_authors and item.get("author"):
        structured_authors = [
            {"id": "", "name": part.strip()}
            for part in str(item["author"]).split(",")
            if part.strip()
        ]
    item["subtitle"] = meta.get("subtitle") or ""
    item["narrator"] = meta.get("narratorName") or (
        ", ".join(str(n) for n in narrators if n) if isinstance(narrators, list) else ""
    )
    item["authors"] = structured_authors
    item["series"] = ", ".join(series_parts) or (meta.get("seriesName") or "")
    item["series_list"] = structured_series
    item["genres"] = meta.get("genres") or []
    item["published_year"] = meta.get("publishedYear") or ""
    item["publisher"] = meta.get("publisher") or ""
    item["description"] = meta.get("description") or ""
    item["chapters"] = [
        {
            "id": ch.get("id"),
            "title": ch.get("title"),
            "start": float(ch.get("start") or 0),
            "end": float(ch.get("end") or 0),
        }
        for ch in (media.get("chapters") or [])
    ]
    bookmarks = []
    ep_progress: dict[str, dict[str, Any]] = {}
    try:
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
        ep_progress = _extract_progress_map(me_data or {})
        for bm in (me_data or {}).get("bookmarks") or []:
            if isinstance(bm, dict) and bm.get("libraryItemId") == msg["item_id"]:
                bookmarks.append(
                    {
                        "time": float(bm.get("time") or 0),
                        "title": str(bm.get("title") or "Bookmark"),
                        "created_at": bm.get("createdAt"),
                    }
                )
        bookmarks.sort(key=lambda b: b["time"])
    except Exception:  # noqa: BLE001
        pass
    item["episodes"] = [
        {
            "id": ep.get("id"),
            "title": ep.get("title"),
            "duration": float(ep.get("duration") or 0),
            "published_at": ep.get("publishedAt"),
            "progress": float((ep_progress.get(f"{msg['item_id']}:{ep.get('id')}") or {}).get("progress") or 0),
            "is_finished": bool((ep_progress.get(f"{msg['item_id']}:{ep.get('id')}") or {}).get("is_finished", False)),
        }
        for ep in (media.get("episodes") or [])
    ]
    item["bookmarks"] = bookmarks
    connection.send_result(msg["id"], {"item": item})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/create_bookmark",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Required("item_id"): str,
        vol.Required("time"): vol.Coerce(float),
        vol.Optional("title", default="Bookmark"): str,
    }
)
@websocket_api.async_response
async def ws_create_bookmark(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Create a bookmark on an Audiobookshelf item."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    bm_time = max(0, int(msg["time"]))
    bm_title = (msg.get("title") or "").strip() or "Bookmark"
    try:
        res = await abs_request(
            hass,
            ctx,
            "POST",
            f"/api/me/item/{msg['item_id']}/bookmark",
            json_body={"time": bm_time, "title": bm_title},
        )
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Bookmark failed ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    connection.send_result(msg["id"], {"bookmark": res})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/delete_bookmark",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Required("item_id"): str,
        vol.Required("time"): vol.Coerce(float),
    }
)
@websocket_api.async_response
async def ws_delete_bookmark(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Delete a bookmark on an Audiobookshelf item."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    bm_time = max(0, int(msg["time"]))
    try:
        await abs_request(
            hass,
            ctx,
            "DELETE",
            f"/api/me/item/{msg['item_id']}/bookmark/{bm_time}",
        )
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Delete bookmark failed ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/author",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
        vol.Required("author_id"): str,
    }
)
@websocket_api.async_response
async def ws_author(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Get author details and all books by that author."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    author_id = msg["author_id"]
    try:
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
        au_data = await abs_request(
            hass,
            ctx,
            "GET",
            f"/api/authors/{author_id}",
            params={"include": "items"},
        )
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    raw_items = [
        it
        for it in (au_data or {}).get("libraryItems") or []
        if isinstance(it, dict) and it.get("id")
    ]
    if hide_explicit:
        raw_items = [it for it in raw_items if not _is_explicit_item(it)]

    progress_map = _extract_progress_map(me_data or {})
    items = [_normalize_item(it, secret, ctx, progress_map) for it in raw_items]
    author_info = {
        "id": str((au_data or {}).get("id") or author_id),
        "name": str((au_data or {}).get("name") or "Unknown Author"),
        "description": str((au_data or {}).get("description") or ""),
        "num_books": len(items),
        "image_url": sign_author_url(secret, author_id, ctx.ha_user_id, ctx.abs_user_id)
        if (au_data or {}).get("imagePath")
        else None,
    }
    connection.send_result(msg["id"], {"author": author_info, "items": items})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/series",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
        vol.Required("library_id"): str,
        vol.Required("series_id"): str,
    }
)
@websocket_api.async_response
async def ws_series(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Get series details and all books in that series in sequence order."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    library_id = msg["library_id"]
    series_id = msg["series_id"]
    try:
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
        ser_data = await abs_request(
            hass,
            ctx,
            "GET",
            f"/api/libraries/{library_id}/series/{series_id}",
        )
        raw_books = [
            b
            for b in (ser_data or {}).get("books") or []
            if isinstance(b, dict) and b.get("id")
        ]
        if not raw_books:
            encoded_sid = base64.b64encode(series_id.encode("utf-8")).decode("ascii")
            items_data = await abs_request(
                hass,
                ctx,
                "GET",
                f"/api/libraries/{library_id}/items",
                params={"filter": f"series.{encoded_sid}", "limit": 100},
            )
            raw_books = [
                b
                for b in (items_data or {}).get("results") or []
                if isinstance(b, dict) and b.get("id")
            ]
        ser_name = str((ser_data or {}).get("name") or "")
        if not raw_books and ser_name:
            search_data = await abs_request(
                hass,
                ctx,
                "GET",
                f"/api/libraries/{library_id}/search",
                params={"q": ser_name, "limit": 10},
            )
            for ser_entry in (search_data or {}).get("series") or []:
                ser_obj = ser_entry.get("series") if isinstance(ser_entry, dict) and "series" in ser_entry else ser_entry
                if isinstance(ser_obj, dict) and ser_obj.get("id") == series_id:
                    raw_books = [
                        b
                        for b in (ser_entry.get("books") or ser_obj.get("books") or [])
                        if isinstance(b, dict) and b.get("id")
                    ]
                    break
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return
    if hide_explicit:
        raw_books = [b for b in raw_books if not _is_explicit_item(b)]
    raw_books.sort(key=lambda b: _series_seq_num(b, series_id))

    progress_map = _extract_progress_map(me_data or {})
    items = []
    for b in raw_books:
        norm = _normalize_item(b, secret, ctx, progress_map)
        meta = (b.get("media") or {}).get("metadata") or {}
        for s in meta.get("series") or []:
            if isinstance(s, dict) and s.get("id") == series_id and s.get("sequence") not in (None, ""):
                norm["series_name"] = f"Book #{s['sequence']}"
                break
        items.append(norm)

    series_info = {
        "id": str((ser_data or {}).get("id") or series_id),
        "library_id": library_id,
        "name": str((ser_data or {}).get("name") or "Series"),
        "description": str((ser_data or {}).get("description") or ""),
        "num_books": len(items),
    }
    connection.send_result(msg["id"], {"series": series_info, "items": items})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/collection",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
        vol.Required("collection_id"): str,
    }
)
@websocket_api.async_response
async def ws_collection(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Get collection details and all books in that collection."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    collection_id = msg["collection_id"]
    try:
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
        col_data = await abs_request(
            hass,
            ctx,
            "GET",
            f"/api/collections/{collection_id}",
        )
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    raw_books = [
        b
        for b in (col_data or {}).get("books") or []
        if isinstance(b, dict) and b.get("id")
    ]
    if hide_explicit:
        raw_books = [b for b in raw_books if not _is_explicit_item(b)]

    progress_map = _extract_progress_map(me_data or {})
    items = [_normalize_item(b, secret, ctx, progress_map) for b in raw_books]
    col_info = {
        "id": str((col_data or {}).get("id") or collection_id),
        "name": str((col_data or {}).get("name") or "Collection"),
        "description": str((col_data or {}).get("description") or ""),
        "num_books": len(items),
    }
    connection.send_result(msg["id"], {"collection": col_info, "items": items})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/play",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Optional("unlock_token"): vol.Any(str, None),
        vol.Optional("client_id"): vol.Any(str, None),
        vol.Required("item_id"): str,
        vol.Optional("episode_id"): vol.Any(str, None),
    }
)
@websocket_api.async_response
async def ws_play(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Open an Audiobookshelf playback session and return signed stream URLs."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    hide_explicit, _, _ = await _should_filter_explicit(
        hass, ctx.ha_user_id, msg.get("unlock_token")
    )
    secret = await async_get_or_create_secret(hass)
    item_id = msg["item_id"]
    episode_id = msg.get("episode_id")

    if hide_explicit:
        try:
            check_raw = await abs_request(hass, ctx, "GET", f"/api/items/{item_id}")
            if _is_explicit_item(check_raw):
                connection.send_error(
                    msg["id"], "explicit_blocked", "Explicit content is hidden on this display."
                )
                return
        except AbsApiError as err:
            connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
            return

    path = f"/api/items/{item_id}/play/{episode_id}" if episode_id else f"/api/items/{item_id}/play"
    client_id = (msg.get("client_id") or "").strip()[:32]
    device_id = (
        f"ha_ui_{ctx.ha_user_id}_{ctx.abs_user_id}_{client_id}"
        if client_id
        else f"ha_ui_{ctx.ha_user_id}_{ctx.abs_user_id}"
    )
    payload = {
        "deviceInfo": {
            "clientName": "Home Assistant UI",
            "deviceId": device_id,
        },
        "supportedMimeTypes": [
            "audio/mpeg",
            "audio/mp4",
            "audio/aac",
            "audio/ogg",
            "audio/flac",
            "audio/webm",
        ],
        "forceDirectPlay": True,
    }

    try:
        session = await abs_request(hass, ctx, "POST", path, json_body=payload)
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Audiobookshelf error ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    tracks = []
    for tr in session.get("audioTracks") or []:
        content_url = tr.get("contentUrl") or ""
        if not content_url:
            continue
        tracks.append(
            {
                "index": tr.get("index"),
                "title": tr.get("title") or "",
                "start_offset": float(tr.get("startOffset") or 0),
                "duration": float(tr.get("duration") or 0),
                "mime_type": tr.get("mimeType") or "audio/mpeg",
                "stream_url": sign_stream_url(
                    secret, content_url, ctx.ha_user_id, ctx.abs_user_id
                ),
            }
        )

    chapters = [
        {
            "id": ch.get("id"),
            "title": ch.get("title") or "",
            "start": float(ch.get("start") or 0),
            "end": float(ch.get("end") or 0),
        }
        for ch in (session.get("chapters") or [])
    ]

    connection.send_result(
        msg["id"],
        {
            "session_id": session.get("id"),
            "item_id": item_id,
            "episode_id": episode_id,
            "title": session.get("displayTitle") or "Untitled",
            "author": session.get("displayAuthor") or "",
            "duration": float(session.get("duration") or 0),
            "current_time": float(session.get("currentTime") or 0),
            "cover_url": sign_cover_url(secret, item_id, ctx.ha_user_id, ctx.abs_user_id),
            "chapters": chapters,
            "tracks": tracks,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/sync",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Required("item_id"): str,
        vol.Optional("episode_id"): vol.Any(str, None),
        vol.Optional("session_id"): vol.Any(str, None),
        vol.Required("current_time"): vol.Coerce(float),
        vol.Required("duration"): vol.Coerce(float),
        vol.Optional("time_listened", default=0.0): vol.Coerce(float),
        vol.Optional("is_finished"): vol.Any(bool, None),
    }
)
@websocket_api.async_response
async def ws_sync(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Sync playback progress to Audiobookshelf as the selected mapped user."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    item_id = msg["item_id"]
    episode_id = msg.get("episode_id")
    session_id = msg.get("session_id")
    current_time = max(0.0, float(msg["current_time"]))
    duration = max(0.0, float(msg["duration"]))
    time_listened = max(0.0, float(msg.get("time_listened") or 0.0))

    try:
        if session_id:
            try:
                await abs_request(
                    hass,
                    ctx,
                    "POST",
                    f"/api/session/{session_id}/sync",
                    json_body={
                        "currentTime": current_time,
                        "duration": duration,
                        "timeListened": time_listened,
                    },
                )
            except AbsApiError as err:
                if err.status != 404:
                    raise

        progress = min(1.0, current_time / duration) if duration > 0 else 0.0
        prog_path = (
            f"/api/me/progress/{item_id}/{episode_id}"
            if episode_id
            else f"/api/me/progress/{item_id}"
        )
        prog_body: dict[str, Any] = {
            "currentTime": current_time,
            "duration": duration,
            "progress": progress,
        }
        if msg.get("is_finished") is not None:
            prog_body["isFinished"] = bool(msg["is_finished"])
        await abs_request(hass, ctx, "PATCH", prog_path, json_body=prog_body)
    except AbsApiError as err:
        connection.send_error(msg["id"], "abs_error", f"Sync failed ({err.status}): {err}")
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    connection.send_result(msg["id"], {"ok": True, "current_time": current_time})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/remove_continue",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Required("item_id"): str,
        vol.Optional("episode_id"): vol.Any(str, None),
    }
)
@websocket_api.async_response
async def ws_remove_continue(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Remove an item from the user's Continue Listening shelf."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    item_id = msg["item_id"]
    episode_id = msg.get("episode_id")

    try:
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
        progress_id = None
        for mp in (me_data or {}).get("mediaProgress") or []:
            if not isinstance(mp, dict):
                continue
            if mp.get("libraryItemId") != item_id:
                continue
            if episode_id and mp.get("episodeId") != episode_id:
                continue
            if not episode_id and mp.get("episodeId"):
                continue
            if mp.get("id"):
                progress_id = str(mp["id"])
                break

        if not progress_id:
            progress_id = f"{item_id}-{episode_id}" if episode_id else item_id

        await abs_request(
            hass,
            ctx,
            "GET",
            f"/api/me/progress/{progress_id}/remove-from-continue-listening",
        )
    except AbsApiError as err:
        connection.send_error(
            msg["id"], "abs_error", f"Remove from continue listening failed ({err.status}): {err}"
        )
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "abs_error", str(err))
        return

    connection.send_result(msg["id"], {"ok": True})


_WORD_NUMS = {
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
}


_NOISE_EDITION_RE = re.compile(
    r"\b(?:dramatized\s+adaptation|unabridged|abridged|graphic\s*audio|audio\s+edition|audiobook)\b",
    flags=re.I,
)
_PART_OF_RE = re.compile(r"\b(\d+)\s+of\s+(\d+)\b", flags=re.I)


def _clean_tokens(text: str) -> list[str]:
    """Extract lowercase alphanumeric/apostrophe tokens for fuzzy scoring."""
    return [
        t
        for t in re.findall(r"[a-z0-9]+(?:'[a-z0-9]+)?", text.lower())
        if t not in {"the", "a", "an"}
    ]


def _parse_book_query(query: str) -> tuple[str, int | None]:
    """Extract (base_query, book_number) from phrases like 'the wheel of time book 1' or 'wolf's hour 3 of 3'."""
    cleaned = re.sub(r"^\s*(?:the|a|an)\s+", "", query.strip(), flags=re.I)
    m = re.search(
        r"\b(?:book|part|vol(?:ume)?|number|#)\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b",
        cleaned,
        flags=re.I,
    )
    if m:
        raw_num = m.group(1).lower()
        num = int(raw_num) if raw_num.isdigit() else _WORD_NUMS.get(raw_num)
        base = (cleaned[: m.start()] + " " + cleaned[m.end() :]).strip(" ,:-")
        return (base or cleaned), num
    m_of = _PART_OF_RE.search(cleaned)
    if m_of:
        num = int(m_of.group(1))
        base = (cleaned[: m_of.start()] + " " + cleaned[m_of.end() :]).strip(" ,:-")
        return (base or cleaned), num
    return cleaned, None


def _build_search_terms(query: str) -> list[str]:
    """Build progressively broader search queries for Audiobookshelf's search endpoint."""
    raw = query.strip().strip("\"'“”‘’").strip()
    if not raw:
        return []
    base_query, _ = _parse_book_query(raw)
    no_edition = _NOISE_EDITION_RE.sub(" ", base_query)
    no_edition = re.sub(r"[,:;()\[\]\"']+", " ", no_edition)
    no_edition = re.sub(r"\s+", " ", no_edition).strip()

    candidates: list[str] = [raw]
    for cand in (base_query, no_edition):
        if cand and cand.lower() not in {c.lower() for c in candidates}:
            candidates.append(cand)

    words = [w for w in no_edition.split() if w]
    for prefix_len in (4, 3, 2):
        if len(words) > prefix_len:
            prefix = " ".join(words[:prefix_len])
            if prefix.lower() not in {c.lower() for c in candidates}:
                candidates.append(prefix)

    # Phonetic / STT spelling fallback (e.g. "Airborne" -> "Airborn")
    stemmed_words = [
        w[:-1] if len(w) >= 5 and w.lower().endswith("e") else w
        for w in words
    ]
    stemmed = " ".join(stemmed_words).strip()
    if stemmed and stemmed.lower() not in {c.lower() for c in candidates}:
        candidates.append(stemmed)
    return candidates


def _score_candidate(
    item: dict[str, Any],
    query: str,
    book_num: int | None,
) -> float:
    """Score how well an Audiobookshelf libraryItem matches the voice query."""
    media = item.get("media") or {}
    meta = media.get("metadata") or {}
    title = str(meta.get("title") or "")
    subtitle = str(meta.get("subtitle") or "")
    author = str(meta.get("authorName") or "")
    if not author and isinstance(meta.get("authors"), list):
        author = " ".join(str(a.get("name") or "") for a in meta["authors"] if isinstance(a, dict))
    series_names = " ".join(
        str(s.get("name") or "") for s in (meta.get("series") or []) if isinstance(s, dict)
    )

    haystack_text = f"{title} {subtitle} {author} {series_names}"
    hay_tokens = set(_clean_tokens(haystack_text))
    title_tokens = set(_clean_tokens(f"{title} {subtitle}"))
    q_tokens = _clean_tokens(query)
    if not q_tokens:
        return 0.0

    matched_hay = sum(1 for t in q_tokens if t in hay_tokens)
    matched_title = sum(1 for t in q_tokens if t in title_tokens)
    score = (matched_hay / len(q_tokens)) * 100.0 + (matched_title / len(q_tokens)) * 50.0

    q_part_of = _PART_OF_RE.search(query)
    if q_part_of:
        part_phrase = f"{q_part_of.group(1)} of {q_part_of.group(2)}"
        if part_phrase in f"{title} {subtitle}".lower():
            score += 60.0

    if book_num is not None:
        seq = _series_seq_num(item)
        if seq < 9999.0 and int(seq) == book_num:
            score += 45.0
        elif re.search(rf"\b{book_num}\b", f"{title} {subtitle}"):
            score += 35.0

    return score


def _series_seq_num(book: dict[str, Any], series_id: str | None = None) -> float:
    """Extract numeric sequence from a book's series metadata for sorting/matching."""
    meta = (book.get("media") or {}).get("metadata") or {}
    for s in meta.get("series") or []:
        if not isinstance(s, dict):
            continue
        if series_id and s.get("id") and s.get("id") != series_id:
            continue
        seq = str(s.get("sequence") or "").strip()
        m = re.search(r"(\d+(?:\.\d+)?)", seq)
        if m:
            return float(m.group(1))
    return 9999.0


async def _voice_search_items(
    hass: HomeAssistant,
    ctx: UserContext,
    query: str,
    hide_explicit: bool,
    limit: int = 6,
) -> list[dict[str, Any]]:
    """Search Audiobookshelf libraries with fallback terms and rank candidates by relevance."""
    _, book_num = _parse_book_query(query)
    search_terms = _build_search_terms(query)
    if not search_terms:
        return []

    try:
        libs_resp = await abs_request(hass, ctx, "GET", "/api/libraries")
    except Exception:  # noqa: BLE001
        return []

    lib_ids = [lib["id"] for lib in (libs_resp or {}).get("libraries") or [] if lib.get("id")]
    candidates_by_id: dict[str, dict[str, Any]] = {}
    series_match_ids: set[str] = set()

    for term in search_terms:
        term_had_hits = False
        for lib_id in lib_ids:
            try:
                data = await abs_request(
                    hass,
                    ctx,
                    "GET",
                    f"/api/libraries/{lib_id}/search",
                    params={"q": term, "limit": 12},
                )
            except Exception:  # noqa: BLE001
                continue
            if not isinstance(data, dict):
                continue

            if book_num is not None and data.get("series"):
                for ser_entry in data.get("series") or []:
                    ser = (
                        ser_entry.get("series")
                        if isinstance(ser_entry, dict) and "series" in ser_entry
                        else ser_entry
                    )
                    if not isinstance(ser, dict):
                        continue
                    ser_id = ser.get("id")
                    books = list(ser_entry.get("books") or ser.get("books") or [])
                    if not books and ser_id:
                        try:
                            ser_full = await abs_request(
                                hass, ctx, "GET", f"/api/libraries/{lib_id}/series/{ser_id}"
                            )
                            books = list((ser_full or {}).get("books") or [])
                        except Exception:  # noqa: BLE001
                            books = []
                    if hide_explicit:
                        books = [b for b in books if not _is_explicit_item(b)]
                    if not books:
                        continue
                    books.sort(key=lambda b: _series_seq_num(b, ser_id))
                    exact = next(
                        (b for b in books if int(_series_seq_num(b, ser_id)) == book_num),
                        None,
                    )
                    if exact is None and 1 <= book_num <= len(books):
                        exact = books[book_num - 1]
                    if exact is not None and exact.get("id"):
                        candidates_by_id[exact["id"]] = exact
                        series_match_ids.add(exact["id"])
                        term_had_hits = True

            for key in ("book", "podcast"):
                for entry in data.get(key) or []:
                    it = entry.get("libraryItem") if isinstance(entry, dict) else None
                    if not isinstance(it, dict) or not it.get("id"):
                        continue
                    if hide_explicit and _is_explicit_item(it):
                        continue
                    candidates_by_id[it["id"]] = it
                    term_had_hits = True

            for au_entry in (data.get("authors") or [])[:2]:
                au_id = au_entry.get("id") if isinstance(au_entry, dict) else None
                if not au_id:
                    continue
                try:
                    au_data = await abs_request(
                        hass,
                        ctx,
                        "GET",
                        f"/api/authors/{au_id}",
                        params={"include": "items"},
                    )
                    for it in (au_data or {}).get("libraryItems") or []:
                        if not isinstance(it, dict) or not it.get("id"):
                            continue
                        if hide_explicit and _is_explicit_item(it):
                            continue
                        candidates_by_id[it["id"]] = it
                        term_had_hits = True
                except Exception:  # noqa: BLE001
                    pass

            for ser_entry in (data.get("series") or [])[:2]:
                books = list(
                    (ser_entry.get("books") if isinstance(ser_entry, dict) else None) or []
                )
                for b in books:
                    if not isinstance(b, dict) or not b.get("id"):
                        continue
                    if hide_explicit and _is_explicit_item(b):
                        continue
                    candidates_by_id[b["id"]] = b
                    term_had_hits = True

        if term_had_hits and candidates_by_id:
            break

    ranked = sorted(
        candidates_by_id.values(),
        key=lambda it: (
            1 if it.get("id") in series_match_ids else 0,
            _score_candidate(it, query, book_num),
        ),
        reverse=True,
    )
    return ranked[:limit]


async def _voice_find_item(
    hass: HomeAssistant, ctx: UserContext, query: str, hide_explicit: bool
) -> dict[str, Any] | None:
    """Return the single best Audiobookshelf item matching a voice query."""
    matches = await _voice_search_items(hass, ctx, query, hide_explicit, limit=5)
    return matches[0] if matches else None


def _resolve_service_user_context(
    hass: HomeAssistant, ha_uid: str | None, username: str | None
) -> UserContext | None:
    """Resolve user context for service calls, honoring explicit username first."""
    if username:
        ctx = resolve_voice_user_context(hass, str(username))
        if ctx is not None:
            return ctx
    ctx = resolve_user_context(hass, ha_uid) if ha_uid else None
    if ctx is None:
        ctx = resolve_voice_user_context(hass, username)
    return ctx


async def async_handle_search(
    hass: HomeAssistant, call: ServiceCall
) -> dict[str, Any]:
    """Handle audiobookshelf_ui.search service call (AI-friendly structured library search)."""
    query = str(call.data.get("query") or "").strip()
    limit = int(call.data.get("limit") or 6)
    include_continue = bool(call.data.get("include_continue", False))
    username = call.data.get("user")
    ha_uid = call.context.user_id

    ctx = _resolve_service_user_context(hass, ha_uid, username)
    if ctx is None:
        return {"results": [], "continue_listening": [], "error": "No mapped Audiobookshelf user found."}

    hide_explicit, _ = get_explicit_policy(hass, ctx.ha_user_id)
    secret = await async_get_or_create_secret(hass)
    progress_map: dict[str, dict[str, Any]] = {}
    continue_items: list[dict[str, Any]] = []

    try:
        me_data = await abs_request(hass, ctx, "GET", "/api/me")
        progress_map = _extract_progress_map(me_data or {})
        if include_continue or not query:
            in_prog = await abs_request(hass, ctx, "GET", "/api/me/items-in-progress")
            raw_cont = (in_prog or {}).get("libraryItems") or []
            if hide_explicit:
                raw_cont = [it for it in raw_cont if not _is_explicit_item(it)]
            for it in raw_cont[:limit]:
                n = _normalize_item(it, secret, ctx, progress_map)
                continue_items.append(
                    {
                        "item_id": n["id"],
                        "title": n["title"],
                        "author": n["author"],
                        "progress_pct": round(n["progress"] * 100),
                        "duration_min": round(n["duration"] / 60),
                    }
                )
    except Exception:  # noqa: BLE001
        pass

    results: list[dict[str, Any]] = []
    if query:
        raw_matches = await _voice_search_items(hass, ctx, query, hide_explicit, limit=limit)
        for it in raw_matches:
            n = _normalize_item(it, secret, ctx, progress_map)
            meta = (it.get("media") or {}).get("metadata") or {}
            results.append(
                {
                    "item_id": n["id"],
                    "title": n["title"],
                    "subtitle": str(meta.get("subtitle") or ""),
                    "author": n["author"],
                    "series": n.get("series_title") or "",
                    "media_type": n["media_type"],
                    "duration_min": round(n["duration"] / 60),
                    "progress_pct": round(n["progress"] * 100),
                    "is_finished": n["is_finished"],
                }
            )

    return {
        "query": query,
        "count": len(results),
        "results": results,
        "continue_listening": continue_items,
    }


async def async_handle_search_and_play(
    hass: HomeAssistant, call: ServiceCall
) -> dict[str, Any]:
    """Handle audiobookshelf_ui.search_and_play service call."""
    query = str(call.data.get("query") or "").strip()
    item_id = (call.data.get("item_id") or "").strip() or None
    episode_id = (call.data.get("episode_id") or "").strip() or None
    play = bool(call.data.get("play", True))
    username = call.data.get("user")
    ha_uid = call.context.user_id

    ctx = _resolve_service_user_context(hass, ha_uid, username)
    if ctx is None:
        return {"found": False, "error": "No mapped Audiobookshelf user found."}

    hide_explicit, _ = get_explicit_policy(hass, ctx.ha_user_id)
    raw_item: dict[str, Any] | None = None
    if item_id:
        try:
            raw_item = await abs_request(hass, ctx, "GET", f"/api/items/{item_id}")
            if raw_item and hide_explicit and _is_explicit_item(raw_item):
                raw_item = None
        except Exception:  # noqa: BLE001
            raw_item = None
    elif query:
        raw_item = await _voice_find_item(hass, ctx, query, hide_explicit)

    if not raw_item:
        cmd = {
            "action": "search",
            "query": query,
            "item_id": None,
            "ts": time.time(),
        }
        hass.data[_PENDING_CMD_KEY] = cmd
        hass.bus.async_fire(f"{DOMAIN}_command", cmd)
        return {"found": False, "query": query}

    secret = await async_get_or_create_secret(hass)
    norm = _normalize_item(raw_item, secret, ctx)
    cmd = {
        "action": "play" if play else "search",
        "item_id": norm["id"],
        "episode_id": episode_id or norm.get("episode_id"),
        "title": norm["title"],
        "author": norm["author"],
        "query": query or norm["title"],
        "abs_user_id": ctx.abs_user_id,
        "ts": time.time(),
    }
    hass.data[_PENDING_CMD_KEY] = cmd
    hass.bus.async_fire(f"{DOMAIN}_command", cmd)
    return {
        "found": True,
        "item_id": norm["id"],
        "title": norm["title"],
        "author": norm["author"],
        "action": cmd["action"],
    }


async def async_handle_open_page(
    hass: HomeAssistant, call: ServiceCall
) -> dict[str, Any]:
    """Handle audiobookshelf_ui.open_page service call (author, series, book, or tab)."""
    query = str(call.data.get("query") or "").strip()
    kind = str(call.data.get("kind") or "auto").strip().lower()
    username = call.data.get("user")
    ha_uid = call.context.user_id

    if kind in ("home", "library", "player"):
        cmd = {"action": "tab", "tab": kind, "ts": time.time()}
        hass.data[_PENDING_CMD_KEY] = cmd
        hass.bus.async_fire(f"{DOMAIN}_command", cmd)
        return {"opened": True, "kind": kind}

    ctx = _resolve_service_user_context(hass, ha_uid, username)
    if ctx is None:
        return {"opened": False, "error": "No mapped Audiobookshelf user found."}

    if not query:
        return {"opened": False, "error": "Query is required for author/series/book."}

    hide_explicit, _ = get_explicit_policy(hass, ctx.ha_user_id)
    try:
        libs_resp = await abs_request(hass, ctx, "GET", "/api/libraries")
    except Exception as err:  # noqa: BLE001
        return {"opened": False, "error": str(err)}

    lib_ids = [lib["id"] for lib in (libs_resp or {}).get("libraries") or [] if lib.get("id")]
    for lib_id in lib_ids:
        try:
            data = await abs_request(
                hass,
                ctx,
                "GET",
                f"/api/libraries/{lib_id}/search",
                params={"q": query, "limit": 5},
            )
        except Exception:  # noqa: BLE001
            continue
        if not isinstance(data, dict):
            continue

        if kind in ("auto", "author") and data.get("authors"):
            au = next((a for a in data["authors"] if isinstance(a, dict) and a.get("id")), None)
            if au:
                cmd = {
                    "action": "open_author",
                    "author_id": str(au["id"]),
                    "author_name": str(au.get("name") or query),
                    "library_id": lib_id,
                    "ts": time.time(),
                }
                hass.data[_PENDING_CMD_KEY] = cmd
                hass.bus.async_fire(f"{DOMAIN}_command", cmd)
                return {"opened": True, "kind": "author", "name": cmd["author_name"]}

        if kind in ("auto", "series") and data.get("series"):
            ser_entry = data["series"][0]
            ser = ser_entry.get("series") if isinstance(ser_entry, dict) and "series" in ser_entry else ser_entry
            if isinstance(ser, dict) and ser.get("id"):
                cmd = {
                    "action": "open_series",
                    "series_id": str(ser["id"]),
                    "series_name": str(ser.get("name") or query),
                    "library_id": lib_id,
                    "ts": time.time(),
                }
                hass.data[_PENDING_CMD_KEY] = cmd
                hass.bus.async_fire(f"{DOMAIN}_command", cmd)
                return {"opened": True, "kind": "series", "name": cmd["series_name"]}

        if kind in ("auto", "book"):
            for key in ("book", "podcast"):
                for entry in data.get(key) or []:
                    it = entry.get("libraryItem") if isinstance(entry, dict) else None
                    if not isinstance(it, dict) or not it.get("id"):
                        continue
                    if hide_explicit and _is_explicit_item(it):
                        continue
                    cmd = {
                        "action": "search",
                        "item_id": str(it["id"]),
                        "query": query,
                        "ts": time.time(),
                    }
                    hass.data[_PENDING_CMD_KEY] = cmd
                    hass.bus.async_fire(f"{DOMAIN}_command", cmd)
                    return {"opened": True, "kind": "book", "item_id": cmd["item_id"]}

    cmd = {"action": "search", "query": query, "item_id": None, "ts": time.time()}
    hass.data[_PENDING_CMD_KEY] = cmd
    hass.bus.async_fire(f"{DOMAIN}_command", cmd)
    return {"opened": False, "query": query}


async def async_handle_player_control(
    hass: HomeAssistant, call: ServiceCall
) -> dict[str, Any]:
    """Handle audiobookshelf_ui.player_control voice/automation commands."""
    command = str(call.data["command"])
    value = call.data.get("value")
    cmd = {
        "action": "player_control",
        "command": command,
        "value": value,
        "ts": time.time(),
    }
    hass.data[_PENDING_CMD_KEY] = cmd
    hass.bus.async_fire(f"{DOMAIN}_command", cmd)
    return {"ok": True, "command": command, "value": value}


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/consume_command",
    }
)
@websocket_api.async_response
async def ws_consume_command(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Consume any pending voice command issued in the last 30 seconds."""
    cmd = hass.data.pop(_PENDING_CMD_KEY, None)
    if not cmd or (time.time() - float(cmd.get("ts") or 0)) > 30:
        connection.send_result(msg["id"], {"command": None})
        return
    connection.send_result(msg["id"], {"command": cmd})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/subscribe_commands",
    }
)
@websocket_api.async_response
async def ws_subscribe_commands(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Subscribe any user (including non-admin kiosk displays) to voice commands."""
    def _on_event(event: Any) -> None:
        connection.send_message(websocket_api.event_message(msg["id"], event.data))

    unsub = hass.bus.async_listen(f"{DOMAIN}_command", _on_event)
    connection.subscriptions[msg["id"]] = unsub
    connection.send_result(msg["id"])


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/close_session",
        vol.Optional("abs_user_id"): vol.Any(str, None),
        vol.Required("session_id"): str,
        vol.Optional("current_time", default=0.0): vol.Coerce(float),
        vol.Optional("duration", default=0.0): vol.Coerce(float),
        vol.Optional("time_listened", default=0.0): vol.Coerce(float),
    }
)
@websocket_api.async_response
async def ws_close_session(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Close an open Audiobookshelf playback session."""
    ctx = _require_context(hass, connection, msg["id"], msg.get("abs_user_id"))
    if ctx is None:
        return

    try:
        await abs_request(
            hass,
            ctx,
            "POST",
            f"/api/session/{msg['session_id']}/close",
            json_body={
                "currentTime": max(0.0, float(msg["current_time"])),
                "duration": max(0.0, float(msg["duration"])),
                "timeListened": max(0.0, float(msg["time_listened"])),
            },
        )
    except AbsApiError:
        pass
    except Exception:  # noqa: BLE001
        pass

    connection.send_result(msg["id"], {"ok": True})


class AudiobookshelfCoverProxyView(HomeAssistantView):
    """Signed proxy for Audiobookshelf cover art."""

    url = f"/api/{DOMAIN}/cover/{{item_id}}"
    name = f"api:{DOMAIN}:cover"
    requires_auth = False

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request, item_id: str) -> web.Response:
        secret = await async_get_or_create_secret(self.hass)
        uid = request.query.get("uid")
        aid = request.query.get("aid")
        if not verify_signed_params(
            secret, "cover", item_id, uid, aid, request.query.get("exp"), request.query.get("sig")
        ):
            return web.Response(status=403, text="Invalid or expired signature")

        ctx = resolve_user_context(self.hass, uid, aid)
        if ctx is None:
            return web.Response(status=403, text="User not mapped")

        session = async_get_clientsession(self.hass)
        url = f"{ctx.base_url}/api/items/{item_id}/cover?width=400"
        async with session.get(
            url, headers={"Authorization": f"Bearer {ctx.api_key}"}
        ) as resp:
            if resp.status >= 400:
                return web.Response(status=resp.status)
            body = await resp.read()
            return web.Response(
                body=body,
                status=resp.status,
                headers={
                    "Content-Type": resp.headers.get("Content-Type", "image/jpeg"),
                    "Cache-Control": "private, max-age=86400",
                },
            )


class AudiobookshelfAuthorProxyView(HomeAssistantView):
    """Signed proxy for Audiobookshelf author portraits."""

    url = f"/api/{DOMAIN}/author/{{author_id}}"
    name = f"api:{DOMAIN}:author"
    requires_auth = False

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request, author_id: str) -> web.Response:
        secret = await async_get_or_create_secret(self.hass)
        uid = request.query.get("uid")
        aid = request.query.get("aid")
        if not verify_signed_params(
            secret, "author", author_id, uid, aid, request.query.get("exp"), request.query.get("sig")
        ):
            return web.Response(status=403, text="Invalid or expired signature")

        ctx = resolve_user_context(self.hass, uid, aid)
        if ctx is None:
            return web.Response(status=403, text="User not mapped")

        session = async_get_clientsession(self.hass)
        url = f"{ctx.base_url}/api/authors/{author_id}/image"
        async with session.get(
            url, headers={"Authorization": f"Bearer {ctx.api_key}"}
        ) as resp:
            if resp.status >= 400:
                return web.Response(status=resp.status)
            body = await resp.read()
            return web.Response(
                body=body,
                status=resp.status,
                headers={
                    "Content-Type": resp.headers.get("Content-Type", "image/jpeg"),
                    "Cache-Control": "private, max-age=86400",
                },
            )


class AudiobookshelfStreamProxyView(HomeAssistantView):
    """Signed Range-capable proxy for Audiobookshelf audio streams."""

    url = f"/api/{DOMAIN}/stream"
    name = f"api:{DOMAIN}:stream"
    requires_auth = False

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request) -> web.StreamResponse:
        secret = await async_get_or_create_secret(self.hass)
        uid = request.query.get("uid")
        aid = request.query.get("aid")
        content_path = request.query.get("path") or ""
        if not content_path.startswith("/"):
            return web.Response(status=400, text="Invalid path")

        if not verify_signed_params(
            secret,
            "stream",
            content_path,
            uid,
            aid,
            request.query.get("exp"),
            request.query.get("sig"),
        ):
            return web.Response(status=403, text="Invalid or expired signature")

        ctx = resolve_user_context(self.hass, uid, aid)
        if ctx is None:
            return web.Response(status=403, text="User not mapped")

        headers: dict[str, str] = {"Authorization": f"Bearer {ctx.api_key}"}
        if "Range" in request.headers:
            headers["Range"] = request.headers["Range"]

        session = async_get_clientsession(self.hass)
        url = f"{ctx.base_url}{content_path}"
        timeout = aiohttp.ClientTimeout(total=None, sock_read=60)
        async with session.get(url, headers=headers, timeout=timeout) as upstream:
            resp_headers: dict[str, str] = {}
            for hdr in ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"):
                if hdr in upstream.headers:
                    resp_headers[hdr] = upstream.headers[hdr]
            resp_headers.setdefault("Accept-Ranges", "bytes")

            stream_resp = web.StreamResponse(status=upstream.status, headers=resp_headers)
            await stream_resp.prepare(request)
            try:
                async for chunk in upstream.content.iter_chunked(65536):
                    await stream_resp.write(chunk)
            except (ConnectionResetError, aiohttp.ClientError):
                pass
            await stream_resp.write_eof()
            return stream_resp


class AudiobookshelfAbsorbProxyView(HomeAssistantView):
    """Same-origin proxy for the Absorb Web (pounat/absorb) static bundle."""

    url = f"/api/{DOMAIN}/absorb/{{path:.*}}"
    name = f"api:{DOMAIN}:absorb"
    requires_auth = False

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    @staticmethod
    def _inject_bridge(html: str, base_path: str) -> str:
        html = re.sub(
            r'<base\s+href=["\'][^"\']*["\']\s*/?>',
            f'<base href="{base_path}">',
            html,
            count=1,
            flags=re.IGNORECASE,
        )
        bridge = """<script>
(function(){
  if (window.__haAbsorbBridgeInstalled) return;
  window.__haAbsorbBridgeInstalled = true;
  var audios = new Set();
  var duckPaused = [];
  var activeMeta = { itemId: "", title: "", chapters: [], duration: 0 };
  var sleepTimerId = null;
  var sleepEndChapter = false;

  function notifyState(a) {
    try {
      window.parent.postMessage({
        type: "ha_absorb_state",
        playing: Boolean(a && !a.paused && !a.ended),
        title: activeMeta.title || "",
        itemId: activeMeta.itemId || "",
        currentTime: a ? a.currentTime : 0
      }, window.location.origin);
    } catch (e) {}
  }

  function track(el) {
    if (el && el.tagName === "AUDIO" && !audios.has(el)) {
      audios.add(el);
      el.addEventListener("play", function() { notifyState(el); });
      el.addEventListener("pause", function() { notifyState(el); });
      el.addEventListener("ended", function() { notifyState(el); });
      el.addEventListener("timeupdate", function() {
        if (sleepEndChapter && activeMeta.chapters.length) {
          var t = el.currentTime;
          for (var i = 0; i < activeMeta.chapters.length; i++) {
            var ch = activeMeta.chapters[i];
            if (t >= ch.start && t < ch.end && (ch.end - t) <= 0.4) {
              sleepEndChapter = false;
              el.pause();
              break;
            }
          }
        }
      });
    }
    return el;
  }

  var origCreate = document.createElement.bind(document);
  document.createElement = function(tag, opts) {
    return track(origCreate(tag, opts));
  };
  var origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function() {
    track(this);
    return origPlay.apply(this, arguments);
  };

  if (window.fetch) {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      var url = typeof input === "string" ? input : (input && input.url) || "";
      return origFetch(input, init).then(function(resp) {
        if (url.indexOf("/api/items/") !== -1 && url.indexOf("/play") !== -1 && resp.ok) {
          resp.clone().json().then(function(data) {
            if (data && typeof data === "object") {
              activeMeta = {
                itemId: data.libraryItemId || "",
                title: data.displayTitle || (data.mediaMetadata && data.mediaMetadata.title) || "",
                chapters: Array.isArray(data.chapters) ? data.chapters : [],
                duration: Number(data.duration) || 0
              };
              notifyState(activeAudio());
            }
          }).catch(function(){});
        }
        return resp;
      });
    };
  }

  function activeAudio() {
    var list = Array.from(audios).concat(Array.from(document.querySelectorAll("audio")));
    for (var i = 0; i < list.length; i++) {
      if (!list[i].paused && !list[i].ended) return list[i];
    }
    return list[list.length - 1] || null;
  }

  function clearSleep() {
    if (sleepTimerId) { clearTimeout(sleepTimerId); sleepTimerId = null; }
    sleepEndChapter = false;
  }

  window.addEventListener("message", function(ev) {
    if (ev.origin !== window.location.origin) return;
    var msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ha_absorb_duck") {
      var list = Array.from(audios).concat(Array.from(document.querySelectorAll("audio")));
      if (msg.ducked) {
        duckPaused = [];
        list.forEach(function(a) {
          if (!a.paused && !a.ended) {
            duckPaused.push(a);
            a.pause();
          }
        });
      } else {
        duckPaused.forEach(function(a) {
          if (a.paused && !a.ended) a.play().catch(function(){});
        });
        duckPaused = [];
      }
      return;
    }
    if (msg.type === "ha_absorb_control") {
      var a = activeAudio();
      var cmd = msg.command;
      var val = msg.value;
      if (cmd === "sleep_timer") {
        clearSleep();
        var mins = Number(val);
        if (mins < 0) {
          sleepEndChapter = true;
        } else if (mins > 0) {
          sleepTimerId = setTimeout(function() {
            var cur = activeAudio();
            if (cur && !cur.paused) cur.pause();
            sleepTimerId = null;
          }, mins * 60000);
        }
        return;
      }
      if (!a) return;
      if (cmd === "play") {
        if (a.paused) a.play().catch(function(){});
      } else if (cmd === "pause") {
        duckPaused = [];
        if (!a.paused) a.pause();
      } else if (cmd === "toggle") {
        if (a.paused) a.play().catch(function(){});
        else a.pause();
      } else if (cmd === "skip_forward") {
        var fwd = Number(val) || 30;
        a.currentTime = Math.min(isFinite(a.duration) ? a.duration : 1e9, a.currentTime + fwd);
      } else if (cmd === "skip_backward") {
        var back = Number(val) || 30;
        a.currentTime = Math.max(0, a.currentTime - back);
      } else if (cmd === "next_chapter") {
        var chs = activeMeta.chapters || [];
        for (var i = 0; i < chs.length; i++) {
          if (chs[i].start > a.currentTime + 0.5) { a.currentTime = chs[i].start; break; }
        }
      } else if (cmd === "prev_chapter") {
        var chs2 = activeMeta.chapters || [];
        var curIdx = -1;
        for (var j = 0; j < chs2.length; j++) {
          if (a.currentTime >= chs2[j].start) curIdx = j;
        }
        if (curIdx >= 0) {
          if (a.currentTime - chs2[curIdx].start > 3 || curIdx === 0) a.currentTime = chs2[curIdx].start;
          else a.currentTime = chs2[curIdx - 1].start;
        } else {
          a.currentTime = 0;
        }
      } else if (cmd === "set_speed") {
        var rate = parseFloat(val);
        if (isFinite(rate) && rate >= 0.5 && rate <= 3.0) a.playbackRate = rate;
      } else if (cmd === "bookmark") {
        window.parent.postMessage({
          type: "ha_absorb_bookmark",
          itemId: activeMeta.itemId || "",
          time: a.currentTime,
          title: typeof val === "string" ? val : ""
        }, window.location.origin);
      }
    }
  });
})();
</script>"""
        if "</body>" in html:
            return html.replace("</body>", bridge + "\n</body>", 1)
        return html + bridge

    async def _handle(self, request: web.Request, path: str) -> web.StreamResponse:
        rel = (path or "").lstrip("/") or "index.html"
        base_path = f"/api/{DOMAIN}/absorb/"

        _, absorb_url = get_absorb_config(self.hass)
        if not absorb_url:
            absorb_dir = (Path(__file__).parent / "frontend" / "absorb").resolve()
            target_file = (absorb_dir / rel).resolve()
            if not str(target_file).startswith(str(absorb_dir)) or not target_file.is_file():
                target_file = absorb_dir / "index.html"
            if not target_file.is_file():
                return web.Response(status=404, text="Absorb Web bundle not found")
            if target_file.name == "index.html":
                text = await self.hass.async_add_executor_job(
                    target_file.read_text, "utf-8"
                )
                text = self._inject_bridge(text, base_path)
                return web.Response(
                    text=text,
                    status=200,
                    content_type="text/html",
                    headers={"Cache-Control": "no-cache"},
                )
            return web.FileResponse(target_file, headers={"Cache-Control": "no-cache"})

        target_url = f"{absorb_url}/{rel}"
        if request.query_string:
            target_url = f"{target_url}?{request.query_string}"

        session = async_get_clientsession(self.hass)
        timeout = aiohttp.ClientTimeout(total=60)
        async with session.request(request.method, target_url, timeout=timeout) as upstream:
            ctype = upstream.headers.get("Content-Type", "application/octet-stream")
            if rel == "index.html" or "text/html" in ctype:
                text = await upstream.text()
                text = self._inject_bridge(text, base_path)
                return web.Response(
                    text=text,
                    status=upstream.status,
                    content_type="text/html",
                    headers={"Cache-Control": "no-cache"},
                )

            resp_headers: dict[str, str] = {"Content-Type": ctype}
            for hdr in ("Content-Length", "Cache-Control", "ETag", "Last-Modified"):
                if hdr in upstream.headers:
                    resp_headers[hdr] = upstream.headers[hdr]
            resp = web.StreamResponse(status=upstream.status, headers=resp_headers)
            await resp.prepare(request)
            if request.method != "HEAD":
                try:
                    async for chunk in upstream.content.iter_chunked(65536):
                        await resp.write(chunk)
                except (ConnectionResetError, aiohttp.ClientError):
                    pass
            await resp.write_eof()
            return resp

    async def get(self, request: web.Request, path: str = "") -> web.StreamResponse:
        return await self._handle(request, path)

    async def head(self, request: web.Request, path: str = "") -> web.StreamResponse:
        return await self._handle(request, path)


class AudiobookshelfAbsProxyView(HomeAssistantView):
    """Authenticated reverse proxy for Absorb Web -> Audiobookshelf (HTTP + WebSocket)."""

    url = f"/api/{DOMAIN}/abs_proxy/{{path:.*}}"
    name = f"api:{DOMAIN}:abs_proxy"
    requires_auth = False

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def _resolve_ctx(self, request: web.Request) -> tuple[UserContext, bool] | None:
        auth_hdr = request.headers.get("Authorization", "")
        token = ""
        if auth_hdr.lower().startswith("bearer "):
            token = auth_hdr[7:].strip()
        if not token:
            token = (request.query.get("token") or "").strip()
        if not token:
            from urllib.parse import unquote

            token = unquote((request.cookies.get("abs_ui_proxy") or "").strip())
        if not token:
            return None
        secret = await async_get_or_create_secret(self.hass)
        verified = verify_absorb_token(secret, token)
        if not verified:
            return None
        uid, aid, unlocked = verified
        ctx = resolve_user_context(self.hass, uid, aid)
        if ctx is None:
            return None
        policy_enabled, _ = get_explicit_policy(self.hass, uid)
        hide_explicit = policy_enabled and not unlocked
        return ctx, hide_explicit

    @staticmethod
    def _filter_absorb_json(rel: str, data: Any) -> tuple[Any, bool]:
        """Strip explicit items from Audiobookshelf JSON payloads when policy is active."""
        if not isinstance(data, (dict, list)):
            return data, False

        if re.match(r"^api/items/[^/]+(/play(/[^/]+)?)?$", rel):
            if isinstance(data, dict):
                item_obj = data if "media" in data else None
                if item_obj and _is_explicit_item(item_obj):
                    return None, True
                if "mediaMetadata" in data and bool((data.get("mediaMetadata") or {}).get("explicit")):
                    return None, True
            return data, False

        if re.match(r"^api/libraries/[^/]+/items$", rel) and isinstance(data, dict):
            results = data.get("results")
            if isinstance(results, list):
                filtered = [it for it in results if isinstance(it, dict) and not _is_explicit_item(it)]
                removed = len(results) - len(filtered)
                data["results"] = filtered
                if isinstance(data.get("total"), int) and removed:
                    data["total"] = max(0, data["total"] - removed)
            return data, False

        if re.match(r"^api/libraries/[^/]+/personalized$", rel) and isinstance(data, list):
            out = []
            for shelf in data:
                if not isinstance(shelf, dict):
                    continue
                entities = shelf.get("entities")
                if isinstance(entities, list) and shelf.get("type") in ("book", "podcast", "episode"):
                    kept = [e for e in entities if isinstance(e, dict) and not _is_explicit_item(e)]
                    if not kept:
                        continue
                    shelf = {**shelf, "entities": kept}
                out.append(shelf)
            return out, False

        if re.match(r"^api/libraries/[^/]+/(series|collections)$", rel) and isinstance(data, dict):
            results = data.get("results")
            if isinstance(results, list):
                kept_groups = []
                for grp in results:
                    if not isinstance(grp, dict):
                        continue
                    books = grp.get("books")
                    if isinstance(books, list):
                        kept_books = [b for b in books if isinstance(b, dict) and not _is_explicit_item(b)]
                        if not kept_books:
                            continue
                        grp = {**grp, "books": kept_books}
                    kept_groups.append(grp)
                data["results"] = kept_groups
            return data, False

        if re.match(r"^api/libraries/[^/]+/search$", rel) and isinstance(data, dict):
            for key in ("book", "podcast"):
                lst = data.get(key)
                if isinstance(lst, list):
                    data[key] = [
                        entry
                        for entry in lst
                        if not _is_explicit_item(
                            (entry.get("libraryItem") or entry) if isinstance(entry, dict) else {}
                        )
                    ]
            return data, False

        if rel == "api/items/batch/get" and isinstance(data, dict):
            items = data.get("libraryItems")
            if isinstance(items, list):
                data["libraryItems"] = [
                    it for it in items if isinstance(it, dict) and not _is_explicit_item(it)
                ]
            return data, False

        if rel == "api/me/listening-sessions" and isinstance(data, dict):
            sessions = data.get("sessions")
            if isinstance(sessions, list):
                kept = []
                for sess in sessions:
                    if not isinstance(sess, dict):
                        continue
                    if bool((sess.get("mediaMetadata") or {}).get("explicit")):
                        continue
                    li = sess.get("libraryItem")
                    if isinstance(li, dict) and _is_explicit_item(li):
                        continue
                    kept.append(sess)
                data["sessions"] = kept
            return data, False

        if rel == "api/me/items-in-progress" and isinstance(data, dict):
            items = data.get("libraryItems")
            if isinstance(items, list):
                data["libraryItems"] = [
                    it for it in items if isinstance(it, dict) and not _is_explicit_item(it)
                ]
            return data, False

        if re.match(r"^api/authors/[^/]+$", rel) and isinstance(data, dict):
            items = data.get("libraryItems")
            if isinstance(items, list):
                data["libraryItems"] = [
                    it for it in items if isinstance(it, dict) and not _is_explicit_item(it)
                ]
            return data, False

        return data, False

    def _build_target_url(self, ctx: UserContext, path: str, request: web.Request) -> str:
        rel = (path or "").lstrip("/")
        params = [(k, ctx.api_key if k == "token" else v) for k, v in request.query.items()]
        base = f"{ctx.base_url}/{rel}" if rel else ctx.base_url
        if params:
            from urllib.parse import urlencode
            return f"{base}?{urlencode(params)}"
        return base

    async def _handle_ws(
        self, request: web.Request, ctx: UserContext, path: str
    ) -> web.WebSocketResponse:
        ws_server = web.WebSocketResponse()
        await ws_server.prepare(request)

        target_url = self._build_target_url(ctx, path, request)
        ws_url = re.sub(r"^http", "ws", target_url, count=1)
        session = async_get_clientsession(self.hass)
        headers = {"Authorization": f"Bearer {ctx.api_key}"}

        try:
            async with session.ws_connect(ws_url, headers=headers) as ws_client:
                import asyncio

                async def _c2s() -> None:
                    async for msg in ws_server:
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            await ws_client.send_str(msg.data)
                        elif msg.type == aiohttp.WSMsgType.BINARY:
                            await ws_client.send_bytes(msg.data)
                        elif msg.type == aiohttp.WSMsgType.CLOSE:
                            await ws_client.close()

                async def _s2c() -> None:
                    async for msg in ws_client:
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            await ws_server.send_str(msg.data)
                        elif msg.type == aiohttp.WSMsgType.BINARY:
                            await ws_server.send_bytes(msg.data)
                        elif msg.type == aiohttp.WSMsgType.CLOSE:
                            await ws_server.close()

                await asyncio.gather(_c2s(), _s2c(), return_exceptions=True)
        except Exception as err:  # noqa: BLE001
            _LOGGER.debug("Absorb WS proxy error: %s", err)
            await ws_server.close()
        return ws_server

    async def _handle(self, request: web.Request, path: str = "") -> web.StreamResponse:
        rel = (path or "").lstrip("/")
        if rel == "ping":
            return web.json_response({"success": True})

        resolved = await self._resolve_ctx(request)
        if resolved is None:
            return web.Response(status=401, text="Unauthorized")
        ctx, hide_explicit = resolved

        if request.headers.get("Upgrade", "").lower() == "websocket":
            return await self._handle_ws(request, ctx, path)

        target_url = self._build_target_url(ctx, path, request)
        headers: dict[str, str] = {"Authorization": f"Bearer {ctx.api_key}"}
        for hdr in ("Content-Type", "Range", "Accept"):
            if hdr in request.headers:
                headers[hdr] = request.headers[hdr]

        body = await request.read() if request.method not in ("GET", "HEAD") else None
        session = async_get_clientsession(self.hass)
        timeout = aiohttp.ClientTimeout(total=None, sock_read=60)
        async with session.request(
            request.method, target_url, headers=headers, data=body, timeout=timeout
        ) as upstream:
            ctype = upstream.headers.get("Content-Type", "")
            if (
                hide_explicit
                and upstream.status == 200
                and request.method in ("GET", "POST")
                and "application/json" in ctype
            ):
                try:
                    payload = await upstream.json()
                    filtered, blocked = self._filter_absorb_json(rel, payload)
                    if blocked:
                        return web.json_response(
                            {"error": "Explicit content is hidden on this display."},
                            status=403,
                        )
                    return web.json_response(filtered, status=200)
                except Exception:  # noqa: BLE001
                    pass

            resp_headers: dict[str, str] = {}
            has_encoding = "Content-Encoding" in upstream.headers
            allowed_hdrs = (
                ("Content-Type", "Content-Range", "Accept-Ranges", "Cache-Control")
                if has_encoding
                else ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Cache-Control")
            )
            for hdr in allowed_hdrs:
                if hdr in upstream.headers:
                    resp_headers[hdr] = upstream.headers[hdr]
            resp = web.StreamResponse(status=upstream.status, headers=resp_headers)
            await resp.prepare(request)
            if request.method != "HEAD":
                try:
                    async for chunk in upstream.content.iter_chunked(65536):
                        await resp.write(chunk)
                except (ConnectionResetError, aiohttp.ClientError):
                    pass
            await resp.write_eof()
            return resp

    async def get(self, request: web.Request, path: str = "") -> web.StreamResponse:
        return await self._handle(request, path)

    async def post(self, request: web.Request, path: str = "") -> web.StreamResponse:
        return await self._handle(request, path)

    async def patch(self, request: web.Request, path: str = "") -> web.StreamResponse:
        return await self._handle(request, path)

    async def put(self, request: web.Request, path: str = "") -> web.StreamResponse:
        return await self._handle(request, path)

    async def delete(self, request: web.Request, path: str = "") -> web.StreamResponse:
        return await self._handle(request, path)

    async def head(self, request: web.Request, path: str = "") -> web.StreamResponse:
        return await self._handle(request, path)
