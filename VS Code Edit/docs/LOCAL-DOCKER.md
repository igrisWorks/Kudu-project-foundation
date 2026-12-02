# Optional Docker Local Edition

Docker is optional. For a clean IPC without Docker or PostgreSQL, use
[LOCAL-SQLITE.md](LOCAL-SQLITE.md). Docker Local also uses embedded SQLite, not a
PostgreSQL container or external database.

From the authoritative `VS Code Edit/` directory:

```sh
pnpm docker:local
```

Open `http://127.0.0.1:3000`. The helper checks for a port collision before running
Compose and does not stop another service. Set `KUDU_LOCAL_WEB_PORT` to a different
host port if needed. Compose publishes only `127.0.0.1`; never replace that binding
with a LAN/public bind for this no-login edition.

On Windows with Docker Desktop running Linux containers, run the isolated startup,
health, data-persistence, backup-export, and restore check with:

```sh
pnpm test:docker-local-compose
```

This check selects an unused loopback port and a unique Compose project name. It
creates test-only SQLite data, recreates only its own app container, and removes
only its generated image, network, and named volume when finished. It does not
use the persistent `kuduns-local` project or any existing database volume.

The app's loopback backend listens on internal port 3001. The existing constrained
container-local proxy serves the loopback-published port 3000. Health checks now
check the database-backed readiness endpoint directly on port 3001.
There is no PostgreSQL dependency, database listener, role initialization, saved
database password or DPAPI operation in this Linux container.

`KUDU_DATA_DIR=/var/lib/kudu` stores `kuduns.db` and `backups/` in the persistent
`kudu-local-settings` volume. The old volume name is intentionally preserved;
legacy `settings.json` is not deleted. Ordinary container restart/recreation keeps
the SQLite database. Do not remove data volumes as a troubleshooting step.

The previous optional `local-postgres` profile has been removed. Existing
PostgreSQL containers and volumes are **not** stopped, deleted or automatically
imported. Use the explicit read-only migration utility in [LOCAL-SQLITE.md](LOCAL-SQLITE.md)
and choose the destination deliberately before moving data into the Local volume.

Settings creates consistent SQLite backup files. Export a completed backup from
the Settings page by selecting it and choosing **Download selected backup**. This
downloads a consistent SQLite backup to the host, outside the Docker volume. Protect
that file as application data. Keep older backups until an explicit retention policy
is agreed.

To restore a downloaded backup, place it back in the running Local container's
backup directory with Docker Compose, then select it in Settings and use **Restore
selected backup**. In PowerShell, set `$backup` to the downloaded file and run:

```powershell
$backup = (Resolve-Path (Read-Host "Path to downloaded KuduNS backup")).Path
$name = Split-Path $backup -Leaf
if ($name -notmatch '^kuduns-[A-Za-z0-9TZ-]+-[0-9a-f-]+\.db$') { throw "Not a KuduNS backup filename." }
docker compose -p kuduns-local -f docker-compose.local.yml cp $backup "app:/var/lib/kudu/backups/$name"
```

Restore validates SQLite integrity and application migration history, and creates
a safety backup before replacing current data. Use a backup produced by a compatible
KuduNS schema version. Do not copy only a live WAL-mode database file.

## Corporate CA handling

The existing optional BuildKit-only `corporate-ca` secret is preserved. Set
`KUDU_DOCKER_CA_CERT` to trusted PEM **contents**, not a filename, only for the
build command. Compose provides it as a BuildKit secret and the validation helper
checks it. Example:

```sh
KUDU_DOCKER_CA_CERT="$(cat /trusted/path/corporate-ca.pem)" pnpm docker:local
```

PowerShell can set `$env:KUDU_DOCKER_CA_CERT = Get-Content -Raw <trusted-path>`
before running the helper. No custom certificate is needed on a normal network.
TLS verification remains enabled; do not use `strict-ssl=false` or disable TLS
verification. Custom build trust is not copied into the runtime image.

## Server/Enterprise is separate

`docker-compose.yml`, PostgreSQL health dependencies, the migration service and
production authentication remain the Server/Enterprise deployment path.
See [DEPLOYMENT.md](DEPLOYMENT.md). Do not confuse the old Local PostgreSQL Docker
image with a newly built SQLite Local image: rebuild before expecting parity.

## GitHub Actions

`.github/workflows/ci.yml` runs locked dependency installation, typecheck, tests,
production build, Local Compose validation, image build, and the isolated SQLite
Local Compose smoke test. CI uses a disposable project name and volume; it does not
publish images or deploy the application.
