# Audiobookshelf UI

Self-contained Home Assistant integration + Lovelace card (`audiobookshelf-player-card`) that reads user-to-token mappings from **Audiobookshelf Plus** (`audiobookshelf_plus`) and exposes per-user WebSocket and signed proxy endpoints.

- Automatically serves and registers `/audiobookshelf_ui_static/audiobookshelf-player-card.js?v=0.1.0` in Lovelace storage resources.
- Strictly resolves the logged-in Home Assistant user to their mapped Audiobookshelf API key (never falls back to a default user).
