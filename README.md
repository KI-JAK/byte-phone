# Byte phone app (no laptop at the event)

Two web pages that replace the laptop version (`main.py`, which still works
as a fallback):

| Page | Runs on | Does |
|---|---|---|
| `byte.html` | Mi Mix 2 on the dog, in **Fully Kiosk Browser** | Face, live camera view with boxes around people, people/visitor stats, person detection, visitor counting, auto-greetings. Plays all audio on the dog's Bluetooth speaker. |
| `master.html` | Operator's Android phone, in **Chrome** | Live stats + camera preview, **scene commentary**, **Quiet switch**, remote control (greet, mute, face mood, text), soundboard, music, robot arm (Bluetooth), push-to-talk AI. |

```
MASTER PHONE (hotspot + 4G)                        BYTE PHONE (on the dog)
  soundboard / music / AI voice  ──audio (WebRTC)──►  Bluetooth speaker
  buttons                        ──commands───────►  face, greetings
  live stats + preview           ◄─stats + camera──  camera + detection
  arm tab ──Bluetooth LE──► KI-ARM (ESP32-C3)
```

## What needs what

- **Detection, face, stats, greetings:** nothing. They run offline on the Byte phone.
- **Linking the two phones:** both on the same network (the master's
  hotspot) **plus internet for the first handshake**. That goes through PeerJS's
  free public server. Once linked, they talk directly, and the link
  survives the internet dropping. Re-linking after a restart needs internet again.
- **AI conversation and scene commentary:** internet (4G on the master) and an
  OpenAI API key. Canned lines and soundboard lines still play offline once
  they've been prepared (see "Scene commentary" below).
- **Arm:** Bluetooth from the master phone, in Chrome (not Fully Kiosk, not
  iPhone). No internet needed.

## One-time setup

### 1. Publish the `phone/` folder (HTTPS hosting)

Camera, Bluetooth and the offline cache only work on an HTTPS site. Free
option: GitHub Pages.

1. Create a new **public** GitHub repo (e.g. `byte-phone`). GitHub Pages on a private
   repo needs a paid plan. Nothing secret is in these files: the API key and
   pairing code are only stored on the phones.
2. Upload the **contents** of this `phone/` folder to it (skip `serve_local.py`
   and this README if you like).
3. Repo **Settings → Pages → Deploy from branch → main / root**.
4. After a minute it's live at `https://<account>.github.io/byte-phone/`.

### 2. Master phone (Android, Chrome)

1. Open the site in **Chrome**, pick a pairing code, tap **I'm the MASTER phone**.
2. Chrome menu → **Add to Home screen**, so it opens like an app.
3. Tap **Tap to start** and **allow the microphone**. This is needed for the AI, and also
   lets Chrome link to the Byte phone directly over the hotspot.
4. **Settings tab:** paste the OpenAI API key, then **Save AI settings**. The
   personality text is editable there too.
5. Note the **Byte phone address** shown in Settings, `.../byte.html?code=xxxxxx`.

### 3. Byte phone (Mi Mix 2, Fully Kiosk Browser)

