# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 1.3.x | ✅ |
| 1.2.x | ✅ |
| 1.1.x | ✅ |
| < 1.1 | ⚠️ upgrade recommended |

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Report privately via GitHub's
[Security advisory](https://github.com/ws1234567891011/dsh-interim-narration/security/advisories/new)
form. You can expect an initial reply within a few days.

## What this plugin can and cannot do

- It registers **prompt sections** and, on the client, settings pages, a sidebar panel and a
  `/narration` command. It does not register model tools. The optional fold patch can run a local helper.
- It **reads the user messages of the session it is attached to** to choose the prompt language
  (`language: auto`) and to count silent tool steps. Host-injected `runtime-context` messages are
  ignored so far as the language decision is concerned. Nothing it reads is stored on disk.
- The enforcement state machine subscribes to `session/event` **read-only**; it keeps an in-memory
  per-session counter (bounded to 200 sessions, LRU) and never writes to the session.
- Debug logging writes a local file (default `~/.dsh/dsh-interim-narration.log`) containing the
  plugin's own prompt text and counters — not the user's messages, not credentials.
- The settings page writes only through the host `configForms` / `settings` services, into the
  current profile's `cordis.patch.yml`. It touches the Chat display namespace (`ui-chat`) only when
  the user clicks a display control.
- One install-time option (`foldPatchAsar`) edits the running DSH `app.asar` to hide an already
  folded reply when the user speaks again; it runs only when the user enables it from the page.
- Network: the version-check button fetches the package's `latest` dist-tag from the npm registry.
  The host supplies `@deepseek-ai/schemastery` at runtime; tests install it locally.
