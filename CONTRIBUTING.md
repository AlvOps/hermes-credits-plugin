# Contributing

Thanks for looking at the Hermes credits plugin. This is a small project, so the process is
light.

## Reporting a bug

Open an issue with:

- What the chip or pane showed and what you expected
- Your Hermes desktop version and operating system
- Whether the balance, the quota bars, or the per-conversation log was wrong

Never paste API keys, tokens, or session ids into an issue. The plugin is
designed so no credential is ever read or copied; a report that needs one is
a report to rethink.

## Sending a change

1. Fork the repo and create a branch.
2. Make your change. Keep it focused: one fix or feature per pull request.
3. Run the tests before opening the PR:

   ```bash
   node --test tests/session-id-shape.test.mjs
   python3 -m pytest tests/test_plugin_api.py
   ```

4. If your change touches how spend is attributed to a conversation, say in
   the PR how you verified the numbers against OpenRouter's own figures.

## Style

- No credential is ever read, copied, or shelled out for. Changes that would
  need one do not belong here.
- Money figures must say whether they are exact or estimated.
- Comments explain *why*, especially around session-id shapes, which are
  easy to break by accident.
