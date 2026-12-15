# Reduced motion

When the system asks for reduced motion, the sprites and the waiting text stop animating. The state tag is still readable.

## Sub-features

- `motion-reduced` sets the working sprite, the blinking waiting text, and the alert bounce to `none`, and still shows the working sprite and the worried eyes.
- `motion-restored` plays the working sprite's `bobw` animation when reduced motion is off.

## How to get to it (user POV)

- Turn on the operating system's reduced-motion setting, then open the popup.
- Turn it off and open the popup again.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.
- The demo cast has a working sprite on the playground.

- **Reduced.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive motion`. The first page emulates `prefers-reduced-motion: reduce` before load. The working sprite's animation name is `none`, the waiting label’s animation name is `none`, an alert's animation name is `none`, the worried eyes stay visible, and a working sprite is on screen. Evidence gains `motion.png`.
- **Restored.** The same drive opens a second page without the emulation. The working sprite's animation name is `bobw`.

## Gotchas

- Reduced motion has to be set before the page loads. Toggling it after paint is not this check.
- `body.paused` also freezes animations, when the window is hidden. This drive does not hide the page. Do not confuse that pause with reduced motion.
- One screenshot cannot show that an animation is running. The restored check reads the computed animation name.
