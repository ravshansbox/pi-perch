# pi-perch

Perch AI provider extension for pi.

## Install

```bash
pi install npm:@ravshansbox/pi-perch
```

Add `-l` to install it in project settings.

## Usage

Pi loads the extension from `./index.ts` and registers a `perch` provider. Run `/login perch`, sign in with Google or GitHub, and pick a Perch model.

## Development

```bash
npm install
npm run check
```

## Releases

A push to `main` that passes the release checks creates a release, even for docs or CI changes. Features and breaking changes keep their usual version bumps; other changes get a patch release. Rapid pushes can be combined into one release.
