"""Config and options flows for Audiobookshelf UI."""

from __future__ import annotations

import uuid
from typing import Any

import voluptuous as vol
from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlowWithReload,
)
from homeassistant.core import callback
from homeassistant.helpers import config_validation as cv

from .api import async_create_abs_api_key, async_fetch_abs_users
from .const import (
    ABS_PLUS_DOMAIN,
    CONF_ABSORB_URL,
    CONF_DEFAULT_UI,
    CONF_EXPLICIT_PIN,
    CONF_HIDE_EXPLICIT_USERS,
    CONF_LINKED_USERS,
    CONF_MAPPINGS,
    DOMAIN,
)


class AudiobookshelfUIConfigFlow(ConfigFlow, domain=DOMAIN):
    """Handle a config flow for Audiobookshelf UI."""

    VERSION = 1

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlowWithReload:
        """Return the options flow."""
        return AudiobookshelfUIOptionsFlow()

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Handle the initial step."""
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()

        if not self.hass.config_entries.async_entries(ABS_PLUS_DOMAIN):
            return self.async_abort(reason="missing_audiobookshelf_plus")

        if user_input is not None:
            return self.async_create_entry(title="Audiobookshelf UI", data={})

        return self.async_show_form(step_id="user")


class AudiobookshelfUIOptionsFlow(OptionsFlowWithReload):
    """Manage many-to-many user mappings, Absorb Web UI, and public display settings."""

    async def _get_ha_users(self) -> dict[str, str]:
        return {
            u.id: u.name
            for u in await self.hass.auth.async_get_users()
            if not u.system_generated and u.is_active
        }

    def _get_plus_users(self) -> dict[str, str]:
        out: dict[str, str] = {}
        for entry in self.hass.config_entries.async_entries(ABS_PLUS_DOMAIN):
            linked = entry.options.get(CONF_LINKED_USERS) or {}
            if not isinstance(linked, dict):
                continue
            for abs_id, info in linked.items():
                if isinstance(info, dict) and info.get("api_key"):
                    out[str(abs_id)] = str(info.get("username") or abs_id)
        return out

    def _preserved_options(self) -> dict[str, Any]:
        return dict(self.config_entry.options)

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Show options menu."""
        mappings = list(self.config_entry.options.get(CONF_MAPPINGS) or [])
        menu_options = ["add_mapping", "public_displays", "absorb_ui"]
        if mappings:
            menu_options.insert(1, "remove_mapping")
        return self.async_show_menu(
            step_id="init",
            menu_options=menu_options,
        )

    async def async_step_public_displays(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Configure explicit-content blocking for public displays (e.g. Echo Show)."""
        ha_users = await self._get_ha_users()
        opts = self._preserved_options()
        current_users = [
            uid for uid in (opts.get(CONF_HIDE_EXPLICIT_USERS) or []) if uid in ha_users
        ]
        current_pin = str(opts.get(CONF_EXPLICIT_PIN) or "")

        if user_input is not None:
            opts[CONF_HIDE_EXPLICIT_USERS] = list(user_input.get(CONF_HIDE_EXPLICIT_USERS) or [])
            opts[CONF_EXPLICIT_PIN] = str(user_input.get(CONF_EXPLICIT_PIN) or "").strip()
            return self.async_create_entry(data=opts)

        schema = vol.Schema(
            {
                vol.Optional(
                    CONF_HIDE_EXPLICIT_USERS, default=current_users
                ): cv.multi_select(ha_users),
                vol.Optional(CONF_EXPLICIT_PIN, default=current_pin): str,
            }
        )
        return self.async_show_form(step_id="public_displays", data_schema=schema)

    async def async_step_absorb_ui(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Configure the optional Absorb Web UI (pounat/absorb) integration."""
        opts = self._preserved_options()
        current_default = str(opts.get(CONF_DEFAULT_UI) or "classic")
        if current_default not in ("classic", "absorb"):
            current_default = "classic"
        current_url = str(opts.get(CONF_ABSORB_URL) or "")

        if user_input is not None:
            opts[CONF_DEFAULT_UI] = str(user_input.get(CONF_DEFAULT_UI) or "classic")
            opts[CONF_ABSORB_URL] = str(user_input.get(CONF_ABSORB_URL) or "").strip().rstrip("/")
            return self.async_create_entry(data=opts)

        schema = vol.Schema(
            {
                vol.Required(CONF_DEFAULT_UI, default=current_default): vol.In(
                    {"classic": "Classic UI (built-in)", "absorb": "Absorb Web UI (Beta)"}
                ),
                vol.Optional(CONF_ABSORB_URL, default=current_url): str,
            }
        )
        return self.async_show_form(step_id="absorb_ui", data_schema=schema)

    async def async_step_add_mapping(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Add a many-to-many user mapping rule."""
        errors: dict[str, str] = {}
        ha_users = await self._get_ha_users()
        plus_users = self._get_plus_users()
        try:
            abs_users = await async_fetch_abs_users(self.hass)
        except Exception:  # noqa: BLE001
            abs_users = {}

        abs_choices: dict[str, str] = {"": "Manual username & API key below"}
        seen_ids: set[str] = set()
        for uid, uinfo in sorted(abs_users.items(), key=lambda kv: kv[1]["username"].lower()):
            seen_ids.add(uid)
            uname = uinfo["username"]
            utype = uinfo["type"]
            if uid in plus_users:
                abs_choices[uid] = f"{uname} ({utype} — Audiobookshelf Plus key)"
            else:
                abs_choices[uid] = f"{uname} ({utype} — auto-create API key)"

        for uid, uname in plus_users.items():
            if uid not in seen_ids:
                abs_choices[uid] = f"{uname} (Audiobookshelf Plus key)"

        if user_input is not None:
            ha_user_ids = list(user_input.get("ha_user_ids") or [])
            abs_user = (user_input.get("abs_user") or "").strip()
            manual_username = (user_input.get("manual_username") or "").strip()
            manual_api_key = (user_input.get("manual_api_key") or "").strip()

            if not ha_user_ids:
                errors["ha_user_ids"] = "missing_ha_users"
            elif abs_user:
                opts = self._preserved_options()
                mappings = list(opts.get(CONF_MAPPINGS) or [])
                rule: dict[str, Any] = {
                    "id": uuid.uuid4().hex[:8],
                    "ha_user_ids": ha_user_ids,
                    "source_abs_user_id": abs_user,
                }
                if abs_user in plus_users:
                    rule["label"] = plus_users[abs_user]
                elif manual_api_key:
                    rule["label"] = (
                        abs_users.get(abs_user, {}).get("username")
                        or manual_username
                        or abs_user
                    )
                    rule["api_key"] = manual_api_key
                else:
                    label = abs_users.get(abs_user, {}).get("username") or abs_user
                    minted_key = await async_create_abs_api_key(
                        self.hass, abs_user, f"Home Assistant UI ({label})"
                    )
                    if minted_key:
                        rule["label"] = label
                        rule["api_key"] = minted_key
                    else:
                        errors["base"] = "api_key_create_failed"

                if not errors:
                    mappings.append(rule)
                    opts[CONF_MAPPINGS] = mappings
                    return self.async_create_entry(data=opts)
            elif not manual_username or not manual_api_key:
                errors["base"] = "missing_abs_source"
            else:
                opts = self._preserved_options()
                mappings = list(opts.get(CONF_MAPPINGS) or [])
                mappings.append(
                    {
                        "id": uuid.uuid4().hex[:8],
                        "ha_user_ids": ha_user_ids,
                        "label": manual_username,
                        "api_key": manual_api_key,
                    }
                )
                opts[CONF_MAPPINGS] = mappings
                return self.async_create_entry(data=opts)

        schema = vol.Schema(
            {
                vol.Required("ha_user_ids"): cv.multi_select(ha_users),
                vol.Optional("abs_user", default=""): vol.In(abs_choices),
                vol.Optional("manual_username", default=""): str,
                vol.Optional("manual_api_key", default=""): str,
            }
        )
        return self.async_show_form(step_id="add_mapping", data_schema=schema, errors=errors)

    async def async_step_remove_mapping(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Remove one or more custom user mapping rules."""
        ha_users = await self._get_ha_users()
        opts = self._preserved_options()
        mappings = list(opts.get(CONF_MAPPINGS) or [])

        if user_input is not None:
            to_remove = set(user_input.get("remove_ids") or [])
            opts[CONF_MAPPINGS] = [r for r in mappings if r.get("id") not in to_remove]
            return self.async_create_entry(data=opts)

        choices = {}
        for rule in mappings:
            rid = str(rule.get("id", ""))
            label = str(rule.get("label") or rule.get("source_abs_user_id") or "Manual")
            names = ", ".join(ha_users.get(uid, uid) for uid in (rule.get("ha_user_ids") or []))
            choices[rid] = f"{label} → {names or 'No users'}"

        return self.async_show_form(
            step_id="remove_mapping",
            data_schema=vol.Schema({vol.Required("remove_ids"): cv.multi_select(choices)}),
        )
