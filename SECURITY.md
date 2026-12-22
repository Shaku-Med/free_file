# Security Policy

## Supported versions

Memories is deployed from the `main` branch, and that is the only version that
gets security fixes. If you run a fork, pull the latest `main` to stay patched.

## Reporting a vulnerability

Please do not open a public issue, pull request or discussion for a security
problem.

Report it privately on GitHub instead:
[open a private report](https://github.com/Shaku-Med/free_file/security/advisories/new).
Only you and the maintainer can see it.

It helps to include:

- what the problem is and what someone could do with it
- the page, API route, service or file involved
- steps to reproduce it, or a small proof of concept
- the commit you tested, if you ran it yourself

## What happens next

This is a student project with one maintainer, so there is no guaranteed
response time and no paid bounty. Reports are read and taken seriously. If the
problem is confirmed, it gets fixed on `main` first. After that the details can
be published, with credit to you if you want it.

## Testing rules

- Test on your own copy or your own account where you can.
- Do not open, change or delete other people's data. If you come across some,
  stop and say so in the report.
- Do not run denial of service, spam or heavy automated scans against the live
  site.

## Known limits

Signed playback stops people from sharing video links. It does not stop someone
from saving a video they are already allowed to watch. That is a known limit,
explained in [docs/Playback-Security.md](docs/Playback-Security.md).
