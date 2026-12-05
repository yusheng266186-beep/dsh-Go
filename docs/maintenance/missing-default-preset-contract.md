# Default preset after Android upgrade

Android profiles may retain a saved default Agent preset after an upgrade removes its definition. The preset registry uses the host's configured default whenever the saved selection has no registered definition. The preset list marks the same effective default that `session/create` uses.

The saved setting and session records stay on disk as written. A registered saved preset still takes precedence. An explicit request for a missing preset still returns `agent-preset/not-found`. Unavailable presets receive no replacement definition.

`runtime/tests/missing-default-preset.test.mjs` covers selection and explicit lookups in the locked preset registry. `runtime/tests/session-preset-resume-errors.test.mjs` verifies session creation, the advertised default and the saved setting through the engine's RPCs.
