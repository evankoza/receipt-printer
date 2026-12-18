# Thermal Receipt Printers — Web Print Station & Paper Mail

Two things run on one relay:

- **The public editor** (`web/index.html`): anyone on **evankoza.com** can
  print text and images on my MPT-II thermal printer.
- **Paper Mail** (`web/messages.html`): a private messenger for a few people
  who each have a receipt printer. Write a note, add a photo or a doodle,
  and it comes out of your friend's printer — or waits in the queue until
  their printer is back on.

```
 phone / browser                       relay (server/)                    bridges (bridge/)        printers
┌─────────────────┐  HTTPS   ┌──────────────────────────────┐  WebSocket  ┌──────────────────┐ BT ┌──────────┐
│ evankoza.com    │ ───────► │ /api/print  → public printer  │ ◄────────── │ Evan's PC        │ ─► │ MPT-II   │
│ editor          │          │                               │  (outbound  └──────────────────┘    └──────────┘
├─────────────────┤          │ /api/send   → anyone's printer│   from each ┌──────────────────┐ BT ┌──────────┐
│ Paper Mail      │ ───────► │ per-printer queues, persisted │   bridge)   │ friend's server  │ ─► │ MPT-II   │
│ (private links) │          │ message history               │ ◄────────── │ (Docker/systemd) │    └──────────┘
└─────────────────┘          └──────────────────────────────┘             └──────────────────┘
```

The browser does all the rendering. It composes text, photos and doodles on
a 384-px-wide canvas and dithers them, so the live preview is pixel-for-pixel
what prints. Then it sends a packed 1-bit bitmap. The relay adds the
sender's name and the time at the bottom, so the sender line can't be
forged, and queues the job for that printer. A **bridge** next to each
printer streams the job as ESC/POS `GS v 0` raster commands. The MPT-II
prints 384 dots per line at 203 dpi, about 48 mm wide.

The relay only reports a print as done once the printer has answered a
status query after the job. If a printer drops out, the job goes back in the
queue and prints when the printer returns.

**Setting up a friend?** Send them [`docs/FRIEND-SETUP.md`](docs/FRIEND-SETUP.md).

---

## 1. The relay (my server)

### Run it

Either systemd:

```bash
sudo mkdir -p /opt/thermal-print-relay
sudo cp -r server web /opt/thermal-print-relay/
cd /opt/thermal-print-relay/server && sudo npm install --omit=dev
sudo cp thermal-print-relay.service /etc/systemd/system/
sudo nano /etc/systemd/system/thermal-print-relay.service   # set MESSENGER_HOSTS to your spare domain
sudo systemctl enable --now thermal-print-relay
```

or Docker (build from the repo root):

```bash
docker build -f server/Dockerfile -t thermal-print-relay .
docker run -d --name relay --restart unless-stopped -p 8377:8377 \
  -v /srv/print-relay:/data -e MESSENGER_HOSTS=msg.example.com thermal-print-relay
```

Point your reverse proxy at it. It has to pass WebSocket upgrades on
`/device`, which Caddy does by itself:

```
print.evankoza.com, msg.example.com {
    reverse_proxy localhost:8377
}
```

On any domain listed in `MESSENGER_HOSTS`, `/` shows the messenger.
Everywhere else `/` is the public editor, and `/messages` is always the
messenger.

| Setting | What it does |
|---|---|
| `PEOPLE_FILE` | who can message, and each printer's bridge token (default `server/people.json`) |
| `QUEUE_FILE` | keeps waiting jobs across restarts (recommended) |
| `MESSAGES_FILE` | message history (default: next to `PEOPLE_FILE`) |
| `MESSENGER_URL` | the messenger is hosted on another site: `/messages` sends people there (add that site to `ALLOWED_ORIGINS`) |
| `MESSENGER_HOSTS` | domains whose front page is the messenger |
| `ALLOWED_ORIGINS` | sites allowed to call the public print API (evankoza.com) |
| `PUBLIC_PRINTER` | which printer the public editor prints on (otherwise set by `people.js public`) |
| `INTERNAL_TOKEN` | lets local services skip the rate limit (`Authorization: Bearer …`) |
| `DEVICE_TOKEN` | the old single-printer setup: still works, as a printer called `default` |

### Add people

```bash
cd server   # inside Docker: docker exec -it relay sh, then the same commands
export PEOPLE_FILE=/var/lib/thermal-print-relay/people.json   # wherever yours lives
export PUBLIC_URL=https://msg.example.com                       # used to print the links
node people.js add evan "Evan" --tz America/Toronto
node people.js add sam "Sam"
```

Each `add` prints two things:

- a **messenger link** (`…/messages#key=…`): open it once on each phone or
  computer and you're logged in. It works like a password, so only send it
  to that person.
- a **bridge setup code** (`wss://…/device?token=…`): paste it into that
  person's bridge setup.

Other commands: `list`, `link <id>`, `bridge <id>`, `new-key <id>` (replaces
the messenger link), `new-token <id>` (cuts off the old bridge), `public <id>`
(which printer the public editor uses), `remove <id>`. The running relay
picks up changes within a couple of seconds.

### Moving the existing single-printer setup over

