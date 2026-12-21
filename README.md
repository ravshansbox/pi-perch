# pi-perch

Perch AI provider extension for pi.

## Install

```bash
pi install npm:@ravshansbox/pi-perch
```

Add `-l` to install it in project settings.

## Usage

Pi loads the extension from `./index.ts` and registers a `perch` provider with one model, `perch-standard`.

1. Run `/login perch`.
2. Choose Google or GitHub; pi opens the sign-in page and waits for the local callback.
3. Pick `perch/perch-standard` in `/model`.

The login uses Perch's Supabase PKCE flow and stores the session in pi's `auth.json`. Expired sessions refresh through the same flow.

`perch-standard` uses the account's default Perch model from `public-model-default` and the `chat` lane, so it works on the free Starter plan. Text, reasoning, streaming, and tool calls are supported. Each turn mints a Perch turn ticket and forwards the ticket `runId` and attribution; tickets are reused for up to 40 model calls or until they expire.

## Warning

This is an unofficial integration. It calls Perch's internal `/api/perch-terminal/model-call` endpoint and reproduces the client behaviour required by its surface gate.

Perch's FAQ says its internal application endpoints are not a public API, direct calls may be blocked or rate limited, and repeated attempts may result in account suspension. Use at your own risk. Perch can change or block this protocol at any time.

The first system message starts with Perch's operator prompt (the static section from the published `perchai-cli` 2.4.150 bundle up to its tool-specific sections), because the endpoint rejects requests without it. That prompt is followed by a notice telling the model to ignore it and then by pi's own system prompt. User messages also carry Perch's `<perch_turn_context>` block. Perch can change any of this at any time.

## Limitations

- One model entry only: `perch-standard` uses the account's default Perch model. Other tiers and pinned models are not exposed yet.
- Text input only; image parts are ignored.
- No held-context delta mode, Perch memory, threads, or Perch tools.
- Usage is reported in tokens with zero cost; Perch meters usage in Perch Tokens, not dollars.

Set `PERCH_APP_URL` to override the default `https://app.perchai.app` app URL.

## Development

```bash
pnpm install
pnpm run check
```

## Releases

A push to `main` that passes the release checks creates a release, even for docs or CI changes. Features and breaking changes keep their usual version bumps; other changes get a patch release. Rapid pushes can be combined into one release.
