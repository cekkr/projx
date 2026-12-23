# Timing the stage's two sides from the music

Each phone at the simulated festival times the stage's left and right stacks from the stereo program alone ([`PROTOCOL.md` §11.2](../docs/PROTOCOL.md#112-the-hosts-two-sides)). The planner then shares out the channels from those times. Curated from a run on 2026-12-23. The track is not in the repository, so no test compares these tables. [`test/host-sides.test.ts`](test/host-sides.test.ts) runs the same code on a synthetic program.

```sh
npm run experiment:host-sides -w projx-simulator -- --music <stereo file> [--offsets 600,1740,2160,3000,4260,5100]
```

It needs macOS, takes about 75 s for the six excerpts, and uploads nothing.

## Setup

- 130 festival phones, 20 m to 1.1 km from the stage, and two stacks 8 m apart. The left stack plays the left channel and the right stack the right one.
- Six 5.5 s excerpts of a Beethoven album. The two channels correlate between −0.41 and 0.85.
- Each phone records the stage through its own microphone, noise, terrain, reflections and clock. It searches where its coarse location puts the arrival.
- **Each channel on its own** correlates the recording with one channel and ignores the other.
- **Controls:** every third phone also listens to a silent stage, and to both stacks playing the downmix.

## Timing

| Excerpt (s) | Channel correlation | Phones that report | Difference error, median / p95 / worst (µs) | Within 3σ | Each channel on its own: found, median / p95 (µs) | Reports with the stage silent / playing mono, of |
| --- | --- | --- | --- | --- | --- | --- |
| 600 | 0.48 | 130 of 130 | 2 / 8 / 15 | 130 of 130 | 130, 4 / 16 | 0 / 0, 44 |
| 1740 | 0.10 | 130 of 130 | 2 / 8 / 16 | 130 of 130 | 130, 3 / 14 | 0 / 0, 44 |
| 2160 | -0.08 | 129 of 130 | 2 / 19 / 387 | 129 of 129 | 130, 4 / 36 | 0 / 0, 44 |
| 3000 | 0.51 | 130 of 130 | 2 / 18 / 23 | 130 of 130 | 130, 7 / 32 | 0 / 0, 44 |
| 4260 | -0.41 | 126 of 130 | 2 / 13 / 314 | 126 of 126 | 130, 9 / 1866 | 0 / 0, 44 |
| 5100 | 0.85 | 124 of 130 | 3 / 21 / 525 | 124 of 124 | 123, 3908 / 12504 | 0 / 0, 44 |

- **Joint estimation is what makes it work.** In the excerpt whose channels are nearly the same (0.85), correlating each channel on its own is wrong by 3.9 ms at the median. The joint estimate is wrong by 3 µs.
- **Phones say when they do not know.** At most 6 of 130 report nothing. At 5,100 s all six stand 31–54 m behind the stage, where only sound bent over and around it arrives. Every reported error is within three times the uncertainty the phone gives.
- **A mono PA is not mistaken for two sides.** Both stacks then play the same sound, the two arrivals coincide, and the phone omits the field. Before that rule 118–130 of 130 phones claimed to stand on the stage's axis.

## What the planner makes of it

| Times from | Phones leaning | Image heard | Mirrored | A channel missing | Median image | Channel offset error, median / p95 (ms) |
| --- | --- | --- | --- | --- | --- | --- |
| Assumed (60 µs per side) | 47 | 5 % | 1 % | 0 % | 0.011 | 0.06 / 0.17 |
| Measured at 600 s | 43 | 5 % | 0 % | 0 % | 0.010 | 0.00 / 0.01 |
| Measured at 1740 s | 43 | 5 % | 0 % | 0 % | 0.010 | 0.00 / 0.01 |
| Measured at 2160 s | 45 | 5 % | 1 % | 0 % | 0.010 | 0.00 / 0.02 |
| Measured at 3000 s | 42 | 5 % | 0 % | 0 % | 0.010 | 0.00 / 0.02 |
| Measured at 4260 s | 44 | 5 % | 0 % | 0 % | 0.011 | 0.00 / 0.02 |
| Measured at 5100 s | 36 | 5 % | 0 % | 0 % | 0.010 | 0.00 / 0.02 |

- **The plan matches the one from assumed errors.** The [channel experiment](CHANNEL_EXPERIMENTS.md) assumed 60 µs per side. Measured times are closer to the truth, and what listeners hear barely changes.
- **Slightly fewer phones lean** than with the assumed errors, 36–45 against 47. With the exact times 43 do, so the assumed errors made a few phones lean that should not.

## Limits

- Only the stage plays. Phones that play at the same time add their own copies, and the phone hears its own loudspeaker best. Separating the sides then is not tried.
- The microphone's sample rate counts as corrected already ([`PCM_EXPERIMENTS.md`](PCM_EXPERIMENTS.md#passive-program-timing-under-capture-faults)).
- The acoustics are simulated, with first-order reflections and no reverberation. No phone has recorded a real stage.
- One album of classical music. A program whose channels are the same gives nothing to measure.
