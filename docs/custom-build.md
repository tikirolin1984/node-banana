# Custom build (Tiki's fork)

This fork (`tikirolin1984/node-banana`, branch `custom`) is built into its own Mac app,
**Node Banana Custom**, which runs beside the original app.

| | Original | Custom |
|---|---|---|
| Port | 47831 | 47832 |
| Data folder | `~/Library/Application Support/Node Banana` | `~/Library/Application Support/Node Banana Custom` |
| App id | `com.nodebanana.desktop` | `com.tikimilf.nodebanana.custom` |
| Update source | shrimbly/node-banana releases | this fork's releases (none, so it never replaces itself) |

Workflows and generated media are ordinary files in the Documents/Node Banana folder and open in either app.
API keys are stored per app: use Settings → Providers → Import from .env, or paste them again.

## Update the installed app

    ./scripts/install-custom-app.sh

## Run the tests

The repo wants Node 22 (`.nvmrc`). Node 26 breaks the browser-style tests (`localStorage`), so:

    fnm exec --using 22.23.2 -- npx vitest run
    npm run typecheck

## Add a new model

- **Gemini image model**: add one entry to `GEMINI_IMAGE_OPTIONS` and the name lists in
  `src/types/models.ts`, its id to `MODEL_MAP` in `src/app/api/generate/providers/gemini.ts`,
  its price to `PRICING` in `src/utils/costCalculator.ts`, and an entry in `registry.ts`
  and `src/lib/agent/graph/{catalog,sizes}.ts`. `npm run typecheck` lists anything missed.
- **OpenAI GPT Image 2.x**: add the minor number to `GPT_IMAGE_RELEASES` in
  `src/lib/providers/openaiImages.ts`. Id pattern, settings, validation and cost follow.
  If the release adds a setting, gate it like `complexity` (`COMPLEXITY_SINCE_MINOR`).
- **Replicate / fal / WaveSpeed / Kie**: models come live from the provider; nothing to add.
  Replicate's list is cached on disk and refreshes in the background.

Verify model ids and prices on the provider's own docs page before adding them.

## Pull the original author's changes

    git fetch upstream
    git merge upstream/master      # resolve conflicts, then run the tests
