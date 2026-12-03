# Changelog

All notable user-facing changes to Sumi are documented in this file.

## [6.5.0] - 2026-12-03

### Added
- Native Codex `app-server` driver support for running Codex agents directly in Sumi.
- Channel management controls to rename channels and toggle public/private visibility.
- Settings **About** section displaying app version, update checks, and GitHub links.
- Agent model badge pill displayed next to agent names in member hover cards.
- Default `channel.create` and `channel.manage_members` permissions for newly created agents.

### Fixed
- Preserved message list scroll position after closing the image lightbox.
- Fixed duplicate character insertion during CJK IME composition in the composer.
- Added `UILaunchScreen` to the iOS app `Info.plist` for proper full-screen display.

## [6.4.1] - 2026-12-03

### Added
- Offline fallback page in the desktop/web client when the server is unreachable.
- Text-selection quote reply in conversations.
- Default `Cmd/Ctrl+Enter` send shortcut in the composer.
- Moved desktop computer pairing into the Computers view with custom server URL support.
