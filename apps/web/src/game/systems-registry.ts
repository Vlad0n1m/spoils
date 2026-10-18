/**
 * The plug-in systems the renderer creates for every battle (systems.ts contract). Order matters
 * only for drawing into the same layer (earlier = below): weather sits under the screen-space
 * indicators, the full map draws on top of everything in the screen layer.
 */

import { createGameAudioSystem } from "./audio/game-audio";
import { createBossHudSystem } from "./boss-hud";
import { createCameraSystem } from "./camera";
import { createKillPopSystem } from "./combat-fx";
import { createCinematicSystem, createHitmarkerSystem, createLowHpSystem } from "./cinematics";
import { createDamageEdgeSystem } from "./damage-edge";
import { createAmbientSystem, createWorldFxSystem } from "./effects";
import { createWeatherSystem } from "./env/weather-fx";
import { DamageArcSystem } from "./entities";
import { createGrenadeSystem } from "./grenades";
import { createHapticsSystem } from "./haptics-system";
import { createMapOverlaySystem } from "./fullmap";
import { createIntroSystem } from "./intro";
import { createPartySystem } from "./party";
import { createQuestMarksSystem } from "./quest-marks";
import { createCommsSystem } from "./comms-system";
import { SoundVizSystem } from "./sound-viz";
import { createWorldEventsSystem } from "./world-events";
import { createWildlifeSystem } from "./world-fx-wildlife";
import { createObjectivesSystem } from "./objectives";
import { createGatesSystem } from "./gates-system";
import { createWipeEscapeSystem } from "./wipe-escape";
import { createFeedTickerSystem } from "./feed-ticker";
import type { SystemFactory } from "./systems";

export const SYSTEM_FACTORIES: readonly SystemFactory[] = [
  // Rain / splashes / fog banks / dusk grade (ground + worldTop) and the lightning flash (screen).
  () => createWeatherSystem(),
  // Blood decals (ground), shell casings + footstep / roll / body-fall dust (worldFx).
  () => createWorldFxSystem(),
  // Weapons v2: hand grenades in flight, warning rings, the touch throw preview (worldFx) and the
  // explosions (worldTop).
  () => createGrenadeSystem(),
  // Pollen / motes by day, fireflies at night, leaves near forest, butterflies over meadows (worldTop).
  () => createAmbientSystem(),
  // Birds flushing out of trees at shots, booms and our own running past (worldTop + wing sound).
  () => createWildlifeSystem(),
  // Look-ahead, recoil kick, close-shot shake; the renderer reads its CameraRig. Draws nothing.
  () => createCameraSystem(),
  // Low-HP heartbeat vignette, screen layer, under every indicator.
  () => createLowHpSystem(),
  // Red arc toward whoever hit the local player (HitMsg.fa), screen layer.
  () => new DamageArcSystem(),
  // …and a red wedge on the screen edge in that direction, screen layer.
  () => createDamageEdgeSystem(),
  // Sound ring around the local player (ev.snd), screen layer, above the damage arcs.
  () => new SoundVizSystem(),
  // Crosshair hitmarker on dealt hits / kills, screen layer.
  () => createHitmarkerSystem(),
  // "MARAUDER DOWN" / "+name" kill pop with a streak counter, screen layer.
  () => createKillPopSystem(),
  // Party mates: chevron / ghost ring / × in view, arrows with name + distance at the screen edge
  // (under the intro card, the cinematics, the boss bar and the full map).
  () => createPartySystem(),
  // First raid: red quest markers over the target / at the screen edge, the quest marks of the maps.
  () => createQuestMarksSystem(),
  // Party pings (pin / edge arrow), emote bubbles over heads and the ping / emote wheel.
  () => createCommsSystem(),
  // Drop-in title card (zone, time, weather, extract countdown) + intro zoom, screen layer.
  () => createIntroSystem(),
  // Extraction letterbox / stamp / auto-sell total and the death cam, screen layer.
  () => createCinematicSystem(),
  // Boss bar (screen layer), boss alert sting and boss-turf tension swell (loot economy v4).
  () => createBossHudSystem(),
  // WORLD v6 supply drops / hot zones / fight signals: ground circles, crate flare, event toasts.
  () => createWorldEventsSystem(),
  // In-raid objectives: locked gates / bars, crack dials, channel bars, objective toasts, clue circles.
  () => createObjectivesSystem(),
  // Hex tiles (WP-9): gate zones and labels, personal gate state, C2S.GATE on Interact, neighbour prefetch.
  () => createGatesSystem(),
  // Hex tiles (WP-9): the wipe arrow toward the safest exit (screen layer, under the full map).
  () => createWipeEscapeSystem(),
  // Full map (M) and the zone toast; drawn last so the opened map covers the indicators.
  () => createMapOverlaySystem(),
  // Positional audio, ambience, own-action cues. Draws nothing.
  () => createGameAudioSystem(),
  // Vibration on phones (damage, hits, kills, loot, extraction, low HP, wipe warning). Draws nothing.
  () => createHapticsSystem(),
  // WP-14 (HW §11.1): the raid ticker's lines from ev.ticker into the HUD's <FeedTicker/> (feed-ticker.ts). Draws nothing.
  () => createFeedTickerSystem(),
];