1. Play Store: update **Android System WebView** (Fully Kiosk uses it; old
   versions can't run the detector).
2. Fully Kiosk settings:
   - **Start URL:** the Byte phone address from step 2.5
   - Web Content Settings: **Enable Webcam Access**, **Enable Microphone Access** (not
     used, harmless), **Autoplay Audio** ON
   - Device Management: **Keep Screen On** ON
   - (Optional) Kiosk mode, so visitors can't leave the page
3. Pair the **Bluetooth speaker to this phone**, since it travels with the dog.
4. Open the page once **with internet**. Everything (about 35 MB: detector model,
   greetings) is then cached and works offline.

### 4. Robot arm firmware

Flash `KI_09_ARM_16_11_25/KI_09_ARMRECEIVER_BLE/` to the arm's ESP32-C3
(board: ESP32C3 Dev Module; library: ESP32Servo). It's the same arm code plus
Bluetooth. Your ESP-NOW button controller keeps working alongside it. The
sketch uses 95% of the default flash partition. If you add much more code,
switch to Tools → Partition Scheme → "Huge APP".

## At the event

1. Master phone: turn on **hotspot** (with mobile data), open the Byte Master app,
   tap Start.
2. Byte phone: connect to the master's hotspot. Fully Kiosk opens Byte.
   The green dot (top-right of the Byte screen) means it's linked to the master.
3. Arm (optional): Arm tab → **Connect arm** → pick **KI-ARM**.
4. Commentary: Live tab → **Commentary: on**. Before the event, while you have
   internet, tap **Settings → Prepare offline lines** once.
5. AI conversation (optional, for quieter moments): AI tab → **Start AI**. Hold the big button, hold the master phone
   close to the visitor, and let go when they've finished. Byte answers on the dog's speaker.

Keep the master app in the foreground. Android may pause it in the
background, which stops the audio and AI.

### Master tabs

- **Live:**
  - **🤫 Quiet** (top): one tap silences everything (commentary, greetings, sounds,
    music, AI). Use it while the panel next door is talking.
  - **🔈 Sound plays on:** tap to switch between **Byte phone** (speaker on the dog),
    **This phone** (the master's speaker, or a Bluetooth speaker paired to the master)
    and **Both**. Greetings, commentary, sounds, music and AI all follow it. Byte's mouth
    still moves in every mode.
  - **Commentary:** on/off, **💬 Comment now**, and a log of what Byte said and why.
  - People now, total visitors, Byte battery, camera preview, greet, mute,
    auto-greet, show/hide camera on the face, volume, face mood, custom text, reset count.
- **Sounds:** soundboard. Tap to play on Byte. It comes with the set lines (Too loud,
  Hello, Come visit, Goodbye, Bark) in Byte's commentary voice, plus the original greetings.
  **+ Line** adds a new spoken line by typing it. **+** adds an audio file from the phone.
  **Edit** → tap a pad to rename it, change its words, delete it, or **link an arm move**
  (e.g. "Hello" plus a "Wave").
- **Music:** add MP3s from the phone and play them on Byte's speaker. The music
  automatically dips under voice (AI, sounds, greetings).
- **Arm:** a slider and −/+ buttons per joint (base, elbow, gripper), Home, a big **STOP**.
  **✋ Open / ✊ Close gripper** move only the claw. "Gripper open" and "Gripper close" can
  also be used as steps in moves and on soundboard pads.
  **Pose speed** (default 40%) sets how fast the arm travels to poses, moves and Home.
  In a move, each hold time starts once the arm has arrived.
  **Poses:** move the arm, then "Save current position as pose". ⟳ overwrites a pose
  with the current position. **Moves:** a sequence of poses with hold times
  ("Wave" comes built in). The AI can also run moves ("wave at them").
- **AI:** push-to-talk, and **Make Byte say something** (types a line for Byte to
  say in its voice), plus a transcript.
- **Settings:** pairing code, Byte address, commentary and voice settings, OpenAI
  key/model/voice/personality for the conversation AI, "Also play on this phone" (for testing).

## Scene commentary

Byte looks around and makes short, cheeky comments about the scene, with no
microphone involved. It's built for loud halls where conversation doesn't work.
Same OpenAI approach as FLEXDROID.

```
every ~25 s (or "Comment now")
  Byte phone takes a photo (640 px, memory only)  →  master
  master → gpt-4o (low detail): photo + personality + last lines  →  one line, max ~15 words
  master → OpenAI speech (gpt-4o-mini-tts, voice + style)  →  plays on Byte's speaker
```

- **Doesn't talk over anything:** it waits if a greeting, sound or AI reply is playing.
- **Nobody in view:** no photo is sent (saves money). Depending on the setting, Byte either stays quiet or
  says a canned call-out every third turn ("Is anyone there?").
- **No repeats:** the last 10 lines go into the prompt, and an exact repeat is replaced by a canned line.
- **Backstop for personal remarks:** if a generated line mentions clothing, hair, age,
  gender words and so on, it's thrown away and a canned line plays instead. The log shows
  "AI line rejected".
- **Offline fallback:** if the internet or OpenAI fails, a canned line plays from the phone.
  This only works after **Settings → Prepare offline lines** has been run once with
  internet. Run it again after changing the voice, or after adding or editing canned or soundboard lines.

**Editable files** (on the published site; edit, upload, and phones pick them up):

- `prompts/commentary_prompt.txt`: Byte's personality and rules.
- `prompts/canned_lines.txt`: the fallback lines.

Both can also be overridden on the master phone (Settings → Commentary). "Back
to file defaults" returns to the files. The same Settings section has the interval, the
vision and speech models, the voice (audition voices at openai.fm), and the voice style
(how the voice should be performed: puppy-ish by default).

**Privacy / GDPR:** photos exist only in memory for the few seconds the request takes.
They're never saved or logged, and only the generated text appears in the log.
There's no face recognition or identification. The photo **is sent to OpenAI** for
processing, so the "camera in use" sign at the stand should say so, and check OpenAI's
API data-retention terms for your privacy note.

**Cost:** one low-detail image and one short speech clip per comment, and nothing when
nobody's in view. Keep an eye on usage on the OpenAI dashboard after the first day.

### On the Byte phone itself

Long-press the **top-left corner** for 1.5 s to open the operator menu: greet, mute,
hide camera, auto-greet, reset visitors, reload, change pairing code. Works without the master.

## If the remote control stops connecting

**Byte keeps working without the master.** Face, camera, detection, visitor count
and auto-greetings all run on the Byte phone. So a lost link is never an
emergency: the show carries on while you fix it. For greet, mute or reset
in the meantime, use the Byte phone's corner menu (long-press the top-left corner).

### How to tell what's wrong

| Where | Linked | Not linked |
|---|---|---|
| Byte screen, top-right dot | green | grey |
| Master header | "Byte online" (green) | "Byte offline" (red) |
| Master Live tab, line under the stats | Byte's state, camera, detector | `Waiting for the Byte phone… code xxxx · server: …` |
| Byte corner menu, bottom line | `master: connected` | `master: not connected · server: …` |

The **server** part tells you whether that phone reached the free PeerJS
signalling server it uses to find the other phone:

- `ready`: this phone is fine. The problem is the other phone, or the network between them.
- `connecting to signalling server`, or `error: network` / `server-error` / `socket-error`:
  this phone has **no internet**. It retries on its own every few seconds.
- `error: unavailable-id`: the server still remembers this phone from before a
  reload. It clears itself. Wait about a minute, and **don't keep reloading**,
  because each reload restarts the wait.

### Quick fix (try in this order)

1. **Check the code matches.** The pairing code is on the master's Live tab and in
   the Byte corner menu. They must be identical.
2. **Wake up the master.** The master app must be **open, on screen, and started**
   (Tap to start done). Android pauses Chrome when it's in the background or the
   screen locks, and the link drops after about 7 s. Bring it back to the
   front. It reconnects on its own within a few seconds.
3. **Check the master has internet.** Mobile data must be on, not just the hotspot.
   Open any website in another Chrome tab to check.
4. **Check the Byte phone's Wi-Fi.** It must still be on the master's hotspot. Phones
   sometimes jump back to a saved network such as venue Wi-Fi, or disconnect when the hotspot
   restarts. Open Android Wi-Fi settings on the Byte phone and reconnect.
5. **Wait 30 seconds.** Both pages retry on their own (Byte every 3 s). After a
   reload or a network change, it can take up to a minute.
6. **Reload, master first.** Reload the master page and tap Start. Then, on the Byte
   phone, use corner menu → **Reload**. Then wait a minute (see `unavailable-id` above).
7. **Restart the hotspot.** Turn the master's hotspot off and on, make sure
   the Byte phone rejoins it, then do step 6.

### If it still won't connect

- **The microphone was refused on the master.** Without mic permission, Chrome hides
  the phone's real network address and the direct link over the hotspot can fail.
  Chrome → site settings for the Byte site → Microphone → Allow, then reload.
- **The network blocks phone-to-phone traffic.** Venue and guest Wi-Fi often block
  devices from talking to each other ("client isolation"), so use the master's hotspot or
  your own pocket router. Both phones must be on the **same** network.
- **The PeerJS public server is down.** This is rare, but it's a free service with no guarantee.
  Both phones then show a server error even though they have internet. Byte keeps running
  on its own. For remote control, fall back to the laptop version (`main.py`,
  see the main README).
- **The link is up but there's no sound.** Check the Byte volume and mute on the Live tab, that the
  speaker is paired to the **Byte** phone, and that the Byte phone's media volume is up.
  If Byte shows "Tap to start", tap it once, then turn on Fully Kiosk's
  **Autoplay Audio** so it doesn't happen again.
- **The link is up but there's no camera preview.** Live tab → turn "Preview here" on. Not having a preview
  doesn't affect anything else.

### Arm won't connect

- The arm must be powered and running the **BLE** firmware (`KI_09_ARMRECEIVER_BLE`).
  The original receiver has no Bluetooth.
- Only **Chrome on Android** can use Bluetooth. Fully Kiosk and iPhones can't.
  Android's Bluetooth and Location must both be on.
- If the arm drops mid-show, the master retries every 3 s on its own, and the arm
  stops where it is in the meantime. If that doesn't work, tap Disconnect, then Connect arm again. As a last
  resort, power-cycle the arm. The ESP-NOW button controller always works as a backup.

### Commentary isn't talking

The status line under the Commentary buttons and the log say why:

- **"Paused: Quiet is on":** tap the Quiet button at the top of the Live tab.
- **"Nobody in view, waiting":** working as intended. Use **Comment now** to force one.
- **Log says "canned (offline: …)":** OpenAI couldn't be reached. The text after
  "offline:" gives the reason (no internet, wrong key, no credit).
- **Log says "Could not comment: …"** and nothing plays: there's no internet and no
  prepared offline lines. Run **Settings → Prepare offline lines** next time you have internet.
- **"no photo from Byte":** the Byte phone's camera isn't running. Check the Byte
  screen and reload it from its corner menu.

### AI won't start

- The error appears in the AI tab's conversation box.
- It needs internet on the master and a valid OpenAI key in Settings with credit on the account.
- If it drops, tap **Start AI** again. The rest of the app is unaffected.

## Updating

After changing files, upload them to the GitHub repo again. Each phone picks up
the new version on its **second** reload (the first reload serves the cached copy
and downloads the update in the background). If you rename or remove files,
bump `CACHE` in `sw.js`.

## Testing from the laptop before publishing

```
venv\Scripts\python phone\serve_local.py
```

Then on phones on the same Wi-Fi, open `https://<laptop-ip>:8443/` and tap
through the certificate warning. The offline cache doesn't work on this
self-signed setup, and the master's Bluetooth may refuse it. Use the published
site for the real thing.

## Tunables

Top of `byte.js` (`CFG`): detection confidence, detections per second (lower is
cooler and gives longer battery), greeting hold/cooldown/min-gap, the visitor-zone line,
mirroring. These match `config.yaml` in the laptop version.

## Known limits / things to check on the real hardware

- **Mi Mix 2 speed and heat:** tested at ~9 detections/s on the laptop's GPU.
  Check the master's Live tab on the real phone. If it runs hot, lower `DETECT_FPS`.
- **Hotspot linking:** not yet tested on the real phones. Test it early. If it
  fails, see "If the remote control stops connecting" above.
- **AI from the browser:** the master calls OpenAI directly with the key stored on
  that phone. Fine for your own device, but don't hand that phone to visitors with
  the Settings tab open.
