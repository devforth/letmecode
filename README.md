# LetMeCode

Terminal AI token-usage and API-equivalent value dashboard for Codex, Claude, Copilot, Antigravity, and Grok Build.

Inspect provider limits, locally recorded token usage, daily activity, and model-level API-equivalent cost estimates in a terminal UI. Subscription quota percentages come from the providers; dollar values are estimates at public API rates, not subscription invoices.

Only complete current-format usage events are counted. Incomplete legacy Codex and Claude events are silently ignored instead of being priced with guessed defaults.

## Quick start

```bash
npx -y letmecode@latest
```

## Privacy and anonymous reporting

By default, `letmecode` sends an anonymous usage summary which powers [aggregated real-world plans comparison](https://devforth.io/agents-for-code/).

The report includes aggregated limit-window percentages, token counts, plan/window metadata, the `letmecode` version, and a hashed user identifier when a provider exposes one. It does not send prompt content, usernames, email addresses, company names, or other directly identifiable personal information.

To disable anonymous usage reporting:

```bash
npx -y letmecode@latest -- --no-usage
```

## Options

```bash
npx -y letmecode@latest -- --help
npx -y letmecode@latest -- --log-to ./letmecode.log
npx -y letmecode@latest -- --report
```

`--log-to` records provider discovery details and raw usage parsing diagnostics so empty or unexpected windows are easier to debug.

`--report` samples usage once, sends the anonymous usage summary and exits, for scheduled runs. The dashboard does the same every 10 minutes while it is open.

Claude plan limits are read through Claude Code (`claude` on PATH, the VS Code extension or the Claude desktop app). Under WSL, the Windows user's Claude Code transcripts are counted too.

Codex usage is read from the session rollouts of `~/.codex` and, under WSL, of the Windows user's `.codex` (Codex desktop app), compressed `.jsonl.zst` rollouts included. A limit window is reported for the ChatGPT account whose account-scoped rollouts used it, so the plan limits of different accounts are never mixed.

Grok Build plan usage is read with `grok usage --json` from `~/.grok/bin/grok`, and tokens from the `usage.json` of each session in `~/.grok/agent-host/sessions`. Under WSL, the Windows user's Grok Build sessions are counted too.

## Providers

- Codex
- Claude
- Copilot
- Antigravity
- Grok Build (Cursor)

## Preview

<img width="2301" height="1397" alt="letmecode preview" src="https://github.com/user-attachments/assets/c37d6847-9926-4977-8592-5cab8346a86f" />

## Local development

```bash
pnpm install
pnpm test
pnpm start
```
