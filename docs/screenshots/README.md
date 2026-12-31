# Waylay Web Console — Screenshots & Design Notes

This folder is the visual reference for the bridge's built-in web console, served directly by `src/server.js` from the static files under `src/web/`. It implements the **Waylay design system** — terminal-inspired, monospace-forward, single warm-amber accent.

The console runs on the Bridge port (default `13000`, host `0.0.0.0`); start the container and open `http://<host>:13000/`. Long-form documentation (guides, protocol reference, action list, framework integration) lives at [waylay-wiki.micuks.click](https://waylay-wiki.micuks.click/) — the console only renders status that is bound to the running instance.

The console follows your browser language, with Chinese as the fallback. Use the `中` or `EN` button to switch languages. Theme toggle (Parchment ⇄ Obsidian) sits next to it.

## Screens

These previews use a fictional account. The QR code opens the [Waylay repository](https://github.com/Micuks/waylay-qq-bridge). To log in, open `/qrcode` on your own instance.

### Landing — Parchment (light, zh)

`GET /` with `Accept: text/html` (any browser). The dashboard polls `/api/status` every four seconds and lists OneBot v11, OneBot v12 and Milky connections separately.

![Landing · light · zh](landing-light.png)

### Landing — Obsidian (dark, zh)

Same page with `?theme=dark` (or after toggling the moon/sun icon). Both themes share every component — only the palette tokens swap.

![Landing · dark · zh](landing-dark.png)

### Landing — English

`?lang=en` (or after clicking the `EN` button) flips every translatable string. Brand mark, env vars, and code samples stay constant.

![Landing · light · en](landing-light-en.png)

### Login — waiting

`GET /qrcode` (HTML). Shows the live QR PNG returned by `/qrcode.png`, with auto-refresh and a status pill that updates from `/api/status`.

![QR · waiting](qrcode-waiting.png)

### Login — logged in

After authentication, the account and a dashboard link replace the QR code and refresh button. The green check appears once `session_ready` is true and `offline_reason` is empty.

![QR · logged in](qrcode-loggedin.png)

## Design tokens

Tokens live in `src/web/static/design.css`. Highlights:

| Token | Value | Use |
|---|---|---|
| `--wl-accent` | `#E0A44A` warm amber | links, focus rings, brand mark accent stroke, protocol-OK badges |
| `--wl-bg-0` / `--wl-bg-1` / `--wl-bg-2` | Parchment 2–4% steps | page / card / inset (light) |
| `--wl-bg-0` (dark) | `#13130F` Obsidian | dark-mode page |
| `--wl-fg-1/2/3` | Near-black ink + two dim steps | primary / secondary / hint |
| `--wl-rule` | `#D8D2C2` | 1px hairline, the only allowed separator |
| `--wl-r-sm` | 4px | cards, inputs, code blocks (`xs` 2 / `md` 8 reserved for badges / dialogs) |
| `--wl-font-mono` | JetBrains Mono | CLI copy, env vars, action names, table headers, the wordmark |

No gradients, no glassmorphism, no glow shadows. Only two shadow tokens exist (`--wl-shadow-lift` for popovers, `--wl-shadow-modal` for dialogs) — buttons, cards and inputs deliberately do not use them.

## Brand assets

Under `src/web/assets/` and served as `/assets/*`:

- `waylay-mark.svg` — square mark, two stacked chevrons (front in `currentColor`, accent in amber). Use on light backgrounds.
- `waylay-mark-dark.svg` — same mark inverted for dark backgrounds.
- `waylay-wordmark.svg` — mark + `waylay` set in JetBrains Mono 32/600.
- `favicon.svg` — inverted favicon, 64×64 with 6px rounded corners.
- `protocol-chevron.svg` — the `»` glyph used as a brand bullet/arrow.
- `status-dot.svg` — single-color dot at `currentColor`.

## Regenerating the screenshots

Use a browser with request interception to serve `src/web/` locally. Map `/` to `index.html` and `/qrcode` to `qrcode.html`. Mock both `/api/status` and `/qrcode.png` so the screenshots never contain a live login code or account.

- Capture the dashboard at 1200 CSS pixels wide, ending just below the status cards. Use `?lang=zh&theme=light`, `?lang=zh&theme=dark` and `?lang=en&theme=light`.
- Capture both login states at 496 × 552 CSS pixels in each language. Use the light theme while waiting and the dark theme after login.
- For the waiting state, set `logged_in` and `session_ready` to false, and `qrcode_available` and `qrcode_refreshable` to true. Serve a PNG encoding the repository URL.
- For the ready state, set `logged_in` and `session_ready` to true, clear `offline_reason` and use a fictional `nickname` and `uin`. Wait for the check mark before capturing.
