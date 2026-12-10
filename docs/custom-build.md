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

## What this fork adds (verify with a real key; tests use mocked APIs)

- **Nano Banana 3** (`gemini-nano-banana-3`, paid Gemini plan only). Runs on Google's Interactions API
  (`src/app/api/generate/providers/gemini-nb3.ts`). One **Task** setting: generate, upscale,
  svg_layering, layer_decomposition, object_segmentation, instance_segmentation, depth_map,
  surface_normals (table `NB3_TASKS` in `src/lib/providers/nanoBanana3.ts`). Also background
  (transparent), output format, thinking level, 1K-8K. Inputs: Image (up to 14) and Mask.
- **GPT Image 2.6 / 2.5** (OpenAI direct, and Replicate): complexity (2.6), SVG and GIF output (2.6),
  markup-guided edits (2.5+, input "Markup overlay"). OpenAI's model list is discovered live from
  `/v1/models` and merged with the table in `src/lib/providers/openaiCatalog.ts`.
- **Several images per run**: layers, SVG + preview, upscaled batches. All go to the carousel, the
  assets library, and extra output sockets `Image 2`, `Image 3`...
- **Annotation node**: new outputs **Overlay** (marks only, transparent PNG) for OpenAI markup edits
  and **Mask** (white inside filled shapes) for Nano Banana 3 mask edits. Both match the image's pixel size.
- **Named input sockets** (Mask, Markup) work for every provider, not only ComfyUI.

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
