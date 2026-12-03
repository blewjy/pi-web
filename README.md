# Pi Web

A personal fork of [@agegr/pi-web](https://github.com/agegr/pi-web) — a local browser UI for the [pi coding agent](https://github.com/earendil-works/pi). Pi Web uses the same local configuration and session files as pi (`~/.pi/agent`), so you can browse and resume conversations, run agent turns, configure models and resources, and inspect project files from a browser.

## Customizations in this fork

- **Date-first sidebar**: defaults to sorting sessions by date instead of by folder, with **Pinned**, **Today**, and **Yesterday** open and **Previous 7 days** / **Earlier** folded by default.
- **Keyboard session navigation**: `Cmd+J` (next) and `Cmd+K` (previous) step through visible sessions in the sidebar without wrapping and focus the composer.
- **Monkeytype themes**: searchable Appearance dropdown with live color previews and 187 imported Monkeytype themes.
- **Composer polish**: aligned chat composer with the message column and theme-aware accent highlighting while streaming.

## Install

Requires Node.js 22.19.0 or newer.

Install globally from the latest GitHub Release (no npm login required):

```bash
npm install -g https://github.com/blewjy/pi-web/releases/latest/download/pi-web.tgz
pi-web
```

Or run directly with `npx`:

```bash
npx https://github.com/blewjy/pi-web/releases/latest/download/pi-web.tgz
```

Open [http://127.0.0.1:30141](http://127.0.0.1:30141) if the browser does not open automatically. Pi Web listens on `127.0.0.1` by default.

## Updating

If installed globally, stop any running instance and run `pi-web update`:

```bash
pi-web stop
pi-web update
```

Or reinstall directly from the latest GitHub Release:

```bash
npm install -g https://github.com/blewjy/pi-web/releases/latest/download/pi-web.tgz
```

To check whether a newer release is available without installing:

```bash
pi-web update --check
```

## Running locally

```bash
npm install
npm run dev
```

For production:

```bash
npm run build
npm start
```

> Do not run `next build` / `npm run build` while `npm run dev` is running — it writes to `.next/` and can break the dev server.

## Useful Environment Variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `PORT` | Server port | `30141` |
| `PI_WEB_HOSTNAME` | Bind hostname | `127.0.0.1` |
| `PI_WEB_NO_OPEN=1` | Do not open a browser automatically | Browser opens |
| `PI_WEB_PASSWORD` | Enable browser password login | Disabled |
| `PI_WEB_ALLOWED_HOSTS` | Extra exact proxy/custom hostnames (comma-separated) | Unset |
| `PI_CODING_AGENT_DIR` | Override pi agent data directory | `~/.pi/agent` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | Proxy for server-side model/API requests | Unset |

## Checks

```bash
npm test
node_modules/.bin/tsc --noEmit
npm run lint
```

See [AGENTS.md](./AGENTS.md) for architecture notes and API routes.

## License

[MIT](./LICENSE)
