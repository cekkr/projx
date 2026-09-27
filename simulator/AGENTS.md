# AppX Simulator — Agent Reference

Scope: everything under `simulator/`. Read the root [`AGENTS.md`](../AGENTS.md) first.

The **simulator** is a development tool, never shipped. It stands in for the parts of a real party that are not built yet or cannot be tested at a desk:

- **A venue:** a 400 × 300 m hill with a few metres of relief, the DJ booth's PA, ten speaker phones, a floor reference device, reflecting surfaces (echo sources), buildings and walls (a club house, a container row, a tent), noise sources, and air (temperature, humidity).
- **Acoustics:** propagation delay, spreading, ISO 9613-1 air absorption, knife-edge diffraction over the hill, a ground bounce with frequency-dependent ground impedance (Delany–Bazley), first-order reflections off reflectors and facades, and loudspeaker directivity. Buildings and walls pass sound through their walls (mass law), over their roofs and around their corners (ISO 9613-2 barrier attenuation). Every path has its delay, level, phase, and departure and arrival directions, all depending on frequency. Moving devices stretch what they send and hear (Doppler).
- **Devices:** each loudspeaker has a band-pass response, soft clipping (phones play no bass, some barely reach 17–20 kHz, and they distort), an axis that can point anywhere (up included), and a pattern that narrows with frequency (P2P model §5.1), with one aperture or separate horizontal and vertical ones. Two phones play through Bluetooth speakers a couple of metres away, with the link's latency and codec cut (one SBC, whose cut removes the announce band). Each microphone has a high-frequency roll-off.
- **Guests' loudspeakers:** a catalogue of kinds a phone can play through, over Bluetooth or a cable ([`speakers.ts`](src/world/speakers.ts)): a mini speaker, a 360° speaker, a party boombox, an active PA top with a horn, a column array, and a subwoofer, each with its power (music level at 1 m), passband, and aperture (−6 dB coverage, horizontal × vertical). A placement aims one by a direction vector or an azimuth, tilts it, and sets its owner's volume. The **garden** scene (`--scene garden`) puts one of each on a lawn, aimed with, across, and against the PA's flow; the **sweep** ([`coverage.ts`](src/world/coverage.ts)) measures one at a time against the PA by kind, power, aperture, aim, and distance.
- **Calibration:** a prototype of [`PROTOCOL.md` §7](../docs/PROTOCOL.md#7-automatic-calibration--planned), in two modes:
  - `probe`: every device emits the same chirp in its own time slot.
  - `announce` (default): devices sound **coded announces** in a few shared slots, and each microphone tells them apart by code (P2P model §12 and §16). Codes and slots come from a graph colouring. A sounding device cancels its own announce before listening.
  - Every recording is rendered with noise, and signals are detected with the `appx-dsp` cross-correlation kernels (its reference bank for announces). A microphone that moves, or hears a moving device, reads its recording at candidate rates with the `dsp` resampler first (P2P model §53). The estimators recover distances, output latencies, source levels, positions and directions, the §3 alignment, and the §9 observations. Everything is scored against the ground truth, including which speaker each detection was attributed to.
- **Output check (P2P model §52):** each device sounds one soft chirp per §9 band through the route it plays through. Its own microphone and its neighbours measure the route's latency, the bands it plays, per-band levels (per-band relevance for §9), audible-band timing for routes the announces cannot use, and the loudspeaker's axis.
- **PCM experiment:** [`PCM_EXPERIMENTS.md`](PCM_EXPERIMENTS.md) documents a local track rendered into every simulated microphone, with 20.1–22.5 kHz pairing signals, audible output checks disabled, false-positive controls, the real helper planner, accepted-speaker program playback, and audible-band leakage measurements. This optional experiment does not change the default calibration or the dashboard's listening model.
- **Codec experiment:** [`CODEC_EXPERIMENTS.md`](CODEC_EXPERIMENTS.md) measures SinWhisky (the `dsp` kernel) as the upsampler of a decimated stream, as a predictor, and as a timing refiner for a program correlated at a low rate. It also measures the experimental SWC codec against Opus (WebCodecs in the DJ app's Electron, optional). The subjects are a synthetic dance loop and an optional local excerpt, with WAV files to listen to. Tool only; no contract changes.
- **Spatial alignment end to end ([`PROTOCOL.md` §9](../docs/PROTOCOL.md#9-spatial-alignment-plans--implemented-first-slice)):** after each round every booth device reports to the party's planner (the embedded helper by default), verifies and acknowledges its plan, and ramps to the accepted delay and plays its band gains (the appointment field of P2P §56: intruders are equalized per band). The `planned` playback (maps, listening) and the "Where §9 aligned" table show the result against the truth, judging which speakers are audible together under those gains.
- **Speaker weights (P2P model §51):** with `weighting: 'follow'` only leaders are planned. Followers play in step with the leaders' flow at their own microphones, in time and in level, with no plan and no clock sync. Islands (too far from any flow) and groups (crowds) are planned.
- **Phones running the real mobile UI:** `mobile-ui/www` is served unchanged, with a simulated native bridge that answers the planned `party.*` methods ([`BRIDGE.md` §4](../docs/BRIDGE.md#4-planned-party-discovery)) for a chosen scene phone.
- **The DJ app:** an embedded helper from [`node/`](../node). The DJ app connects in **Remote helper** mode, and its party takes over the booth PA. Simulated phones then discover it and join it through the reach rule ([`PROTOCOL.md` §8](../docs/PROTOCOL.md#8-nearby-discovery-and-reach--planned)).
- **A garden party (`--scene garden`):** the PA and ten phones, eight of them playing through the catalogue's speakers, rendered like the hill (announces, output checks, the helper's planner).
- **A festival at scale (`--scene festival`):** one stage PA and 130 phones in groups of friends, from the dance floor to a parking lot 1 080 m away (beyond the 3 s budget), with two crowded cell masts. Calibration there is the **oracle** (true first arrivals with the measured errors), so 130 devices plan in milliseconds.
- **The booth (`--scene booth`):** the PA, the DJ laptop, a floor reference, and four phones within 50 m, placed so the laptop's Bluetooth seed reaches them one, two, and three hops away (a chain: laptop → `b1`/`b2` → `b3` → `b4`). Delivery is `hybrid` over datagrams through one busy mast. It is the scene to drive with several phone apps at once (two iOS, two Android) and watch the modelled mesh carry the program between them; the phones' radios are not involved (no app has a Bluetooth stack yet).
- **Program delivery ([`PROTOCOL.md` §10](../docs/PROTOCOL.md#10-delay-budget-live-zone-and-hybrid-delivery--planned-planner-side-implemented), Planned in product):** Opus frames to every phone over a crowded cell (queueing, loss, TCP retransmission and head-of-line blocking, or datagrams; handovers) and over a Bluetooth mesh (the DJ laptop's seed, repair, offload to elected feeders). Each phone's delivery bound becomes its §9 window minimum; the planned delays are then played through a crowd rush, and freezes counted. Every mode and transport is compared in process.
- **Listening:** the dashboard plays a track as a listener at any point hears it: every playing speaker's paths there (direct, diffracted, through and around structures, the ground bounce, echoes) with its planned delay, its level in each §9 band, and where it comes from, rendered as stereo impulse responses ([`auralize.ts`](src/world/auralize.ts)), with each phone muted while its §10 delivery run is frozen. Tracks stream from a local file the simulator was started with (`--music <file>`, any length: an album of an hour and a half plays and seeks), random Apple Music previews (30 s, fetched only on request), or a file picked in the browser. Switch between the plans, the PA alone, and no alignment, and mute any speaker, to hear what AppX adds and where it echoes.
- **Reference maps:** `npm run maps -w appx-simulator` draws the seeded scenes, calibrated and planned as in [`RESULTS.md`](RESULTS.md), into [`docs/graph`](../docs/graph/README.md): sync spread, echo risk, level regulation, tone and the calibration round on the hill; echoes and level in the garden; who plays at the festival (PNG); and the sound fronts with and without §9, the festival's wavefront, and the garden's guests joining one by one (GIF).
- **A dashboard:** a map with terrain contours, structures, and every loudspeaker's axis (a ring for one facing up, dashed for down) and Bluetooth speaker; sync-spread, echo-risk, level, tone, and sound-direction overlays; party reach circles; draggable devices; the selected phone's screen; calibration, weighting, output-check, Doppler, air, and clock-sync settings; the calibration report with each device's plan and weight; the output check per device; and the alignment at every measuring microphone.

**Status:** implemented and tested (`npm run check -w appx-simulator`), and verified in a browser preview. The acoustic model is a first-order engineering model, not a room-acoustics solver. Its results guide design decisions; they do not certify an installation.

## What it has shown so far

These findings come from the default hill scene, except "Delivery and scale", which come from the festival, and "Guests' loudspeakers", which come from the garden and the sweep. Re-check them after changing the model.

- **Near-ultrasonic probes are short-range.** Air absorbs about 0.38 dB/m at 19 kHz. A phone's 72 dB probe reaches about 50 m in quiet air, and less with music. The 100 m reach rule of §8 is longer than that, so far phones join but stay silent ("Tuning in to the room…").
- **GCC-PHAT fails outdoors.** Whitening every bin discards the matched filter's time-bandwidth gain (about 20 dB for 50 ms × 2 kHz). The default detector is therefore a band-limited matched filter with a noise-floor (CFAR) threshold. PHAT stays selectable for comparison.
- **The DJ's microphone cannot hear phones next to a PA.** The PA's own music buries the phones' probes there, even after the program cancellation that every device can apply because it knows the audio. PA pairs therefore use **one-way** ranging from the PA, where the DJ app holds the reference clock. Two-way ("BeepBeep") ranging is used between phones, and it cancels clock offsets and output latency.
- **Coarse location removes false detections.** A range that disagrees with the GPS distance by more than 4σ (at least 15 m) is rejected. This is §7's "location seeds the acoustic search".
- **Clock sync, not acoustics, limits alignment.** Two-way ranging reaches a few centimetres. The spread left at the listening point is the phones' §2 clock-sync residual, set to ±1.4 ms in the scene.
- **Alignment for one point echoes elsewhere.** Delays chosen for the dance floor make copies arrive more than 50 ms apart across most of the hill (see the echo-risk overlay). §9 aligns per zone instead: only where speakers are measured together.

Coded announces (see [`announce.ts`](src/calibration/announce.ts)):

- **Frequency-hopped chips must last exactly one over the sub-band width.** The first design (10 ms chips over 218 Hz) had a grating lobe at half the peak's height 4.6 ms ahead of it, and every first arrival came out 4.6 ms early.
- **Linear hopping needs random chip phases.** Its constant hop step builds a sidelobe ridge (0.41 of the peak with structured phases). Random phases, with the seed picked from 40, bring the worst sidelobe to 0.22 (the flat spectrum's own) and cross-talk to 0.14 (−17 dB). A loudspeaker's distortion barely changes either.
- **Cross-talk adds up, and near-far is the limit.** Leaks from several codes add in power, so the detector compares each code with the root-sum-square of every nearby source's leak, strongest first. A device more than 12 dB louder than its neighbours (the PA, 32 dB above a phone) must sound in its own slot.
- **A device cannot hear its neighbours while it sounds.** A linear canceller removes 26 dB of its own announce; distortion and echoes limit it, and a neighbour 13 m away would need about 50 dB. Devices sharing a slot therefore start 250 ms apart.
- **Result:** in a quiet field, announces range every pair as accurately as one probe per slot (phone pairs within 4 cm) in 3 slots instead of 5. On the hill, they range more pairs than probes (11 against 9, median error 12 cm against 31 cm) in 3 slots instead of 12, and name the wrong speaker 0 times.

Spatial alignment (§9):

- **Only speakers audible together can be aligned together.** At a phone, its own loudspeaker dominates; at the dance floor, the PA does (30 dB above a phone). Where the PA and a phone are within 12 dB (next to the phones), §9 aligns them to 0.14–0.41 ms (100–300 ms unaligned).
- **That takes clock sync to about ±0.4 ms.** A one-way PA-to-phone time carries the phone's §2 uncertainty, and the planner accepts only what it can verify to 1 ms. With the scene's ±1.4 ms residuals it aligns nothing with the PA, and the phones stay silent. The simulator starts at 0.3 × those residuals, as a quiet LAN gives.
- **Next to the phones, the phones do the waiting.** Each is nearer its own listeners than the PA is, so it only ever adds delay, and on the hill the PA plays at 0 ms even with today's DJ app (the mixer drives the PA; look-ahead 0). Only a phone farther than the PA from a listener who hears both needs the PA to wait, which takes AppX feeding the PA with a look-ahead; with look-ahead 0 the planner excludes such a phone (see the helper's planner tests). The simulated DJ assumes 1 s.
- **Buildings make the sound dull behind them** (the tone map): bass comes through the walls and around, the treble does not.

Orientation, routes, and movement (P2P model §52–§53):

- **Orientation costs calibration coverage.** Near-ultrasonic announces are directional: a phone lying face up is 6 dB quieter towards its neighbours. With all phones face up the hill round detects 14 % of emitter–receiver combinations and ranges no pair two-way; with all facing the dance floor, 18 % and 4 pairs; omnidirectional, 21 %.
- **A Bluetooth route needs one-way ranging and an output check.** Its microphone (the phone) is metres from its loudspeaker, so two-way ranging would average in a different path; it ranges one-way from the route, and its latency estimate's bias (route distance over `c`: 5.4 and 7.6 ms here) cancels against its playback. The SBC speaker's announce reaches nobody; its output check times it in audible bands. Its own phone, behind the other speaker, hears that speaker's treble 6–20 dB down, so a band also counts when a neighbour hears it.
- **The output check** gives phones' latencies within 0.1 ms and the bands they play (none below 120 Hz). The axis fit from band balance at the neighbours is exact for a face-up phone and within 15–30° for phones facing sideways in a ring of six listeners; it cannot tell up from down, and on the hill too few neighbours hear a phone's treble. Per-band relevance gives the same plans as the announce-based estimate, and shows the PA carrying the bass alone at the phones.
- **Movement makes detections wrong, not just missing.** An announce 300 ppm off its reference (0.1 m/s) no longer peaks at its lag. With a phone dancing at 1.2 m/s, 6 detections named the wrong speaker and ranges came out 0.9 m, 3.8 m, and 131 m wrong. Reading recordings at candidate rates (200 ppm apart, within ±3σ of the speed the shared GNSS velocities predict) brings that to 0 wrong names and two-way ranges within 9 cm, with radial speeds mostly within 0.03 m/s. The announce's up-chirp chips on a linear hop pattern trade delay against Doppler along a ridge (0.97 of the peak 400 ppm off for code 1), so a 400 ppm grid picked ghosts.

Speaker weights (P2P model §51):

- **On the hill only the PA leads.** Every phone holds under 1 % of the power at any point but its own, so the planner needs only the PA: 40 observation rows instead of 132.
- **Following the flow needs no clock sync.** At the scene's ±1.4 ms residuals, where §9 can verify nothing and phones stay silent, followers arrive within 0.04–0.16 ms of the PA at every microphone that hears both.
- **Followers must follow in level too.** Every phone at full level puts late copies upstream of itself: echoes within 10 dB over 44 % of the hill. Capped at 4 dB over the flow they hear (gains 0 to −13.7 dB), with islands left out, the map stays at 26 %, against 21 % for the PA alone. Five of ten phones are islands (the bar's Bluetooth speaker, the phone behind the hill, and the three far ones).
- **A dense crowd is a group, and still an open problem.** Twelve face-up phones within 10 m: 9 are promoted as a group; planning them finds them incoherent; following smears 3.1 ms next to each phone for +5 dB; masking the neighbours takes followers 12 dB under the flow, where they add nothing.

Delivery and scale (§10, the festival; see [`transport/`](src/transport)). Every figure below is generated in [`RESULTS.md`](RESULTS.md) (`npm run results -w appx-simulator`), and `npm test` fails when that file is stale; quote it rather than copy numbers by hand. The hill's §9 plans and spreads are recorded there too.

- **The PA plays at once; far phones play on its wavefront, seconds late.** All 130 phones join through the reach rule. Phones the PA is masked next to play when its sound passes them (`wavefront`), within 0.8 ms of the true arrival: planned delays run from 0.31 s at 50–150 m to 2.88 s at 700–1 030 m. The two phones in the parking lot beyond 1 030 m are over the 3 s budget (`infeasible`).
- **The live zone.** No phone plays within 50 m of the PA (all 28 on the dance floor are `late`, and the PA covers them; their screens now say so, the `covered` sync state), and phones out to 131 m are late when their program cannot beat the wavefront. Over a crowded cell alone with TCP, phones with bad links are late up to 436 m.
- **Groups of friends are thinned to one speaker.** Two phones 1–2 m apart each hear themselves 4 ms before the other, so no delays are coherent at both microphones: 25 of 130 phones are thinned. With the planner's old limit of 8 exclusions per solve, the first 8 thinnings left 58 phones `incoherent` and silent, so the limit is now per component.
- **Bluetooth near the booth shrinks the live zone.** The laptop's seed (three hops forwarded at once) brings the median bound of phones within two hops of it under 60 % of the cell's, and the farthest late phone (TCP) from 436 m to 216 m.
- **In a saturated cell, Bluetooth helps through diversity, and TCP is the freeze.** At the drop (the stage mast at 99–100 % load for 20 s), frozen time per playing phone falls from 15.0 s/min (TCP to every phone) to 11.0 (plus Bluetooth repair), 4.5 (Bluetooth offload, 78 phones on the cells instead of 130), and 0.74 (offload over datagrams). Repair barely helps, because every neighbour on the same cell misses the same frames. Offload helps because each relay takes every frame from the first of two or more feeders. Datagrams stop one late frame from holding all the frames behind it.
- **Phones alone and lossy promise nothing.** A phone with no Bluetooth neighbour that loses more than 5 % of its datagrams has no bound. It is reported as undelivered and plays nowhere (4 phones).
- **Next to the booth, Bluetooth halves the delivery bound, and every phone is still covered** (the booth scene): the laptop's seed brings the bound from 179–237 ms (the cell alone, datagrams) to 93–154 ms, with 58–100 % of frames first over Bluetooth, yet all four phones within 55 m are `late`, since the PA's sound reaches them in 48–160 ms. A phone that leaves the middle of the chain cuts the one behind it off the mesh (its bound back to 237 ms).
- **On the hill, Bluetooth changes nothing:** its ten phones stand farther apart than Bluetooth reaches; only the transport matters there (6.5 s/min frozen over TCP, 4.5 over datagrams, at the village mast's rush).

Guests' loudspeakers (the garden and the sweep; figures in [`RESULTS.md`](RESULTS.md#garden)):

- **Power decides first, then aim, then aperture.** One speaker 80 m out on the PA's axis, playing on the PA's wavefront: a phone adds at most 2.6 dB anywhere around it and a mini speaker 4.9 dB, so they neither help nor harm much. A 360° speaker at full volume puts strong echoes (a copy over 50 ms off, within 10 dB) on 6.5 % of the listeners within 60 m, and a boombox, PA top, column, or subwoofer on 33–58 %. At the same level, a boombox aimed with the flow reinforces 12 % of them with strong echoes on 8 % (6 dB down), and one turned back at the PA reinforces 1.7 % with echoes on 16 %. Narrow apertures echo less when aimed back (1.8 % at 60°, 5.7 % at 180°, 12 dB down); an omnidirectional pattern echoes the same whichever way it faces (15 % at 360° × 60°, 12 dB down).
- **The echo-safe level is a fixed margin over the PA at the speaker.** The loudest gain that keeps strong echoes on at most 1 % of the listeners puts the speaker's on-axis level at 1 m about 22–24 dB over the PA's level where it stands when aimed with the flow (a boombox or a PA top), 18 dB for the column, 12–15 dB for a 360° speaker, and 15 dB for anything turned back at the PA, at 40, 80, and 160 m alike. So the gain a far speaker needs grows by about 6.5 dB per doubling of its distance from the PA, and a PA top or column 160 m out, or a subwoofer 80 m out, needs more than §9's −24 dB band-gain floor: no plan can make them safe, only exclusion, a mute, or the owner's volume. The planner sends neutral gains today (`gainDb` 0), which is the full-volume row.
- **At the echo-safe level, a speaker aimed back at the PA reinforces nothing** (0.1–0.5 % of the listeners), while one aimed with the flow still reinforces 1.4–13.5 % (most for the boombox and the PA top near the PA). An upward-facing speaker is echo-safe a few dB louder but reinforces under 1 %.
- **The output check times every route, but its self-announce must not.** A subwoofer cannot play the 17.6–20 kHz announce, yet its own code seemed heard: a louder neighbour's cross-talk, 330 ms off. The round now prefers the output check's latency when the two disagree by more than 20 ms (`SELF_LATENCY_AGREEMENT_S`), which brings it to its 8.9 ms route bias (3 m over c, which cancels in playback). The check measures the bands of every route within one band's edge (a mini's 110 Hz corner hides band 0; the PA top's and column's treble fall more than 9 dB at their own phones, behind them).
- **An unknown speaker's axis cannot be fitted from a generic pattern.** The route names Bluetooth or a cable, not a model, so the fit uses a portable speaker's pattern: exact for the boombox aimed with the flow, 45–49° off for the one facing the stage and the column, and 145° off for the horn.
- **The planner silences the delay stack.** The PA top and the subwoofer beside it are two phones 6 m apart, each nearer its own loudspeaker: like two friends' phones, no delays are coherent at both microphones, so both are excluded (with the terrace column), and the back lawn gets nothing.
- **A component the PA's announce never reached used to be planned at 0 ms.** The PA top and the lone phone formed a component with no PA observation (19 kHz does not carry 130 m; the PA's music, about 75 dB there, does) and were planned 0.39 s ahead of the PA's sound. Such a component now waits (`unmeasured`, P2P §56.5) until the PA is timed there (§7's continuous refinement).
- **"In sync" says nothing about a speaker's aim.** The boombox turned back at the stage is planned and its phone reads "In sync", though the sweep shows it is the worst-placed speaker there.
- **A guest's speaker could make §9 worse than no alignment for its neighbours** (before the appointment field). At the table mini (`g2`) the PA, `g2` and the stage-facing boombox (`g5`) are audible together; with `g5` on its plan they arrive 281 ms apart, against 135 ms unaligned, because `g5` is in step only downstream of itself. Driven live from the iOS app (2026-09-27): `g5` leaving took `g2` to 0 ms, and rejoining brought 281 ms back. The planner accepted `g5` because the table speaker heard it with 0.61 ms of uncertainty, too coarse to verify 1 ms, and dropped the observation. Now it is an echo guard, and `g5`'s 2–5 kHz band is cut until masked there (P2P §56.4).

The appointment field (P2P §56; figures in [`RESULTS.md`](RESULTS.md#where-9-aligned-in-the-garden) and [`docs/graph`](../docs/graph/README.md)):

- **Equalizing intruders keeps speakers playing without their echoes.** In the garden the first §9 slice planned six guests at full level and left strong echoes on about 69 % of the lawn (PA alone 8 %). With the echo guard and delays only, three guests play and the lawn is back to the PA's own echoes; with equalization five play, three with a band cut, at about 12 %. In the festival, 63 of 130 phones play (65 before) with slightly fewer echoes over the field.
- **Silent devices' microphones matter.** The terrace column's and the lone phone's microphones (both waiting) heard two boomboxes 104 ms and 40 ms apart, which the planner called masked because it judged them against the silent devices' own loudspeakers. Relevances are now relative to whoever plays.
- **Timed where their sound goes, festival phones play a little ahead of the PA's front at their own position** (up to the 20 ms cap), since their friends' microphones upstream hear them too; never later.
- **The hill does not change:** its upstream echoes fall where no microphone listens, so the planner cannot see them (the appointment map shows them as the red areas).

Reference maps (the hill; figures in [`docs/graph/README.md`](../docs/graph/README.md), generated):

- **Six planned phones at full level echo upstream.** §9 halves the strong echoes of every phone playing at once, yet leaves about twice the PA alone's: a planned phone about a hundred metres upstream of itself arrives about 200 ms after the PA within 10 dB (the meadow's Bluetooth speaker south-west of the hill). §3 for the dance floor looks better only because it plays three speakers (the others are unmeasured there).
- **Level regulation is local.** Phones add 3 dB or more only near themselves, even at neutral gains, and with §3's attenuation almost nowhere; at neutral gains the meadow's Bluetooth speaker adds 6–12 dB over a wide area, which is where the echoes are.

## Local Rules

- **Tool, not product.** Nothing here ships, and product code must not import from `simulator/`. The estimators in [`src/calibration/estimate.ts`](src/calibration/estimate.ts) are a prototype of §7. The product versions belong in the native cores and in `dsp`, with shared test vectors; move them there when §7 is implemented, and then make the simulator call or match them.
- **Contracts stay single-sourced:**
  - Signal processing (correlation, peak picking) comes from `appx-dsp`, never a second implementation here.
  - The speed of sound and the alignment rule are oracle copies of PROTOCOL §3, tested against the native cores' vectors ([`test/estimate.test.ts`](test/estimate.test.ts)).
  - Auto-join decisions reuse `describePlayer` from `appx-mobile-ui/party`.
- **The oracle is the one exception to the next rule, and says so.** [`oracle.ts`](src/calibration/oracle.ts) reads the truth by design, so that venues of a hundred phones can run the planner and the delivery model. Its report has `mode: 'oracle'`, and its errors mimic what the rendered modes measured. Never use it to judge calibration itself.
- **Ground truth and estimate are separate.** `Device` fields such as `outputLatencyS`, `syncErrorS`, `selfDistanceM`, `mic`, `clockDriftPpm`, `facingDeg`/`tiltDeg`, `velocity`, and everything in `external` are the truth, and estimators must not read them. Estimators use only recordings, `scene.estimator` (what devices would assume or know), the device kind, `probeLevelDb`, `clockUncertaintyS` (what its §2 estimator reports), its own `speaker` response and pattern model (factory data), whether its route is external and which kind (`bluetooth` or `wired`: the OS says so, not the model, where the speaker is, or what it does; an external speaker's pattern is fitted as a generic portable speaker's), whether it moves (its accelerometer), and a GNSS velocity with `scene.estimator.velocitySigmaMps` of noise. Scoring code compares the two. The simulation (not the estimators) uses true levels and positions to play followers, as the acoustics would.
- **Deterministic.** All randomness comes from `mulberry32` seeded by `scene.seed` and a per-capture hash. The same scene gives the same report.
- **TypeScript without a build step,** as in [`node/`](../node/AGENTS.md): erasable syntax only, `.ts` extensions in imports, and `allowJs` for the mobile UI's plain-JavaScript `party.js`.
- **I/O boundaries:**
  - `src/world` and `src/calibration` are pure.
  - `src/party/simulation.ts` owns state and helper connections (Node's built-in `WebSocket`).
  - `src/server/app.ts` owns HTTP and has no process-level side effects.
  - [`src/main.ts`](src/main.ts), [`src/results/main.ts`](src/results/main.ts), [`src/results/maps-main.ts`](src/results/maps-main.ts), and the local experiment entry points [`src/experiments/main.ts`](src/experiments/main.ts) / [`decode-macos.swift`](src/experiments/decode-macos.swift) own process/file I/O. The Swift utility only decodes a bounded excerpt through the system codec; resampling and filtering remain in Wasm. [`src/server/music.ts`](src/server/music.ts) is the only one that reaches the internet; `main.ts` creates it and passes it to `startSimulator`.
- **Loopback only.** The simulator and its helper bind `127.0.0.1`. The API validates every body (64 KiB limit, ranges in `updateSettings`), and static routes cannot leave `web/` or `mobile-ui/www`.
- **One outbound request, on demand.** Only `POST /api/music/random` reaches the internet: Apple's public iTunes Search API and the preview it names, both on `https://*.apple.com`, without redirects, 10 s timeouts and an 8 MB cap. Nothing about the user is sent (a random genre word). Previews stay in memory (the last four) and are never written to disk; the dashboard credits Apple Music and links to the track. Tests use a fake source and never reach the network.
- **The dashboard is display only.** [`web/dashboard.js`](web/dashboard.js) draws API values and computes no acoustics; [`web/listen.js`](web/listen.js) plays a track through the impulse responses the API renders (convolution, delays, mutes) and computes no acoustics either. It builds DOM with `h()` (text nodes), and its CSP allows only `'self'`.
- **No new dependencies.** The simulator uses workspace packages and Node built-ins only.

## Linked File Reference

### [`package.json`](package.json)

Workspace `appx-simulator`: private, `"type": "module"`, Node ≥ 24.

- **Scripts:** `start` (builds `appx-dsp`, then `node src/main.ts`), `start:festival`, `start:garden`, `start:booth`, `results` (RESULTS.md), `maps` (docs/graph), `experiment:pcm` ([`PCM_EXPERIMENTS.md`](PCM_EXPERIMENTS.md)), `test` (builds `appx-dsp`, then `node --test`), `typecheck`, `check`.
- **Dependencies:** `appx-dsp`, `appx-mobile-ui`, `appx-node-helper` (workspaces). **Dev dependencies:** `typescript`, `@types/node`.

### [`tsconfig.json`](tsconfig.json)

The helper's strict settings, plus the `dom` lib (for `WebAssembly` types) and `allowJs`. Covers `src` and `test`.

### [`src/main.ts`](src/main.ts)

Entry point. `SIM_PORT` (default 8790) sets the dashboard port and `SIM_HELPER_PORT` (default 8788) the embedded helper port. The scene is `--scene <name>` or `SIM_SCENE`: `hill` (default), `festival`, `garden`, or `booth`. `--music <file>` or `SIM_MUSIC` names a local track for the listening panel (MP3, M4A, AAC, WAV, FLAC, Ogg, Opus); `main.ts` checks it exists and passes `startSimulator` its path, title (the file name), size, and type. It exits with an error for anything else. It prints the dashboard, helper, and phone URLs.

### [`RESULTS.md`](RESULTS.md)

Generated by `npm run results -w appx-simulator`; never edit it by hand. The hill's calibration round, its §9 plans and where they aligned, and every delivery mode; the festival's players by distance and by area, every delivery mode, and the cells; the garden's round per guest speaker (planned with and without the subwoofer); and the speaker sweep against the PA (kind and aim, volume, aperture, distance, and the echo-safe gain). [`test/results.test.ts`](test/results.test.ts) fails when it no longer matches the code: regenerate it in the same change as the code that moves its numbers, and update the findings above.

### [`src/results/`](src/results)

- [`report.ts`](src/results/report.ts): `buildResults(dsp)` builds RESULTS.md. Pure and deterministic: the seeded scenes at `DEFAULT_CLOCK_SYNC_SCALE`, the hill rendered (`runCalibration` with output checks), the festival by the oracle, both planned in process (`planInProcess`, `compareDelivery`).
- [`speakers.ts`](src/results/speakers.ts): `speakerSections(dsp, table)`: the garden rendered and planned in process (again without the subwoofer, `g7`, and with delays only), each guest's band gains, "Where §9 aligned in the garden" (spreads with equalization, delays only, and unaligned, at every reporting microphone, via `audibleTogether`), and the sweep through `coverageAgainstPa` and `echoSafeGain` (one speaker `SWEEP_DISTANCE_M` 80 m out; the echo-safe gain at 40, 80, and 160 m).
- [`main.ts`](src/results/main.ts): writes the file, or with `--check` exits 1 when it is stale.
- [`image.ts`](src/results/image.ts): `Raster` (RGBA, blending, rectangles, lines, discs, rings, `paste`, and `text` in a built-in 5 × 7 font), `encodePng` (truecolour through `node:zlib`'s deflate, `crc32`), and `encodeGif` (looping, a median-cut palette of 255 colours, `lzw`, unchanged pixels transparent after the first frame). Pure; no dependency.
- [`maps.ts`](src/results/maps.ts): `buildMaps(dsp)` returns every reference map, including the appointment field (`appointmentGrid`: each point's energy-weighted first arrival at 1 kHz minus the PA's, drawn from above and as a relief by `surfacePanel`) and the garden with delays only against equalization (`MapImage`: file, title, caption with its figures, bytes) from the seeded scenes, calibrated and planned as `buildResults` does (`plannedPlayback` from `report.ts`): the dashboard's overlays and colours on a hillshade, structures, devices coloured by planner state, a scale bar, and a colour bar. Grids are sampled with `arrivalsAt`/`metricsFor`/`toneAt` (100 × 75 on the hill) and interpolated. `mapsIndex(images)` writes `docs/graph/README.md`. Pure and deterministic.
- [`maps-main.ts`](src/results/maps-main.ts): `npm run maps` writes the images and the index to [`docs/graph`](../docs/graph) (about 30 s).

### [`src/server/app.ts`](src/server/app.ts)

`startSimulator({ host, port, helperPort, scene, calibrationDebounceMs, plannerOptions, music, localTrack })` returns `{ url, helperUrl, simulation, close }`. It starts the helper (`createHelperServer`), loads `appx-dsp.wasm`, starts the `Simulation`, and serves:

| Route | Purpose |
| --- | --- |
| `GET /` and `/web/*` | Dashboard files from [`web/`](web). |
| `GET /phone/?device=<id>` | `mobile-ui/www/index.html`, with `/web/phone-bridge.js` injected before `js/main.js`. |
| `GET /phone/*` | Other `mobile-ui/www` files. |
| `GET /api/state` | Scene (with structures and the calibration, look-ahead, clock-sync and Doppler settings), parties, phones, settings, the last report (without its observations and playback maps, which the dashboard does not draw; `POST /api/calibrate` returns them), the output checks (`soundings`), the alignment (`Simulation.alignment()`, with roles and the planner's input size), and `version`. |
| `GET /api/terrain` | A 160 × 120 height grid. |
| `GET /api/field?mode=planned\|estimated\|ideal\|none` | An 80 × 60 grid of sync spread, echo, level, direction, and tone. |
| `GET /api/listen?x=&y=&mode=planned\|estimated\|ideal\|none\|pa` | What a listener at (x, y) hears (`Simulation.listen`): per playing speaker, its playback delay, arrival offset, level, delivery freezes, and stereo impulse response (48 kHz Float32, base64). 400 outside the venue. |
| `POST /api/music/random` | A random Apple Music preview from the `music` source (503 without one, 502 when Apple cannot be reached): `{ id, title, artist, album, source, pageUrl }`. |
| `GET /api/music/local` | The local track (`id` `local`, its title), or 404 without `--music`. Its path never leaves the server. |
| `GET /api/music/audio?id=` | A held preview's audio (`audio/mp4`), or with `id=local` the local track, streamed whole or by one `Range: bytes=…` (206, 416 when unsatisfiable) so the browser can seek. |
| `GET /api/delivery/compare` | Every delivery mode and transport for the booth's phones, planned in process (`compareDelivery`); cached per state version. |
| `POST /api/bridge?device=<id>` | Android-style bridge envelope `{ id, method, params }` → `{ id, ok, result \| error }`. |
| `POST /api/device` | `{ id, x?, y?, locationOff? }`. |
| `POST /api/settings` | Air, probe, detector, music, cancellation, auto players, playback mode, `delivery` (`ideal`, `internet`, `hybrid`, `offload`), `transport` (`tcp`, `datagram`), `calibrationMode` (`announce`, `probe`, `oracle`), `announceSlots` (1–6), `paLookaheadS` (0–2), `clockSyncScale` (0.05–2), `weighting` (`every` or `follow`), `outputCheck`, and `dopplerSearch`. |
| `POST /api/calibrate` | Runs a calibration round now and returns the report. |

### [`src/server/music.ts`](src/server/music.ts)

`LocalTrack`, `LOCAL_TRACK_ID`, `localTrackInfo`, `audioTypeOf` (by extension), and `byteRange` (one `bytes=a-b`, `a-`, or `-n`). `appleMusicPreviews({ fetch, random, country })`: a `MusicSource` whose `random()` searches the iTunes Search API for a random dance genre, picks a song with a preview on an Apple host (`isAppleUrl`), loads it, and holds the last four in memory; `audio(id)` returns one (labelled `audio/mp4`: previews are plain AAC whatever their `audio/x-m4p` label). The Music library on the machine is not used: Apple Music's own tracks are DRM-protected and never on disk.

### [`src/party/simulation.ts`](src/party/simulation.ts)

`Simulation`: the live state.

- **Parties:**
  - Virtual DJs (`scene.parties`) are real helper sessions.
  - Any session the simulator did not create belongs to the **DJ app**. The first one takes the booth PA, and the simulated booth DJ is then closed. It reopens when the DJ app leaves.
- **Phones:**
  - Each scene phone joins sessions through its own `HelperPeer`.
  - `update()` (every second) auto-joins phones with no open screen using `describePlayer`.
  - A phone whose screen polled within 5 s is driven by that screen.
  - Leaving declines every party on screen, as in the mobile UI.
- **Sync state:**
  - Booth-party phones are `in_sync` only while they hold an accepted §9 plan (or follow the flow), `covered` while the simulated DJ's planner reports them `late` (BRIDGE §4; a DJ-app party's planner state is not visible to the simulator), and `calibrating` otherwise.
  - Phones in other parties are not simulated acoustically; they report `in_sync` after 3 s.
- **Calibration:**
  - Members are the PA, the reference device, and the booth's phones.
  - A membership or scene change schedules a round (debounced).
  - With `outputCheck` (default on), the members' output checks (`runSoundings`) run first; they are cached until the members or the scene change.
  - `field(mode)` is cached until the next change, and `version` tells the dashboard to refetch.
- **Alignment (§9):**
  - The floor reference joins the booth party as a listener (`#reconcileListener`). The simulated booth DJ reports its PA as soon as it creates the party, like the DJ app, and keeps the helper planner's `acoustic.status`.
  - After each round, `#sendReports` sends every booth device's `report.observations` through its `AlignmentClient`, mapping scene ids to peer ids (the PA to the booth host, the DJ app's included).
  - `#plannedPlayback` plays every device at the delay it accepted (a DJ-app PA at 0), with its real clock and latency errors. `alignment()` returns each device's plan, the planner status, the listening-point spread, and `measuredPoints`: at each reporting microphone, the true spread of the speakers audible together there (relevance ≥ 0.25), as played and unaligned.
  - `clockSyncScale` scales every device's sync residual and reported uncertainty (default 0.3).
  - **Delivery (§10):** each round runs `simulateDelivery` for the booth's phones in the chosen mode and transport (`settings.delivery` and `settings.transport`, from `scene.network`). Each phone's `minDelayS` becomes its window minimum; the maximum is `network.maxDelayS` (3 s). Changing either setting measures again and reports again. `delivery()` gives each phone's route, bound, wavefront, planned delay, planner state, and freezes at that delay, plus a summary; it is cached per state version and planner status (a round where every phone is `late` sends no plan, so no acknowledgement bumps the version). `compareDelivery()` gives every combination. A booth PA without a plan plays at 0, as the DJ's live sound. Oracle rounds skip output checks.
- **Weighting** (P2P model §51): after each round `classifySpeakers` gives every speaker a role, and `followFlow` finds which followers can follow (the others are islands). With `weighting: 'follow'` nobody reports a follower as an emitter, so only leaders, islands and groups are planned; followers play in step with the leaders' flow (in `#plannedPlayback`) and are "in sync" without a plan. `alignment()` adds `roles` (with how each follower follows) and `graph` (members and observations the planner was given). The default is `every` (§9 as specified).
  - Bluetooth phones declare the bands their output check measured, not their built-in loudspeaker's.
- **Listening:** `listen(x, y, mode)` (`ListenMode`: a playback mode or `pa`, the PA alone): `listenerTaps` and `renderResponses` for a listener facing the PA, plus each playing phone's `freezeIntervals` in the planned mode. Cached for the last point and mode per state version.
- **Bridge:** `bridge(deviceId, method, params)` implements `app.info` and `party.nearby`/`join`/`leave`, with `invalid_params`, helper error codes, and `unknown_method`. The native apps' debug simulator link (BRIDGE §5) calls the same route.
- The simulated DJ is named after the scene's PA ("Hill booth (simulated DJ)" on the hill).

### [`src/party/peer-map.ts`](src/party/peer-map.ts)

`privatePeerMap` filters joined peers before a phone bridge response. Only peers within the prototype horizontal 25 m threshold retain connection-random IDs, names and sync; farther peers become a count, and missing position or denied location becomes an unlocated count. No coordinates, bearings, distances or farther identities cross this boundary. The viewer is excluded. This is a simulator prototype of BRIDGE §4, not native discovery or an acoustic reach rule.

### [`src/party/helper-peer.ts`](src/party/helper-peer.ts)

`HelperPeer.connect(url)` waits for `welcome`. It also provides `request(message, replyType)`, which rejects on `error` with a `HelperError`, `send`, `onMessage`, and `close`.

### [`src/party/alignment.ts`](src/party/alignment.ts)

A simulated device's side of §9. `AlignmentClient.report(observations, peerIdOf, hostId)` sends `acoustic.report`, each observation in its own band, with the host's first (`arrivalObservations`, so the wavefront survives the 32-observation cap). On `acoustic.plan` it verifies with `acceptPlan` (the TypeScript twin of the cores' `PlanAcceptance`), acknowledges, retargets its `DelayTrajectory`, and keeps the plan's band gains (`targetBandGainsDb`, and `bandGainsDb` in its status). `audibleTogether(observations, gainsOf, minRelevance)`: the playing speakers audible together at a microphone under their band gains, relative to the loudest one playing there (as the planner judges). `capabilitiesOf(device, paLookaheadS, measuredBands?, delivery?)`: phones buffer `PHONE_BUFFER_S` (3 s, the §10.1 budget) and start at their delivery bound when one is given (a phone with none offers only its last instant), the PA its look-ahead, the floor reference plays nothing; bands from the built-in loudspeaker's response, or, for a Bluetooth route, from its output check (all six before one).

### [`src/party/weights.ts`](src/party/weights.ts)

Speaker weights (P2P model §51), pure.

- `classifySpeakers(observations, hosts, options)`: power shares per point and band; a speaker's weight is its largest share at a point other than its own. `leader` at `leaderShare` (0.5) or a host; `follower` below; followers audible at a point that together hold `groupShare` (0.5) of what it hears from others become a `group`. (`island` is assigned by the simulation, from `followFlow`.)
- `followFlow(scene, leaders, followers, noiseDbAt, selfNominalM, options)`: each follower's playback in step with the earliest significant leader arrival at its microphone (within 10 dB of the loudest leader), aiming 100 µs late, with 50 µs of measurement noise; a Bluetooth follower aims 2·`maxRemoteM`/c late. Its gain is capped at `levelMarginDb` (4 dB) over the flow it hears; a follower that would need less than −24 dB is an island (left out, or playing at full level with `islands: 'play'`). No clock sync enters.

### [`src/party/trajectory.ts`](src/party/trajectory.ts)

Oracle copy of the cores' `DelayTransition` and `DelayTrajectory` (§9.6), tested against their vectors.

### [`src/party/reach.ts`](src/party/reach.ts)

`nearbySets(phone, parties, reachMeters)`: the §8 rule. The distance is horizontal, to the nearest member other than the phone itself; sets are in reach within R; results are nearest first.

### [`src/transport/`](src/transport)

Program delivery (PROTOCOL §10), pure and seeded.

- [`delivery.ts`](src/transport/delivery.ts): `simulateDelivery(scene, network, { deviceIds, mode, transport })` returns each phone's availability per frame (capture start to its buffer), route (`internet`, `feeder`, `relay`, `offline`), cell, signal, Bluetooth links and hops from the DJ laptop, `boundS` (99.5 % of the frames that arrived while measuring, or null above `MAX_LOSS` 5 % lost), `lossFraction`, `minDelayS` (bound + margin + output latency + decode − the PA's), and the share of frames first over Bluetooth, plus each cell's subscribers, loads and peak queue, and the mesh links.
  - Cells: load = background (with rushes and a slow wander) + subscribers × bitrate × 1.3 / capacity, capped at 0.995; queue `0.004·ρ/(1 − ρ)` s; loss `(1 − signal)·0.03 + 4·max(0, ρ − 0.92)`, at most 0.3; signal from distance to the mast with seeded shadowing.
  - TCP retransmits after `max(0.2 s, 2·RTT)` up to 4 times and delivers in order; datagrams ask once more a round trip later and are otherwise lost. Handovers (0.4 a minute, 0.5–2.5 s) hold or lose what arrives during them.
  - Bluetooth: nearest `degree` (4) within `rangeM` (20 m; the laptop 8 within 30 m), 25 ms + up to 15 ms a hop, 5 % retried. Dijkstra per frame from every internet arrival and the laptop's seed. Eager nodes (the laptop, `seedHops` 3 around it, and every node in `offload`) forward at once; others repair after `repairAfterS` (60 ms). `electFeeders`: best signal first, until every phone has two feeders within two hops.
  - `playbackStats(run, network, device, delayS, paLatencyS)`: stalled share, and freezes (gaps longer than `CONCEALED_FRAMES`, 2) with their total and longest; `ideal` never freezes. `freezeIntervals` gives the same freezes as [start, end) seconds of play, for the listening panel.
- [`compare.ts`](src/transport/compare.ts): `planInProcess` (one mode delivered and planned by `AcousticPlanner` as the helper would, with optional planner options such as `equalize: false`; returns the run, delays, band gains and status), `summarizeDelivery` (playing, late, undelivered, nearest playing and farthest late, longest delay, frozen seconds per minute, via Bluetooth, phones on cells (none with `ideal` delivery), busiest cell), `compareDelivery` (every mode × transport through `planInProcess`), `wavefrontDelays`, and `distanceFromPa`.

### [`src/world/`](src/world)

- [`speakers.ts`](src/world/speakers.ts): the guests' loudspeakers. `SPEAKER_MODELS` (`bt-mini` 92 dB 180°, `bt-360` 98 dB 360° × 60°, `bt-party` 112 dB 120° × 80°, `pa-top` 124 dB 90° × 50° wired, `column` 118 dB 120° × 20° with a 0.6 m vertical size, `subwoofer` 124 dB 32–120 Hz omni), `orderForCoverage` (the order 6 dB down at half the coverage: 180° → 1, 90° → 4.37, 360° → 0), `coverageDirectivity`, `externalSpeaker(model, placement)` (aim as a vector or azimuth, tilt, the owner's volume ≤ 0, probe `PROBE_BELOW_PROGRAM_DB` 16 dB under the program, no codec on a cable), and `azimuthOf`.
- [`booth.ts`](src/world/booth.ts): `boothScene()`, the hill's PA (`BOOTH_PA`, facing north) and reference on flat grass, and `BOOTH_PHONES` (`b1`–`b4`, with the Bluetooth hop the laptop's seed reaches each at: 1, 1, 2, 3). Rendered calibration, PA look-ahead 0, `hybrid` delivery over datagrams, one mast at 70 % load with a rush.
- [`garden.ts`](src/world/garden.ts): `gardenScene()`, the hill's PA (`GARDEN_PA`, facing north) and reference on a flat lawn with a barn, and ten guests: a phone on the dance floor, a table mini aimed back at the floor, a 360° speaker, two boomboxes (with the flow, and turned back at the stage), a PA top and a subwoofer on two phones' cables 130 m out (a delay stack), a column on the terrace facing west, a mini face up on the grass, and a lone phone. Rendered calibration, PA look-ahead 0, `ideal` delivery.
- [`auralize.ts`](src/world/auralize.ts): hearing a point. `listenerTaps(scene, playback, point)`: every playing speaker's paths (ground bounce and reflections included), each with its arrival time and its level (with its planned band gain; nothing in a muted band) and phase in each §9 band (paths computed at each band's centre and matched by kind and structure). `renderResponses(speakers, facingDeg)`: per speaker a stereo impulse response at `AURAL_SAMPLE_RATE` (48 kHz), from its first arrival: each path is the six `bandKernels()` (linear-phase, 4 095 taps, adding up to one impulse) weighted by its band levels and the sign of its phase, panned by where it arrives from (equal power, up to 0.66 ms between the ears, 2 dB quieter from behind), relative to the loudest band-3 arrival at 0.7; paths 70 dB under the loudest are left out.
- [`coverage.ts`](src/world/coverage.ts): one extra speaker against the PA, pure. `coverageAgainstPa(scene, pa, speaker, { radiusM, stepM, frequencyHz })`: with the speaker on the PA's wavefront at its own position, the shares of listeners within 60 m (3 m grid, direct sound) where it reinforces (≥ 1 dB within `FUSED_S` 5 ms), smears (5–50 ms), echoes (over `ECHO_S` 50 ms and within 20 dB; strong within 10 dB), and is louder than the PA. `sweepScene()` (a flat lawn with the garden's PA at the origin), `AIMS` (`away`, `across`, `back`, `up`), `sweptSpeaker(model, distanceM, aim, volumeDb, directivity?)`, `judgedAtHz` (63 Hz for a subwoofer), `marginOverPaDb`, and `echoSafeGain` (the loudest gain with strong echoes on at most `ECHO_SAFE_SHARE` 1 %).
- [`festival.ts`](src/world/festival.ts): `festivalScene()`, 130 phones (`FESTIVAL_PHONES`) in 12 crowd areas, placed as groups of 1–4 friends within a couple of metres, each group within 85 m of the crowd already placed (so the reach rule covers everyone). The stage PA (124 dB) looks north with the stage behind it; 8 % of phones have Bluetooth off; two masts; `paLookaheadS` 0; oracle calibration; `phoneAudibleRangeM` 150; delivery `offload` over datagrams.
- [`scene.ts`](src/world/scene.ts):
  - Types: `Device` (with `speaker` response and drive, `facingDeg` and `tiltDeg` of its axis, `directivity` (one aperture, or `verticalOrder`/`verticalRadiusM` for two, and the nominal `coverage`), `external` (an `ExternalSpeaker` over `bluetooth` or `wired`: offset, axis, link latency, codec cut (none on a cable), response, levels, and its catalogue `model`), `velocity`, `micHighCutHz`, `clockUncertaintyS`), `Directivity`, `Reflector`, `NoiseSource`, `ProbeSpec`, `VirtualParty`, `EstimatorAssumptions` (with `dopplerSearch`, `velocitySigmaMps`, `maxSpeedMps`), and `Scene` (with `structures`, `paLookaheadS`, `announce.slots`, `calibrationMode`).
  - `Device.bluetooth` (off when false), `Scene.network` (`NetworkSpec`), `calibrationMode` `oracle`, and `phoneAudibleRangeM` (the field leaves out phones farther than this from a grid point). `defaultNetwork(mode, cells)`: the §10 defaults (20 ms frames at 128 kbit/s, 3 s budget, 30 s measured and 60 s played). `phone()` is exported for other scenes.
  - `PROBES`: `ultrasonic` 18–20 kHz, `high` 14–16 kHz, and `audible` 2–6 kHz, all 50 ms.
  - `hillScene()`: the default venue. Its delivery is `ideal` (the §7–§9 findings stand as measured), with one village mast for the other modes. The PA's microphone is 3 m in front of it; phones have varied latencies (45–240 ms), sync residuals (±1.4 ms), loudspeakers (250–330 Hz up to 16.5–21.5 kHz, drive 0.4–1.3) and axes (towards the dance floor, face up on tables and grass, down a slope, at the rock face); the bar phone plays through an AAC Bluetooth speaker and the meadow phone through an SBC one; a club house, a container row and a tent.
  - `bandLevelDb` and `sumDb`.
- [`terrain.ts`](src/world/terrain.ts): `heightAt` (a tilted plane plus Gaussian hills), `obstruction` (worst Fresnel–Kirchhoff ν along the ray, with ITU-R P.526 knife-edge loss), `groundImage`, and `groundReflection` (Delany–Bazley impedance, plane-wave reflection coefficient; `flowResistivityKPa`, grass 200 by default).
- [`structures.ts`](src/world/structures.ts): `Structure` (convex `building` or `wall` polyline, height, surface density, facade loss); `crossing`, `wallLossDb` (mass law, capped at 60 dB), `barrierAttenuationDb` (ISO 9613-2 eq. 14, 20 dB single / 25 dB double edge), `overPath`, `aroundPaths` (hull of the two ends and one side's corners), `convexHull`, and `facades` (outward-only for buildings).
- [`atmosphere.ts`](src/world/atmosphere.ts): `speedOfSound` (§3) and `airAbsorptionDbPerMeter` (ISO 9613-1; tested against the ISO 9613-2 table).
- [`propagation.ts`](src/world/propagation.ts):
  - `propagate(scene, source, receiver, frequency, { ground, reflections })` returns paths with kind (`direct`, `diffracted`, `transmitted`, `over`, `around`, `ground`, `reflection`), length, delay, gain, phase, and departure and arrival azimuth and elevation. Other structures on a detour add their over-the-top loss (series approximation); an echo whose leg another structure blocks is dropped.
  - `sourceOf(device)`: the `SoundSource` that sounds for a device, its own loudspeaker or its `external` one (position, axis, pattern, response, codec, levels, total latency, velocity).
  - `directivityDb(source, from, toward, frequency)`: 3D, power (1 − m) + m·((1 + cos θ)/2)^(2·order), m = (ka)²/(1 + (ka)²), floored. With `verticalOrder`, the product of a horizontal term (the angle off the axis in the plane of the axis and its horizontal right side) and a vertical one (the angle out of that plane), each with its own size; `PA_DIRECTIVITY` (0.3 m, order 2, −25 dB), `PHONE_DIRECTIVITY` (3.5 cm, order 1, −15 dB), `BLUETOOTH_DIRECTIVITY`, and `OMNIDIRECTIONAL` (tests). `axisOf`, `directivityOf`.
  - `isPrimary`, `responseDb`, `codecResponseDb` (flat, then −60 dB over a 1 kHz transition), `speakerResponseDb` (with the codec), and `micResponseDb`.
  - `devicePosition` and `micPosition`.
- [`field.ts`](src/world/field.ts):
  - `Playback` (delay, gain, timing error, and the plan's `bandGainsDb`; `playbackGainDb` applies the band of a frequency, skipping a muted one), `arrivalsAt` (from the loudspeaker each device plays through, with its response at the frequency and its band gain) and `metricsFor`. The metrics are spread (primary arrivals within 10 dB of the loudest), echo (a copy more than 50 ms after the first, within 20 dB), level, and the direction of the loudest arrival.
  - `toneAt`: treble (8 kHz) minus bass (100 Hz), for a program equal in both.
  - `computeField` evaluates the metrics on the grid at 1 kHz, plus the tone.
- [`random.ts`](src/world/random.ts): `mulberry32`, `gaussian`, and `hashSeed`.

### [`src/calibration/`](src/calibration)

- [`probe.ts`](src/calibration/probe.ts): `Waveform` (a known signal, evaluable at any time and carrier phase, with per-segment centre frequencies), the analytic Hann-tapered chirp (`probeAt`, `probeWaveform`), `waveformSamples`, `probeSamples`, and `PROBE_RMS`. Signal levels are RMS over the signal.
- [`announce.ts`](src/calibration/announce.ts): `ANNOUNCE` (17.6–20 kHz, 17 sub-bands and chips of 7.08 ms, 120 ms), `ANNOUNCE_CODES` (16), `hopPattern` (code·chip mod 17), `chipPhase` (seeded 32-bit hash), `announceWaveform`, `NEAR_FAR_DB`, `STAGGER_S`, and `assignAnnounceColors` (the §16 greedy colouring over slots and codes, with near-far slot separation, code reuse only between devices out of each other's range, and staggered offsets).
- [`render.ts`](src/calibration/render.ts):
  - `renderMix`: several emitters at once; every path at its exact fractional delay and phase, on the emitter's and the receiver's drifting clocks, stretched by the path's growth while the signal plays (`pathLengthRate`: Doppler from both devices' velocities), through the emitter's route (`softClip`, response, codec, per-segment air absorption) and the receiver's microphone, plus white noise scaled to the in-band noise level, then clipping at ±1. An `Emission` may set its own `levelDb`. `renderCapture` is one emitter's probe.
  - `bandNoiseDb` / `probeBandNoiseDb`: ambient noise, microphone self-noise, noise sources, and PA music minus `programCancellationDb`.
  - `localTime`, `splToDigital`, `signalPaths` / `probePaths` (with the self path and a device's own echoes).
- [`detect.ts`](src/calibration/detect.ts): over `appx-dsp`, one detector per `Dsp` at a time.
  - `ProbeDetector`: overlap-save blocks of 8192 samples. `matched` finds the first peak at or above max(5 × median block floor, 0.3 × the strongest peak); `phat` at or above max(0.3, 0.2 × the strongest). A peak straddling two blocks is searched on into the next. It reports the lag, the margin in dB, and the matched-filter gain.
  - `AnnounceDetector`: one transform per block, every expected code from the kernel's bank. Every code's strongest copy is a leak source (`CROSS_TALK_RATIO` 0.25 of its gain within one announce length, added in power over sources); a code's strongest copy is sought among lags above that bound (`#maskedMaxima`), and its first arrival at ≥ 0.35 of it (`ANNOUNCE_FIRST_ARRIVAL_RATIO`, above the codes' 0.22 sidelobes), skipping leaks. `KnownSignal`s (a device's own cancelled announce: `SELF_LEAK_RATIO` 0.1, `SELF_ECHO_S` 0.1 s tail) mask the same way.
  - `subtractCopy`: a device cancels its own announce (linear, from its estimated lag and gain).
  - `AnnounceDetector.detectMoving(recording, codes, known, ratesFor)`: reads the recording at each code's candidate rates (the `dsp` resampler's `warp`), detects at their union, keeps each code's best rate by gain, refines a quarter and a half step either side, and maps lags back. `dopplerRates(maxSpeed)` (a 200 ppm grid, `DOPPLER_STEP_PPM`) and `dopplerWindow(expected, uncertainty)`.
- [`oracle.ts`](src/calibration/oracle.ts): `oracleCalibration(scene, { deviceIds })`: a `CalibrationReport` with `mode: 'oracle'` and no rendering. It has self observations, phone pairs within `ORACLE_PHONE_RANGE_M` (50 m) two-way at 60 µs, and the PA one-way wherever its program is 3 dB over the ambient noise. A one-way time carries the microphone's sync residual, opposite to its playback error, with the §2 uncertainty. All observations are in `ORACLE_BAND` 3, relevance is from 1 kHz program levels (the own loudspeaker referred to 1 m), and the ideal playback is on the PA's wavefront.
- [`estimate.ts`](src/calibration/estimate.ts): `twoWayDistance`, `oneWayDistance`, `selfLatency`, `sourceLevel`, `localize` (SMACOF per connected group, then Procrustes onto GPS), `procrustes`, `bearingDeg`, `angleDifference`, and `alignment` (§3, clamped at −24 dB).
- [`sounding.ts`](src/calibration/sounding.ts): the output check (`route` is `own`, `bluetooth`, or `wired`; an external route's axis is fitted with `BLUETOOTH_DIRECTIVITY`, since the phone does not know the model). `runSoundings(scene, dsp, { deviceIds, coarse, rangedM })`: every playing device sounds one 0.1 s chirp per §9 band, 15 dB under its program level, through its route, in its own slot; its own microphone and neighbours within 120 m detect each band with `ProbeDetector`. Per device: route latency, per-band response and supported bands (own microphone, or any neighbour within 9 dB of its best band), each neighbour's received level, level referred to 1 m, SNR and one-way time per band, and an axis fitted to bands 4–5 against band 3 at three or more neighbours (with the true values for scoring).
- [`run.ts`](src/calibration/run.ts): `runCalibration(scene, dsp, { deviceIds, soundings })` returns a `CalibrationReport`:
  - **Slots and recordings:** 1.7 s slots with 1.5 s recordings (announce slots grow by their last offset). Announce mode colours devices over `scene.announce.slots` (conflicts within the sum of `announceRangeM`), detects each slot's codes, cancels a sounding device's own announce first, resolves a shared code by coarse location, and scores `misidentified`, `ambiguous`, `crossTalkRejected`, and `selfCancellationDb` against the true paths.
  - **Doppler:** a microphone that moves, or hears a moving device in the slot (accelerometer flags), detects with `detectMoving`, within ±3σ of the path speed the devices' GNSS velocities (noise `velocitySigmaMps`) and coarse positions predict (the whole `maxSpeedMps` grid without a velocity). `announce.moving` scores each such detection's radial speed.
  - **Per pair:** the ranging method is two-way when all four detections exist, and one-way otherwise; pairs with a remote loudspeaker (the PA, or a Bluetooth route) always range one-way from it. A pair can also be rejected by the GPS gate.
  - **Per device:** latency (its own announce, unless its output check disagrees by more than `SELF_LATENCY_AGREEMENT_S` 20 ms: a route that cannot play the announce, such as a subwoofer, can seem to hear a louder neighbour's cross-talk as its own code), level, position (GPS → estimated), bearing error, and alignment. Uncalibrated speakers stay silent.
  - **Overall:** the detection rate, the slots used, the listening-point spread, and the `estimated`, `ideal`, and `none` playback maps for `field`.
  - **`observations`:** per receiving device, the §9 observations: propagation time from each ranged playing device and itself (never the floor reference), `sigmaS` (two-way: 60 µs floor plus matched-filter jitter; one-way: plus both devices' clock uncertainty), and `relevance` as a listener 1 m from the device would hear the program. Without output checks, every observation stands for band 5 (`OBSERVATION_BAND`) and relevance comes from the announce level. With them, there is one observation per band heard, with per-band relevance from the chirps' levels, and devices the announces missed are timed from their checks.
  - `coarseLocation(scene, devices)`: the GPS positions and barometric altitudes a round uses.
  - `firstArrival(paths)`: the earliest path within 10 dB of the strongest, the truth for ranging.

### PCM experiment files

- [`src/calibration/program.ts`](src/calibration/program.ts): `ProgramRenderer`, source filtering, `renderSpeakerPcm` (4× oversampling), nine complementary FIRs, frequency-dependent map paths, fractional/rate reads and colored noise. Uses the Wasm convolution and resampler; pure and deterministic for a frozen scene.
- [`src/experiments/main.ts`](src/experiments/main.ts): bounded local PCM input, real helper enrollment/planning, three detector/control rounds, every-peer diagnostics, accepted-speaker program rendering, WAV/JSON/CSV/Markdown output and validation exit status. See [`PCM_EXPERIMENTS.md`](PCM_EXPERIMENTS.md).
- [`src/experiments/decode-macos.swift`](src/experiments/decode-macos.swift): local system-codec adapter, mono float32 at the source rate, finite offset and duration up to 120 s. No acceleration or DSP kernel replacement.
- [`src/experiments/metrics.ts`](src/experiments/metrics.ts): pure Wasm FFT/meter diagnostics and float WAV byte serialization (no filesystem I/O). FFT display floor is −120 dBFS per bin; integrated energies exclude floored bins.
- [`test/program.test.ts`](test/program.test.ts): FIR reconstruction, custom-band fractional arrival/code identity, linear cancellation and nonlinear residual, transient music rejection, oversampled ultrasonic harmonic anti-aliasing and WAV/sample validation.
- `CalibrationOptions.render`, `announceBand`, `minimumCoherence`, and `onDetection` are optional experiment hooks. `SimulationOptions.calibrationOptions(scene, dsp)` creates a fresh renderer each round; `outputCheck: false` disables audible soundings. Defaults preserve the original simulator and `RESULTS.md`.

### Codec experiment files

- [`src/experiments/codec-bench.ts`](src/experiments/codec-bench.ts): pure apart from timings. It contains:
  - `danceLoop(seconds, seed)` (a deterministic 124 BPM loop at −3 dBFS);
  - reference interpolators (`linearRead`, `cubicRead`, `sincRead`), and `lowpass`, `convolve`, `bandLimited`, `decimate`;
  - metrics: `snrDb`, and `logSpectralDistance` (third octaves 100 Hz–20 kHz, a 60 dB floor per frame; judges envelopes, not perception);
  - the four comparisons: `compareUpsamplers`, `comparePredictors`, `compareTiming` (a known program in noise, correlated at 48/rate kHz, the peak refined four ways), and `runCodec` (SWC frame by frame through the Wasm codec, aligned by its delay);
  - `align` for a reference codec's priming delay.
- [`src/experiments/codec.ts`](src/experiments/codec.ts): the entry point (`npm run experiment:codec`). Arguments: `--out`, an optional `--pcm`/`--sample-rate`/`--title` excerpt, `--seconds` (4–60), and `--opus`. It writes `report.md`, `results.json`, and WAV files, and owns file and process I/O.
- [`src/experiments/opus/`](src/experiments/opus): `main.cjs` and `page.html` round-trip PCM through WebCodecs' Opus in a hidden Electron window, the DJ app's own Electron found through `require('electron')`. Local files only; used only with `--opus`.
- [`test/codec.test.ts`](test/codec.test.ts): the loop is deterministic; SWC at a 16 kHz core runs at 30–70 kbit/s with 11.1 ms of delay; choosing per block never predicts worse; a program correlated at 8 kHz is timed within 100 µs (sinc under 10 µs RMS).

### [`web/`](web)

- [`index.html`](web/index.html) and [`dashboard.css`](web/dashboard.css): the dashboard page (dark, CSP `'self'`).
- [`dashboard.js`](web/dashboard.js):
  - §10: delivery and transport settings, masts, the Bluetooth mesh (toggle), phones coloured by delivery state (cyan wavefront, orange late, magenta froze), the delivery summary, cells, and the comparison table (`/api/delivery/compare`); the selected device's route, bound, wavefront and freezes. In a crowd only the selected phone is named, and the ranging matrix is left out when a round ranged no pairs.
  - The listener: a ring with an ear arc, placed by clicking empty ground (or the Listen panel's buttons).
  - External speakers: a faint wedge of a catalogue speaker's horizontal coverage around its axis (none for 360° or a steep tilt), and its kind, power, codec, and coverage in the details.
  - Polls `/api/state` every second and refetches the field when `version` or the playback mode changes.
  - Draws the terrain (hillshade and 1 m contours), the structures, every loudspeaker's axis (shortened by its tilt; a ring when it faces up, dashed when down), Bluetooth speakers linked to their phones, roles when following, and the overlays on a canvas. Shows each device's plan and weight, its output check (latency, measured and true bands, axis estimate), the announce statistics, and "Where §9 aligned".
  - Drag moves a device. The selected phone's screen sits in its own slot, so its iframe never reloads on refresh.
- [`listen.js`](web/listen.js): the Listen panel (`createListenPanel`). The track streams through one `<audio>` element (the local track, preselected when the simulator has one; a random Apple Music preview; or a picked file as a `blob:` URL, which the CSP's `media-src` allows), with a seek bar and "Random point"; Play routes it into a mono bus (the PA's program), and per speaker a `DelayNode` (its arrival offset), a `ConvolverNode` (its impulse response, not normalized), a dropout gain (its §10 freezes, scheduled 2 s ahead, repeating with the delivery run), and a mute; a limiter before the output. New plans (a phone leaving or joining, a new round), a moved listener, or another mode fetch new responses; each speaker cross-fades to its new chain only once that chain carries sound (its arrival offset plus the band filters' half length, `FILTER_READY_S`), since a fresh delay line and convolver are silent at first and switching at once left a gap.
- [`phone-bridge.js`](web/phone-bridge.js): defines `window.AppXNative` (the Android shape) and forwards each request to `/api/bridge?device=…`.

### [`test/`](test)

- `world.test.ts`: speed of sound, ISO absorption, hill obstruction, path geometry, 3D frequency-dependent directivity (face up, sideways, the PA's horns), structures (crossings, mass law, barrier attenuation, detours, the treble shadow behind a house, facade echoes), ground reflection, and loudspeaker response.
- `estimate.test.ts`: two-way and one-way ranging, the native alignment vectors, localization, and Procrustes.
- `announce.test.ts`: hop codes (each sub-band once, at most one coincidence), sidelobes < 0.22 and cross-talk < 0.15 through the kernel, four concurrent phones found with no ghost, a loud neighbour's leak never named, own-announce cancellation > 18 dB and no confusion while sounding, a dancer's announce lost at rest rate and found with the rate search (lag within 2 samples, speed within 0.05 m/s), the rate grid, and the colouring.
- `calibration.test.ts`: a quiet flat field with probes (all heard; phone pairs within 8 cm; PA pairs within 0.5 m; latency within 0.3 ms; delay within 0.5 ms) and with announces (every pair, 3 slots, PA alone, 0 misidentified), a dancing phone (wrong ranges without the Doppler search; with it, 0 misnamed and every pair right), the §9 observations, the hill in both modes, the planner at poor and good clock sync, the ultrasonic range limit, and no detections in pure noise.
- `sounding.test.ts`: phones' latency and bands from their own microphones; the SBC Bluetooth speaker no announce reaches, timed by its output check; per-band relevance (the PA carries the bass at a floor phone); the axis from band balance in a ring.
- `weights.test.ts`: roles from shares (leaders, followers, groups); following the flow at ±1.4 ms sync (every microphone within 0.25 ms, the graph halved); the level cap and islands keeping echoes near the PA's own; a dense crowd promoted as a group.
- `trajectory.test.ts`: the oracle transitions against the cores' vectors.
- `alignment.test.ts`: end to end on the hill: reports, helper plans, acknowledgements, spreads under 1 ms at every measuring microphone (over 50 ms unaligned), phone sync states, and the planned field; then `weighting: 'follow'`: only the PA planned, followers in sync without plans, under 1 ms at every microphone, fewer observations for the planner.
- `reach.test.ts`: reach growing with speakers, ordering, and self-exclusion.
- `peer-map.test.ts`: nearby boundary, farther identity/geometry removal, movement privacy, missing coordinates and location denial.
- `delivery.test.ts`: the festival's size and extent, ideal and deterministic runs, TCP ordering against datagram loss, concealment, freeze intervals matching the counted freezes, offload taking phones off the cells and the laptop's seed, and the comparison at the drop (datagrams over offload freeze under a fifth of TCP to every phone; a live zone and the 3 s budget in every mode).
- `results.test.ts`: RESULTS.md matches `buildResults`.
- `image.test.ts`: `crc32`'s check value; a PNG's rows and chunk checksums; LZW round trips (through a dictionary reset); an animated GIF's loop, delays and transparent unchanged pixels, decoded frame by frame; the font.
- `codec.test.ts`: the codec experiment's bench (see [Codec experiment files](#codec-experiment-files)).
- `booth.test.ts`: the booth's mesh is the laptop-to-`b4` chain, each phone at its hop with most frames first over Bluetooth and a bound under three quarters of the cell's, `b4` a relay under offload; end to end, all four join, are `late`, and the delivery view shows it.
- `festival.test.ts`: end to end through the helper with 130 phones: all join, every one is planned and acknowledged; late near the PA, `wavefront` phones never later than the true arrival and at most the 20 ms cap ahead of it, delays within windows and 3 s, far phones over 1.4 s, few freezes, fewer phones on the cells; phone screens in sync or calibrating; switching to TCP and the comparison route.
- `speakers.test.ts`: coverage orders, a horn's two apertures in any direction (tilted up included), a 360° speaker, placements (aim vectors, volume never above full, no codec on a cable); against the PA, a speaker turned back echoes more and reinforces less than one aimed with the flow, a phone barely matters, an omni speaker ignores its aim; the echo-safe margin constant with distance and a PA top 160 m out below −24 dB; and the garden round: every route's latency within its route bias, and the subwoofer's bass found without the announce band.
- `auralize.test.ts`: the band filters add up to one impulse; a speaker's arrival offset, level, side (left or right), and band balance (a phone's missing bass) in its impulse response; nobody playing renders nothing.
- `server.test.ts`: the local track streamed whole and by range (206, 416), `byteRange` and `audioTypeOf`, the listening route (the PA alone renders one audible response; points outside the venue and unknown modes are refused), the music routes with a fake source, the Apple Music source against a fake `fetch` (hosts other than Apple's are skipped, previews labelled `audio/mp4`), the bridge methods and errors, DJ-app booth takeover with auto-joining phones and privacy-filtered joined peer snapshots, the injected phone page, path traversal, and settings validation.

## Commands

Run from the repository root.

```sh
npm run check -w appx-simulator   # typecheck + tests (verified 2026-09-27: 98 tests)
npm start -w appx-simulator       # dashboard on http://127.0.0.1:8790, helper on ws://127.0.0.1:8788/ws
npm run start:festival -w appx-simulator   # the 130-phone festival (or SIM_SCENE=festival)
npm run start:garden -w appx-simulator     # guests' loudspeakers (or SIM_SCENE=garden)
npm run start:booth -w appx-simulator      # four phones next to the DJ on a Bluetooth chain (or SIM_SCENE=booth)
npm run start:garden -w appx-simulator -- --music ~/Music/set.mp3   # with a local track to listen to (or SIM_MUSIC)
# Then open the dashboard and press Play in the Listen panel (or pick "Random Apple Music track" or a file);
# "Random point" jumps within a long track; click empty ground to move the listener.
npm run results -w appx-simulator          # regenerate RESULTS.md (about 16 s); add -- --check to only compare
npm run maps -w appx-simulator             # regenerate the reference maps in docs/graph (about 30 s)
npm run experiment:codec -w appx-simulator -- --out <dir> [--pcm <mono f32> --sample-rate 44100] [--opus]   # CODEC_EXPERIMENTS.md
```

Testing the DJ app against the simulator:

1. Start the simulator.
2. Run `npm start -w appx-dj-app`.
3. In the DJ app, open **Network**, choose **Remote helper** `ws://127.0.0.1:8788/ws`, and start the party.

The DJ app's party takes the booth PA, and simulated phones join it and appear in its speaker list. The Claude Code preview entries `simulator` and `simulator-festival` in [`.claude/launch.json`](../.claude/launch.json) run `npm`, so `npm` must be on the launcher's PATH.

Testing the phone apps against the simulator (debug builds; [`BRIDGE.md` §5](../docs/BRIDGE.md#5-development-the-venue-simulator-link-debug-builds-only); verified 2026-09-26 on both platforms with the festival, and 2026-09-27 with the garden: iOS on `g5`, Android on `g6`, leave and rejoin re-planned): start the simulator, then launch the app so it drives one scene phone (it takes over that phone from the auto player; its screen appears after the first 2 s poll):

```sh
adb shell am start -n com.appx.app/.MainActivity --es appx.simulator.url http://10.0.2.2:8790 --es appx.simulator.device f40
xcrun simctl launch booted com.appx.app -AppXSimulatorURL http://127.0.0.1:8790 -AppXSimulatorDevice f40
```

Several apps at once (verified 2026-09-27 with the booth: iPhone 17 on `b1`, iPhone Air on `b3`, two Pixel 10 Pro emulators on `b2` and `b4`, so every Bluetooth hop crosses platforms): boot each device, then name it with `simctl launch <udid> …` or `adb -s emulator-<port> …`. Two instances of one AVD run side by side with `emulator -avd <name> -read-only -port 5554` (and `5556`). Gradle needs a JDK: `JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"` when none is on PATH.

## Known gaps

- **Acoustics:**
  - First-order reflections only; no reverberation tail, weather gradients, wind, or crowd absorption.
  - Terrain diffraction uses a single knife edge. Buildings are convex with flat roofs; several structures on one path combine as a series of over-the-top losses; noise sources ignore structures.
  - Path levels and phases use the signal's band centre, corrected per announce chip for air and device response only.
- **Devices:**
  - Patterns are one analytic family (P2P model §5.1), not measured ones; two apertures multiply a horizontal and a vertical term (a separable approximation, no lobes or horn-mouth diffraction). The catalogue's models are nominal, not measured products. Distortion is memoryless soft clipping of the device's own signal; a loudspeaker playing music and an announce at once (intermodulation) is not modelled.
  - The DJ microphone's position is a fixed offset. A Bluetooth link's latency is constant (no jitter) and its codec a fixed low-pass.
  - Movement only stretches signals (Doppler): positions stay put during a round, so a moving device's ranges are those of its starting point.
- **Calibration:**
  - One round at a time; the colouring uses coarse location, not what the previous round heard.
  - The own-announce canceller is linear, so devices cannot listen while they sound; no continuous refinement from program material, or recalibration on movement.
  - Without output checks, announce timing (17.6–20 kHz) is reported as §9 band 5. With them, per-band relevance comes from 0.1 s chirps, which neighbours rarely hear in the two lowest bands; timing stays broadband.
  - Output checks rerun in full whenever the members or the scene change (seconds of computation on the hill).
  - The Doppler search is brute force over rates; a frequency pilot or Doppler-robust codes (P2P model §53.4) are not implemented.
- **Delivery (§10):** a first-order network model. Losses are independent per phone (a real cell's may be correlated), and Bluetooth has no bandwidth limit beyond its hop time and forwards without contention. Bounds are measured once per round, with no re-planning during the rush. There is no venue Wi-Fi, no adaptive bitrate, and no forward error correction beyond Opus concealment. The festival's PA timing far out assumes program correlation works wherever the PA is above the ambient noise. A follower keeps its masked PA time out of its report, so it is not offered a wavefront plan.
- **Parties:** only the booth party is simulated acoustically, and the DJ app's own audio is not transmitted (transmission is not implemented).
- **Alignment:** plans set delays and band gains that only mask intruders at microphones (no level or tone targets). The planner's status is visible only for the simulated DJ; the DJ app receives its own. A DJ-app PA plays at 0 ms, since today's DJ app accepts nothing else.
- **Weights:** roles are recomputed each round without hysteresis. Followers' playback is computed from the true flow plus noise, not from a simulated correlation of the program. Groups are planned like leaders; the group decision (P2P model §51.5) is open.
- **Guests' loudspeakers:** the sweep is one speaker at a time, direct sound only, at one frequency; several speakers' echoes add up, and reflections and the ground change the picture. The garden's stack is two phones on two cables (one amplifier on one phone would be one route). The dashboard's labels overlap for devices a few metres apart (the stack).
- **Listening:** first-order paths at six band levels, not a room simulation: no reverberation tail, no Doppler, no loudspeaker distortion, and a crude stereo image (no head-related filtering, front and back told apart only by level). Followers play from their computed playback, not from a simulated lock to the flow. Apple Music gives 30 s previews only (a long local track is better for testing); the DJ app's captured audio is not a source yet (transmission is not implemented).
- **Maps:** `docs/graph` is regenerated by hand (`npm run maps`) in the change that moves the model; unlike `RESULTS.md`, no test compares the images, since deflate output may differ between Node releases. Grids are 2.5–5 m, so small features (a phone's own few metres) are interpolated; the GIFs show direct sound only (no echoes) and slow time down.
- **Tests:** no browser tests of the dashboard (the listening panel was checked by hand and with an offline render in a browser preview).

## Next steps

Ordered by what the garden and the sweep showed; each product change goes first to its contract in `docs/` and to every implementation.

1. **Time the PA far out from its program.** A far group now waits (`unmeasured`, P2P §56.5); prototype §7's continuous refinement (correlating the known program over seconds) in the rendered modes so it can play, as the oracle already assumes.
2. **Level targets beyond masking.** Equalization cuts intruders at microphones (P2P §56.4). Next: the echo-safe margin (the level a speaker sends back towards the PA's side at most about 15 dB over the PA's level where it stands, at 1 m) as a level target for points between microphones, compared with §51's follower cap (4 dB over the flow), and tone targets (P2P §19–§22). Never louder than the user's level.
3. **Treat a stack as one speaker.** External routes metres apart that the output check finds complementary (a subwoofer's bands against a top's) should be one leader, or a group with one delay, instead of two incoherent phones.
4. **Fit an unknown speaker's pattern, not a phone's.** Fit the aperture along with the axis from the output check, or report the axis only with its confidence.
5. **Add reflections and several speakers to the sweep,** and a few measured loudspeaker patterns (balloon data) for the catalogue.
