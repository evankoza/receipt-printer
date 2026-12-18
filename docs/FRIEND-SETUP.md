# Setting up your receipt printer for Paper Mail

You'll get two things from Evan:

1. **Your messenger link.** Open it on your phone or computer to send and
   read messages. It logs you in, so don't share it.
2. **A bridge setup code** that starts with `wss://`. It connects your
   printer, and you only paste it once, during setup.

The printer needs a small program running nearby, called the **bridge**.
It holds the printer's Bluetooth connection and prints whatever gets sent
to you. Pick **one** place to run it:

- **A**: a Windows PC that's on a lot (easiest)
- **B**: a Linux server near the printer, so it's always on and messages
  print within seconds

If the bridge or printer is off, messages wait and print as soon as both
are back. Nothing gets lost.

---

## A. Windows PC

1. **Pair the printer.** Switch it on. Go to *Settings → Bluetooth & devices →
   Add device → Bluetooth* and pick the printer (often called `MPT-II`). If
   it asks for a PIN, try `0000`, then `1234`.
2. **Get the bridge:** `PaperMailBridge.exe` (Evan will send it).
   Double-click it. If Windows SmartScreen warns you, click *More info → Run
   anyway*. It's unsigned, not dangerous.
3. **Follow the questions:**
   - paste the bridge setup code;
   - pick the printer (the one marked "← looks like a printer");
   - a test receipt prints. Answer **Y** if it came out;
   - answer **Y** to "Start the bridge automatically".

That's it. From now on it starts by itself, hidden, whenever you log in.
To check on it, double-click the exe again: it will say it's already
running. To stop it starting automatically, open a terminal in that folder
and run `PaperMailBridge.exe uninstall`.

## B. Linux server (Docker)

The server needs Bluetooth: built in, or a cheap USB Bluetooth adapter. It
also needs to be in range of the printer, roughly within one room.

1. **Pair the printer once** on the server itself (not in Docker). Switch
   the printer on, then:

   ```bash
   bluetoothctl
   ```

   Inside `bluetoothctl`:

   ```
   power on
   scan on            # wait until the printer shows up, e.g. "MPT-II  86:67:7A:BC:30:CC"
   pair 86:67:7A:BC:30:CC    # PIN 0000 or 1234 if asked
   trust 86:67:7A:BC:30:CC
   quit
   ```

2. **Get the bridge folder** (`bridge/` from the repo: `bridge.py`,
   `requirements.txt`, `Dockerfile`, `docker-compose.yml`) and edit
   `docker-compose.yml`:

   ```yaml
   PAPER_MAIL_RELAY: "wss://…/device?token=…"     # your bridge setup code
   PAPER_MAIL_PRINTER: "bt:86:67:7A:BC:30:CC"     # the printer's address from step 1
   ```

3. **Start it:**

   ```bash
   docker compose up -d --build
   ```

   Check the logs:

   ```bash
   docker compose logs -f
   ```

   You want to see `relay connected` and `printer connected on bt:…`.
   Then send yourself a message from the messenger link.

### Linux server without Docker

```bash
python3 -m venv ~/paper-mail-bridge
```

```bash
~/paper-mail-bridge/bin/pip install -r requirements.txt
```

```bash
~/paper-mail-bridge/bin/python bridge.py setup
```

The setup can scan for the printer and pair it for you. At the end it offers
to install a systemd service so the bridge starts at boot.

## If something's off

| What you see | What to do |
|---|---|
| Messenger shows your printer with a **red dot** | The bridge isn't running, or its computer is off/asleep. |
| **Orange dot** ("printer switched off") | The bridge is running but can't reach the printer. Switch it on, charge it, or check paper. |
| Setup says "didn't recognise that code" | Ask Evan for a fresh code. |
| Prints come out blank | The paper roll is in upside down. The shiny side faces the print head. |
| Something else | Run `bridge status` (or `PaperMailBridge.exe status`). It shows where the log file is, and the log usually says what's wrong. |
