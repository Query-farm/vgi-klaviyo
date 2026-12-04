# Changelog

## 0.1.0 (2026-12-04)

Initial TypeScript Klaviyo worker: 12 paginated readers, typed identity/time fields and raw
attributes, profile imports, and event submission. Writes require explicit activation and
default to local validation. Includes cursor protection, retry limits, secret redaction,
fixture tests across all three transports, and an optional read-only stock DuckDB smoke test.

Added per-record profile import errors, microsecond timestamp preservation, and per-caller
credentials in hosted mode. Added extracted-release and authenticated hosted-container SQL gates.

Based on the official starter 1.4.1, SDK 0.52, VGI protocol 3.4, Haybarn 2.0.1rc3.
