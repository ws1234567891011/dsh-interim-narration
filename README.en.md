# dsh-interim-narration

[![CI](https://github.com/ws1234567891011/dsh-interim-narration/actions/workflows/ci.yml/badge.svg)](https://github.com/ws1234567891011/dsh-interim-narration/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)
[![npm](https://img.shields.io/npm/v/dsh-interim-narration.svg)](https://www.npmjs.com/package/dsh-interim-narration)

**English** | [简体中文](README.md)

When a task needs tools, ask your DeepSeek Harness assistant to explain the goal and first step up front. If work remains and something has changed, it reports the result and next step. **Direct answers need no preamble. Finished tasks need no progress recap.**

It looks roughly like this (together with the chat's "work steps" setting):

```
I'll split these files by type first: PDFs get converted, Word files convert directly, images last.
  [read 12 files] [ran a command]
Three of them are scans — the text will need manual checking, so I'm setting those aside. The other nine convert cleanly.
  [edited a file]
```

These are notes written for you. **Look for ordinary assistant text before a tool call with the Think row collapsed.** Tool names, counters and the final answer do not count.

Prefer text only? In **Settings → Interim narration → Basics**, leave narration enabled, turn off **Show tool progress** and save. This does not change chat folding or add model requests.

**What if the assistant just calls tools without saying anything?** Since 1.4.0 a temporary strip above the input can show, for example:

> Tool activity · Previous: File reads · 2 returned → Returned 2/3 · Errors: 1 · Pending: Commands (1)

Two of the three calls in this batch returned, one with an error. The command is still pending. The fraction refers to the current batch, not the whole task. Cancellations count toward returns but are listed separately from errors. A command returning does not mean the tests passed.

When a batch mixes tool categories, the first result reveals which categories are still pending and how many calls each has left. The strip names up to two. “Other calls (4)” means four additional calls, not four categories. Unrecognised tools appear as “Other tools”. Single-category batches and older plugins without a breakdown still show the pending total.

Consecutive quiet batches show the previous batch's categories and counts alongside the current activity. Only the most recent fully returned batch is included, without paths or tool content. When all calls return without cancellations, the strip says “Waiting for the assistant”. A model retry keeps returned progress visible.

The strip stays visible while the assistant says “One moment, please”, even if the phrase is bold or split across two lines. A concrete update like “I’m working on item 2” or a literal status such as `OK` in backticks takes its place. A plain “OK” counts as an acknowledgement, but if that's the whole answer, the strip still clears when the reply finishes. The plugin never edits the assistant's words or inserts a chat message.

The strip is centered above the input. Consecutive batches without a concrete update share one half-second delay. “One moment, please” alone still counts as silence, even with the 30-second option off. On wide screens, the elapsed label appears after 10 seconds. It measures the current batch only, including the wait for the assistant to respond.

**The assistant said what it would do, then went quiet?** Under **Settings → Interim narration → Basics**, enable “Also show progress after 30 seconds for batches with a note” and save. This option is off by default and requires “Show tool progress”.

For example, the assistant says it will check two spreadsheets and starts two calls. If one is still outstanding after 30 seconds, the strip shows “Returned 1/2 · 1 pending”. When both return it says “Waiting for the assistant”. A partial result does not restart the clock, and an error does not shorten the wait. If a call was cancelled, the strip clears when the other calls return. Each new batch with a note gets its own 30 seconds. Nothing is added to chat.

Local Desktop normally counts from the start of the batch. In a browser (even through a localhost tunnel), or if a clock jump is detected, the page counts from when it first saw the batch. “Batch: at least 10s elapsed” is a lower bound, not a guess about the time before you connected. Switching sessions on the same page preserves timing for up to 64 recent sessions. Reloading the page or evicting an old entry starts a new observation.

## Screenshots

![Plugin settings page](docs/images/settings-page.png)

The page has five tabs: Basics, Prompt, Display, Interjections and Advanced. Prompt simulates 0–14 silent steps with no opening and one call per step. By default, reminders follow batches 1 and 4. With the opening off and a short-task limit of 10, they follow batches 11 and 14. This does not save settings. Auto previews in Chinese; install-time overrides appear only if the host exposes them.

What the narration looks like in the chat (illustrative, colours follow your theme):

![Narration example](docs/images/narration-example.png)

The row in the plugin list:

![Plugin row](docs/images/plugin-row.png)

## Install

```bash
# npm
dsh plugin --profile desktop add dsh-interim-narration
```

Or install a local checkout (`link:` follows your source edits, `file:` copies it):

```bash
dsh plugin --profile desktop add link:C:/path/to/dsh-interim-narration
```

Refresh the page afterwards (Ctrl+R). There are three entries for the same page: **Settings → Narration** (recommended), the “Interim narration” row in the sidebar, or the Configure button on the plugin's row in the sidebar Plugins page; if it doesn't show up, restart DSH once.

## Tuning

Open **Settings → Interim narration** or **Plugins → `dsh-interim-narration` → Configure**. Save to update tool progress and the next reply’s instructions. The Display tab changes DSH chat preferences immediately, without a separate Save step.

The fields you'll actually touch:

| Field | Default | What it does |
| --- | --- | --- |
| `enabled` | on | Turn off both the narration instructions and the live strip |
| `liveProgress` | on | Basics → Show tool progress. When off, the strip stops checking streamed replies. Written notes and the preference below are unaffected |
| `longWaitProgress` | off | Also show progress if a batch with a note has no new reply after 30 seconds. Requires `liveProgress` |
| `style` | standard | Progress note limit: concise 2 / standard 3 / verbose 5 sentences |
| `contract` | full | Compact keeps the same cadence with fewer explanations and examples |
| `maxSentences` | 0 | 0 follows the preset; 1–10 is a cap, not a target. A cap of one includes the opening |
| `minToolCalls` | 2 | Allow tasks with at most this many calls to skip intermediate notes; 0 removes the exception for tool tasks |
| `language` | auto | Use the first identifiable user language each turn for built-in instructions, or pin Chinese or English. This does not set the reply language |
| `announcePlan` | on | State the goal and first step before using tools, even for short tasks |
| `reminder` | on | Keep a short reminder at the end of the prompt. Turning it off also disables escalation |
| `enforce` | on | Remind after a missed opening or silence beyond the short-task limit. At most twice for continuous silence; supported routes can remind once more if notes resume and stop again |
| `escalateAfter` | 1 | How many silent steps before it gets sharper; 1 is the most eager |
| `subagents` | inherit | Whether helper (subagent) sessions narrate too; "skip" keeps it on the main agent |

The default limit is two calls. If reading two spreadsheets settles the question, the assistant can answer straight away. If it needs a third lookup, the prompt asks it to share any new finding **before** calling the tool: “The totals differ by 30 yuan. I’ll check the extra payment.” One note covers a whole batch, even when several calls run in parallel.

The limit counts calls made this turn plus the calls planned for the next batch. The opening has its own switch. With it off, a short task can skip progress notes entirely. Whether you receive the prose still depends on the model and the service you use.

The plugin counts top-level calls recorded by DSH. Three calls in one step count as three calls but one batch. A single wrapper counts once, regardless of its internals. An opening must precede the first call. “Working on it. Please wait.” doesn't count, but “Invoice 3 is missing” does. Even a late note after a call breaks the countdown to the second reminder without counting as an opening. The plugin can recognise some common fillers, not judge the quality of a note.

**When is there a third reminder?** Suppose the first four batches are quiet, the assistant reports “Checked eight rows” in batch 5, then uses tools without a note for three more batches. If DSH already committed the second reminder, all three batches exceed the short-task limit and the route supports system instructions in history, request 9 asks for an update. There is no fourth reminder. Continuous silence, as simulated in the preview, still gets at most two.

Type `/narration` in the composer to pause or enable narration, change the level of detail, pin a prompt language or apply a display preset. If another window has already paused narration, selecting “Pause” won't turn it back on.

`order`, `text`, `extra` and `logFile` are install-time options — edit `cordis.patch.yml` in your profile for those.

If you edit the configuration by hand, `style` accepts `concise`, `standard` or `verbose`. Use `verbose` for the longest notes; `detailed` is a chat display mode. Set `contract` to `full` or `compact`, `subagents` to `inherit` or `skip`, and use `auto` rather than a blank `language`. As of 1.4.5, invalid values are rejected on load or save. Correct the field named in the error.

The Display tab and `/narration` offer the same two presets. When DSH supports **Replies kept after collapse**:

- **Recommended: fold after the answer** sets standard + after-the-answer + final-answer-only, so the process folds itself when the reply ends and only the final answer stays in the transcript;
- **Keep the process visible** sets detailed + keep-open-until-next-message + all replies, for when you want to watch it work.

**Missing the reply selector?** Some older builds, including DSH 0.2.1-rc.2, support only work-step display and collapse timing. Both presets still work, but cannot request *Final answer only*. The plugin reads the options DSH offers without making a test write.

**Display → Restore inherited chat settings** clears just these display overrides, without applying a preset. Without an inherited preference, Desktop uses Standard and the browser uses Detailed. If the available options change on reconnect, reopen `/narration` before choosing again. If a change is unconfirmed, check the current values on Display before retrying.

## Why can't I see it sometimes?

1. **The chat folded it.** Compact and Standard collapse finished turns into "done, took 3m · 9 tool calls". Click that row, or use the button above.
2. **Only Think and tool calls appear.** Check the opening, reminder and escalation switches under Prompt. A stable prompt preset turns off escalation; you can turn it back on separately. The preview shows your draft, not a guarantee of what the model will send. Expanding work steps cannot recover text that never arrived. The plugin does not read or republish reasoning content.
3. **There is no strip.** Direct answers and skipped subagents do not show one. Check “Enable interim narration” and “Show tool progress” under Basics and save. Silent batches appear after about half a second, immediately on error. Batches with a note require the separate 30-second option. The short-task setting only affects written notes.
4. **A progress switch is missing.** Under Basics, a disabled switch may need its parent turned on first. If the running plugin doesn't offer an option, a note appears in its place. You can still set ordinary tool progress if only the 30-second option is missing. After an update, review any unsaved edits before refreshing. Restart DSH if the switch is still missing.

### How can I check whether GPT sends progress notes?

Start a fresh chat and ask for separate read-only checks. For example: “Read the package manifest, then the lockfile and finally the changelog. Before each check, tell me in one sentence what you’re checking. Do the versions agree?” Look for assistant prose before the first call and between checks. If the task has finished, expand the completed work steps but leave Think collapsed.

What did you see?

- **The note disappears when the answer finishes.** Expand the completed steps. If the note is still there, it was folded. To keep the text while folding tool rows, choose **Display → Replies kept after collapse → All replies** if available.
- **Text appeared briefly but isn't in the expanded history.** The service may have sent inconsistent events. In a simulated Responses stream on DSH 0.4.0-rc.2, a text delta followed by an empty message at item completion left no text in the saved reply.
- **Similar words appear only inside Think.** That doesn't count as assistant prose. Chat Completions can send `content` and `tool_calls` in one response. Responses can send `output_text` before a call, with or without `phase: commentary`. A screenshot alone can't tell you whether the model omitted prose or a gateway dropped it. The plugin neither republishes reasoning nor switches APIs for you.

## What it actually changes

The plugin registers two prompt sections and reads session events to detect language and silent tool steps. Failed attempts, interrupted replies and duplicate step events do not add silent steps. The plugin never appends messages itself or forces a model to narrate.

Narration needs no extra model call. Opening settings does not query npm. The optional interjection patch modifies local installation files. Saving submits only edited fields. Repeated clicks do not queue duplicate saves or resets. If a change cannot be confirmed after reconnecting, the draft stays on the page. Check the latest settings before retrying. Resetting one field preserves other unsaved edits.

## Which version am I running?

Select **Check versions** (formerly **Check npm**) at the bottom of Settings → Interim narration. The number on this page identifies the plugin interface, not DSH itself. Review unsaved edits before refreshing or restarting.

- **Different plugin versions on the page and host:** refresh the page. Restart DSH if they still differ. Updated clients and hosts can report this mismatch without waiting for npm.
- **Newer plugin files than the running version:** save your work and restart DSH rather than installing again. For older files or a build-only difference, check the installation source first. Local mismatches skip npm.
- **No local mismatch detected:** the device running DSH checks npm. The marketplace catalog can lag behind. If a newer version is available, check whether you installed from npm or a local directory in Plugins. This check never installs an update.
- **Check failed:** wait a few minutes if npm is limiting requests or reports a service error. If npm is unreachable, check the connection on the device running DSH. Late responses from a closed page won't replace a newer result.

The file check requires both halves to be running 1.10.5 or later. It checks the package version in the loaded module's directory, not other copies. It detects in-place updates but may miss a directory switch, a same-version change or an unreadable manifest.

## Cache impact

To keep the instructions stable in a long session, open **Settings → Interim narration → Prompt → Stable prompts for long chats**. Select **Use Chinese · no escalation** or **Use English · no escalation**, then **Save**. Alternatively, type `/narration` and choose the same option in the menu to save it directly.

The preset only pins the built-in prompt language and disables escalation (`enforce: false`). It does not set the reply language or change the opening, static reminder, progress strip or chat display. To return to the defaults, choose **Auto** in **Basics**, turn escalation back on in **Prompt**, and save. Resetting the Prompt tab alone does not reset the language.

The plugin reuses rendered prompts in memory for the current configuration. It does not control server caches.

- With unchanged settings and language, the main contract stays stable. Cache hits depend on the provider.
- With settings unchanged, the reminder can change at most three times per turn. A third update requires `in-history` on the previous request and the same provider and model selected for this one. Missing information limits updates to two. Each new turn starts fresh, even after cancellation.
- `language: auto` locks onto the first user message with a detectable language per turn. When assembly precedes message admission, the first request can use the previous language (Chinese if none).
- A short follow-up like `ok` inherits the previous language. Runtime snapshots, child completion notices and agent messages relayed to the main session cannot select the language.
- In a local DSH 0.4.0-rc.1 test, 13 quiet batches triggered updates only after batches 1 and 4 on all three mock routes. In the recovery example above, only the Messages route configured for native in-history updates added one after batch 8. Chat Completions and Responses stayed at two. Disabling escalation gave zero on all three. Earlier message content stayed intact, though the temporary cache marker moved on Messages. These checks measure outgoing requests, not provider cache hits or costs.

## Why can't I collapse a whole turn after an interjection?

DSH 0.3.0-rc.4 keeps the groups on either side of a mid-turn message separate. You can collapse individual groups, not the whole turn. For ordinary turns, use the fold-after-answer preset under Display. No patch is needed.

The legacy patch in Settings → Interim narration → Interjections is unavailable on this build. Since 1.3.1 a match in bundled source files does not count. Only the compiled chat module is checked. Both actions stay disabled if verification fails; normal narration still works.

On compatible legacy builds, explicitly enabling this option backs up and replaces the local `resources/app.asar`. Restart DSH afterwards. Reverting requires a backup that matches the current installation. **Never restore an older DSH build over a newer one.** If the connection drops, check the status again rather than repeating the action.

## Settings page: sidebar entry and horizontal tabs (1.0.1+)

- Besides Settings → Interim narration, the page now also appears in the sidebar as an "Interim narration" row; opening it shows the full page. Hosts without a sidebar slot skip this automatically.
- The page uses horizontal tabs: Basics / Prompt / Display / Interjections / Advanced, showing one section at a time instead of a long column.
- Switching tabs preserves drafts. Only opening Interjections or requesting a recheck reads the patch status.

Basics, Prompt and Advanced can each be reset separately. **Reset narration settings** at the top resets all three without changing chat display preferences or the interjection patch.

## 1.1.0 additions

- **Configuration read errors**: the plugin keeps the last valid settings or contributes no prompts until the first successful read. DSH still validates configuration before loading the plugin.
- **Patch status**: compatibility is rechecked after installation changes. An old backup is never enough to authorize a restore.
- **Subagent end-to-end test**: `npm run test:e2e:subagent` delegates a real task. It checks that only the parent receives the prompts in skip mode and that each session gets its own reminders in inherit mode.

Upgrading from 1.0.2 needs no configuration changes. Test scripts live in the source checkout, not in the installed package.


## Versioning and releases

Since 1.0.0 this project follows semantic versioning: within 1.x no existing option is removed and the settings page and `/narration` command keep working, while new capabilities arrive with defaults. Every release declares what changed and whether upgrading needs an action, in [CHANGELOG.md](CHANGELOG.md) and the GitHub Release; the release workflow runs `node test/release-check.mjs` before publishing and fails if that declaration is missing. The full policy is in [VERSIONING.md](VERSIONING.md).

## Compatibility

- Supported DSH range (`engines.dsh`): `>=0.2.1-rc.0 <0.3.0 || ^0.3.0-rc.2 || ^0.4.0-rc.1`. Parent and subagent requests and progress projections were tested on 0.4.0-rc.1. If DSH skipped the old plugin after an upgrade, update the plugin to 1.5.0 or later. No version exemption or configuration migration is needed.
- Live progress requires `sessionProjections`, `conversation.input.dock` and the associated session hooks. Older hosts without these features keep written narration. There is no strip in the CLI.
- Needs the host `systemPrompt` service. The settings page needs the settings services (`configForms` + `plugins.row.config`). The `/narration` command needs `commandUi` and is skipped when absent.
- Without the `session/event` stream, silent-step escalation and automatic language follow degrade to static behaviour; everything else still works.

## Development

```bash
npm ci                      # DSH supplies schemastery at runtime
npm test                    # entry, host, client, package and release notes (no publishing)
npm run test:e2e    # one real headless DSH run against a local mock model (~6s)
npm run test:e2e:subagent  # check inheritance, opt-out and independent reminders
npm run test:e2e:prefix    # compare continuous silence and recovery on three APIs
```

Local end-to-end tests skip if no DSH launcher is available. CI tests DSH 0.3.0-rc.4, 0.4.0-rc.1 and 0.4.0-rc.2 separately with `DSH_E2E_REQUIRED=1`, so a missing launcher fails the job. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

Releases are cut by `.github/workflows/release.yml`: pushing a tag publishes to npm and creates the GitHub Release. It still uses the `NPM_TOKEN` repository secret; moving to npm Trusted Publishing requires 2FA to be enabled on the account first, and the workflow carries a TODO for that switch.

## Uninstall

```bash
dsh plugin --profile desktop remove dsh-interim-narration
```

## License

[MIT](LICENSE) © 2026 ws1234567891011
