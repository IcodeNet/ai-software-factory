# Send a ticket

There are three ways to send the factory work: the form in the UI, `curl`, or any program that can post JSON. All three end at the same gateway door and are checked the same way.

## 1. From the UI

Open the Dashboard and use **Send a ticket**. Pick a kind, give it a title and a description, and press **Send ticket**. The UI signs the ticket for you with the `WEBHOOK_SECRET` from the shell that started it. The secret is never put on the page. The ticket then shows up in the jobs table.

## 2. With curl

A ticket is a small JSON object. The gateway only accepts a request that is signed with the shared secret, so nobody else can send work.

```sh
export URL=http://localhost:3000          # where the gateway listens
export SECRET=...                         # the gateway's WEBHOOK_SECRET

body='{"version":1,"id":"my-1","kind":"ticket","title":"Add a line to the README","body":"Add one line at the end of README.md: Hello. Do not add or change any test or any other file."}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')

curl -s -X POST $URL/sources/generic-json \
  -H 'content-type: application/json' \
  -H "x-factory-signature-256: sha256=$sig" \
  -d "$body"
```

A good answer is `{"status":"queued","accepted":1,"ignored":false}` with HTTP `202`.

Sign the exact bytes you send. If you change one character after signing, the answer is `401`.

### Fields

| Field | Required | Meaning |
| --- | --- | --- |
| `version` | yes | Always `1`. |
| `id` | yes | Your own id for this item. Letters, digits, `.`, `_`, `:` and `-`, up to 120 characters. |
| `kind` | yes | `ticket`, `defect`, `alert`, `change` or `signal`. |
| `title` | yes | Up to 1000 characters. |
| `body` | no | The description. Up to 100 000 characters. |

Only a `ticket` is edited into code by default. The other kinds are logged unless a routing rule picks them up. The full format is in [generic-json](architecture/generic-json-format.md).

### Send several at once

```sh
batch='{"events":[{"version":1,"id":"a-1","kind":"alert","title":"Disk 91% on web-1","severity":"high","service":"web"},{"version":1,"id":"a-2","kind":"signal","title":"Customers say checkout is slow"}]}'
sig=$(printf '%s' "$batch" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -s -X POST $URL/sources/generic-json -H 'content-type: application/json' -H "x-factory-signature-256: sha256=$sig" -d "$batch"
```

The answer is `{"status":"queued","accepted":2,"ignored":false}`. One bad item rejects the whole batch.

### A Jira-style ticket

The older route takes the shape a Jira webhook sends. It signs with `X-Hub-Signature`.

```sh
body='{"issue":{"key":"DEMO-1","fields":{"summary":"Fix a typo in the README","description":"The word receive is spelled wrong."}}}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $2}')
curl -s -X POST $URL/webhooks/jira-or-ado -H 'Content-Type: application/json' -H "X-Hub-Signature: sha256=$sig" -d "$body"
```

The answer is `{"status":"queued","ticketId":"DEMO-1"}`.

## 3. What the answers mean

| Answer | Meaning |
| --- | --- |
| `202` `queued` | The gateway accepted it and put it in the queue. |
| `401` `invalid or missing signature` | The secret differs, or the body changed after signing. |
| `400` `payload not accepted` | A field is wrong. The `issues` list names it, for example an unknown `kind`. |
| `404` | The route is wrong. Use `/sources/generic-json`. |
| `413` | The body is too large. |
| `202` with `"accepted":0` | An item with the same title and kind was already seen, so nothing new was queued. The answer does not say so. |
| `409` | Only when `DELIVERY_ID_TTL_MINUTES` is on: the same delivery id came with a different body. |

If you set `WEBHOOK_SECRET` in a `.env` file but your shell already has an older value, the shell wins. That makes the gateway and your `curl` disagree, and every request gets `401`.

## 4. Follow a ticket

Reading needs the read token (`EVENTS_READ_TOKEN`), which is a different secret from the signing one.

```sh
curl -s -H "Authorization: Bearer $READ" $URL/jobs
```

Each job shows its `state` (`queued`, `running`, `done`, `failed` or `quarantined`) and, when it finishes, a `result` line: the pull request, the pushed branch, or why it was held. The Dashboard shows the same.

A ticket the factory holds is **quarantined**. Nothing is merged. The branch is kept so a person can read it and then resume the ticket.

## Notes

- Two tickets with the same title are treated as the same problem, and the second one is dropped. Give each ticket a clear, different title.
- The checks run on the repository before the agent starts. If they already fail, the ticket is held and the reason names the failing check.
- Tickets are tried one at a time.
