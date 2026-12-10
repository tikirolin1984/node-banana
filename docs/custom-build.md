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
- **Several images in one answer**: layers, SVG + preview, upscaled batches, "Images per run". All go to
  the carousel, the assets library, and extra output sockets `Image 2`, `Image 3`...
- **Images per run** (1-10, Generate Image node): one prompt, one run, N images, without running the
  workflow N times. Where it works is decided in one table, `imageCountCapability()` in
  `src/lib/providers/imageCount.ts`, which the node, the executor and the AI agent all read:
  - *native*: the model makes all N in one request through its own count setting. OpenAI GPT Image uses
    `n` (1-10; SVG output is always 1). Replicate, fal, WaveSpeed, Kie and ComfyUI models are native when
    their settings list a count (`number_of_images`, `num_images`, `num_outputs`...); the node reads that
    name from the schema and drives it, so the setting is shown once, as "Images per run".
  - *several requests*: Gemini image models, Nano Banana 3 "Generate / edit", and Replicate/fal/WaveSpeed
    models without a count setting. The app sends N independent requests, 3 at a time, and merges the
    images in order. If some fail, the run keeps the images that came back and shows "k of N images
    succeeded: <first error>"; if all fail it is an error. Stop cancels the ones still waiting.
  - *one image*: SVG output, Nano Banana 3 tasks other than generate (they already return a set), and
    Kie/ComfyUI models with no count setting (their requests are polled, one per node). The control is hidden.

  Every run costs N times one image (only the images that came back are counted). It composes with
  "Run N x" and with Array batching: each of those runs produces N images. To add a provider, give it a
  branch in `imageCountCapability()` (a provider whose schema lists a count needs nothing if the name is in
  `COUNT_PARAMETER_NAMES`). Providers that answer with several images must return all of them in
  `GenerationOutput.outputs` (`src/app/api/generate/providers/imageOutputs.ts` fetches the extras).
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
