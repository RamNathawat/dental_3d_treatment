# Quick Update & Parameter Diagram

Hey Nevin,

I've just updated the site with the latest adjustments based on your videos this morning, along with the labeled diagram and quick answers to the couple of things you asked about from the guide.

---

First, here are quick answers to the two things you asked about from the guide:

- **Q: What does *"spatially overlapping candidates (`< 2.8–3.8 mm` apart in XZ) are merged"* mean?**
  On crowded lower front teeth, the auto-detector can occasionally drop two contact dots right next to each other in the same narrow gap. Any two dots closer than ~`3 mm` horizontally are merged into one so two wax blocks don't stack on top of each other.
- **Q: What is the `3°` draft angle?**
  Think of a slightly tapered cup or tray so it releases cleanly—`3°` is that slight release taper measured from the pull-off axis. Any tooth wall angled inward steeper than `3°` from the pull-off direction is treated as an undercut.

- **Q: Where do `s`, `b`, `h`, `ceilProfHA/HB`, `colRoofGuard`, `own`, and `proxMinH` sit on the teeth?**
  Here is the labeled diagram mapping all of them (along with `-0.28 mm` gingival seating and the `3°` draft angle) directly onto two teeth:

![Clinical Parameter Map — Local Coordinates, Boundaries & 3° Draft Angle](./diagrams/04-parameter-reference-map.jpg)

---

Here's what's updated on the site now for you to test:

- **Fixed pull-off axis across all stages:** You were right on this—per-stage auto-tilting is now off by default, so the pull-off axis stays locked from Stage 1 through the final stage and undercuts reduce naturally as the teeth align.
- **Contact plane rotation (`↻ Rotate Plane`, `-45°` to `+45°`):** Added a rotation slider and a `0°` reset button inside *Contact Joints & Tuning*. Clicking or dragging any marker automatically selects it in the slider so you or your assistant can twist a rotated premolar or molar plane straight into the gap.
- **Mid-stage & front-face blobs:** Tightened the pure-enamel undercut threshold (`+0.95 mm` on direct enamel faces) to help stop stray wax patches from showing up on flat upper posterior surfaces (Stages 5–6) and front incisors (Stages 14–17).
- **Posterior wall contact & shallow premolars:** Interior occlusal surfaces (cusps, ridges, and deep pits) keep the `-0.22 mm` clearance to help reduce specks, while the outer 1-voxel tooth-wall border sits tighter against both adjacent crowns (`+0.08 mm` embedded) to help close narrow edge gaps. Combined inward recess is also capped at `<= 35%` of local pocket depth so shallow premolar embrasures stay filled on both sides at default `0.65 mm`.
- **Central–lateral bounds:** Tightened anterior ceiling skew (`0.45 mm` down to `0.18 mm`), anterior mesiodistal reach (`1.38 mm` down to `1.24 mm`), and the anterior palatal gate to help reduce lingual bleed between centrals and recessed laterals.
