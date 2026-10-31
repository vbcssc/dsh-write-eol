# dsh-write-eol

A `write` tool that keeps the target file's line endings.

The stock `dsh` `write` stores exactly the bytes the model sends. Overwriting a
CRLF file with LF content therefore rewrites every line, which shows up as a
whole-file diff and buries the real change. The `edit` tool restores the
dominant existing line ending; `write` does not.

This plugin makes `write` behave like `edit` in that one respect: if the target
already exists and uses CRLF, the written content is converted to CRLF. An LF
file stays LF, and a new file keeps the bytes it was given.

## What it changes, and what it does not

Only the content bytes. The plugin registers a `write` in each agent scope that
shadows the stock definition and delegates to it, so everything else is the
stock behavior:

- the `ctx.fs` sandbox fence and `sandbox_permissions` escalation,
- the `fs/write-intent` guard,
- `fs/observed` recording, hence `FS_NOT_OBSERVED` / `FS_STALE_VERSION`,
- guarded-mutation error diagnostics,
- argument validation, output schema, and the diff card.

The result gains two fields: `eol` (`'LF'` or `'CRLF'`, the line ending that
reached the disk) and `eolPreserved` (`true` when the sent content was converted
to match the existing file). The rendered text reports the same fact, because
the delegated `after` value is LF-normalized and cannot show what was stored.

## Deliberate non-behavior

An agent that cannot see `write` gets no override. That covers a preset with
`write: false` and a subagent whose tool filter denies `write`. The plugin
checks the registry before registering, so it never re-adds a tool a
composition withheld on purpose.

The probe is advisory. If reading the existing file fails — denied, raced, or
aborted — the write proceeds with the bytes it was given rather than failing,
and a warning is logged. The point of the plugin is to improve on stock
behavior, not to introduce a new way for writes to fail.

## Install

The plugin is a bundle: list it in a profile's `dsh.profile.bundles` and add a
`link:` dependency pointing at this directory. Its `cordis.patch.yml` inserts
the plugin row.

```json
{
  "dependencies": {
    "dsh-write-eol": "link:D:/docker_and_big_models/开源仓库-分析区/dsh-write-eol"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "dsh-write-eol"]
    }
  }
}
```

The plugin has no dependencies outside Node built-ins and reads no
configuration.

## Verification

Behavior was checked against the real filesystem stack (`dsh-fs-local` +
`dsh-fs-observation-policy` + `dsh-tool-fs`) with the preset scope mounted as an
ancestor of the agent scope, matching how `agent-preset-registry` binds them:

- a CRLF file overwritten with LF content stores CRLF,
- an LF file stays LF, and a new file is created with LF,
- a file that was not read first still fails with `FS_NOT_OBSERVED`,
- a blank `file_path` still raises the stock argument error,
- `edit` is unaffected,
- disposal removes the override, and re-installing it succeeds.
