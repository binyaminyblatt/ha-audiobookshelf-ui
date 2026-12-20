"""Constants for the Audiobookshelf UI companion integration."""

from typing import Final

DOMAIN: Final = "audiobookshelf_ui"
ABS_PLUS_DOMAIN: Final = "audiobookshelf_plus"
CONF_LINKED_USERS: Final = "linked_users"
CONF_MAPPINGS: Final = "mappings"
CONF_HIDE_EXPLICIT_USERS: Final = "hide_explicit_users"
CONF_EXPLICIT_PIN: Final = "explicit_unlock_pin"
CONF_ABSORB_URL: Final = "absorb_url"
CONF_DEFAULT_UI: Final = "default_ui"

SIGNED_URL_TTL_SECONDS: Final = 12 * 3600
UNLOCK_TOKEN_TTL_SECONDS: Final = 2 * 3600
HTTP_TIMEOUT_SECONDS: Final = 30
