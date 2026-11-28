# Joint sound and delivery optimization — 2026-10-10

The [generated comparison](OPTIMIZATION_EXPERIMENTS.md) tests stream size, frame duration, transport, delay planning and level regulation together. It keeps the current product contracts and simulator defaults unchanged. Its acoustic measurements use fixed listener samples; they are not the full-grid statistics in [RESULTS.md](RESULTS.md).

## What to carry forward

**Use Opus 64 kbit/s in 10 ms datagrams with Bluetooth offload as the next transport baseline to test on devices.** On the festival's three network realizations, frozen time under the 40 ms assumption falls from 0.26/0.18/0.23 to 0.11/0.05/0.07 seconds per minute. Playing counts are 122/124/125 against 121/124/125 at 128 kbit/s in 20 ms. The busiest modelled radio falls from 734/822/836 to 407/452/463 kbit/s. At 48 kbit/s it falls further, but the dropout improvement is small and the actual codec's spectral error is higher. Adaptive/10 behaves close to fixed 64 on this mesh; its average received bitrate is about 60 kbit/s. A cell-only TCP stream remains worse at every compared stream size.

**The festival benefits from causal timing with a gentler masking floor, as an opt-in candidate.** The [dense spatial check](OPTIMIZATION_VALIDATION.md) uses all 520 points on each listener ring and all 841 party-ground grid points:

| Festival outcome | Current 128/20 | 64/10, existing planner | 64/10, causal with −13 dB floor |
| --- | --- | --- | --- |
| Phones playing | 121 | 122 | 120 |
| Planned delay, 90th percentile | 1.500 s | 1.500 s | 1.284 s |
| Frozen seconds/minute, 40 ms assumption | 0.26 | 0.11 | 0.09 |
| 5 m: coverage at 60 dB | 91.2% | 95.8% | 94.2% |
| 5 m: clean coverage | 83.8% | 86.2% | 87.7% |
| 5 m: strong echoes | 14.2% | 11.9% | 1.9% |
| 5 m: strong pre-echoes | 4.6% | 4.2% | 4.6% |
| 30 m: clean coverage | 82.1% | 82.1% | 87.3% |
| Ground: clean coverage | 64.4% | 64.4% | 66.0% |

This keeps the causal prototype's 25 ms compression, 1.5 s budget and 0.6 s reset, but changes `maskingFloorDb` from −20 to −13. It restores seven players versus the causal default's 113 without changing these 1 kHz listener statistics. It is a tradeoff: relative to the 64/10 reference it loses two players and 1.6 percentage points of near coverage, and pre-echoes rise by 0.4 points. The 15 ms compression variant gave no sampled festival benefit over 25 ms. The DJ set still waits 209 ms, so this does not reduce the DJ zone's wait.

**Keep level regulation, and do not apply the festival timing candidate everywhere.** On the plain's sampled panel, at 64/10, ordinary regulation gives 57.8% clean near coverage against 53.1% without regulation, 51.6% with the louder 0.75 target quantile, and 48.4% with the edge echo guard. The causal variants fall to 29.7–39.1%: their delay reduction is purchased with too much lost coverage. In the countryside the 0.75 quantile raises sampled near clean coverage from 43.8% to 51.6%, but also raises the near level's 90th percentile from 84.7 to 89.3 dB and increases pre-echoes. That is a venue-dependent level tradeoff, not a new global setting. These countryside/plain results are exploratory 64-point panels and need dense spatial and listening checks before adoption.

## Compression measured on real encoders

The existing codec benchmark ran on its deterministic four-second, mono, 48 kHz dance loop: SWC encoded and decoded in Wasm, Opus encoded and decoded through Electron's WebCodecs. Transport simulations use nominal Opus sizes and SWC's measured mean packet size. The quality figures below are from the actual decoded signal before network loss, not from the transport model.

| Codec, 10 ms frames | Actual kbit/s | Log-spectral distance, all / ≥8 kHz dB | Frame + codec delay ms |
| --- | --- | --- | --- |
| Opus 32 | 33.0 | 1.78 / 1.03 | 16.5 |
| Opus 48 | 49.0 | 1.37 / 0.79 | 16.5 |
| Opus 64 | 65.1 | 1.08 / 0.62 | 16.5 |
| Opus 96 | 97.3 | 0.70 / 0.34 | 16.5 |
| Opus 128 | 129.4 | 0.56 / 0.21 | 16.5 |
| SWC 16 kHz core, white 30 dB | 48.6 | 1.53 / 2.58 | 11.1 |

Lower spectral distance is better, but this is an envelope error metric, not a listening test. Opus 64 improves this metric over 48 for 16 kbit/s more; SWC saves about 5.4 ms but has appreciably more high-band error than Opus 48 at similar bitrate. These results support retaining Opus as the planned codec and evaluating 48–64 kbit/s in 10 ms frames. They do not establish performance for stereo, different music, phones, or under actual packet-loss concealment. The broader codec experiments remain in [CODEC_EXPERIMENTS.md](CODEC_EXPERIMENTS.md).

## Reproduction

From the repository root:

```sh
npm run experiment:optimization -w projx-simulator
npm run experiment:optimization -w projx-simulator -- --validation-only
npm run experiment:codec -w projx-simulator -- --out /tmp/projx-optimization-codec --seconds 4 --opus
npm run check -w projx-simulator
```

The codec command writes its full report, JSON measurements and listening WAVs under the chosen temporary directory. The joint experiment rebuilds `OPTIMIZATION_EXPERIMENTS.md` and `OPTIMIZATION_VALIDATION.md`; `--validation-only` writes just the latter. The notes here are curated separately. No local music file, new dependency or network download is required.

## Measurement limits

- Acoustic panels measure first-order paths at 1 kHz, including reflections. Six-band gains are checked for safe numerical ranges, but this is not a six-band perceptual quality score. There is no wind, crowd absorption or physical-device measurement.
- Delay percentiles are the planner's common emission delays from its content epoch; the DJ delay is reported separately. They are not listener arrival times or resynchronization ramp durations. Coverage is steady-state acoustic coverage, not weighted by each phone's instantaneous delivery losses.
- Clean coverage requires at least 60 dB and neither a strong echo nor pre-echo. All candidates use the same listener denominator, including the neighbourhood of silent phones. Muting everything cannot win this measure.
- Dropouts are reported with both the existing two-frame rule and a fixed 40 ms assumption. Shorter frames otherwise change the threshold as well as the delivery. Neither is measured Opus PLC quality.
- A selected band-limited plan is scored against its separately simulated lighter stream. The two streams do not compete for simultaneous airtime in this first-order model; the radio column describes the full-program run only.
- Lower compression rates alter packet size and delay in the transport model; they do not alter the acoustic source spectrum. Compare the independent codec-quality table before choosing a stream.
- The Bluetooth model's two passes do not enforce a packet-by-packet capacity limit or model contention. The inventory row also omits control overhead and changes the forwarding model; use [PHONE_EXPERIMENTS.md §4](PHONE_EXPERIMENTS.md#4-delayed-have-maps-avoiding-redundant-bluetooth-payloads) for an isolated, paired inventory comparison.
- The two extra network seeds change the network realization on the same venue and fixed calibration. They do not prove generalization to other crowd layouts. No experiment in this change retunes the default planner or applies a prototype to the native apps.
