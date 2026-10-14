/**
 * Module singletons of a raid, reset when the renderer switches rooms without a reload (docs/HEX_WORLD.md
 * §12.3: `camera`, `hud-commands`, `hud-panels`, `notice-lanes`, `world-events-marks`, `haptics`). The
 * React hudStore lives on; `writeLastRaidSeen` is not called on a hop. The camera rig itself belongs to
 * the camera system, whose dispose clears it with the old room's systems.
 */
import { clearTouchLook } from "./camera";
import { setHudCommands } from "./hud-commands";
import { clearHudPanels } from "./hud-panels";
import { holdBottomLane } from "./notice-lanes";
import { resetWorldEventsView } from "./world-events-marks";
import { resetHaptics } from "./haptics";

export function resetRaidSingletons(): void {
  setHudCommands(null);
  clearHudPanels();
  holdBottomLane(0);
  resetWorldEventsView();
  resetHaptics();
  clearTouchLook();
}
