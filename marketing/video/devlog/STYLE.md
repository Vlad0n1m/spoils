# SPOILS devlog series — shared style (3 videos)

First-person story of a solo dev (Vlad) building SPOILS. Real, not synthetic: real screenshots, real numbers, real gameplay.

## Format
- 1080×1920, 60 fps, 55–80 s, H.264 MP4 < 80 MB, loudness about −14 LUFS.
- Text and key visuals inside the safe zone x 60–1020, y 220–1500 (TikTok / Shorts UI on the right and bottom).
- English only. Burned-in word-by-word captions: Luckiest Guy, white with a black stroke, active word lime #CCFF00.

## Layer 1: background (whole video)
- Montage of real fight footage, cut every 2–3 s on the beat. Sources:
  - videos/spoils-tiktok-01/assets/footage/ and footage-v2/ (brawl, clutch, ambush, boss, death, looted, exfil...)
  - videos/spoils-tiktok-02/assets/footage/raw/ (boss fights, native vertical)
- Heavy gaussian blur (~25 px) + darken to ~45 % + slight lime/teal grade, so overlays read.
- "Unblur punch": 3–4 times per video the background goes sharp for 0.5–1 s on a big moment (a kill, a boss), then blurs back.

## Layer 2: overlays (the story)
- Screenshots in floating cards: rounded 28 px, black 4 px outline, soft shadow. They slide or pop in with a spring (slight overshoot), get a slow 3 % push-in, and exit with a whip.
- Highlight what matters on a screenshot: animated lime marker box, arrow, or zoom into the region (crop zoom 1.6×).
- Big kinetic headlines (Luckiest Guy, black outline), numbers as rolling counters, dates as stamp tags.
- Brand: lime #B8FF4A, gold #ffd447, dark #090b08 / #141a29, chunky "Brawl Stars" UI feel.
- VFX: impact frame + small screen shake on stamps, light grain, chromatic flicker on hard cuts, speed lines on whips. Nothing cheesy, no stock-gradient look.

## "How to support us" block (identical in every video, 8–10 s, right before the end card)
- Lives as one reusable piece in marketing/video/devlog/support-block/ (support-block.mp4 with alpha or a 1080×1920 clip,
  plus its VO line). The first agent that needs it builds it; the others reuse it as is.
- Content: a real screen capture of idosgames.com made with Playwright, NOT logged in, English UI, inside a phone-style frame:
  open idosgames.com → click search → type "SPOILS" → the SPOILS game appears → open it → the game page.
  On the game page an animated cursor/tap moves to Like (button pulses, "+1 Like" pops) and to "Follow game"
  (button flips to "Following"). These two taps are animation only — NEVER really click Like/Follow or sign in.
- Title over it: "HOW TO SUPPORT US". Lower third: idosgames.com/app/8YECHSD4.
- VO: "Want to help? Search SPOILS on iDos Games, hit Like and Follow. It takes ten seconds."

## Audio
- Voice: AI voiceover, same as previous SPOILS videos: local Kokoro TTS, voice `am_michael`, speed 1.12, one file per line
  (earlier made with `npx hyperframes tts`; you may use that CLI or the `kokoro` Python package — only for TTS).
- Music: videos/spoils-tiktok-02/assets/music/track.mp3 (already used in our published videos), ducked under the voice.
- SFX: videos/spoils-tiktok-02/assets/sfx and apps/web/public/sfx on every pop, stamp, counter and whip.

## Pipeline
Build each video as ONE self-contained HTML/JS composition where every frame is a pure function of time
(`renderFrame(t)` / `seek(t)`). No Date.now, no unseeded Math.random, no CSS transitions or requestAnimationFrame.
Capture frames with Playwright (Chromium), encode with ffmpeg, mux the audio with ffmpeg.
Video background clips: pre-render the blurred background montage with ffmpeg first, then play it as a <video> that seeks
to t (or composite it under the overlay frames in ffmpeg).

Review loop before the final render:
1. A beat map of the music (librosa) → cut points.
2. 4 key stills (hook, a mid scene, numbers, end card) → check them yourself.
3. Full render → contact sheet (ffmpeg tile, 1 frame per second) → score 1–10 on hook, readability on a phone, motion,
   variety, brand, sync. Fix the 3 worst points, re-render. Stop when everything is 8+ or after 3 rounds.

## What the viral Claude-made videos do (Oct 2026) — follow it
Sources: Lukas Margerie "How to Make Insane Motion Graphics With Opus 5.5" (youtu.be/747ZnEtsRbg), Chase AI "Claude Now Does
Video" (youtu.be/rscb1DgJtNg), MoSidd "Vox-Style Motion Graphics with Claude Code" (youtu.be/7wuYBfE131U),
RandomAI "Opus 5.5 Is INSANE at Motion Graphics" (youtu.be/OIAWkkSO4WY), github.com/howseen-ai/claude-motion-design.
If you can, watch 2–3 of them (or read their descriptions/transcripts) before you start, and use the skill repo's
pipeline as a reference (do not install it globally without asking).

1. Director's brief first (BRIEF.md): purpose, audience, VO script, shot list with timings, which real asset each shot uses,
   transitions. Only then code.
2. Style reference: pick 2–3 frames from our published videos (videos/spoils-tiktok-02/renders/, videos/youtube-channel/)
   as the look to match. Real assets only — never invent UI screens or fake app screenshots.
3. Motion rules (anti-generic):
   - no centered text on a plain gradient; every shot has a layered composition (background footage + card + type + accent);
   - vary the layout every shot (left/right/top card, full-bleed zoom, split, counter) — never the same layout twice in a row;
   - everything moves: no static frame longer than 0.6 s (slow push-in, parallax, drifting particles at minimum);
   - springs with a slight overshoot for entrances; fast-in/slow-out for exits; motion blur on anything crossing > 200 px/frame;
   - one focal point per moment; dim/blur everything else.
4. Sync: cut on beats from the beat map; put the biggest visual hit on the music drop; time card entrances and highlights
   to the VO words (word timestamps from the TTS or a forced aligner); SFX exactly on visual impacts and audio peaks.
5. Phone readability: headlines ≥ 90 px, body ≥ 48 px, captions ≥ 64 px; max ~6 words on screen at once besides captions;
   no text overlapping other text; contrast ≥ 4.5:1 over the blurred background.
6. Critique loop (as the creators do): contact sheet → score 1–10 on hook, readability, motion, variety, brand, sync →
   fix the 3 worst → re-render only those seconds. Be harsh: "would I stop scrolling for this?"

## Rules
- Use only facts from FACTS.md. If a fact you want is not there, leave it out.
- Never say "bots", never promise earnings, never show USD amounts as something the viewer will earn.
  Contest prize screenshots may appear as they are (they are the contests' own pages).
- Work only inside your own video folder (and marketing/video/devlog/support-block/ for the shared block). Read anything in the repo; never edit apps/, deploy/,
  knowledge/ or config. Do not post or upload anything.
- Stop and ask before installing global tools or spending money on any service.
