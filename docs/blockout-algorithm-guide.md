# Undercut & Blockout Studio — Technical Algorithm Guide

This document explains how the **Undercut & Blockout Studio** segments an arch, automatically places contact markers, detects undercuts along the path of insertion, and generates the 3D blockout wax around each contact. All millimeter values below are configurable parameters that can be tuned based on clinical feedback.

---

## 1. Tissue Classification & Per-Tooth Segmentation

Before placing markers or wax, the engine analyzes the 3D arch mesh on a `0.20–0.24 mm` raycast grid:

1. **Tissue Classification (Vertex Color + Geometry):** Every triangle in the scan is classified into one of three groups:
   - **Enamel (Teeth)**
   - **Gingiva (Gums)**
   - **Attachments** (detected separately so they can be masked out during wax generation)
2. **Per-Tooth Connected Components & Valley-Splitting:** Enamel triangles are clustered into individual tooth regions (`toothId`). When two crowded crowns touch in the scan mesh, a curvature/height valley-splitting pass separates them into distinct teeth. Tiny isolated mesh fragments (`< 80` triangles) are filtered out.
3. **Arch Ordering:** Each tooth centroid is projected onto the arch plane and sorted by angle around the arch focus point from right posterior to left posterior, giving an ordered list of adjacent tooth pairs `(Tooth A, Tooth B)`.

---

## 2. How Contact Markers Are Automatically Placed

![Auto Contact Marker Placement & Local Embrasure Frame](./diagrams/00-contact-marker-placement.jpg)

For every adjacent tooth pair `(Tooth A, Tooth B)` along the ordered arch:

1. **Crown Surface Sampling:** The engine samples triangle centroids from the middle-to-occlusal crown band of `Tooth A` and `Tooth B` (excluding the cervical root base and extreme cusp tips).
2. **Closest-Point Pair Search:** It finds the closest pair of surface points `(bestA, bestB)` between `Tooth A` and `Tooth B`. If the gap distance exceeds the interproximal threshold, the space is skipped (unless **Gap Filler** is enabled for wider diastemas).
3. **Marker Placement & Local Vectors:**
   - **Contact Point (`position`):** Placed at the 3D midpoint `(bestA + bestB) / 2`.
   - **Mesiodistal Tangent (`eS`):** The unit vector running from `Tooth A` toward `Tooth B`, projected perpendicular to the pull-off axis.
   - **Buccal–Lingual Normal (`eB`):** Computed as `cross(pullDir, eS)` and oriented outward away from the arch center (palate/tongue -> lip/cheek).
4. **Reconciliation & Deduplication:** Segmented tooth-pair contacts are prioritized over fallback height-valley contacts, and spatially overlapping candidates (`< 2.8–3.8 mm` apart in XZ) are merged to reduce duplicate markers on crowded lower incisors.

---

## 3. Path of Insertion & Raycast Undercut Detection

![Path of Insertion & Raycast Undercut Detection](./diagrams/01-raycast-undercut-axis.jpg)

1. **Parallel Raycast Survey:** The engine casts a grid of parallel rays (`0.20–0.24 mm` spacing) along the **Pull-Off Axis (`pullDir`)**—vertical (`0°`) by default on Stage 1, or tilted when **Auto-Axis** is active.
2. **Height of Contour (Survey Line):** For each `(u, v)` ray column, the highest enamel hit (`topH`) defines the survey line, while the gingival hit (`gumTopH`) records the underlying gum surface. Regions below the survey line along `pullDir` represent undercuts where a thermoformed aligner sheet can lock onto the cast.
3. **Auto-Axis Optimization:** On transitional/final stages (when Auto-Axis is enabled), the engine evaluates anterior–posterior (`tiltX`) and lateral (`tiltY`) pull-off angles to choose an axis that reduces total undercut depth across the arch for the configured draft angle (`default 3°`).

---

## 4. Where Wax Is Placed & How Boundaries Are Set

![Horizontal & Vertical Boundaries of Interproximal Wax Blockout](./diagrams/02-horizontal-vertical-boundaries.jpg)

