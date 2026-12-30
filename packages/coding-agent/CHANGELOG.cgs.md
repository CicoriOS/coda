# Changelog

Cicori Coda. Upstream's changelog is `CHANGELOG.md`; this file is what the startup changelog and `/changelog` show.

## [Unreleased]

## [1.2.2]

### Fixed

- Coda resumes the same request when Chorus is congested instead of switching Edge nodes or reporting an Edge failure.
- Coda stops retries when the outcome is unknown and never runs tools from a rejected response.
- A submission blocked by moderation returns to the editor without overwriting a newer draft.
- Coda detects stalled uploads even while other responses are streaming. Timeout diagnostics distinguish requests the daemon confirms it never sent.
- Routine credential refreshes no longer interrupt running inference streams. Repeated disconnects back off until the connection stays healthy.

## [1.2.0]

### Changed

- Coda keeps inference on one Edge node, recovers over that node’s other addresses and asks you to restart if none work. Remote control still switches independently.
- Coda reuses confirmed upload history per agent and stops instead of replaying requests with uncertain results.

### Fixed

- Network failures and unconfirmed sign-in denials no longer tell you to sign in again or erase saved device credentials.

## [1.1.0]

### Added

- Coda now supports nine interface languages across settings, commands, dialogs and usage reports. Mainland accounts use Simplified Chinese.

### Changed

- First launch opens Chorus sign-in directly. Press Enter to sign in or Esc to quit.
- Model tabs skip empty categories. Links, shortcuts and context counters are easier to distinguish.

### Fixed

- Signed-out RPC UI sessions can run local commands such as `/login`.
- Fixed repeated skill optimization failures when starting Coda with Codex.
- Coda switches to a reachable Chorus entry faster and uses the selected API for model updates and new inference connections.

## [1.0.0]

### Added

- Cicori Coda logo and `coda` wordmark on the welcome card.
- Sign in to Chorus from `/login`.
- Use `/usage` to check your current account.

### Changed

- `coda update` checks the @cicori/coda release channel.
- Based on upstream omp v19.2.1 (`b55cd1b`).
