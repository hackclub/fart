# FART

**Fabricate Awesome Review Tool.** Open any public GitHub, GitLab.com or Codeberg hardware repository and browse its files in the browser: STEP/IGES/BREP, Fusion 360 `.f3d`/`.f3z`, SolidWorks and Parasolid bodies, KiCad, Eagle, Altium, EasyEDA, LibrePCB, Fritzing, Gerbers, interactive BOMs, DXF/DWG, PDFs, Office files, archives and more.

Live at **https://fart.hackclub.com**. Link straight to a repository with `https://fart.hackclub.com/<owner>/<repo>` for GitHub, or lead with the host: `https://fart.hackclub.com/gitlab.com/<group>/<project>`, `https://fart.hackclub.com/codeberg.org/<owner>/<repo>`.

FART started as the file viewer reviewers use in [Fabricate](https://fabricate.hackclub.com), a Hack Club program, and was split out so anyone can use it.

## How it works

- Files are parsed in the browser, in Web Workers. Bytes come straight from `raw.githubusercontent.com` (and `media.githubusercontent.com` for Git LFS), or from the GitLab and Codeberg APIs (`src/hurt/core/hosts.ts`), and are cached in IndexedDB. Files are prepared in the background so they open instantly.
- The Node server (`server/`) serves the built app and a small JSON API that reads file lists, commits and diffs from each host's API (`server/github.ts`, `gitlab.ts`, `forgejo.ts`, picked by `server/repos.ts`), with an in-memory cache and per-IP rate limits. Only public repositories are opened. Repositories on other hosts answer at `/api/repos/<host>/<path>/-/<action>`.
- STEP/IGES/BREP files too large for the in-browser OpenCascade reader are converted to GLB on the server by `vendor/step2glb`, one at a time, under a memory cap (`CONVERT_MEMORY_MB`, 3 GB by default).
- **Checks** in the KiCad viewer runs KiCad's own DRC and ERC (`kicad-cli`) on the design. The server (`server/checks.ts`) downloads the board, schematic sheets, `.kicad_pro` and `.kicad_dru`, one design at a time, and posts them to the KiCad worker (`server/kicad.ts`), which runs in its own deployment and keeps each report for a week. Library checks are dropped, because the worker has no KiCad libraries.

## Themes

The **Theme** button switches between presets or a custom palette. Every viewer colour comes from the `--color-*` tokens in `src/styles/app.css`, which `src/theme` overrides at runtime. A custom theme can be shared as a theme code (`dark:071d1a,04110f,…`). Board and model colours (copper, silkscreen, part colours) do not follow the theme. To add a preset, add it to `PRESETS` in `src/theme/themes.ts`.

## Developing

Needs Node 24.

```sh
npm install
cp .env.example .env   # optional: add a GITHUB_TOKEN
npm run dev:server     # API on :3000
npm run dev            # Vite on :5173, proxies /api to :3000
```

Checks need the KiCad worker: `docker build --target kicad -t fart-kicad . && docker run -p 3001:3000 fart-kicad`, then set `KICAD_URL=http://localhost:3001`.

Server-side conversion needs `step2glb`: build it with `sh vendor/step2glb/build.sh <output>` (needs OpenCascade's development packages) and set `STEP2GLB_PATH`. Without it, large models show an error instead.

`npm run check` type-checks, `npm run format` formats, `npm run build` builds `dist/`, and `npm start` serves it.

## Deploying

The `Dockerfile` builds the app and the converter and runs `node server/index.ts` on port 3000 as a non-root user. It is deployed on Hack Club's Orchard. Set `GITHUB_TOKEN` as a secret: a fine-grained token with public-repository read access only. `GITLAB_TOKEN` (a `read_api` token) is optional, but GitLab.com limits unauthenticated API calls per IP tightly. `CODEBERG_TOKEN` is optional. Give the pod about 4 GiB of memory for the converter. See `.env.example` for the other settings.

The KiCad worker is a second deployment of the same repository built with `--target kicad` (KiCad's official image plus Node), with 1 GiB of memory, an internal service only, and no ingress. Set the same secret `KICAD_TOKEN` on both deployments, and `KICAD_URL` on the app to the worker's in-cluster address.

Fabricate and Half Life don't run the converter themselves; they send their reviewers' models here. Each has its own secret in `CONVERT_TOKENS` and calls `POST /api/repos/:owner/:name/convert?sha=&path=` until it answers `{"state":"done"}` (or `failed`, with an `error`), then downloads the GLB from `GET …/converted` with the same query. Keep these two endpoints, their query and the `state`/`message`/`error` JSON working as they are, or update both apps in the same change.

The page sends a strict Content-Security-Policy. Files under `/assets` are served without one. That is deliberate: the OpenCascade worker needs `eval` (Emscripten embind). If a proxy adds a CSP to static files, STEP viewing breaks.

## License

MIT, see `LICENSE`. Third-party notices are in `NOTICE.md`.
