# XTink Transfer

Custom web UI for XTEINK / 阅星曈 network file transfer. Static files only — the browser talks **directly** to the reader on your LAN (same model as [bofi.xteink.cn](http://bofi.xteink.cn)).

## Quick start

```bash
cd xtink-network-transfer
python3 -m http.server 8080
```

Open `http://localhost:8080/?ip=YOUR_DEVICE_IP` on a phone or PC on the **same Wi‑Fi** as the reader.

## Device API (implemented)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/status` | Health. Older firmware: `/status` |
| GET | `/api/files?path=` | File list. Older firmware: `/list?dir=` |
| POST | `/upload?path=` | Upload field `file`. Older firmware: POST `/edit` |
| POST | `/mkdir` | New folder (`name`, `path`). Older firmware: PUT `/edit` |
| POST | `/rename` | Rename a file (`path`, `name`). Older firmware: PUT `/edit` |
| POST | `/move` | Move a file (`path`, `dest`). Older firmware: PUT `/edit` |
| POST | `/delete` | Delete (`paths` JSON). Older firmware: DELETE `/edit?path=` |

## QR / deep link

Point your reader’s QR code at your hosted copy:

```
https://your-domain/xtink/index.html?ip=10.229.226.142
```

Open **File Transfer** on your reader and select **Connect** in the app. The default address is `crosspoint.local`. If it fails, the app tries the saved address and then `e-paper.local`. Clear the field to try the saved address first. A manual IP or an `ip` link selects that reader directly.

## Supported uploads (device firmware)

- Books: EPUB, TXT
- Wallpapers: JPG, BMP (480×800)
- Fonts: BIN

## Notes

- Must be on the same network as the device (or its hotspot).
- WeChat in-app browser may block LAN access — open in Safari/Chrome.
- No build step, no npm. Host anywhere as static files.

## Transfer behavior

- The status panel shows only the details the reader provides. Storage requires both capacity and used space.
- Each connection opens the reader's root folder.
- You can browse during an upload. All files go to the folder where the upload started.
- Connect is disabled during uploads, moves, and batch deletes.
- Current firmware supports moving and renaming files only. Older firmware also supports folders.
- If a batch move fails for some files, the app shows the failure count and first error. Failed files stay selected in the source folder.

## Local checks

Run `node --test` with Node.js 22.13 or later. The tests simulate both firmware versions and require no reader or installed packages.
