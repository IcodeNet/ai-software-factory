#!/bin/sh
# Checks which lines secret-scan.sh blocks. Run from the repo root: sh .agents/hooks/secret-scan.test.sh. Exit 0 = all pass.
set -u

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || ROOT=$(pwd)
SCAN="$ROOT/.agents/hooks/secret-scan.sh"
REAL_FILE="$ROOT/src/gateway/aeep-pr-composition.ts"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT INT TERM
failures=0

# Runs the scan on one staged file holding $2 and checks the exit code is $1 (0 = passes, 1 = blocked).
# $4 is the sample file's name (default sample.ts, a source-code file).
check() {
  expected=$1 text=$2 name=$3 sample=${4:-sample.ts}
  repo="$WORK/case"
  rm -rf "$repo" && mkdir -p "$repo" && git -C "$repo" init -q
  printf '%s\n' "$text" > "$repo/$sample"
  git -C "$repo" add "$sample"
  (cd "$repo" && sh "$SCAN" >/dev/null 2>&1)
  actual=$?
  if [ "$actual" -eq "$expected" ]; then
    echo "ok: $name"
  else
    echo "FAIL: $name (expected exit $expected, got $actual)"
    failures=$((failures + 1))
  fi
}

# Invented values, built from pieces so this file does not hold a key shape itself.
gh_prefix='ghp'
gh_value="${gh_prefix}_$(printf 'A1b2C3d4E%.0s' 1 2 3 4)"
random_value="a8f3$(printf 'Kd92Lm47Qx%.0s' 1 2 3)"
bare_random="b7Qe$(printf 'x91Tz04Lp%.0s' 1 2 3)"

# Dotted property paths and names are code, not values.
check 0 '  const settings = { token: host.credentials.observer as string };' 'a dotted property path passes'
check 0 '  const secret = settings.SOURCE_SECRETS[id] ?? settings.WEBHOOK_SECRET;' 'a name with an index passes'
check 0 '  const db = { password: process.env.X };' 'password: process.env.X passes'
check 0 '  const db = { password: process.env.DATABASE_PASSWORD };' 'a long process.env path passes'
check 0 '  const signer = { apiKey = this.$secretStore.current };' 'a path holding $ passes'

# Every real line in the composition file that reads a credential passes.
real_lines=$(grep -F 'token: host.credentials.' "$REAL_FILE")
real_count=$(printf '%s\n' "$real_lines" | grep -c .)
if [ "$real_count" -eq 4 ]; then
  echo "ok: the composition file has 4 credential lines"
else
  echo "FAIL: expected 4 credential lines in $REAL_FILE, found $real_count"
  failures=$((failures + 1))
fi
check 0 "$real_lines" 'the 4 real credential lines pass'

# Quoted values and random-looking values are still blocked.
check 1 "  const settings = { token: \"$gh_value\" };" 'a quoted token value is blocked'
check 1 "  const client = { apiKey = '$random_value' };" 'a quoted random apiKey is blocked'
check 1 "  const client = { token: '$(printf 'abcdefghij%.0s' 1 2 3)' };" 'a quoted value with no digits is blocked'
check 1 "  run('deploy --token=$bare_random');" 'an unquoted random value is blocked'
check 1 "  const settings = { token: host.credentials.observer, secret: '$random_value' };" 'a quoted value next to a path is blocked'

# Outside source-code files an unquoted value is the literal secret, so the code-path exemption does not apply.
letters_only=$(printf 'Qwertyuiop%.0s' 1 2 3)
one_digit="Kd$(printf 'LmQxWrTz%.0s' 1 2 3)7Pq"
check 1 "API_TOKEN=$letters_only" 'an unquoted letters-only value in a shell file is blocked' 'deploy.sh'
check 1 "api_token: $one_digit" 'an unquoted one-digit random value in a YAML file is blocked' 'settings.yaml'
check 1 "secret: alpha_Beta.gamma_Delta.epsilon_Zeta" 'an unquoted dotted value in a YAML file is blocked' 'compose.yaml'
check 1 "DB_PASSWORD=correcthorsebatterystaple" 'an unquoted passphrase in a properties file is blocked' 'db.properties'
check 0 '  const db = { password: process.env.DATABASE_PASSWORD };' 'the same code path passes in a .js file' 'sample.js'

# npm's .npmrc lines: a letter comes before `token` in `_authToken`, so the key names list it on its own.
npm_value="npm_$(printf 'Zx81Qw40Rt%.0s' 1 2 3)"
check 1 "//registry.npmjs.org/:_authToken=$npm_value" 'an npm _authToken line is blocked' '.npmrc'
check 1 "//registry.npmjs.org/:_auth=$random_value" 'an npm _auth line is blocked' '.npmrc'
check 0 'registry=https://registry.npmjs.org/' 'an ordinary registry line with no token passes' '.npmrc'
check 0 '//registry.npmjs.org/:_authToken=${NPM_TOKEN}' 'an _authToken line that reads an environment variable passes' '.npmrc'
# Held in a variable so this shell file does not hold the assignment itself.
npm_path='settings.registry.authToken'
check 0 "  const npm = { authToken: $npm_path };" 'an authToken code path passes in a .ts file'

# Yarn 2 and later keep the npm token in .yarnrc.yml as npmAuthToken: a letter comes before `Auth`, so it is listed on its own.
yarn_value="npm_$(printf 'Hy63Vb18Nc%.0s' 1 2 3)"
check 1 "npmAuthToken: $yarn_value" 'a Yarn npmAuthToken line is blocked' '.yarnrc.yml'
check 0 'npmAuthToken: "${NPM_TOKEN}"' 'a Yarn npmAuthToken line that reads an environment variable passes' '.yarnrc.yml'
yarn_path='config.npm.token'
check 0 "  const yarn = { npmAuthToken: $yarn_path };" 'an npmAuthToken code path passes in a .ts file'

# Yarn's npmAuthIdent is a base64 user:password (its form of npm's _auth): a letter comes before `Auth`, so it is listed on its own.
ident_value="YWxpY2U6$(printf 'Tm90UmVhbDk%.0s' 1 2 3)="
check 1 "npmAuthIdent: \"$ident_value\"" 'a quoted Yarn npmAuthIdent line is blocked' '.yarnrc.yml'
check 1 "npmAuthIdent: $ident_value" 'an unquoted Yarn npmAuthIdent line is blocked' '.yarnrc.yml'
check 0 'npmAuthIdent: "${NPM_AUTH_IDENT}"' 'a Yarn npmAuthIdent line that reads an environment variable passes' '.yarnrc.yml'
check 0 'npmAuthIdent: ${NPM_AUTH_IDENT}' 'an unquoted npmAuthIdent environment variable reference passes' '.yarnrc.yml'
ident_path='config.npm.ident'
check 0 "  const yarn = { npmAuthIdent: $ident_path };" 'an npmAuthIdent code path passes in a .ts file'

if [ "$failures" -ne 0 ]; then
  echo "secret-scan.test: $failures failed."
  exit 1
fi
echo "secret-scan.test: all passed."
exit 0
