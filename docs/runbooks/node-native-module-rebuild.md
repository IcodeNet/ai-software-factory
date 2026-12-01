# Rebuild the better-sqlite3 native module

## Symptoms

- `Error: Could not locate the bindings file`, or `was compiled against a different Node.js version`.
- The process exits with code 139 (segfault) when the store opens, or on `CREATE VIRTUAL TABLE … USING fts5`.

On the dev machine, both came from running a Node version other than 22. Node 26 failed to load the binding. Node 20 segfaulted.

## Fix

1. Use Node 22.
   ```sh
   nvm use                 # reads .nvmrc
   node -v                 # v22.x
   node -p process.versions.modules   # 127 for Node 22
   ```
   No nvm? Put a Node 22 `bin` folder first on `PATH`.
2. Rebuild under that same Node.
   ```sh
   npm rebuild better-sqlite3
   ```
   `better-sqlite3` 13 ships prebuilt binaries for linux, darwin and win32 (x64 and arm64). When none fits, it compiles from source, which needs `python3`, `make` and `g++`.
3. Prove FTS5 works.
   ```sh
   node -e "const D=require('better-sqlite3');const d=new D(':memory:');d.exec(\"create virtual table t using fts5(x);insert into t values('hello world')\");console.log(d.prepare(\"select * from t where t match 'hello'\").all())"
   ```
   Check: it prints `[ { x: 'hello world' } ]`.
4. Run the tests under the same Node: `npm test`.

## In Docker

The builder stage installs the toolchain. It runs the same FTS5 check after `npm prune`, so a broken binary fails the build instead of the running container.
