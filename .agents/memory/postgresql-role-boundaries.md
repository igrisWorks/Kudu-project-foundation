---
name: PostgreSQL role boundaries
description: Keep migration ownership separate from narrowly scoped application runtime privileges.
---

The migration role should own the application schema and its objects. The runtime role should receive only the DML privileges required by current application tables; it should not need database-level `CREATE`, migration-history access, or general schema DDL. Provisioning an existing database must be an explicit, reviewed operation rather than an automatic startup side effect.

**Why:** PostgreSQL migrations that create objects inside a schema need schema ownership, while granting broad database creation or runtime DDL privileges would exceed the application's operational needs.

**How to apply:** keep runtime grants as a reviewed allowlist and update it with migrations when a new application-facing table or sequence is introduced. Test both fresh and existing databases with a disposable PostgreSQL instance, including migration execution under the restricted migration role and ordinary API operations under the runtime role.
