# FART

**Fabricate Awesome Review Tool.** Open any public GitHub, GitLab.com or Codeberg hardware repository and browse its files in the browser: STEP/IGES/BREP, Fusion 360 `.f3d`/`.f3z`, SolidWorks and Parasolid bodies, KiCad, Eagle, Altium, EasyEDA, LibrePCB, Fritzing, Gerbers, interactive BOMs, DXF/DWG, PDFs, Office files, archives and more.

Live at **https://fart.hackclub.com**. Link straight to a repository with `https://fart.hackclub.com/<owner>/<repo>` for GitHub, or lead with the host: `https://fart.hackclub.com/gitlab.com/<group>/<project>`, `https://fart.hackclub.com/codeberg.org/<owner>/<repo>`.

FART started as the file viewer reviewers use in [Fabricate](https://fabricate.hackclub.com), a Hack Club program, and was split out so anyone can use it.

## How it works

- Files are parsed in the browser, in Web Workers. Bytes come straight from `raw.githubusercontent.com` (and `media.githubusercontent.com` for Git LFS), or from the GitLab and Codeberg APIs (`src/hurt/core/hosts.ts`), and are cached in IndexedDB. Files are prepared in the background so they open instantly.
- The Node server (`server/`) serves the built app and a small JSON API that reads file lists, commits and diffs from each host's API (`server/github.ts`, `gitlab.ts`, `forgejo.ts`, picked by `server/repos.ts`), with an in-memory cache and per-IP rate limits. Only public repositories are opened. Repositories on other hosts answer at `/api/repos/<host>/<path>/-/<action>`.
- STEP/IGES/BREP files too large for the in-browser OpenCascade reader are read on the server, one at a time, under a memory cap. The server runs the same reader (`src/reader`, with OpenCascade as the native `vendor/step2mesh`), so nothing is lost; if it can't, `vendor/step2glb` converts the file to GLB (`CONVERT_MEMORY_MB`, 3 GB by default).
- Models are read once for everybody: the server keeps finished STEP/IGES/BREP models under the file's git blob id (`server/models.ts`) and serves them from `/models/…`. The app asks for one while it reads the file itself and takes whichever is first. A file that took a browser over three seconds is left for the server to read when it is idle. Raise `MODEL_VERSION` in `src/modelStore.ts` when a reader change should have models read again.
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

Server-side conversion needs `step2glb`: build it with `sh vendor/step2glb/build.sh <output>` (needs OpenCascade's development packages) and set `STEP2GLB_PATH`. Without it, large models show an error instead. `step2mesh` is built the same way with `vendor/step2mesh/build.sh` and `STEP2MESH_PATH`, and needs `npm run build` for `reader/main.js`.

`npm run check` type-checks, `npm run format` formats, `npm run build` builds `dist/`, and `npm start` serves it.

## AI agent tools

`POST /mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server (Streamable HTTP, JSON replies, no sessions) that lets AI agents review hardware repositories with FART's readers. It needs a bearer token from `AGENT_TOKENS` or `CONVERT_TOKENS`.

| Tool                                       | What it does                                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo_overview`, `list_files`, `read_file` | Files grouped the way a reviewer reads them, empty files and LFS pointers flagged, text with line numbers                                                                                                           |
| `view_file`                                | A screenshot of any file in FART's own viewer (images, PDFs, EasyEDA/Altium/EAGLE/Fritzing/LibrePCB, gerbers, iBOMs, DXF, Office, archives)                                                                         |
| `model_info`                               | A 3D model's units, size, assembly tree, joints and parts table, with each part's id and a guessed category (board, electronics, hardware, mechanical)                                                              |
| `render_model`                             | Rendered views with camera, projection, isolate/hide/highlight, x-ray, section cuts, explode, joint positions, id labels, category colours and annotations                                                          |
| `measure_model`, `check_interference`      | Clearances and closest points between parts; crossing parts with estimated overlap volume, contacts and duplicates                                                                                                  |
| `check_support`, `check_ports`             | Parts or sub-assemblies touching nothing (floating, unmounted); whether a cable can reach each connector or dev board, by rays cast out of it                                                                       |
| `pcb_info`, `render_pcb`, `kicad_checks`   | KiCad summaries (outline, layers, footprints, connectors' distance from the board edge, routing, nets, schematic BOM, schematic/board parity), pictures drawn by KiCad, DRC (zones refilled first) and ERC          |
| `datasheet`                                | A part's datasheet, found from the schematic's Datasheet or LCSC fields (or a link, LCSC number or PDF in the repo) and fetched from public hosts only: bookmarks, search across every page, page text and pictures |
| `list_commits`, `compare_commits`          | History and what changed between two commits                                                                                                                                                                        |

Every tool takes `repo` and an optional `ref` (commit, branch or tag), so a review can pin one commit.

The server drives a headless Chromium (`server/agent/browser.ts`) that loads `agent.html` (`src/agent/`) from a second, loopback-only port (`AGENT_PORT`), so the page's own API calls are trusted without a token. Each open model keeps its own tab (`AGENT_MODEL_TABS`), and Chromium stops when idle. Chromium runs without its sandbox (containers don't allow it) and with none of the server's environment, and FART's viewers strip scripts from repository HTML. KiCad pictures come from the KiCad worker's `/render`.

To try it locally, `npm run build`, start the server with `CHROMIUM_PATH` and a token in `AGENT_TOKENS`, and add it to an MCP client, for example `claude mcp add --transport http fart http://localhost:3000/mcp --header "Authorization: Bearer <token>"`.

## Deploying

The `Dockerfile` builds the app and the converter and runs `node server/index.ts` on port 3000 as a non-root user. It is deployed on Hack Club's Orchard. Set `GITHUB_TOKEN` as a secret: a fine-grained token with public-repository read access only. `GITLAB_TOKEN` (a `read_api` token) is optional, but GitLab.com limits unauthenticated API calls per IP tightly. `CODEBERG_TOKEN` is optional. Give the pod about 5 GiB of memory: the converter and the agent tools' Chromium can both be busy at once. They share one budget against the pod's cgroup limit (`server/memory.ts`): a conversion or a model that is about to open reserves what it may need and waits until it fits, and idle model tabs close to make room. See `.env.example` for the other settings.

The KiCad worker is a second deployment of the same repository built with `--target kicad` (KiCad's official image plus Node), with 1 GiB of memory, an internal service only, and no ingress. Set the same secret `KICAD_TOKEN` on both deployments, and `KICAD_URL` on the app to the worker's in-cluster address.

Fabricate and Half Life don't run the converter themselves; they send their reviewers' models here. Each has its own secret in `CONVERT_TOKENS` and calls `POST /api/repos/:owner/:name/convert?sha=&path=` until it answers `{"state":"done"}` (or `failed`, with an `error`), then downloads the GLB from `GET …/converted` with the same query. Keep these two endpoints, their query and the `state`/`message`/`error` JSON working as they are, or update both apps in the same change.

The page sends a strict Content-Security-Policy. Files under `/assets` are served without one. That is deliberate: the OpenCascade worker needs `eval` (Emscripten embind). If a proxy adds a CSP to static files, STEP viewing breaks.

## License

MIT, see `LICENSE`. Third-party notices are in `NOTICE.md`.