Around each contact marker, the engine builds a local 3D coordinate frame `(s, b, h)` and collects all nearby enamel triangles from `Tooth A` and `Tooth B`:
- **`s` (Mesiodistal axis):** Centered at the contact seam (`s = 0`), reaching `±1.38 mm` on anteriors and `±1.54 mm` on posteriors (expanding slightly as thickness increases).
- **`b` (Buccal–Lingual axis):** Spans `±5.8 mm` on anteriors and `±9.5 mm` on posteriors so wider molars can be sampled across both buccal and palatal embrasures even if the contact marker sits closer to the buccal half.
- **`h` (Occlusal–Gingival axis):** Runs along `pullDir` from the gingival floor up to the marginal ridge ceiling.

### A. Horizontal Boundary (2D Convex-Hull Tangent)
- The local height span is sliced every `0.20 mm` along `h`.
- On each slice, the engine computes a **2D Convex Hull** across the buccal/labial points of `Tooth A` and `Tooth B` (`hullBuc`) and across their palatal/lingual points (`hullLing`). This creates the straight tangent line bridging the two adjacent crowns at that exact height.
- Both the initial 3D fill and the vertical pull-off extrusion pass are clamped to `hullLing(s, h) <= b <= hullBuc(s, h)`. This is designed to:
  - Keep wax contained inside the labial/buccal tooth contour rather than bulging outside the tooth surface.
  - Follow the gingival taper on proclined incisors instead of extruding a vertical ledge out past the gums.
  - Suppress seeding on smooth outer tooth flanks outside the embrasure valley (`|s| > 0.72 mm` where the pocket opening is minimal), helping reduce stray surface blobs.

### B. Vertical Boundaries (Ceiling & Gingival Floor)
1. **Upper Limit (Occlusal / Incisal Ceiling):**
   - Marginal ridge heights (`ceilProfHA`, `ceilProfHB`) are sampled along the proximal ridges of `Tooth A` and `Tooth B` and interpolated across the contact (`colLocalCeil`).
   - An enamel roof guard (`colRoofGuard`) targets a **`-0.22 mm` clearance** below posterior enamel surfaces (`-0.16 mm` on anterior incisal ridges) to help prevent tiny wax specks from poking through occlusal cusps, marginal ridges, or deep central pits/fossae.
2. **Lower Limit (Gingival Papilla Seating):**
   - For each `(s, b)` column, the engine queries the local raycast gum height (`own`) and extends the wax floor **`~0.28 mm` into the pink gingiva** (`own - 0.28 mm`).
   - A proximal floor bound (`proxMinH - 0.25 mm`, measured strictly within `|s| <= 1.25 mm` of the interproximal gap) aims to let wax reach the full curved gingival papilla on proclined anterior teeth while avoiding climbing up onto mid-facial gingiva or extending down to the print base plate.
   - Extending the solid volume slightly into the gum surface is designed to avoid hollow underside pockets during 3D printing and thermoforming.

---

## 5. Solid 3D SDF Build-Up & Thickness Control (`0.10–1.50 mm`)

![Wax Thickness Control & Solid 3D Build-Up](./diagrams/03-thickness-meniscus-sdf.jpg)

Rather than stretching a thin hollow skin over the gap, each contact blockout is built as a **3D Signed Distance Field (SDF)** on a **`0.16 mm` voxel grid** (`phi(s, b, h)`):

### What the 3D SDF Volume Actually Stores
Think of the local embrasure box as a tiny 3D grid of cubes (`0.16 mm` per step in `s`, `b`, and `h`). Every grid point stores a single signed number **`phi`** (in millimeters):
- **`phi > 0` (Positive):** Inside the solid wax volume.
- **`phi = 0` (Zero isosurface):** The exact outer surface of the wax.
- **`phi < 0` (Negative):** Outside the wax (empty air, occlusal clearance zone, attachment clearance zone, or below the gum floor).

### How Each Boundary Shapes the SDF
At every `(s, b, h)` voxel, the engine computes the signed distance to each clinical boundary and combines them using **`min(...)`** (logical 3D intersection, so a voxel is only inside the wax if it satisfies *all* boundaries at once):
- **Buccal & Lingual walls (`dBuccal`, `dLing`):** Distance inward from the 2D convex-hull tangent line (`effU - b` and `b - effL`).
- **Mesiodistal width (`dLon`):** Distance inward from the slice span `[sMinH, sMaxH]`. Inside the central contact crease (`|s| <= 0.45 mm`), lateral trim is `0.00 mm` so the wax meets both adjacent tooth walls directly, aiming to minimize narrow slits between wax and enamel.
- **Upper occlusal ceiling (`dTop`):** `min(colLocalCeil, colRoofGuard) - h`, holding wax below marginal ridges, cusps, and posterior pits.
- **Lower gingival floor (`dFloor`):** `h - colFloor`, anchoring the bottom of the solid volume `~0.28 mm` into the curved pink gingiva.
- **Attachment exclusion (`dAtt`):** Any detected attachment triangles carve a **`0.42 mm` exclusion sphere** (`d = min(d, distToAttachment - 0.42)`) so wax stays clear of attachment geometry.

