"""Config flow for Audiobookshelf UI."""

from __future__ import annotations

from typing import Any

from homeassistant.config_entries import ConfigFlow, ConfigFlowResult

from .const import ABS_PLUS_DOMAIN, DOMAIN


class AudiobookshelfUIConfigFlow(ConfigFlow, domain=DOMAIN):
    """Handle a config flow for Audiobookshelf UI."""

    VERSION = 1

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
