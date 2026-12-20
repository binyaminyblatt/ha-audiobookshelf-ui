"""Audiobookshelf API helpers, user token resolution, and signed proxy URLs."""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote, urlencode

import aiohttp
from homeassistant.const import CONF_API_KEY, CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.storage import Store

from .const import (
    ABS_PLUS_DOMAIN,
    CONF_ABSORB_URL,
    CONF_DEFAULT_UI,
    CONF_EXPLICIT_PIN,
    CONF_HIDE_EXPLICIT_USERS,
    CONF_LINKED_USERS,
    CONF_MAPPINGS,
    DOMAIN,
    HTTP_TIMEOUT_SECONDS,
    SIGNED_URL_TTL_SECONDS,
    UNLOCK_TOKEN_TTL_SECONDS,
)

_STORAGE_KEY = f"{DOMAIN}.secret"
_STORAGE_VERSION = 1


@dataclass(frozen=True, slots=True)
class UserContext:
    """Resolved Audiobookshelf connection for a specific Home Assistant user."""

    ha_user_id: str
    abs_user_id: str
    username: str
    base_url: str
    api_key: str
    entry_id: str


def _get_plus_config(
    hass: HomeAssistant,
) -> tuple[str, str, dict[str, dict[str, Any]], str]:
    """Return (base_url, admin_api_key, linked_users_dict, entry_id) from audiobookshelf_plus."""
    for entry in hass.config_entries.async_entries(ABS_PLUS_DOMAIN):
        base_url = str(entry.data.get(CONF_URL, "")).rstrip("/")
        if not base_url:
            continue
        admin_key = str(entry.data.get(CONF_API_KEY, "") or "")
        linked_users = entry.options.get(CONF_LINKED_USERS) or {}
        if not isinstance(linked_users, dict):
            linked_users = {}
        return base_url, admin_key, linked_users, entry.entry_id
    return "", "", {}, ""


def get_explicit_policy(hass: HomeAssistant, ha_user_id: str | None) -> tuple[bool, str]:
    """Return (should_hide_explicit, configured_pin) for the given HA user."""
    for ui_entry in hass.config_entries.async_entries(DOMAIN):
        hidden_users = ui_entry.options.get(CONF_HIDE_EXPLICIT_USERS) or []
        pin = str(ui_entry.options.get(CONF_EXPLICIT_PIN) or "").strip()
        if ha_user_id and ha_user_id in hidden_users:
            return True, pin
        return False, pin
    return False, ""


def get_absorb_config(hass: HomeAssistant) -> tuple[str, str]:
    """Return (default_ui, absorb_url) from audiobookshelf_ui options."""
    for ui_entry in hass.config_entries.async_entries(DOMAIN):
        default_ui = str(ui_entry.options.get(CONF_DEFAULT_UI) or "classic").strip().lower()
        if default_ui not in ("classic", "absorb"):
            default_ui = "classic"
        absorb_url = str(ui_entry.options.get(CONF_ABSORB_URL) or "").strip().rstrip("/")
        return default_ui, absorb_url
    return "classic", ""


async def async_fetch_abs_users(hass: HomeAssistant) -> dict[str, dict[str, str]]:
    """Fetch all Audiobookshelf users using the admin API key."""
    base_url, admin_key, _, _ = _get_plus_config(hass)
    if not base_url or not admin_key:
        return {}

    session = async_get_clientsession(hass)
    timeout = aiohttp.ClientTimeout(total=HTTP_TIMEOUT_SECONDS)
    async with session.get(
        f"{base_url}/api/users",
        headers={"Authorization": f"Bearer {admin_key}"},
        timeout=timeout,
    ) as resp:
        if resp.status >= 400:
            return {}
        data = await resp.json()

    users: dict[str, dict[str, str]] = {}
    for u in (data or {}).get("users") or []:
        if not isinstance(u, dict) or not u.get("id"):
            continue
        uid = str(u["id"])
        users[uid] = {
            "username": str(u.get("username") or uid),
            "type": str(u.get("type") or "user"),
        }
    return users


async def async_create_abs_api_key(
    hass: HomeAssistant, user_id: str, name: str
) -> str:
    """Mint a dedicated Audiobookshelf API key for a user (v2.26+/v3 compatible)."""
    base_url, admin_key, _, _ = _get_plus_config(hass)
    if not base_url or not admin_key:
        return ""

    session = async_get_clientsession(hass)
    timeout = aiohttp.ClientTimeout(total=HTTP_TIMEOUT_SECONDS)
    async with session.post(
        f"{base_url}/api/api-keys",
        headers={"Authorization": f"Bearer {admin_key}"},
        json={"name": name, "userId": user_id, "isActive": True},
        timeout=timeout,
    ) as resp:
        if resp.status >= 400:
            return ""
        payload = await resp.json()

    if not isinstance(payload, dict):
        return ""
    nested = payload.get("apiKey")
    if isinstance(nested, dict):
        return str(nested.get("apiKey") or "")
    return str(nested or "")