### Thickness Slider, Pull-Axis Sweep & Surface Extraction
1. **Thickness Slider (`0.10 mm` -> `1.50 mm`):**
   - Maps to a normalized fill factor (`fillFrac` from `0` to `1`) controlling an inward meniscus dip (`dipMm`, up to `0.34 mm`, capped at `<= 42%` of local pocket depth and applied only in the open embrasure center):
     - **`0.10 mm` (Conservative):** Deeper inward concave curve in the center while keeping wall contact against both teeth.
     - **`0.60 mm` (Balanced Default):** Moderate concave fill seated inside the tangent line.
     - **`1.50 mm` (Maximum):** Fills up to the 2D convex-hull tangent line (`dipMm = 0`), designed not to bulge outward beyond the teeth.
2. **Pull-Axis Vertical Sweep:** A top-down pass propagates positive `phi` values downward toward `colFloor` along `pullDir` while remaining clamped inside `[hullLing, hullBuc]` and below `colRoofGuard`, filling vertical undercut pockets inside the embrasure.
3. **Scalar Relaxation & Island Pruning:**
   - 3 passes of active-voxel 3D scalar relaxation + a post-guard pass soften sharp voxel transitions in `phi`.
   - A 3D connected-component pass removes tiny disconnected positive-`phi` islands to help reduce stray wax crumbs.
4. **Surface-Nets & Taubin Smoothing:**
   - **Surface-Nets** extracts the closed triangle surface where `phi = 0`—because it extracts the boundary of a solid positive-`phi` volume, the resulting blockout mesh is a closed solid rather than an open shell.
   - **8 passes of Taubin smoothing** (`λ = 0.48`, `μ = -0.49`) smooth voxel facets while preserving overall volume.

---

## 6. Manual Marker Editing & Multi-Stage Continuity

- **Dragging a Marker:** Dragging a contact marker updates its buccal–lingual position (`contactOverrides`). For segmented tooth pairs (`toothIdA`, `toothIdB`), the engine automatically re-centers the mesiodistal origin (`s = 0`) onto the seam between the two teeth so shifting a marker adjusts coverage without losing the neighboring tooth.
- **Adding & Removing Markers:** **`+ Add Marker`** creates a custom contact point (useful for wide gaps or diastemas); **`- Remove Marker`** (or double-clicking a marker) disables an auto marker or removes a custom marker with Undo/Redo support.
- **Multi-Stage Continuity:** Stage 1's detected contacts serve as the reference anchor for `Stage 2..N` on the same arch. If a tight contact is momentarily missed on an intermediate stage, Stage 1's anchor is snapped to local enamel on that stage and carried over (restricted to the same arch quadrant). Stage 1 itself does not pull coordinates back from later expanded stages.

---

## 7. Quick Parameter Reference (For Clinical Tuning)

| Parameter | Current Value | Purpose |
| :--- | :--- | :--- |
| Raycast survey grid | `0.20–0.24 mm` | Resolution for height of contour (`topH`) and gum (`gumTopH`) |
| 3D SDF voxel size | `0.16 mm` | Resolution of the solid wax volume |
| Mesiodistal reach (`s`) | `±1.38 mm` (ant) / `±1.54 mm` (post) | Horizontal spread along adjacent tooth walls |
| Buccal–lingual window (`b`) | `±5.8 mm` (ant) / `±9.5 mm` (post) | Sampling span across narrow incisors vs. wide molars |
| Occlusal roof clearance | `-0.16 mm` (ant) / `-0.22 mm` (post) | Clearance below enamel ridges/pits to reduce occlusal specks |
| Gingival seating depth | `-0.28 mm` below `own` | Embeds wax into papilla to avoid hollow undersides |
| Thickness slider range | `0.10 – 1.50 mm` | Controls inward meniscus depth up to the tangent line |
| Attachment clearance | `0.42 mm` radius | Keeps wax clear of orthodontic attachments |
| Mesh smoothing | 8-pass Taubin (`0.48 / -0.49`) | Smooths voxel facets while preserving volume |
