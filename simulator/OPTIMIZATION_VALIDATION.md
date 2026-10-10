# Festival optimization: all listener points

Generated with the joint optimization command; `--validation-only` reruns just this check. Same seeded venue and oracle as OPTIMIZATION_EXPERIMENTS.md, with no listener subsampling. This is a denser spatial check, not an independent venue trial.

All 520 points on the 5 m rings, 520 on the 30 m rings, and 841 on the 25 m party-ground grid. Definitions and model limits are the same as the joint report. The softer causal mask means a −13 dB floor instead of −20 dB, with the existing 25 ms compression, 1.5 s budget and 0.6 s reset.

| Candidate | Playing | DJ ms | Delay p90 ms | Missed % | Frozen 40ms / 2fr s/min | Received kbit/s | Max radio kbit/s | 5m coverage / clean % | 30m coverage / clean % | Ground clean % | 5m level p10–p90 dB | 5m echo / pre % | Mean band gain, median dB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Current 128/20 | 121 | 209 | 1500 | 0.7 | 0.26 / 0.26 | 128.0 | 734 | 91.2 / 83.8 | 90.4 / 82.1 | 64.4 | 60.3–90.5 | 14.2 / 4.6 | -6.2 |
| 64/10 reference | 122 | 209 | 1500 | 0.2 | 0.11 / 0.11 | 64.0 | 407 | 95.8 / 86.2 | 93.1 / 82.1 | 64.4 | 62.6–90.5 | 11.9 / 4.2 | -6.0 |
| 64/10 causal 25ms | 113 | 209 | 1265 | 0.2 | 0.09 / 0.09 | 64.0 | 407 | 94.2 / 87.7 | 91.5 / 87.3 | 66.0 | 62.1–90.5 | 1.9 / 4.6 | -5.8 |
| 64/10 causal softer mask | 120 | 209 | 1284 | 0.2 | 0.09 / 0.09 | 64.0 | 407 | 94.2 / 87.7 | 91.5 / 87.3 | 66.0 | 62.1–90.5 | 1.9 / 4.6 | -5.3 |