Add yourself with the token your bridge uses today, so nothing breaks:

```bash
node people.js add evan "Evan" --token <current DEVICE_TOKEN>
```

Then remove `DEVICE_TOKEN` from the service or container environment.
Jobs already queued in the old format move over to the public printer
automatically.

> The old `bridge_win.py` had that token written into the code, and it is
> still in git history. Once the new bridge is running, replace it:
> `node people.js new-token evan`, then run `bridge setup` again with the new code.

Limits: public prints are 3/minute per IP, up to 400 rows (about 5 cm),
signed with a nickname like BRAVE-OTTER. Messages are 10/minute per person
and up to 1200 rows (about 15 cm). Each printer can queue 50 jobs. The
history keeps the last 300 messages.

## 2. Bridges (next to each printer)

`bridge/bridge.py` is one program for every setup. It reaches the printer
through a Bluetooth serial port (Windows COM port, macOS `/dev/cu.*`, Linux
`/dev/rfcomm*`), directly over Bluetooth on Linux (`bt:AA:BB:…`, no
`rfcomm bind` needed), or through a USB serial printer.

| Where | How |
|---|---|
| **Windows PC** | Download `PaperMailBridge.exe` (see below) and double-click it. The setup asks for the code, finds the paired printer, prints a test receipt and adds itself to startup. |
| **Linux server, Docker** | Pair the printer on the host with `bluetoothctl`, fill in `bridge/docker-compose.yml`, then `docker compose up -d --build` |
| **Linux server, no Docker** | `python3 -m venv ~/pmb && ~/pmb/bin/pip install -r requirements.txt && ~/pmb/bin/python bridge.py setup` (it can pair the printer and installs a systemd service) |
| **Mac** | `pip3 install -r requirements.txt && python3 bridge.py setup` (installs a login item) |

Other commands: `bridge printers` (what it can see), `bridge test` (print a
test receipt), `bridge status`, `bridge install` / `uninstall` (autostart),
and `bridge run`. Only one copy runs per machine. Logs go to `bridge.log`
in the settings folder that `bridge status` shows.

**Getting the Windows `.exe`:** GitHub Actions builds it whenever `bridge/`
changes (`.github/workflows/bridge-build.yml`). It's under the run's
*Artifacts* section, as `PaperMailBridge-windows`. Pushing a tag like
`bridge-v1` also attaches it to a release.

Use the system's own Python on Linux (`/usr/bin/python3`). Some
self-compiled or pyenv Pythons are built without Bluetooth sockets. The
Docker image already uses Ubuntu's Python.

## The messenger page

`web/messages.html` + `messages.js` is the editor from meaningwithoutany.ca
with people and a conversation added. On top of that editor it can paste
(Ctrl+V) and drop pictures anywhere, undo/redo, crop,
rotate, flip, duplicate, snap to the centre and edges, draw lines, boxes and
ovals, and pinch to resize. Long text wraps and the paper grows to fit.
Each past print can be copied as a picture (without its frame: `FRAME` in
`messages.js` must match the server's) or printed again.

Evan's copy is hosted at werunweb.com (repo `evankoza/werunweb.com`). After
changing `web/messages.*`, run `python publish-messenger.py <that clone> <relay url>`
and push that repo.

Keys: Ctrl+Z / Ctrl+Shift+Z, Ctrl+D duplicate, arrows nudge (Shift = 10),
Delete, Esc, Ctrl+Enter send; Alt while dragging turns snapping off.
Bump `?v=` in `messages.html` when `messages.js` changes.

## 3. The public editor (GitHub Pages)

`web/index.html` and `web/app.js` are fully static. Set `RELAY_URL` at the
top of `app.js` and copy both into the GitHub Pages repo. The live copy is
`experiments/print.html` in evankoza.github.io, which has moved ahead of
this one.

Editor features: draggable and resizable text and image elements, fonts,
sizes and alignment, paper length with auto-fit, and live-tunable dithering
(Floyd–Steinberg, Atkinson, Bayer, halftone, crosshatch, threshold).

## Testing without hardware

```bash
cd server && npm install
PEOPLE_FILE=/tmp/people.json PUBLIC_URL=http://localhost:8377 node people.js add evan Evan
PEOPLE_FILE=/tmp/people.json PUBLIC_URL=http://localhost:8377 node people.js add sam Sam
PEOPLE_FILE=/tmp/people.json node server.js
# in another terminal: a fake printer for sam, saving each print as job-<id>.pbm
node fake-esp32.test.js "ws://localhost:8377/device?token=<sam's token>"
# open Evan's messenger link and send something to Sam
```

`localhost:8000` is in the default CORS allowlist, for serving `web/`
separately with `python -m http.server 8000`.

## ESP32 firmware (retired)

`firmware/` is the original ESP32 bridge: WiFi to the relay, Bluetooth
Classic to the printer. It still speaks the same protocol. Put a printer's
bridge token in `DEVICE_TOKEN` in `firmware/src/config.h` (copy it from
`config.example.h`), then run `pio run -t upload`. The PC/server bridge
replaced it because running BT Classic and WiFi together on the ESP32
wasn't reliable.