def resolve_user_contexts(hass: HomeAssistant, ha_user_id: str | None) -> list[UserContext]:
    """Return all Audiobookshelf profiles mapped to the given Home Assistant user ID."""
    if not ha_user_id:
        return []

    base_url, _, linked_users, plus_entry_id = _get_plus_config(hass)
    if not base_url:
        return []

    contexts: list[UserContext] = []
    seen_keys: set[str] = set()

    for ui_entry in hass.config_entries.async_entries(DOMAIN):
        for rule in ui_entry.options.get(CONF_MAPPINGS) or []:
            if not isinstance(rule, dict):
                continue
            if ha_user_id not in (rule.get("ha_user_ids") or []):
                continue

            source_abs_id = rule.get("source_abs_user_id")
            if source_abs_id and source_abs_id in linked_users:
                info = linked_users[source_abs_id]
                api_key = str(info.get("api_key") or "")
                username = str(info.get("username") or source_abs_id)
                abs_id = str(source_abs_id)
            else:
                api_key = str(rule.get("api_key") or "")
                username = str(rule.get("label") or "Manual")
                abs_id = str(source_abs_id or f"manual_{rule.get('id', username)}")

            if not api_key or api_key in seen_keys:
                continue
            seen_keys.add(api_key)
            contexts.append(
                UserContext(
                    ha_user_id=ha_user_id,
                    abs_user_id=abs_id,
                    username=username,
                    base_url=base_url,
                    api_key=api_key,
                    entry_id=plus_entry_id,
                )
            )

    for abs_user_id, info in linked_users.items():
        if not isinstance(info, dict):
            continue
        api_key = str(info.get("api_key") or "")
        if info.get("ha_user_id") == ha_user_id and api_key and api_key not in seen_keys:
            seen_keys.add(api_key)
            contexts.append(
                UserContext(
                    ha_user_id=ha_user_id,
                    abs_user_id=str(abs_user_id),
                    username=str(info.get("username") or abs_user_id),
                    base_url=base_url,
                    api_key=api_key,
                    entry_id=plus_entry_id,
                )
            )

    contexts.sort(key=lambda c: (c.username.lower(), c.abs_user_id))
    return contexts


def resolve_user_context(
    hass: HomeAssistant, ha_user_id: str | None, abs_user_id: str | None = None
) -> UserContext | None:
    """Resolve the Audiobookshelf API key for the given Home Assistant user ID."""
    contexts = resolve_user_contexts(hass, ha_user_id)
    if not contexts:
        return None
    if abs_user_id:
        for ctx in contexts:
            if ctx.abs_user_id == abs_user_id:
                return ctx
        return None
    return contexts[0]


def resolve_voice_user_context(
    hass: HomeAssistant, username: str | None = None
) -> UserContext | None:
    """Resolve a UserContext for voice/automation calls without an active browser user."""
    _, _, linked_users, _ = _get_plus_config(hass)
    candidate_ha_ids: list[str] = []
    for ui_entry in hass.config_entries.async_entries(DOMAIN):
        for rule in ui_entry.options.get(CONF_MAPPINGS) or []:
            if not isinstance(rule, dict):
                continue
            for uid in rule.get("ha_user_ids") or []:
                if uid and uid not in candidate_ha_ids:
                    candidate_ha_ids.append(uid)
    for info in linked_users.values():
        if isinstance(info, dict) and info.get("ha_user_id"):
            uid = str(info["ha_user_id"])
            if uid not in candidate_ha_ids:
                candidate_ha_ids.append(uid)

    all_contexts: list[UserContext] = []
    for uid in candidate_ha_ids:
        all_contexts.extend(resolve_user_contexts(hass, uid))
    if not all_contexts:
        return None
    if username:
        target = username.strip().lower()
        for ctx in all_contexts:
            if ctx.username.lower() == target or ctx.abs_user_id.lower() == target:
                return ctx
    return all_contexts[0]


