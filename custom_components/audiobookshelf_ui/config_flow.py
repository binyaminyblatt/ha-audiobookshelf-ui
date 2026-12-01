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

from .const import ABS_PLUS_DOMAIN, CONF_LINKED_USERS, CONF_MAPPINGS, DOMAIN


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
    """Manage many-to-many user mappings and manual API keys."""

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

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Show mapping menu."""
        mappings = list(self.config_entry.options.get(CONF_MAPPINGS) or [])
        menu_options = ["add_mapping"]
        if mappings:
            menu_options.append("remove_mapping")
        return self.async_show_menu(
            step_id="init",
            menu_options=menu_options,
        )

    async def async_step_add_mapping(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Add a many-to-many user mapping rule."""
        errors: dict[str, str] = {}
        ha_users = await self._get_ha_users()
        plus_users = self._get_plus_users()
        plus_choices = {
            "": "Manual username & API key below",
            **{k: f"{v} (from Audiobookshelf Plus)" for k, v in plus_users.items()},
        }

        if user_input is not None:
            ha_user_ids = list(user_input.get("ha_user_ids") or [])
            plus_user = (user_input.get("plus_user") or "").strip()
            manual_username = (user_input.get("manual_username") or "").strip()
            manual_api_key = (user_input.get("manual_api_key") or "").strip()

            if not ha_user_ids:
                errors["ha_user_ids"] = "missing_ha_users"
            elif not plus_user and (not manual_username or not manual_api_key):
                errors["base"] = "missing_abs_source"
            else:
                mappings = list(self.config_entry.options.get(CONF_MAPPINGS) or [])
                rule: dict[str, Any] = {
                    "id": uuid.uuid4().hex[:8],
                    "ha_user_ids": ha_user_ids,
                }
                if plus_user:
                    rule["source_abs_user_id"] = plus_user
                    rule["label"] = plus_users.get(plus_user, plus_user)
                else:
                    rule["label"] = manual_username
                    rule["api_key"] = manual_api_key
                mappings.append(rule)
                return self.async_create_entry(data={CONF_MAPPINGS: mappings})

        schema = vol.Schema(
            {
                vol.Required("ha_user_ids"): cv.multi_select(ha_users),
                vol.Optional("plus_user", default=""): vol.In(plus_choices),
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
        mappings = list(self.config_entry.options.get(CONF_MAPPINGS) or [])

        if user_input is not None:
            to_remove = set(user_input.get("remove_ids") or [])
            kept = [r for r in mappings if r.get("id") not in to_remove]
            return self.async_create_entry(data={CONF_MAPPINGS: kept})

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
