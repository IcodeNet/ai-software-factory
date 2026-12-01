# Run local models (free)

The default model adapters talk to Ollama (a free, open-source model server) through its OpenAI-compatible API. Model tags are config values: `MODEL_LOW_MODEL` and `MODEL_HIGH_MODEL`.

| Tier | Default tag | Download size | Source |
| --- | --- | --- | --- |
| low | `qwen2.5-coder:1.5b-instruct` | about 1 GB (**unverified**: the size listed is for `1.5b`) | https://ollama.com/library/qwen2.5-coder:1.5b-instruct |
| high | `qwen2.5-coder:7b-instruct` | about 4.7 GB (**unverified**: the size listed is for `7b`) | https://ollama.com/library/qwen2.5-coder:7b-instruct |

Both tag pages exist on the public library. A pull and a completion against them were not run while writing this page: **unverified**.

## With docker compose

1. Start Ollama with the gateway.
   ```sh
   docker compose --profile local-models up -d
   ```
2. Pull the models once. They stay on the `ollama-models` volume.
   ```sh
   docker compose exec ollama ollama pull qwen2.5-coder:1.5b-instruct
   docker compose exec ollama ollama pull qwen2.5-coder:7b-instruct
   ```
3. Check: `docker compose exec ollama ollama list` shows both tags. The gateway already points at `http://ollama:11434/v1`.

## Bare metal

1. Install Ollama from https://ollama.com/download and start it (`ollama serve`).
2. Pull the models once.
   ```sh
   ollama pull qwen2.5-coder:1.5b-instruct
   ollama pull qwen2.5-coder:7b-instruct
   ```
3. Leave `MODEL_LOW_URL` and `MODEL_HIGH_URL` blank. Blank means `http://localhost:11434/v1`.
4. Check: `curl -s localhost:11434/v1/models` lists both tags.

## Change a model

Set `MODEL_LOW_MODEL` or `MODEL_HIGH_MODEL` to any tag you have pulled, then restart the gateway. Smaller tags are faster; larger tags write better code.

## Remove the models

```sh
docker compose --profile local-models down
docker volume rm ai-software-factory_ollama-models
```
