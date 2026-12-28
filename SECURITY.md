# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 1.10.x | ✅ |
| 1.9.x | ✅ |
| 1.8.x | ✅ |
| 1.7.x | ✅ |
| 1.6.x | ✅ |
| 1.5.x | ✅ |
| 1.4.x | ✅ |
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
  ignored so far as the language decision is concerned. The language tracker does not retain message text.
- The optional progress strip uses a **read-only session projection**. DSH can checkpoint its counters,
  timestamps, narration flag and pending call IDs paired with predefined category codes. The strip receives
  the current batch summary, including pending counts by category. For consecutive quiet batches it also
  receives the previous batch's category codes and counts (total, failed and cancelled). It receives no
  call IDs, raw tool names, arguments, output, paths or message text from the projection.
  The projection is excluded from session list summaries. Separately, when a batch can show progress,
  the client checks visible text in the current streaming reply to decide when to hide the strip.
  Turning the strip off skips that lookup and text check, not the host's projection, event log,
  checkpointing or narration policy. No additional model requests are made.
- The page keeps timing markers for up to 64 sessions in memory, keyed by session ID. They contain
  batch identifiers and timing information, not messages or tool details. They are not saved to disk
  or sent to a clock service.
- The enforcement state machine subscribes to `session/event` **read-only**. It checks its own named
  reminder in committed prompt updates. Before an optional third reminder it compares the current
  provider and model with the previous request and checks its update mode. It keeps counters and flags
  in memory (bounded to 200 sessions, LRU), not prompt history or route identifiers. It never writes to the session.
- Debug logging writes a local file (default `~/.dsh/dsh-interim-narration.log`) containing the
  plugin's own prompt text and counters — not the user's messages, not credentials.
- The settings page writes only through the host `configForms` / `settings` services, into the
  current profile's `cordis.patch.yml`. It touches the Chat display namespace (`ui-chat`) only when
  the user clicks a display control.
- The Interjections tab checks the compiled chat module in `app.asar` (`foldPatchAsar` overrides
  its location). Only an explicit action on a compatible legacy build can replace it. Files with
  integrity metadata on the target module, ambiguous matches or mismatched backups are refused.
  Reverting also requires an exact backup. Neither opening the page nor checking status writes files.
- Network: the version-check button sends the interface version to the DSH host. Since 1.4.4,
  a host that receives a mismatched interface version answers locally. Since 1.10.5 the updated
  button also asks the host to check its own package manifest (up to 64 KiB) for in-place updates.
  A verified file mismatch returns only version information, not paths or file contents, and skips npm.
  The check does not scan other installations. If no mismatch is detected, the host requests the
  fixed `dsh-interim-narration/latest` endpoint on `registry.npmjs.org` without forwarding the
  interface version, messages or settings. The host returns predefined errors, not raw exceptions.
  This check never installs software.
- The host supplies `@deepseek-ai/schemastery` at runtime; tests install it locally.
