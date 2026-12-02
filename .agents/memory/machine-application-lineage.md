---
name: Explicit machine and application associations
description: KuduNS namespace relationships between machines, applications, data sources, and retained source records.
---

Keep the KuduNS lineage explicit: Machine → Application → Data Source → original records and normalized events. A source remains unassigned until an operator selects an application. Never infer a machine/application match from payloads, names, or event values. Moving an application changes its explicit relationship; it does not copy, re-key, or rewrite the source records and event history.

**Why:** the user requires reviewable attribution and preservation of source identity and history; uncertain association must not silently create or move assets.

**How to apply:** use additive schema changes for relationship fields, filter views through the explicit links, and preserve raw record payload/provenance when associations change.