async def async_get_or_create_secret(hass: HomeAssistant) -> bytes:
    """Load or generate the HMAC secret used to sign cover/stream/unlock tokens."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    if "secret" in domain_data:
        return domain_data["secret"]

    store: Store[dict[str, str]] = Store(hass, _STORAGE_VERSION, _STORAGE_KEY)
    stored = await store.async_load()
    if isinstance(stored, dict) and stored.get("secret"):
        secret = stored["secret"].encode("utf-8")
    else:
        raw = secrets.token_hex(32)
        await store.async_save({"secret": raw})
        secret = raw.encode("utf-8")

    domain_data["secret"] = secret
    return secret


def _compute_sig(
    secret: bytes, kind: str, target: str, uid: str, aid: str, exp: int
) -> str:
    payload = f"{kind}:{target}:{uid}:{aid}:{exp}".encode("utf-8")
    return hmac.new(secret, payload, hashlib.sha256).hexdigest()


def verify_signed_params(
    secret: bytes,
    kind: str,
    target: str,
    uid: str | None,
    aid: str | None,
    exp_raw: str | None,
    sig: str | None,
) -> bool:
    """Verify an HMAC-signed proxy URL."""
    if not uid or not aid or not exp_raw or not sig:
        return False
    try:
        exp = int(exp_raw)
    except ValueError:
        return False
    if exp < int(time.time()):
        return False
    expected = _compute_sig(secret, kind, target, uid, aid, exp)
    return hmac.compare_digest(expected, sig)


def sign_unlock_token(secret: bytes, uid: str) -> str:
    """Create a short-lived HMAC token authorizing explicit content for one session."""
    exp = int(time.time()) + UNLOCK_TOKEN_TTL_SECONDS
    sig = _compute_sig(secret, "unlock", "explicit", uid, "-", exp)
    return f"{exp}.{sig}"


def verify_unlock_token(secret: bytes, uid: str | None, token: str | None) -> bool:
    """Verify a session unlock token for explicit content."""
    if not uid or not token or "." not in token:
        return False
    exp_raw, sig = token.split(".", 1)
    return verify_signed_params(secret, "unlock", "explicit", uid, "-", exp_raw, sig)


def sign_cover_url(secret: bytes, item_id: str, uid: str, aid: str) -> str:
    """Build a signed HA-proxied cover URL."""
    exp = int(time.time()) + SIGNED_URL_TTL_SECONDS
    sig = _compute_sig(secret, "cover", item_id, uid, aid, exp)
    qs = urlencode({"uid": uid, "aid": aid, "exp": exp, "sig": sig})
    return f"/api/{DOMAIN}/cover/{quote(item_id, safe='')}?{qs}"


def sign_author_url(secret: bytes, author_id: str, uid: str, aid: str) -> str:
    """Build a signed HA-proxied author image URL."""
    exp = int(time.time()) + SIGNED_URL_TTL_SECONDS
    sig = _compute_sig(secret, "author", author_id, uid, aid, exp)
    qs = urlencode({"uid": uid, "aid": aid, "exp": exp, "sig": sig})
    return f"/api/{DOMAIN}/author/{quote(author_id, safe='')}?{qs}"


def sign_stream_url(secret: bytes, content_path: str, uid: str, aid: str) -> str:
    """Build a signed HA-proxied audio stream URL."""
    exp = int(time.time()) + SIGNED_URL_TTL_SECONDS
    sig = _compute_sig(secret, "stream", content_path, uid, aid, exp)
    qs = urlencode({"path": content_path, "uid": uid, "aid": aid, "exp": exp, "sig": sig})
    return f"/api/{DOMAIN}/stream?{qs}"


def sign_absorb_token(secret: bytes, uid: str, aid: str, unlocked: bool = False) -> str:
    """Create a short-lived HMAC token for Absorb Web's same-origin ABS proxy."""
    exp = int(time.time()) + SIGNED_URL_TTL_SECONDS
    flag = "1" if unlocked else "0"
    sig = _compute_sig(secret, "absorb", f"proxy:{flag}", uid, aid, exp)
    return f"{uid}:{aid}:{flag}:{exp}:{sig}"


def verify_absorb_token(secret: bytes, token: str | None) -> tuple[str, str, bool] | None:
    """Verify an Absorb proxy token and return (ha_user_id, abs_user_id, unlocked)."""
    if not token:
        return None
    parts = token.split(":", 4)
    if len(parts) != 5:
        return None
    uid, aid, flag, exp_raw, sig = parts
    if flag not in ("0", "1"):
        return None
    if not verify_signed_params(secret, "absorb", f"proxy:{flag}", uid, aid, exp_raw, sig):
        return None
    return uid, aid, flag == "1"


class AbsApiError(Exception):
    """Error communicating with Audiobookshelf."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


async def abs_request(
    hass: HomeAssistant,
    ctx: UserContext,
    method: str,
    path: str,
    *,
    json_body: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
) -> Any:
    """Make an authenticated REST request to Audiobookshelf as the mapped user."""
    session = async_get_clientsession(hass)
    url = f"{ctx.base_url}{path}"
    headers = {"Authorization": f"Bearer {ctx.api_key}"}
    timeout = aiohttp.ClientTimeout(total=HTTP_TIMEOUT_SECONDS)

    async with session.request(
        method, url, headers=headers, json=json_body, params=params, timeout=timeout
    ) as resp:
        if resp.status >= 400:
            text = await resp.text()
            raise AbsApiError(resp.status, text or f"HTTP {resp.status}")
        if resp.status == 204:
            return None
        ctype = resp.headers.get("Content-Type", "")
        if "application/json" in ctype:
            return await resp.json()
        return await resp.text()
