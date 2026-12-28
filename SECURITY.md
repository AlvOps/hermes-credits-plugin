# Security Policy

## Supported versions

Only the latest commit on `main` is supported. There are no maintained release branches.

## Reporting a vulnerability

Please do not open a public issue for security problems. Instead, use
GitHub's private vulnerability reporting for this repository
(**Security → Report a vulnerability**), or contact the maintainer through
GitHub if that is not available to you.

Include what you found, how to reproduce it, and what an attacker could do
with it. You should get a reply within a few days.

## Scope notes

- The plugin reads balance and usage from Hermes' own account and usage
  APIs. It never reads, copies, or stores an OpenRouter credential, and it
  must stay that way: anything that would change that is a security issue.
- Session ids are treated as sensitive identifiers; reports or logs that
  would expose them are in scope.
