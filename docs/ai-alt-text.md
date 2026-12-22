# AI alt text

How to set up AI-generated alt text for a site: choosing a provider,
passing its credentials, and tuning it per target. What authors see in
the admin once it's set up is in [Content assets](content-assets.md).

## Turning it on

AI alt text is on for a target as soon as a provider is set anywhere in
its configuration: in `gazetta.config.ts`, in `site.config.ts`'s `ai`
block, or in the target's own `altText.ai` block. With no provider
anywhere, authors see no `✨ Suggest` button and uploads get no
suggestion.

The provider is a factory call that carries the credentials; the model
and the alt-text settings are plain values:

```ts
import { defineSite, filesystemStorage, anthropicProvider } from 'gazetta'

export default defineSite({
  name: 'My Site',
  targets: {
    local: { storage: filesystemStorage({ path: './targets/local' }), editable: true },
  },

  // Shared by every AI task: the provider and, optionally, the model.
  ai: {
    provider: anthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY! }),
    model: 'claude-haiku-4-5', // optional; each provider has a default
  },

  // Alt-text settings, all optional.
  altText: {
    systemPrompt: 'descriptive, screen-reader-friendly', // added before Gazetta's own instructions
    maxTokens: 300,
  },
})
```

`anthropicProvider` and `openaiProvider` throw when `apiKey` is empty,
so the site config fails to load when the variable is missing. Only set
the `ai` block where the key is available.

### Credentials

Put API keys in `.env.local` next to `site.config.ts` (or at the
project root) and keep the file out of git. The config reads them with
`process.env.ANTHROPIC_API_KEY` or `process.env.OPENAI_API_KEY`, as
above. The CLI loads `.env.local` and `.env` from the site folder and
the project root. For a variable set in more than one, a variable
already set in the shell wins, then the site folder's files over the
project root's, and within a folder `.env.local` over `.env`.

### Ollama

Ollama needs no key. It listens on `http://localhost:11434` unless you
pass another address:

```ts
import { defineSite, filesystemStorage, ollamaProvider } from 'gazetta'

export default defineSite({
  name: 'My Site',
  targets: {
    local: { storage: filesystemStorage({ path: './targets/local' }), editable: true },
  },
  ai: {
    // Read only because this line passes it; leave baseUrl out for the default.
    provider: ollamaProvider({ baseUrl: process.env.OLLAMA_BASE_URL }),
  },
})
```

Run `ollama pull llama3.2-vision:11b` first: it's the default model.

## Per-target settings

Settings that change how suggestions behave sit at the root of a
target's `altText` block. Provider, model and alt-text settings for that
target go in its `altText.ai` block; each one you leave out comes from
the site's (or `gazetta.config.ts`'s) value:

```ts
import { defineSite, filesystemStorage, anthropicProvider, openaiProvider } from 'gazetta'

export default defineSite({
  name: 'My Site',
  ai: { provider: anthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY! }) },
  targets: {
    local: { storage: filesystemStorage({ path: './targets/local' }), editable: true },
    production: {
      storage: filesystemStorage({ path: './targets/production' }),
      editable: true,
      altText: {
        auto: false, // no suggestion on upload; authors click ✨ Suggest
        maxImageEdge: 1024, // longest side of the image sent to the model (default 768)
        ai: {
          provider: openaiProvider({ apiKey: process.env.OPENAI_API_KEY! }),
          model: 'gpt-4o',
          systemPrompt: 'descriptive, brand-aligned, screen-reader-friendly',
          maxTokens: 400,
        },
      },
    },
  },
})
```

`auto` (default `true`) suggests alt text for every new image as soon as
it's uploaded.

## Provider choice

| Provider | Default model | Images it describes | Good for |
|---|---|---|---|
| `anthropicProvider` | `claude-haiku-4-5` | JPEG, PNG, GIF, WebP | Strong multilingual descriptions |
| `openaiProvider` | `gpt-4o-mini` | JPEG, PNG, GIF, WebP | Teams that already have an OpenAI account |
| `ollamaProvider` | `llama3.2-vision:11b` | JPEG, PNG | Self-hosted and air-gapped setups; slower on CPU |

No provider describes SVG images. What a suggestion costs depends on
the provider's current prices; check their pricing pages. Gazetta
shrinks each image so its longest side is at most `maxImageEdge`
pixels (768 by default) before sending it.

## Privacy

With Anthropic or OpenAI, the image is sent to the provider's servers
to be described, under that provider's data-handling and retention
policy. With Ollama the image stays on the machine running Ollama.

The suggested alt text is saved in the asset's manifest, like alt text
an author types. Each suggestion also records an `ai-suggest-alt` event
in the [audit log](audit.md), with the provider's name, the language
asked for, whether the model declined and, when it did, the first 200
characters of its reason.

## See also

- [Content assets](content-assets.md): what authors see once AI alt text is on
- [Audit](audit.md): where `ai-suggest-alt` events are kept and who can read them
