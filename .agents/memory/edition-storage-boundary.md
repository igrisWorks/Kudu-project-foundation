---
name: Edition storage boundary
description: Product scope separating single-PC SQLite Local from authenticated PostgreSQL Server/Enterprise.
---

KuduNS Local must run on one industrial PC without installing PostgreSQL or Docker,
creating database roles, entering database passwords, or managing a database
server. Server/Enterprise must retain PostgreSQL and the secure authenticated
deployment path.

The user’s current near-term priority is Docker-based Local with embedded SQLite.
Server/Enterprise and PostgreSQL are not priorities for upcoming development
phases; preserve their existing behavior, but do not expand those areas unless
the user asks.

**Why:** The user explicitly requested embedded SQLite for Local, not a global
database replacement or a weakening of Server/Enterprise security.

**How to apply:** Keep storage and migration changes edition-aware. Preserve
industrial workflows in both editions. Never silently import, overwrite, drop or
delete legacy PostgreSQL data/volumes; migration into Local must be explicit and
source-read-only. Prioritize Docker Local reliability and CI for near-term work;
keep Local no-login services loopback-only and leave Server/Enterprise behavior
unchanged unless its scope is explicitly requested.
