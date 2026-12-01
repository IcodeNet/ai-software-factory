# Back up and restore the SQLite lesson store

The store is one file at `SQLITE_DB_PATH`. Default `./data/factory-memory.db`; `/data/factory-memory.db` in containers.

## Back up while running

Use SQLite's online backup. It is safe while the gateway writes. `better-sqlite3` is already installed, so no `sqlite3` CLI is needed:

```sh
node -e "const D=require('better-sqlite3');new D(process.argv[1],{readonly:true}).backup(process.argv[2]).then(()=>console.log('ok'))" \
  ./data/factory-memory.db ./backup-$(date +%F).db
```

Check: it prints `ok`. Then:

```sh
node -e "const D=require('better-sqlite3');console.log(new D(process.argv[1],{readonly:true}).prepare('select count(*) n from episodes').get())" ./backup-$(date +%F).db
```

This prints the row count.

- **Docker compose:** run the same command with `docker compose exec gateway node -e …`, using `/data/...` paths.
- **Azure:** the file sits on the Azure Files share `factory-data`. Share snapshots work as backups (`az storage share snapshot`): **unverified**.

## Restore

1. Stop the gateway: `docker compose stop gateway`, or scale the Container App to 0.
2. Replace the file. Delete any `-wal` and `-shm` files next to it.
3. Start the gateway. Check that `/readyz` is `200`.
4. If search looks wrong, rebuild the FTS index:
   ```sh
   node -e "const D=require('better-sqlite3');new D(process.argv[1]).exec(\"INSERT INTO episodes_fts(episodes_fts) VALUES('rebuild')\")" ./data/factory-memory.db
   ```
