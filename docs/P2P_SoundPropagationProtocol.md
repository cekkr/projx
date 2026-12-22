# Mathematical and algorithmic model for a distributed P2P sound system

For a guided reading, start with the final sections: they develop the reasoning step by step and refer back to the detailed formulas. §50–§53 revise the model with what the venue simulator ([`simulator/`](../simulator/AGENTS.md)) has measured.

| Reading path | Contents |
| --- | --- |
| [§46 — From space to equations](#guida-spazio-temporale) | Elevation, microphones, compensation, equations between neighbors, and zone adaptation. |
| [§47 — Realignment without jumps](#raccordo-senza-salti) | Acceleration/deceleration, drift, trajectories, and buffers. |
| [§48 — Devices and server](#calcolo-distribuito) | Computational budgets, versioned plans, and handling network delays. |
| [§49 — Examples and checks](#esempi-e-verifiche) | Numerical calculations and cases to validate in the simulator. |
| [§50 — What the simulator has shown](#simulator-findings) | Measured limits of calibration and alignment, and which parts of the model they change. |
| [§51 — Speaker weights](#speaker-weights) | Leaders, followers that follow the flow, islands, and groups; why low weight can leave the equations. |
| [§52 — Orientation and output routes](#orientation-and-routes) | Loudspeakers pointing anywhere (up included), Bluetooth speakers, and the per-band output check. |
| [§53 — Shared pilots and rate-matched detection](#shared-pilots) | Offline acoustic pilot design, FFT limits, and reading recordings faster or slower to match them. |
| [§55 — Guests' loudspeakers](#guests-loudspeakers) | Speakers by power, aperture, and aim against the PA: where they echo, the echo-safe level, stacks, and far components. |
| [§56 — The appointment field](#appointment-field) | The "waving delay": zero latency at the DJ, every listener's own "now", speakers timed where their sound goes, and per-band equalization by masking. Adopted in PROTOCOL §9. |
| [§58 — Level regulation](#level-regulation) | Volume and six-band EQ from §19–§23: every speaker brought to the party level at its zone's edge, a hearing ceiling, never unmasking; what 500 speakers on a plain show. Adopted in PROTOCOL §9.4 step 10. |
| [§59 — The causal field](#causal-field) | The relay field's clamps and the pre-echoes they make; the causal order of two emissions; a speaker's deformation as a quadric; echo conservation around every loop; time on hyperboloids and level on Apollonius spheres; what runs one way (level, wind, the ear's arrow of time); a planner that never pre-echoes. Proposal. |

## 1. Objective

**Status: proposed model; a first slice is adopted.** This document explores a spatial and multiband extension. The contract remains [PROTOCOL.md](PROTOCOL.md): its §9 adopts the six bands and bounded band controls (§13–§14, §19), measurement weights and the delay graph with its checks (§46.2–§46.7), quintic realignment (§47), verify-then-execute plans (§48.2), and the appointment field with equalization by masking (§56), with the helper as the default planner. Everything else here, including the formulas, structures, and pseudocode, introduces no wire messages or capabilities. The simulator has prototyped §51–§53 (speaker roles, orientation, output routes and checks, rate-matched detection); their numbers come from its first-order acoustic model, not from real devices.

Consider a distributed set of $N$ speakers $S=\{S_1,\ldots,S_N\}$ connected through a P2P network. Each speaker is described by:

$$
S_i=\left(
\mathbf{s}_i,R_i,D_i,\mathcal{K}_i,H_i,
\mathbf{V}_{c,i},V_{d,i},\boldsymbol{\epsilon}_i,C_i
\right).
$$

| Symbol | Meaning |
| --- | --- |
| $\mathbf{s}_i=(x_i,y_i,z_i)$ | Three-dimensional position in the local model. |
| $R_i\in SO(3)$ | Rotation from the speaker's coordinate frame to the environment's frame, representable by a unit quaternion. Includes upward or downward tilt and rotation about its own axis. |
| $D_i(\mathbf{u},f)$ | Complex radiation pattern over the entire sphere: amplitude and phase in the local unit direction $\mathbf{u}$, for each frequency. Does not assume a cone or a single emission axis. |
| $\mathcal{K}_i$ | Capabilities: reproducible bands, calibrated response, level limits, hardware latency, available filters, and support for per-band timing corrections. |
| $H_i(\mathbf{x},f)$ | Map of acoustic transfer from the speaker to the 3D point $\mathbf{x}$, including the environment, with compensation controls at their neutral settings. |
| $\mathbf{V}_{c,i}=[V_{c,i,0},\ldots,V_{c,i,5}]$ | Six amplitude gains in dB, independently adjustable for each equalization band. |
| $V_{d,i}=\delta_i$ | A single scheduled delay shared by the speaker; the symbol $V_d$ denotes a time, not a volume. |
| $\boldsymbol{\epsilon}_i=[\epsilon_{i,0},\ldots,\epsilon_{i,5}]$ | Small optional timing corrections for the bands, constrained as in §14. |
| $C_i$ | Local clock, offset, drift, and timing uncertainty. |

The global volume $V_i$ and the six values $\mathrm{EQ}_{i,b}$ are one possible parameterization of the same gains: $V_{c,i,b}=V_i+\mathrm{EQ}_{i,b}$ (§23). Here, “channel” means a frequency band, not a stereo channel or an independent spatial source.

A speaker can radiate mainly upward, in multiple lobes, or in all directions. It can be nearly omnidirectional at low frequencies and directional at high frequencies. Even an ideally omnidirectional source produces nonuniform coverage in the presence of terrain, buildings, and obstacles: coverage is described by $H_i$, not by orientation alone.

Band gains are distinct variables, subject to the limits of the same speaker. Delays remain tied to $V_{d,i}$: the six bands are not treated as six speakers with arbitrary emission times.

The objective is to approximate a desired spatiotemporal acoustic field:

$$
\boxed{\text{digital audio}\rightarrow\text{local emission}
\rightarrow\text{physical propagation}\rightarrow\text{coherent spatial perception}}
$$

Positions and detailed maps remain local; calibration is automatic and does not require users to enter distances, orientations, or delays. Microphone audio and precise coordinates are neither persisted nor transmitted. Any future exchange of derived estimates will require a contract compatible with projX's privacy principles.

---

## 2. Three different times

It is essential to distinguish three timing domains.

### 2.1 Network arrival time

The packet containing the audio reaches the speaker at time:

$$
T_i^{\mathrm{net}}
$$

This time is affected by:

$$
L_i=\text{latency}
$$

and:

$$
J_i=\text{jitter}.
$$

It must not directly determine when the speaker plays.

---

### 2.2 Emission time

The speaker is scheduled to start a given audio sample at global time:

$$
T_i^{\mathrm{emit}}.
$$

---

### 2.3 Acoustic arrival time

Sound reaches a point in space $\mathbf{x}$ at time:

$$
\boxed{
T_i^{\mathrm{arrival}}(\mathbf{x})
=
T_i^{\mathrm{emit}}
+
\frac{d_i(\mathbf{x})}{c}
}
$$

where:

$$
d_i(\mathbf{x})
=
\|\mathbf{x}-\mathbf{s}_i\|
$$

and $c$ is the speed of sound.

At approximately $20\,{}^\circ\mathrm{C}$:

$$
c\simeq343\,\mathrm{m/s}.
$$

In accordance with [PROTOCOL.md §3](PROTOCOL.md#3-acoustic-compensation), for dry air:

$$
c(T)=331.3\sqrt{1+T/273.15}
$$

with $T$ expressed in °C.

---

## 3. The DJ's look-ahead

Suppose the system receives the music content:

$$
L_{\mathrm{pre}}=10\,\mathrm{s}
$$

before it is actually played.

These 10 seconds are not an acoustic delay.

They are a **planning time window**.

If a sample belongs to the musical event:

$$
T_0
$$

each peer must receive it before:

$$
T_i^{\mathrm{emit}}-T_{\mathrm{decode}}.
$$

The minimum condition is therefore:

$$
T_i^{\mathrm{net}}
<
T_i^{\mathrm{emit}}-T_{\mathrm{decode}}.
$$

The network can therefore have different latencies provided that:

$$
\boxed{
T_i^{\mathrm{net}}\ll T_i^{\mathrm{emit}}
}
$$

and the buffer absorbs jitter and retransmissions.

The network thus distributes the **future**, while acoustics determines exactly when that future must be turned into sound.

---

## 4. Desired timing field

The key point is that we do not necessarily impose:

$$
T_i^{\mathrm{emit}}=T_j^{\mathrm{emit}}.
$$

This would produce simultaneous digital playback, but not necessarily correct acoustic propagation.

Instead, we introduce a **desired timing field**:

$$
\Psi(\mathbf{x})
$$

which specifies when the acoustic wavefront should reach each point in space.

A wave from a virtual source $\mathbf{o}$ can be described by:

$$
\boxed{
\Psi(\mathbf{x})
=
\frac{\|\mathbf{x}-\mathbf{o}\|}{c}
}
$$

and therefore:

$$
T^{\mathrm{desired}}(\mathbf{x})
=
T_0+\Psi(\mathbf{x}).
$$

The distributed sound system seeks to approximate this field. Choosing a virtual source is one example; §46.5 defines how to adapt the field between zones using measurements and speaker constraints.

For speaker $i$:

$$
T_i^{\mathrm{arrival}}(\mathbf{x})
=
T_0+\delta_i+
\frac{\|\mathbf{x}-\mathbf{s}_i\|}{c}.
$$

We then define the timing error:

$$
\boxed{
r_i(\mathbf{x})
=
\delta_i+
\frac{\|\mathbf{x}-\mathbf{s}_i\|}{c}
-
\Psi(\mathbf{x})
}
$$

Ideally:

$$
r_i(\mathbf{x})=0.
$$

---

## 5. Geometry, radiation, and the 3D acoustic map

### 5.1 Direction in the speaker's coordinate frame

For a point $\mathbf{x}\ne\mathbf{s}_i$:

$$
d_i(\mathbf{x})=\|\mathbf{x}-\mathbf{s}_i\|,
\qquad
\mathbf{u}_i(\mathbf{x})=R_i^\top
\frac{\mathbf{x}-\mathbf{s}_i}{d_i(\mathbf{x})}.
$$

Azimuth and elevation are obtained from $\mathbf{u}_i=(u_x,u_y,u_z)$:

$$
\theta_i=\operatorname{atan2}(u_y,u_x),
\qquad
\phi_i=\operatorname{atan2}(u_z,\sqrt{u_x^2+u_y^2}).
$$

We then evaluate $D_i(\mathbf{u}_i,f)$, equivalently $D_i(\theta_i,\phi_i,f)$. The pattern covers the entire sphere, including vertical directions; at the poles, the vector is used directly without requiring a defined azimuth. One possible normalization is $\max_{\mathbf{u}}|D_i(\mathbf{u},f)|=1$, separating out the speaker's absolute sensitivity. For an ideally omnidirectional source, $D_i=1$ and $R_i$ does not change the radiation.

The dependence of directivity on angle and frequency is also illustrated in the [COMSOL — Loudspeaker Driver](https://doc.comsol.com/6.4/doc/com.comsol.help.models.aco.loudspeaker_driver/loudspeaker_driver.html) model. A spherical pattern does not assume rotational symmetry.

The axis can point anywhere: a phone lying on a table faces up, one in a hand is tilted, a Bluetooth speaker faces wherever its owner put it. The simulator uses a simple family of patterns to generate such cases, with $\theta$ the angle between the axis $R_i\hat{\mathbf{e}}$ and the direction of interest, $k=2\pi f/c$, $a$ the radiating size, and $n$ the high-frequency order:

$$
|D_i(\theta,f)|^2=\max\left(D_{\min},\ (1-m)+m\left(\frac{1+\cos\theta}{2}\right)^{2n}\right),
\qquad m=\frac{(ka)^2}{1+(ka)^2}.
$$

A box small against the wavelength radiates evenly ($m\to0$); above $ka\approx1$ it beams ($m\to1$). With a phone-sized $a\approx3.5$ cm and $n=1$, a phone lying face up is still omnidirectional in the bass but loses about 6 dB of treble towards every listener around it ($\theta=90^\circ$), and up to its floor (−15 dB) behind it. These are test-case generators, not measured patterns; §52 describes what devices measure of them.

### 5.2 From radiation to propagation through the environment

$D_i$ describes the source; $H_i(\mathbf{x},f)$ describes what reaches the point. One possible path-based approximation is:

$$
H_i(\mathbf{x},f)=F_i(f)
\sum_{p\in\mathcal{P}_i(\mathbf{x})}
D_i(\mathbf{u}_{i,p},f)\,
G_{i,p}(\mathbf{x},f)\,
e^{-j2\pi f\tau_{i,p}(\mathbf{x})}.
$$

$F_i$ is the reference electroacoustic response, excluding the common hardware latency already compensated by the scheduler. Each path $p$ has a local departure direction $\mathbf{u}_{i,p}$, a travel time $\tau_{i,p}$, and a complex factor $G_{i,p}$ accounting for geometric spreading, absorption, reflections, and diffraction. The phase due to travel time is already in the exponential and must not be counted again in $G_{i,p}$.

Terrain, buildings, and obstacles alter the paths and their coefficients in a frequency-dependent way. A reflection can reach the audience even when the speaker points upward; an obstacle can create very different coverage at low and high frequencies. A single distance or coverage cone cannot represent these cases.

The path sum is an approximation, not a complete wave solver: near the speaker or in complex fields, measured transfer functions are preferred. Local samples of $H_i$, confidence, and measurement time are stored on an adaptive grid (§35). Measurements between peers constrain only the observed points; interpolation and modeling do not automatically reveal the entire 3D map. Movement, rotation, or environmental changes require a new estimate.

**Measured points instead of a fitted map.** Describing $H_i$ as a function of space, by interpolating between measurements or fitting a parametric pattern, is tempting but fragile: paths change behind every obstacle, the pattern depends on an orientation nobody entered, and an interpolated value cannot be verified. The model therefore treats the map as samples at the points that matter, the microphones of the devices themselves (which is where listeners are), and verifies by brute force at every one of them. Each device checks what it hears, $O(K)$ work for its $K$ audible neighbors; the planner accepts only constraints it can verify there (the coherence check of §46.7 and PROTOCOL §9.4); nothing is aligned on the strength of an interpolation. Between microphones the field stays unknown. §51 shows how to keep it safe without a map (a speaker that follows the flow is never early anywhere), and §46.6 why widening a coherent region is a matter of geometry and level, not of a better fit. Interpolation remains useful for display, and for proposing where the next measurement would help.

An energy map is derived for each band:

$$
c_{i,b}(\mathbf{x})=
\frac{\sum_{f\in B_b}w_f|H_i(\mathbf{x},f)|^2}
{\sum_{f\in B_b}w_f},
\qquad c_{ki,b}=c_{i,b}(\mathbf{x}_k).
$$

The first reliable arrival, phase, and temporal dispersion are retained separately: energy alone is insufficient for synchronization. The geometric formulas in §2–§9 describe the direct-path, free-field case with zero band corrections; obstacles and multiple paths require $H_i$ and measured times. In that case, equal-arrival surfaces are not necessarily hyperboloids.

---

## 6. Timing reset points and surfaces

Consider two speakers $i$ and $j$.

The difference in arrival times at $\mathbf{x}$ is:

$$
\boxed{
\Delta t_{ij}(\mathbf{x})
=
\delta_i-\delta_j
+
\frac{
d_i(\mathbf{x})-d_j(\mathbf{x})
}{c}
}
$$

Points where the two signals arrive simultaneously satisfy:

$$
\Delta t_{ij}(\mathbf{x})=0.
$$

Therefore:

$$
\boxed{
d_i(\mathbf{x})-d_j(\mathbf{x})
=
c(\delta_j-\delta_i)
}
$$

In two dimensions, this relationship generally produces a **hyperbola**.

In three dimensions, it produces a **hyperboloid**.

This surface represents an actual:

$$
\boxed{\text{timing reset}}
$$

between the two speakers.

If:

$$
\delta_i=\delta_j
$$

we obtain:

$$
d_i=d_j,
$$

that is, the perpendicular bisector plane between the two sources.

---

## 7. One-dimensional case: exact reset position

Consider two speakers on the same line, separated by:

$$
D.
$$

Place speaker $i$ at $x=0$ and speaker $j$ at $x=D$.

Within the segment between them:

$$
d_i=x
$$

and:

$$
d_j=D-x.
$$

The simultaneity condition is:

$$
\delta_i+\frac{x}{c}
=
\delta_j+\frac{D-x}{c}.
$$

This gives:

$$
2x=D+c(\delta_j-\delta_i)
$$

and therefore:

$$
\boxed{
x_{\mathrm{reset}}
=
\frac{
D+c(\delta_j-\delta_i)
}{2}
}
$$

This formula is extremely useful.

Simply changing:

$$
\delta_j-\delta_i
$$

can **physically move the point in space where the acoustic wavefront passes from one speaker to the other**.

It is therefore not necessary to synchronize everything everywhere.

We can design where synchronization should occur.

---

## 8. Alignment zones

In the real world, it is not necessary to impose:

$$
\Delta t=0
$$

with absolute mathematical precision.

Define a tolerance:

$$
\varepsilon_t.
$$

A temporally coherent zone can be defined as:

$$
\boxed{
R_{ij}
=
\{
\mathbf{x}:
|\Delta t_{ij}(\mathbf{x})|
<
\varepsilon_t
\}
}
$$

We can add an intensity constraint:

$$
|L_i(\mathbf{x})-L_j(\mathbf{x})|
<
\varepsilon_L
$$

obtaining an alignment zone:

$$
Z_{ij}
=
\left\{
\mathbf{x}:
|\Delta t_{ij}|<\varepsilon_t
\land
|\Delta L_{ij}|<\varepsilon_L
\right\}.
$$

Within zones $Z_{ij}$, a gradual handoff of acoustic responsibility from one speaker to another can be designed, also checking phase and bands. §46.6 distinguishes moving the boundary from the physically achievable width of the coherent zone.

---

## 9. Phase

For a frequency $f$:

$$
\lambda=\frac{c}{f}.
$$

The phase associated with a delay $\Delta t$ is:

$$
\Delta\varphi=
2\pi f\Delta t.
$$

Two signals are in phase when:

$$
\Delta\varphi=2\pi m
$$

with:

$$
m\in\mathbb{Z}.
$$

Therefore:

$$
\boxed{
\Delta t=\frac{m}{f}
}
$$

and geometrically:

$$
d_i-d_j+
c(\delta_i-\delta_j)
=
m\frac{c}{f}.
$$

There are therefore many phase-alignment surfaces for a single frequency.

For a broadband music signal, however, the truly robust condition is:

$$
m=0
$$

that is:

$$
\Delta t\simeq0.
$$

A $2\pi$ compensation valid at 1 kHz is not necessarily valid at 500 Hz or 8 kHz.

---

## 10. Broadband coherence

To evaluate multiple frequencies simultaneously, we can define:

$$
C_{ij}(\mathbf{x})
=
\frac{
\sum_b
w_b
\cos(
2\pi f_b\Delta t_{ij}
+
\Delta\phi_{ij,b}
)
}{
\sum_b w_b
}.
$$

With:

$$
-1\le C_{ij}\le1.
$$

Values close to:

$$
C=1
$$

indicate high coherence.

A version normalized between 0 and 1 is:

$$
C'=\frac{1+C}{2}.
$$

This quantity can help determine whether two speakers can cooperate in the same zone. $\Delta\phi_{ij,b}$ must include the phase of transfer functions, filters, and $\epsilon$ corrections not already counted in $\Delta t_{ij}$. Bands with no energy or confidence do not contribute to the average. A low score suggests revisiting gains and coverage under the delay constraint in §14, without authorizing arbitrary temporal separation.

---

## 11. Measuring propagation with microphones

Each speaker can use a microphone to measure what it receives from other peers.

The field captured by microphone $j$ is:

$$
y_j(t)
=
\sum_i
h_{ji}(t)*p_i(t)
+
m(t)
+
n(t)
$$

where:

$$
p_i(t)
$$

is the measurement signal emitted by peer $i$;

$$
h_{ji}(t)
$$

is the impulse response of the path $i\rightarrow j$;

$$
m(t)
$$

is the music content;

$$
n(t)
$$

is the noise.

In the frequency domain:

$$
Y_j(f)
=
\sum_iH_{ji}(f)P_i(f)+N(f).
$$

---

## 12. Acoustic pilots and FFT

The system can assign known pilot signals to peers.

Depending on the hardware, these may be:

near-ultrasonic or ultrasonic signals, chirps, pseudorandom sequences, orthogonal codes, small OFDM groups, or signals within the audible spectrum but masked by the music content.

The objective is to know exactly:

$$
P_i(f).
$$

The receiver can then estimate:

$$
\boxed{
\hat H_{ji}(f)
=
\frac{
Y_j(f)P_i^*(f)
}{
|P_i(f)|^2+\epsilon
}
}
$$

when the pilots are sufficiently separable.

An estimate based on cross-spectra is:

$$
\boxed{
H_{ji}(f)
\simeq
\frac{
S_{YP}(f)
}{
S_{PP}(f)+\epsilon
}
}
$$

and is generally more robust in the presence of noise.

Every receiver must know each pilot exactly: the pilots' parameters are shared over the network and each device synthesizes them at its own sample rate (§53.1). A pilot from a moving or drifting source arrives stretched in time, and the recording must be read at the matching rate before this estimate (§53.3).

---

## 13. Measurement channels and control channels are different

The equalizer has only six degrees of freedom:

$$
B=6.
$$

The FFT measurement, however, can have:

$$
M\gg6
$$

bins.

For example:

$$
M=512
$$

or:

$$
M=2048.
$$

This allows detailed measurement of:

$$
H_{ji}(f_0),
H_{ji}(f_1),
\ldots,
H_{ji}(f_M)
$$

before compressing the information into the six control channels.

One possible initial division is:

$$
B_0=40\text{–}120\,\mathrm{Hz}
$$

$$
B_1=120\text{–}300\,\mathrm{Hz}
$$

$$
B_2=300\text{–}800\,\mathrm{Hz}
$$

$$
B_3=800\text{–}2000\,\mathrm{Hz}
$$

$$
B_4=2\text{–}5\,\mathrm{kHz}
$$

$$
B_5=5\text{–}16\,\mathrm{kHz}.
$$

For each band:

$$
A_{ji,b}
=
\sqrt{
\frac{
\sum_{f\in B_b}
w_f|H_{ji}(f)|^2
}{
\sum_{f\in B_b}w_f
}
}.
$$

This lets the algorithm determine, for example, that:

$$
S_i\rightarrow S_j
$$

transmits low frequencies very effectively but high frequencies very poorly.

---

## 14. Group delay

The frequency response also contains timing information.

Group delay is:

$$
\boxed{
\tau_g(f)
=
-\frac{1}{2\pi}
\frac{d\arg H(f)}{df}
}
$$

and can be used to estimate how different spectral components reach the receiver.

In practice, it is also useful to compute the impulse response:

$$
h(t)=\operatorname{IFFT}(H(f))
$$

and look for the first significant path.

The estimated acoustic distance can then be:

$$
d_{ji}
\simeq
c
\left(
\tau_{\mathrm{direct}}-\tau_{\mathrm{hardware}}
\right).
$$

This measurement provides an acoustic distance even without knowing the exact geometric positions of the peers.

If the direct path is obstructed, this is an equivalent path length, not necessarily the Euclidean distance. The measurement must also separate clock offsets and capture/emission latencies from propagation time.

### 14.1 One common delay, bounded band corrections

For each active band $b$, define the commanded delay:

$$
\boxed{\delta_{i,b}=V_{d,i}+\epsilon_{i,b}},
\qquad V_{d,i}=\delta_i.
$$

Set the convention $\min_b\epsilon_{i,b}=0$ and impose:

$$
\boxed{0\le\epsilon_{i,b}\le\Delta_i^{\mathrm{band}}},
\qquad
\boxed{\max_b\delta_{i,b}-\min_b\delta_{i,b}\le\Delta_i^{\mathrm{band}}}.
$$

The limit applies to the difference **between any pair of bands**, not just adjacent bands. As an initial design parameter, $\Delta_i^{\mathrm{band}}\le3\,\mathrm{ms}$ can be tested; this is neither a universal inaudibility threshold nor a guarantee of phase coherence. The final value must be validated for the hardware, filters, and content. For example, corrections of 0, 1, and 3 ms satisfy a 3 ms limit; corrections of 0, 2, and 4 ms violate it even though each adjacent difference is only 2 ms. Without support or reliable calibration, $\Delta_i^{\mathrm{band}}=0$ and all bands share exactly the same delay.

The constraint concerns the speaker's emission, not arrival differences caused by the environment: an echo can arrive much later and does not authorize an independent delay for its band. Furthermore, a six-band equalizer does not imply six delay lines: the corrections require a compatible DSP implementation, declared in $\mathcal{K}_i$.

Filter phase and speaker response also introduce group delay ([Julius O. Smith — Phase and Group Delay](https://www.dsprelated.com/freebooks/filters/Phase_Group_Delay.html)). Limiting the $\epsilon$ parameters alone is therefore insufficient: calibration must also check the actual dispersion of the emission chain, including EQ and crossovers, across the useful bands and overlap regions. If $\ell_{i,b}$ is the calibrated residual delay of the chain in that band, relative to the common latency, we also require $\max_b(\ell_{i,b}+\epsilon_{i,b})-\min_b(\ell_{i,b}+\epsilon_{i,b})\le\Delta_i^{\mathrm{band}}$. Estimates must have sufficient confidence, and verification of the full response must cover dispersion within bands, which a single average cannot describe. The common latency must not be counted twice, and environmental group delay must not be automatically inverted to obtain $\epsilon$.

The timing solver keeps $V_{d,i}$ as its main variable and uses any $\epsilon_{i,b}$ only for small calibrated corrections. If coherence requires corrections beyond the limit, coverage and gains are revised or the band is excluded from cooperation. Every solution must be causal and fit within the available look-ahead. In the future implementation, delays and instants will be integer nanoseconds on a monotonic clock, applied against the audio hardware clock.

---

## 15. Inaudible frequencies

Using frequencies above the normal music band can make the measurement almost unnoticeable to the listener, but it must not be assumed that every chosen frequency is genuinely imperceptible.

The usable band depends on sample rate, tweeter response, microphone response, ADC/DAC filters, nonlinearities, and the environment.

With:

$$
f_s=48\,\mathrm{kHz}
$$

the Nyquist frequency is:

$$
24\,\mathrm{kHz}.
$$

The available region above the normal music band is therefore relatively small.

High frequencies also undergo much stronger absorption and directionality.

This is not only a problem, however: it is precisely one of the phenomena the system aims to measure.

Simulator figures: air absorbs about 0.38 dB/m at 19 kHz (18 °C, 60 % humidity), so a phone's 72 dB near-ultrasonic announce carries about 50–60 m. A phone lying face up sounds about 6 dB weaker towards its neighbors in this band (§5.1, §52.1). A Bluetooth codec can remove the band entirely: SBC often cuts near 16 kHz (§52.2).

---

## 16. Assigning pilots using discrete algebra

With thousands of speakers, assigning a unique frequency to each one is not possible.

We therefore build a graph:

$$
G_P=(V,E_P)
$$

where:

$$
(i,j)\in E_P
$$

if the pilots of $i$ and $j$ could interfere in the same region.

The pilot problem thus becomes a **graph coloring** problem.

We seek:

$$
\operatorname{color}(i)\in\{1,\ldots,C\}
$$

such that:

$$
(i,j)\in E_P
\Rightarrow
\operatorname{color}(i)\neq \operatorname{color}(j).
$$

The same pilot can then be reused by speakers that are sufficiently far apart.

Each color can represent a combination:

$$
\boxed{
\text{frequency slot}
+
\text{time slot}
+
\text{code}
}
$$

allowing spatial reuse similar to wireless networks.

The simulator's colors are (time slot, code), with 16 frequency-hopping codes in 17.6–20 kHz ([PROTOCOL.md §7](PROTOCOL.md#7-automatic-calibration--planned)). Two further rules came out of it: devices more than 12 dB apart in level never share a slot (the louder one's cross-talk would bury the other's code), and devices sharing a slot start 250 ms apart, because a device cannot hear its neighbors while it sounds. The colors themselves travel over the network with the rest of the pilot's description (§53.1).

Pseudocode:

```pseudo
function assignPilotResources(graph):

    nodes = sortByDegreeDescending(graph.nodes)

    for speaker in nodes:

        used = {}

        for neighbour in graph.neighbours(speaker):
            used.add(neighbour.pilotColor)

        speaker.pilotColor =
            smallestColorNotIn(used)
```

---

## 17. Sparse acoustic graph

There is no need to maintain:

$$
N^2
$$

relationships.

Each speaker maintains only the acoustically significant peers:

$$
N_i=
\{j_1,j_2,\ldots,j_K\}.
$$

With:

$$
K\ll N.
$$

For example:

$$
K=16
$$

or:

$$
K=32.
$$

An edge is retained if:

$$
\max_b A_{ji,b}>A_{\mathrm{min}}
$$

or if the peer is among the $K$ most important contributors.

The threshold that matters is relative, not absolute: a peer more than 12 dB under the loudest contributor at a point (relevance below 0.25) is masked there and constrains nothing (PROTOCOL §9.4, step 1). §51 turns this into roles: a speaker that is masked everywhere except next to itself needs no edges in the planner's graph at all.

Complexity therefore changes from:

$$
O(N^2)
$$

to:

$$
\boxed{
O(NK)
}
$$

and for constant $K$:

$$
O(N).
$$

---

## 18. Complete physical model

Let $X(f)$ be the spectrum of the music program and $W_{i,b}(f)$ the complex response of the band filter, including its phase. The speaker control is:

$$
U_i(f)=\sum_{b=0}^{5}W_{i,b}(f)\,
10^{V_{c,i,b}/20}\,e^{-j2\pi f\epsilon_{i,b}}.
$$

The filters are designed to reconstruct the signal at unity gains and zero corrections, with a known common latency. In the formula, $W_{i,b}$ is referenced to emission time: the filter bank's common latency, compensated by the scheduler, is removed from its phase; phase differences between bands remain. This is one possible filter-bank implementation; other EQ architectures must provide their equivalent complex response.

The pressure at point $\mathbf{x}_k$ is:

$$
\boxed{P_k(f)=X(f)\sum_i H_i(\mathbf{x}_k,f)\,
U_i(f)\,e^{-j2\pi fV_{d,i}}}.
$$

Here, $H_{ki}(f)=H_i(\mathbf{x}_k,f)$ is the transfer function from §5. It does not contain the control gains and delays already expressed in $U_i$ and $V_{d,i}$. Measurements with active controls must account for them and use the same reference configuration, without dividing by muted or unexcited bands.

The squared pressure level is proportional to $|P_k(f)|^2$ and includes interference. It can be converted directly to intensity using acoustic impedance only under appropriate propagation conditions. This is the model to use when checking phase and transitions between bands; the following energy model is an approximation for slow control.

---

## 19. Simplified model for real-time control

Define $q_{i,b}=10^{V_{c,i,b}/10}$ as a power factor **relative** to the reference level allowed by the user, not as absolute acoustic power. For sufficiently separated bands and contributions whose interference is negligible or averaged out:

$$
\boxed{E_{k,b}\simeq E_b^{\mathrm{ref}}
\sum_{i\in N(k)}c_{ki,b}q_{i,b}}.
$$

$E_b^{\mathrm{ref}}$ is the program energy in the band; in the optimization formulas that follow, $E_{k,b}$ and the target $T_{k,b}$ are normalized by this energy, so that $E_{k,b}\simeq\sum_i c_{ki,b}q_{i,b}$. Bands without useful energy do not provide a reliable error. The error is $e_{k,b}=E_{k,b}-T_{k,b}$.

When several speakers emit the same program, cross terms can be significant: this model does not predict cancellations, constructive interference, or the effect of delays. The result must be checked using §18 in overlap regions.

The bands have distinct gains but share available power, headroom, and hardware limits. Active bands are constrained to $-24\le V_{c,i,b}\le0$ dB, hence $10^{-24/10}\le q_{i,b}\le1$; an unsupported band is excluded and muted. Hardware limits can further restrict the feasible set. The reconstructed gain, including at crossovers and during transitions, must not amplify beyond the level chosen by the user. Every update in §21–§22 must be projected onto these constraints, including the shared ones; an unreachable target does not authorize boosting.

---

## 20. Cost function for volume and EQ

A simple cost function is:

$$
J_E=
\frac12
\sum_{k,b}
w_{k,b}
e_{k,b}^2.
$$

Add a penalty on changes over time:

$$
J_{\mathrm{smooth}}
=
\frac{\lambda}{2}
\sum_{i,b}
(q_{i,b}-q_{i,b}^{\mathrm{old}})^2.
$$

Add spectral regularization:

$$
J_{\mathrm{spectral}}
=
\frac{\mu}{2}
\sum_{i,b}
(q_{i,b+1}-q_{i,b})^2.
$$

The complete function becomes:

$$
\boxed{
J=
J_E
+
J_{\mathrm{smooth}}
+
J_{\mathrm{spectral}}
}
$$

This prevents the algorithm from continually producing aggressive, unstable EQ settings.

---

## 21. Distributed update

The local gradient is:

$$
\frac{\partial J}{\partial q_{i,b}}
\simeq
\sum_{k\in N(i)}
w_{k,b}
c_{ki,b}
e_{k,b}
+
\lambda(q_{i,b}-q_{i,b}^{\mathrm{old}})
+
R_{\mathrm{spectral}}.
$$

For interior bands:

$$
R_{\mathrm{spectral}}
=
\mu
(2q_{i,b}-q_{i,b-1}-q_{i,b+1}).
$$

The update is:

$$
\boxed{
q_{i,b}^{\mathrm{new}}
=
q_{i,b}
-
\eta
\frac{\partial J}{\partial q_{i,b}}
}
$$

with learning rate:

$$
\eta\ll1.
$$

---

## 22. Normalization by the number of peers

To prevent a speaker with 30 neighbors from reacting thirty times more strongly than a speaker with two neighbors:

$$
\boxed{
G_{i,b}
=
\frac{
\sum_k
c_{ki,b}e_{k,b}
}{
\epsilon+
\sum_k|c_{ki,b}|
}
}
$$

and therefore:

$$
q_{i,b}^{\mathrm{new}}
=
q_{i,b}-\eta G_{i,b}.
$$

---

## 23. Conversion to volume + six-band EQ

For each active band:

$$
V_{c,i,b}=g_{i,b}=10\log_{10}(q_{i,b}).
$$

With all six bands active, an equivalent parameterization is:

$$
\boxed{V_i=\frac16\sum_{b=0}^{5}V_{c,i,b}},
\qquad
\boxed{\mathrm{EQ}_{i,b}=V_{c,i,b}-V_i}.
$$

It follows that $\sum_b\mathrm{EQ}_{i,b}=0$. With fewer active bands, the average uses only those bands; for muted bands with $q=0$, an exclusion flag is retained and $\log(0)$ is not computed.

A positive relative EQ value does not authorize amplification: the effective control remains $V_i+\mathrm{EQ}_{i,b}=V_{c,i,b}\le0$ dB, with the reconstructed response verified as in §19. These are six distinct level controls, not seven degrees of freedom. The spectral regularization in §20 encourages continuity without requiring them to be equal.

This freedom in levels does not extend to delays: $\delta_{i,b}=V_{d,i}+\epsilon_{i,b}$ retains the common constraint in §14.

---

## 24. Timing optimization by zone and band

Discretize the environment into points $X=\{\mathbf{x}_1,\ldots,\mathbf{x}_M\}$. Zone $\Omega_{i,b}$ identifies the points where band $b$ of speaker $i$ makes a useful contribution. Let $\tau_{i,k,b}$ be the estimated first reliable arrival for that band after compensating for common hardware latency; in an ideal free field, it equals $d_i(\mathbf{x}_k)/c$.

Define:

$$
r_{i,k,b}=V_{d,i}+\epsilon_{i,b}+\tau_{i,k,b}-\Psi(\mathbf{x}_k),
$$

$$
J_i^{\mathrm{time}}=
\sum_b\sum_{\mathbf{x}_k\in\Omega_{i,b}}
w_{ikb}\,r_{i,k,b}^2.
$$

The nonnegative weights reflect acoustic relevance (§51.1 derives it per band from the power each speaker contributes at the point), confidence, and listening priority. Muted bands, unreliable measurements, and uncovered zones have zero weight. With zones, weights, and $\epsilon$ corrections fixed, the optimal unconstrained **common** delay is:

$$
\boxed{V_{d,i}^*=
\frac{\sum_{k,b}w_{ikb}
[\Psi(\mathbf{x}_k)-\tau_{i,k,b}-\epsilon_{i,b}]}
{\sum_{k,b}w_{ikb}}}.
$$

The result is then projected onto the interval achievable by the buffer and scheduler. If the denominator is zero, the last valid configuration is retained or the contribution is suspended, without inventing a delay. With $\epsilon=0$ and equal times across bands, the geometric weighted average is recovered.

Any per-band corrections are optimized jointly under the limit in §14; six independent timing problems are not solved. A first arrival detected in just one band does not automatically demonstrate broadband coherence: phase, crossovers, and echoes still need to be checked using §18 and §27.

---

## 25. Coverage zones by frequency

Coverage is a band-dependent 3D volume, even if a visualization shows a cross-section at the listeners' plane. It is not necessarily a cone or a connected region.

For each band, define a design score:

$$
S_{i,b}(\mathbf{x})=F_b\left(
c_{i,b}(\mathbf{x}),q_{i,b},r_{i,b}(\mathbf{x}),
\mathrm{confidence}_{i,b}(\mathbf{x}),\mathcal{K}_i
\right),
$$

which considers the predicted contribution, timing error, reliability, and actual capabilities. Among eligible speakers:

$$
\operatorname{owner}_b(\mathbf{x})=\arg\max_i S_{i,b}(\mathbf{x}).
$$

If no speaker is suitable, the point remains uncovered in that band. Multiple owners are possible in transitions, after checking coherence. A point can receive low frequencies mainly from one speaker and high frequencies from another, but all assignments must respect the common delays of their respective speakers.

These maps are solver targets and weights: a single $V_{c,i,b}$ acts over the speaker's entire map in that band. It does not allow different volumes to be set point by point or electronic steering of a speaker that lacks that capability. Likewise, the spatial handoff weights in §26 describe a transition to approximate using the available sources, not independent volume control at every point.

---

## 26. Acoustic handoff

Near the boundary between two zones, instead of switching:

```text
Speaker A = 100%
Speaker B = 0%

↓

Speaker A = 0%
Speaker B = 100%
```

we use a spatial crossfade.

Define two weights:

$$
w_i(\mathbf{x})+w_j(\mathbf{x})=1.
$$

One smooth function could be:

$$
w_i=
\frac{1}
{1+e^{-kz}}
$$

and:

$$
w_j=1-w_i
$$

where $z$ is the signed distance from the handoff surface.

Ideally, the center of the crossfade coincides with:

$$
\Delta t_{ij}\simeq0.
$$

Thus:

$$
\boxed{
\text{volume handoff}
+
\text{timing reset}
}
$$

occur in the same region.

---

## 27. Do not chase every reflection with delay

The response:

$$
H_{ji}(f)
$$

contains the direct path and numerous reflections.

Continuously changing the speaker's delay to try to compensate for every environmental echo is undesirable.

It is useful to separate:

$$
\boxed{
\text{direct path}
\rightarrow
\text{timing}
}
$$

from:

$$
\boxed{
\text{total energy response}
\rightarrow
\mathrm{EQ}\text{/volume}
}
$$

Timing primarily uses the first significant arrival in the impulse response.

EQ can instead consider the entire energy response.

---

## 28. Distributed clock

Each speaker must know:

$$
T_{\mathrm{global}}
$$

with sufficient precision.

A four-timestamp exchange can provide an offset estimate. Here A is the speaker on the local clock and B is the reference, so $\theta=\text{referenceClock}-\text{localClock}$ as in PROTOCOL.md §2.

If:

$$
t_1
$$

is the send time at A,

$$
t_2
$$

the receive time at B,

$$
t_3
$$

the reply time at B,

$$
t_4
$$

the receive time at A,

an offset estimate is:

$$
\boxed{
\theta
\simeq
\frac{
(t_2-t_1)+(t_3-t_4)
}{2}
}
$$

while the approximate round trip is:

$$
\mathrm{RTT}=
(t_4-t_1)-(t_3-t_2).
$$

The system must also estimate audio-clock drift. Here, let $C_i$ be the time derived from the DAC frame counter divided by the nominal sample rate, and $\Delta t$ the interval on the reference clock; monotonic-clock drift must be estimated separately:

$$
\rho_i
=
\frac{\Delta C_i}{\Delta t}-1.
$$

For equal nominal sample rates, the ratio of source samples consumed per hardware sample is:

$$
R_i
\simeq
\frac{1}{1+\rho_i}.
$$

This discipline prevents two DACs, both nominally running at 48 kHz, from progressively drifting apart. The formula concerns drift; changing the acoustic delay requires the trajectory in §47, which combines the two factors without cursor jumps. The same ratio matters on the receiving side: a pilot from a drifting or moving source must be read at the matching rate before correlation (§53.3).

---

## 29. Local speaker state

```pseudo
struct SpeakerState {

    id

    position[3]
    orientationQuaternion[4]         // any direction, up included; estimated, §52.3
    directivityModel                 // D_i(direction, frequency)
    outputRoute                      // own loudspeaker or Bluetooth: codec cut, link latency, §52.2
    bandResponseDb[6]                // what the output check heard, §52.3
    capabilities                    // supported bands, limits, DSP support
    localTransferMap                // H_i(position, frequency), confidence
    coverageZonesByBand[6]

    bandGainDb[6]                    // V_c,i,b; canonical level controls
    activeBand[6]

    emissionOffsetNs                // target V_d,i; common to all bands
    realizedDelayNs                 // actual common delay at last hardware time
    contentCursor                   // integer source frame + fractional phase
    activeTransitionPlan            // version, epoch, trajectory, validity
    bandDelayCorrectionNs[6]         // epsilon_i,b; zero by default
    maxBandDelaySpreadNs             // calibrated limit, at most 3 ms in trial

    clockOffsetNs
    audioClockDrift
    motion                          // accelerometer flag, shared GNSS velocity, §53.1

    role                            // leader | follower | island | group, §51
    followState                     // flow arrival and level, gain cap, when following

    neighbours[MAX_K]

    audioBuffer
}
```

Each acoustic link:

```pseudo
struct AcousticLink {

    peerId

    magnitude[6]
    firstArrivalNs[6]
    groupDelayNs[6]

    confidence[6]
    lastMeasurementMonotonicNs

    pilotResource
}
```

---

## 30. Microphone processing

```pseudo
function processMicrophoneBlock(samples):

    Y = FFT(samples)

    for peer in expectedPilotPeers:

        P = knownPilotSpectrum(peer)

        H = crossSpectrumEstimate(
                Y,
                P
            )

        h = IFFT(H)

        for band in 0..5:

            firstArrivalNs[band] =
                detectFirstReliableArrivalInBand(h, BAND[band])

            magnitude[band] =
                rmsMagnitude(
                    H,
                    BAND[band]
                )

            groupDelayNs[band] =
                estimateGroupDelayNs(
                    H,
                    BAND[band]
                )

        confidence =
            estimateBandSNRAndCoherence(
                H,
                peer
            )

        updateLinkEMA(
            peer,
            magnitude,
            firstArrivalNs,
            groupDelayNs,
            confidence
        )
```

Using an EMA prevents a single noisy measurement from changing the configuration:

$$
H_t=
\alpha H_{\mathrm{measurement}}
+
(1-\alpha)H_{t-1}.
$$

---

## 31. Updating the acoustic graph

```pseudo
function rebuildAcousticNeighbours():

    for link in measuredLinks:

        influence =
            max(link.confidence * link.magnitude)
            * freshness(link)

        link.score = influence

    sort measuredLinks by score descending

    neighbours =
        first K links

    remove links where:
        score < MIN_INFLUENCE
```

With:

```pseudo
freshness(link) =
    exp(
        -(nowMonotonicNs - link.lastMeasurementMonotonicNs)
        / STALE_TIME_CONSTANT_NS
    )
```

---

## 32. Timing solver

This is the local case with a fixed field and weights from §24. §46.4–§46.5 extend the calculation to a coupled system between neighbors and zones; §47 turns the target into an executable trajectory.

```pseudo
function updateEmissionDelay(speaker):

    numerator = 0
    denominator = 0

    for band in indicesWhere(speaker.activeBand):
        for point in speaker.coverageZonesByBand[band]:

            propagationNs =
                reliableFirstArrivalNs(speaker, point, band)

            weight = acousticWeightAndConfidence(speaker, point, band)
            if propagationNs is unknown or weight <= 0:
                continue

            requiredOffsetNs =
                desiredTimeFieldNs(point)
                - propagationNs
                - speaker.bandDelayCorrectionNs[band]

            numerator += weight * requiredOffsetNs
            denominator += weight

    if denominator == 0:
        return keepLastValidConfigurationOrSuspend()

    targetOffsetNs =
        projectToFeasibleSchedule(roundNs(numerator / denominator))

    validateEffectiveBandDelaySpread()
    proposeTargetForContinuousTransitionPlanner(targetOffsetNs)

```

Changes must be gradual and satisfy the constraints throughout the transition; applying a jump at a block boundary is not enough to avoid artifacts. The weighted averages in the pseudocode require arithmetic that preserves nanosecond precision, without converting absolute timestamps to floating point.

Real-time audio must not receive timing discontinuities.

---

## 33. Local volume/EQ solver

```pseudo
function optimizeSpeakerEQ():

    gradient[6] = 0
    normalization[6] = EPSILON

    for peer in neighbours:

        age =
            nowMonotonicNs - peer.lastMeasurementMonotonicNs

        ageWeight =
            exp(-age / MEASUREMENT_TAU_NS)

        residual =
            peer.latestAcousticResidual

        for band in activeBands:

            confidence = peer.confidence[band] * ageWeight
            coupling =
                peer.magnitude[band] ** 2

            gradient[band] +=
                confidence
                * coupling
                * residual[band]

            normalization[band] +=
                abs(
                    confidence
                    * coupling
                )

    for band in 0..5:

        gradient[band] /=
            normalization[band]

        gradient[band] +=
            TEMPORAL_REGULARIZATION
            * (
                power[band]
                - previousPower[band]
            )

    for band in 0..5:

        left =
            power[max(0, band - 1)]

        right =
            power[min(5, band + 1)]

        gradient[band] +=
            SPECTRAL_REGULARIZATION
            * (
                2 * power[band]
                - left
                - right
            )

    for band in 0..5:

        target =
            power[band]
            - LEARNING_RATE
              * gradient[band]

        target =
            clamp(
                target,
                MIN_POWER[band],
                MAX_POWER[band]
            )

        power[band] =
            lerp(
                power[band],
                target,
                CONTROL_SMOOTHING
            )

    power[inactiveBands] = 0
    power = projectToJointHardwareAndReconstructionLimits(power)
    convertPowerToBandGainsAndOptionalVolumeEQ()
```

---

## 34. Complete real-time loop

The system should operate at multiple time scales.

```pseudo
AUDIO CALLBACK
    every audio block:

        read future audio from buffer

        evaluate one continuous content-to-hardware timeline

        resample with combined clock-drift and acoustic-transition ratio

        apply prevalidated six-band filters, gains
        and bounded optional band delay corrections

        output to DAC
```

The audio callback never runs global FFTs, graph solving, or optimization.

A second thread:

```pseudo
FAST CONTROL LOOP

    update clock offset
    update sample-rate drift

    maintain playback schedule

    apply already-calculated
    delay/EQ parameters
```

A third:

```pseudo
ACOUSTIC CONTROL LOOP

    process microphone FFT

    identify pilot signals

    estimate H(f)

    update acoustic graph

    update six-band couplings

    estimate direct propagation delay

    update zone residuals

    optimize volume and EQ
```

And an even slower loop:

```pseudo
TOPOLOGY LOOP

    rebuild coverage zones

    detect moved/added/removed speakers

    recolor pilot graph if needed

    recompute reset surfaces

    recompute emission offsets
```

---

## 35. Adaptive spatial discretization

Uniformly sampling every centimeter of the room is not worthwhile.

We can start with large cells and subdivide them only where the field changes rapidly.

In 2D:

$$
\text{quadtree}
$$

and in 3D:

$$
\text{octree}.
$$

A cell is refined if:

$$
|\nabla E|>\tau_E
$$

or:

$$
|\nabla\Delta t|>\tau_t.
$$

Computation is therefore concentrated near:

boundaries between speakers, regions of strong interference, reset surfaces, and significant acoustic variations.

Uniform regions require very few points.

---

## 36. Complexity

With:

$$
B=6
$$

bands and:

$$
K
$$

acoustic neighbors per speaker, local control requires approximately:

$$
O(BK)
$$

main operations per speaker.

For example:

$$
B=6,\qquad K=24
$$

produces approximately:

$$
144
$$

main contributions per iteration.

Globally:

$$
\boxed{
O(NBK)
}
$$

and therefore, for constant $B$ and $K$:

$$
\boxed{
O(N)
}
$$

with respect to the number of speakers.

This is the cost of a single local update, with a bounded number of observations per neighbor. Convergence may require multiple iterations; the grid, FFTs, and transition planning have additional costs, detailed in §48.1.

---

## 37. Asynchronous P2P approach

There is no requirement for:

$$
S_1,S_2,\ldots,S_N
$$

to perform the same iteration simultaneously.

Each node can use the following information from its peers:

$$
\text{latest known state}
$$

The weight of an old measurement decreases according to:

$$
w_{\mathrm{age}}
=
e^{-\Delta t/\tau}.
$$

This enables an asynchronous algorithm:

```pseudo
onLocalControlTick():

    messages =
        getLatestNeighbourStates()

    weightedStates =
        discountOldMeasurements(messages)

    updateLocalSolution(
        weightedStates
    )

    broadcastResidualToNeighbours()
```

The solver therefore does not require a global barrier for every iteration. This does not remove the need for versioned plans and coordination during acoustic transitions: §48.2 also covers neighbors that remain on the old configuration.

---

## 38. P2P packets

There is no need to continuously transmit analyzed audio or complete FFTs.

A control message can be small:

```pseudo
struct AcousticStatePacket {

    speakerId

    timestampMonotonicNs
    referenceEpoch
    measurementConfigVersion

    residual[6]

    relativeBandPower[6]

    emissionOffsetNs
    bandDelayCorrectionNs[6]

    clockQuality

    confidence
}
```

Complete FFTs remain local.

The exchanged quantities are primarily already processed. This structure is illustrative: §48.2 describes the validity, versioning, and local approval needed for a future contract, which protocol v0 does not yet define.

---

## 39. Stability before optimality

The filter below regularizes control targets. For delay, updating a variable at every tick is insufficient: content realignment must follow the continuous trajectory in §47.

A numerically optimal but oscillating solution is unusable.

The system must prefer:

$$
\boxed{
\text{stability}
>
\text{speed}
>
\text{absolute optimality}
}
$$

The update should therefore follow:

$$
X_{\mathrm{new}}
=
(1-\alpha)X_{\mathrm{old}}
+
\alpha X_{\mathrm{target}}
$$

with:

$$
0<\alpha\ll1.
$$

Example:

$$
\alpha=0.05.
$$

Limits can also be imposed:

$$
|\Delta V|<V_{\mathrm{rate}}
$$

$$
|\Delta \mathrm{EQ}_b|<\mathrm{EQ}_{\mathrm{rate}}
$$

$$
|\Delta\delta|<D_{\mathrm{rate}}.
$$

---

## 40. Significant configuration change

If a speaker is moved, rotated, turned off, or added, or a significant obstacle changes, the system must not immediately change everything.

An indicator is computed:

$$
\Delta\mathrm{topology}.
$$

Only if:

$$
\Delta\mathrm{topology}>\tau_{\mathrm{topology}}
$$

are zones and reset surfaces rebuilt.

Otherwise, the local solver continues.

---

## 41. One possible overall algorithm

```pseudo
initialize():

    joinP2PNetwork()

    synchronizeClock()

    startFutureAudioBuffer()

    estimateSpeakerCapabilities()

    runOutputCheckInEveryBand()        // own microphone and neighbours, §52.3

    discoverAcousticNeighbours()

    assignPilotResources()

    buildInitialAcousticGraph()

    classifyLeadersFollowersIslandsAndGroups()   // §51

    constructAdaptiveSpatialGrid()

    constructCoverageZones()

    solveInitialEmissionOffsets()
```

During operation:

```pseudo
while running:

    receiveFutureAudio()

    updateClockModel()

    measurePilotChannels()

    estimateAcousticLinks()

    updateLocalFrequencyDependentTransferMap()

    pruneAcousticGraph()

    if topologyChangedSignificantly():

        updatePilotAllocation()

        updateSpatialGrid()

        recomputeCoverageZones()

        recomputeResetSurfaces()

        updateEmissionOffsets()

    if role == follower:
        followLeadersFlowInTimeAndLevel()        // §51.3; no plan, no clock authority

    calculateLocalResiduals()

    exchangeResidualsWithNeighbours()

    optimizeVolumeAndSixBandEQ()

    validateJointGainAndBandDelayConstraints()

    planAndStageContinuousTransitionFromRealizedState()
```

Real-time audio runs an already validated configuration in parallel; filters, buffers, and delay lines are preallocated. The common DSP latency is included in the scheduler's output compensation:

```pseudo
audioCallback():

    hardwareTimestamp = readAudioHardwareTimestamp()
    plan = readPrevalidatedPlanWithoutBlocking()

    mapping = evaluateContinuousContentTimeline(
        plan,
        hardwareTimestamp,
        audioClockDrift
    )

    frame = renderInterpolatedAudioIntoPreallocatedBuffer(mapping)
    applyPrevalidatedBandFilterBankInto(
        frame,
        bandGainDb,
        bandDelayCorrectionNs
    )

    output(frame)
```

---

## 42. Global mathematical interpretation

The entire sound system can be regarded as a state:

$$
X(t)=
[
X_1(t),
X_2(t),
\ldots,
X_N(t)
].
$$

Each peer applies a local function:

$$
X_i(t+1)
=
F_i
\left(
X_i(t),
\{X_j(t)\}_{j\in N(i)}
\right).
$$

Globally:

$$
\boxed{
X(t+1)=F(X(t))
}
$$

and the system seeks a stable point:

$$
\boxed{
X^*=F(X^*)
}
$$

without any peer necessarily having to know the entire global state.

---

## 43. Meaning of “reset points”

The concept of a reset can therefore be given a precise mathematical definition.

A timing reset is:

$$
\Delta t_{ij}(\mathbf{x})\simeq0.
$$

In the ideal geometric case, with zero residual phase, a phase reset for band $b$ is:

$$
\operatorname{wrap}
\left(
2\pi f_b\Delta t_{ij}
\right)
\simeq0.
$$

An energy reset is:

$$
L_i(\mathbf{x},b)
\simeq
L_j(\mathbf{x},b).
$$

A complete acoustic reset can therefore be defined as a region where:

$$
\boxed{
|\Delta t|<\varepsilon_t
}
$$

$$
\boxed{
|\Delta L_b|<\varepsilon_L
}
$$

and:

$$
\boxed{
C_{ij}>C_{\mathrm{min}}.
}
$$

In the general model, the full phase difference from §18 is checked and the per-band arrivals from §24 are used. These regions are candidates for gradually transferring responsibility for the sound wavefront from one speaker to another, within the limits of the available controls.

---

## 44. Conceptual consequence

The system does not try to make thousands of speakers behave as if they were physically at the same point.

Instead, it seeks to build a **continuous spatiotemporal field using discrete sources**.

The fundamental quantity is therefore not:

$$
\text{“when should this speaker play?”}
$$

but:

$$
\boxed{
\text{“when should this sound arrive at this point in space?”}
}
$$

From this quantity, we derive:

$$
\text{emission time}
$$

$$
\text{delay}
$$

$$
\text{volume}
$$

$$
\mathrm{EQ}
$$

$$
\text{zone of responsibility}
$$

and:

$$
\text{handoff to other speakers}.
$$

---

## 45. Final architecture

The system can be understood as four overlapping layers:

```text
P2P CONTENT LAYER
        ↓
audio delivered in advance + timestamps

DISTRIBUTED CLOCK LAYER
        ↓
clock + drift + scheduling

SPATIOTEMPORAL LAYER
        ↓
positions + 3D radiation + common delay + reset surfaces
        ↓
desired propagation field

ACOUSTIC OPTIMIZATION LAYER
        ↓
microphones + FFT + pilots
        ↓
H(f)
        ↓
per-band gains + bounded timing corrections + per-band 3D coverage
```

The P2P layer ensures that information is already available.

Geometry determines where the sound wavefront should be.

FFT measurements determine what the environment is actually doing to the sound.

The acoustic graph identifies only physically relevant relationships.

The local optimizer slowly changes volume and equalization.

Finally, the real-time audio thread applies a solution that has already been computed, without performing computationally unpredictable operations.

With a bounded graph and set of observations per speaker, the cost of a single local update can remain on the order of:

$$
\boxed{
O(NKB)
}
$$

with $K$ the bounded number of acoustic neighbors and:

$$
B=6.
$$

The model aims for a **distributed, self-calibrating P2P acoustic field**, in which networking, geometry, and DSP cooperate to approximate a desired spatiotemporal sound wavefront. This estimate does not include all solver iterations or map construction: the complete procedure and its limits are described in §46–§49.

---

<a id="guida-spazio-temporale"></a>

## 46. Step-by-step guide: from the hillside to the system of equations

This section connects the preceding formulas into a design procedure. The optimization and control choices proposed here **still need to be implemented and validated**. In the derivations, times are in seconds and distances in meters; operational instants remain integer nanoseconds on a monotonic clock. Differences relative to a nearby epoch are used to preserve precision.

### 46.1 Step 1 — Describe the space and choose which musical event to follow

Terrain that can be represented as a surface has elevation $z=g(x,y)$. A listening point can be $\mathbf{x}_k=(x_k,y_k,g(x_k,y_k)+h_k)$, where $h_k$ is the local height of the microphone or ears. Balconies, underpasses, or multiple overlapping levels instead require a mesh or 3D volume, rather than a single function $g$.

For source $\mathbf{s}_i$, the unobstructed direct path has length:

$$
d_{ik}=\sqrt{(x_k-x_i)^2+(y_k-y_i)^2+(z_k-z_i)^2},
\qquad \tau_{ik}=d_{ik}/c.
$$

Elevation matters through this geometry and the conditions of the medium. Sound in air does not have to follow the slope of the ground like a pedestrian: if the direct segment is clear, that segment is used; otherwise, diffraction, reflections, and measurements come into play (§5). If speed varies along a path $\gamma$, the ray approximation uses $\tau_\gamma=\int_\gamma ds/c(\mathbf{x})$, without claiming that this replaces a complete wave model.

To connect space and time, we follow **the same musical event**, identified by content time $u$ relative to the start of the program. In a temporarily fixed configuration:

$$
\underbrace{A_{ikb}(u)}_{\text{event arrival}}
=\underbrace{T_0+u}_{\text{content epoch}}
+\underbrace{\delta_i+\epsilon_{i,b}}_{\text{controlled delay}}
+\underbrace{\tau_{ikb}}_{\text{acoustic path}}.
$$

$T_0$ is an epoch on the reference clock; the common output latency is already compensated by the scheduler (PROTOCOL.md §4). $\tau_{ikb}$ includes the band's calibrated physical residual, as in §24. The desired arrival is $T_0+u+\psi_k$, with $\psi_k=\Psi(\mathbf{x}_k)$.

In the ideal case, an event emitted at instant $E_i$ generates the spacetime surface $\|\mathbf{x}-\mathbf{s}_i\|=c(t-E_i)$, with $t\ge E_i$: at a fixed time it is a sphere, and along the time coordinate it is an arrival cone. Adding delay shifts the apex in time; obstacles and the medium alter propagation. This makes the role of time visible without confusing it with elevation.

The “theatrical” analogy is useful: each event is assigned an appointment in each zone. The correct description is **classical spacetime geometry**, not relativistic trigonometry: no time dilation or Lorentz transformations are introduced. Emissions from distributed sources are modified; the physical speed of sound remains that of the medium.

### 46.2 Step 2 — Turn what the microphone hears into a timing constraint

Microphone $k$ detects the first reliable arrival of the pilot from $i$. After conversion to the reference clock and compensation for capture latency:

$$
\widehat{\tau}_{ikb}=\widehat{A}_{ikb}-\widehat{E}_{ib},
$$

where $\widehat{E}_{ib}$ is the estimated instant of actual acoustic emission, not packet transmission. Subtracting hardware latency a second time would be an error. A difference between uncalibrated timestamps conflates propagation, clocks, and hardware.

If the same microphone compares two pilots:

$$
\widehat{\tau}_{ikb}-\widehat{\tau}_{jkb}
=(\widehat{A}_{ikb}-\widehat{A}_{jkb})
-(\widehat{E}_{ib}-\widehat{E}_{jb}).
$$

This also allows separate slots, provided that the difference in emission times is subtracted. The receiver's constant offset cancels in the difference, but drift during the measurement and emitter uncertainty remain. Correlating the music can help; however, periodicity, echoes, and the device hearing itself can select the wrong peak. Gating, confidence, and measurement expiry are applied (§12–§14), without treating correlation as an infallible measurement.

One possible weight is:

$$
w_{ikb}=\frac{p_{ikb}}{\sigma_{ikb}^2+\sigma_0^2}
\exp(-\mathrm{age}_{ikb}/T_{\mathrm{valid}}),
$$

where $p$ represents acoustic relevance and listening priority, $\sigma$ is timing uncertainty, and $\sigma_0$ is a positive floor that prevents infinite weights. Weights are normalized before entering the solver. No valid measurement means zero weight, not zero delay. A microphone describes its own point: it does not automatically demonstrate alignment throughout an entire zone.

### 46.3 Step 3 — Solve the single-point case first

With zero band corrections and a single desired arrival $\psi_k$:

$$
\delta_i+\tau_{ik}=\psi_k
\quad\Longrightarrow\quad
\delta_i=\psi_k-\tau_{ik}.
$$

Choosing $\psi_k=\max_i\tau_{ik}$ gives exactly the compensation in the current contract:

$$
\delta_i=\frac{D-d_{ik}}c,\qquad D=\max_i d_{ik}.
$$

The farthest speaker starts first; nearer ones wait. With multiple points, each point generally calls for a different value of $\delta_i$. The weighted average in §24 minimizes squared errors relative to a fixed field $\psi$; it is not an exact solution at every point.

If two speakers must coincide at point $k$, subtract their arrival times:

$$
\boxed{\delta_i-\delta_j=b_{ij,k,b}},
\qquad
b_{ij,k,b}=\tau_{jkb}+\epsilon_{j,b}-\tau_{ikb}-\epsilon_{i,b}.
$$

The sign matters: if $i$ takes 20 ms and $j$ takes 60 ms to reach the same point, $i$ must have **40 ms more delay**. The same constraint can be derived from a measured arrival error $m_{ij,k,b}$, normalized to the same content event:

$$
b_{ij,k,b}=\delta_i^{\mathrm{current}}-\delta_j^{\mathrm{current}}-m_{ij,k,b}.
$$

This is why feedback must identify the configuration and instants to which it refers. Using an old measurement as if it described the newly applied plan makes the controller chase an error that has already been corrected.

### 46.4 Step 4 — Connect zones with a graph and resolve conflicts

A nearly stationary configuration is assumed during an estimation window; for pilots emitted during a transition, the trajectory actually executed at the respective instants is subtracted. For each reliable overlap, retain a row $\delta_i-\delta_j\simeq b_{ij,k,b}$. The sparse matrix $\mathsf{B}$ has $+1$ in column $i$, $-1$ in column $j$, and zero elsewhere. Accumulating points and bands gives:

$$
\mathsf{B}\boldsymbol{\delta}\simeq\mathbf{b}.
$$

One proposed cost is:

$$
J_{\mathrm{graph}}=\frac12\|\mathsf{W}^{1/2}
(\mathsf{B}\boldsymbol{\delta}-\mathbf{b})\|^2
+\frac12\sum_i\gamma_i(\delta_i-\bar\delta_i)^2.
$$

$\mathsf{W}$ contains measurement weights; $\bar\delta_i$ is a reference from the desired field or the last valid configuration. $\gamma_i$ expresses how strongly to retain it. Setting the gradient to zero gives:

$$
\boxed{(\mathsf{B}^{\top}\mathsf{W}\mathsf{B}+\Gamma)
\boldsymbol{\delta}
=\mathsf{B}^{\top}\mathsf{W}\mathbf{b}+\Gamma\bar{\boldsymbol{\delta}}},
\qquad \Gamma=\operatorname{diag}(\gamma_i).
$$

$\mathsf{L}=\mathsf{B}^{\top}\mathsf{W}\mathsf{B}$ is a weighted Laplacian: each row compares a speaker with its neighbors. Differences alone do not establish an absolute epoch, because adding the same constant to all delays leaves them unchanged. Each connected component needs a temporal anchor or an absolute prior with positive weight within that component. Joining previously disconnected components requires a transition, not instantaneous application of their respective references.

Cycles can be inconsistent. If measurements require $\delta_A-\delta_B=40$ ms, $\delta_B-\delta_C=20$ ms, and $\delta_A-\delta_C=50$ ms, the first two would require 60 ms in the third. Least squares distributes the residual according to the weights; it does not magically remove the inconsistency. Outliers and incorrect paths are checked before adapting playback. A robust loss, such as Huber loss, can reduce the weight of large residuals through iteratively reweighted least squares.

Calculation methods:

| Case | Proposed method | Conditions |
| --- | --- | --- |
| Few speakers, inactive constraints | QR of the weighted system or Cholesky of the anchored system | Avoid explicit inversion; check rank and conditioning. |
| Large sparse graph | Preconditioned conjugate gradient | Symmetric positive-definite matrix after anchoring; stop based on budget and residual. |
| Limits on delay, buffer, or bands | Constrained least squares / quadratic programming | Constraints are part of the solver; clipping an unconstrained solution is generally not equivalent to solving the constrained problem. |
| Distributed local solution | Projected-gradient updates with controlled step sizes | Versioned estimates, bounded message delays, and convergence monitoring. |

These are proposed applications of the methods in [Boyd and Vandenberghe, *Convex Optimization*](https://web.stanford.edu/~boyd/cvxbook/), not a guarantee that the entire acoustic problem is convex. With a fixed graph and weights, an update is $\boldsymbol\delta^{n+1}=\Pi_{\mathcal F}(\boldsymbol\delta^n-\eta\nabla J)$, where $\mathcal F$ contains the constraints. For the synchronous quadratic problem, $0<\eta<2/\lambda_{\max}(\mathsf{L}+\Gamma)$ is sufficient; that condition alone does not guarantee stability with arbitrarily stale messages or changing topology. A numerical iteration is not an immediate command to the DAC.

### 46.5 Step 5 — Flatten or stretch the desired field between zones

So far, $\psi_k$ was fixed. To adapt it, introduce $\psi_k=\psi_k^0+v_k$, where $\psi^0$ is the reference field (§4) and $v_k$ the desired deformation. On a listening grid with edges $\mathcal E_X$, we propose:

$$
\begin{aligned}
J(\boldsymbol\delta,\boldsymbol\psi)={}&
\frac12\sum_{i,k,b}w_{ikb}
(\delta_i+\epsilon_{i,b}+\tau_{ikb}-\psi_k)^2\\
&+\frac\mu2\sum_{(k,l)\in\mathcal E_X}a_{kl}
[(\psi_l-\psi_k)-(\psi_l^0-\psi_k^0)]^2\\
&+\frac\nu2\sum_k a_k(\psi_k-\psi_k^0)^2
+\frac\lambda2\sum_i(\delta_i-\delta_i^{\mathrm{old}})^2.
\end{aligned}
$$

Each term has a distinct purpose:

1. The first brings actual arrivals closer to the appointments assigned to the zones.
2. The second prevents widely different deformations in neighboring cells; reducing its weight where justified by measurements allows more local adaptation.
3. The third preserves the reference field and, with suitable anchors, prevents the whole system from shifting freely in time.
4. The fourth limits changes from the previous solution; the audible trajectory is still governed by §47.

The weights $a_{kl}$ account for discretization and distance between cells; coefficients must be normalized consistently before comparing them. With fixed weights, band corrections, and assignments, residuals are affine in the unknowns: a sparse quadratic problem is solved. Linear limits can be added on $v_k$, achievable delays, and differences between cells, for example $|\psi_l-\psi_k|\le g_{\max}\|\mathbf{x}_l-\mathbf{x}_k\|$, with $g_{\max}$ a design budget in s/m. This is not a new law governing the speed of sound.

The joint system can be solved directly, or a step on $\delta$ can alternate with a step on $\psi$, with weights frozen and cost and feasibility checked. Coverage, gain, and weights are revised in a slower outer loop, with hysteresis and comparisons over the same measurement window. Changing all of them on every iteration can cause oscillations and does not automatically inherit the properties of the individual quadratic problem.

“Flattening” means reducing the variation in appointments between zones; “stretching” means distributing that variation over more space. Both are requests placed on the field synthesized by multiple speakers. They do not change travel times along individual paths or allow arrivals earlier than the buffer, hardware, and emissions make possible. A target remains a compromise checked against the complex field in §18.

### 46.6 Step 6 — Distinguish moving the boundary from widening the coherent zone

For two stationary speakers with fixed band corrections:

$$
\Delta t_{ij,b}(\mathbf{x})=\delta_i-\delta_j
+\epsilon_{i,b}-\epsilon_{j,b}
+\tau_{i,b}(\mathbf{x})-\tau_{j,b}(\mathbf{x}).
$$

Changing delays adds a constant and **moves** the surface $\Delta t=0$. It does not directly change its spatial gradient. Along a local coordinate $s$ normal to the boundary on the listening surface, with a nonzero gradient, the half-width of the region $|\Delta t|<\varepsilon_t$ is approximately:

$$
w_{\mathrm{half}}\simeq
\frac{\varepsilon_t}{|\partial\Delta t/\partial s|}.
$$

On the 1D segment in §7, $\partial\Delta t/\partial x=2/c$: the total width is $c\varepsilon_t$, independent of delays as long as the region is not clipped by the segment's endpoints. With $c=343.2$ m/s and a 1 ms tolerance, it is only 34.32 cm. Changing $\delta_j-\delta_i$ by 10 ms moves the center by 1.716 m without widening that region.

To obtain a wider useful transition, we can involve other speakers, change responsibility by band, attenuate incompatible contributions, or choose a zone with more favorable geometry. A larger timing tolerance mathematically widens the zone but relaxes the requirement; it is not a free improvement. The region where one speaker dominates can be much wider than the region where two speakers are actually coherent. At points with zero gradient, the linear approximation does not apply and the map is evaluated directly.

### 46.7 Step 7 — Check the plan before turning it into sound

For each candidate, check per-band arrivals and their uncertainty, crossover phase, attenuation, available latency, and coverage of listening points. A conservative condition is $|\widehat{\Delta t}|+\kappa\sigma_{\Delta t}\le\varepsilon_t$, stating how uncertainty is estimated and without combining correlated clock errors as if they were independent. An error below the threshold only in the central estimate is insufficient.

Causality must be checked for every event: if $T_i^{\mathrm{ready}}(u)$ is the reference-clock instant when the content is ready and $L_i^{\mathrm{out}}$ the latency from submission to the DAC to emission, then $T_0+u+\delta_i\ge T_i^{\mathrm{ready}}(u)+L_i^{\mathrm{out}}+M_i$, with margin $M_i$. The buffer also imposes an upper bound. A negative offset relative to $T_0$ is admissible only if the content is already available in advance; it does not mean emission before receiving it. Graph anchoring must respect these intervals and the session epoch.

The solver's result is a **target** $(\boldsymbol\delta^*,\boldsymbol\epsilon^*,\mathbf V_c^*)$. The next step computes a trajectory reachable from the plan actually playing. Infeasible targets, insufficient measurements, or a solver that exceeds its deadline cause the last valid plan to be retained or the affected speaker's contribution to be reduced.

---

<a id="raccordo-senza-salti"></a>

## 47. From a new delay to continuous playback without skips

### 47.1 Three different corrections, one content cursor

We need to distinguish:

| Quantity | What it corrects | How it enters the system |
| --- | --- | --- |
| Clock offset | Conversion between clocks | Scheduling; updating the estimate must not jump the content cursor. |
| Audio-clock drift | A DAC consuming samples too quickly or too slowly | Continuously estimated nominal resampling ratio. |
| New acoustic delay | A change in the field and zones | A small temporary change in content speed until the new delay is reached. |

The hardware sample rate can remain fixed. Interpolation/resampling changes the point in the content read for each output sample. Fractional reading avoids abrupt jumps between integer indices; filter quality and cost must be measured ([Julius O. Smith — Delay-Line and Signal Interpolation](https://www.dsprelated.com/freebooks/pasp/Delay_Line_Signal_Interpolation.html)).

### 47.2 Deriving the correct direction: when to speed up and when to slow down

Let $t$ be emission time relative to $T_0$, and $u_i(t)$ the content time actually emitted. Define the realized common delay $d_i^{\mathrm{play}}(t)$:

$$
u_i(t)=t-d_i^{\mathrm{play}}(t).
$$

Here, $d_i^{\mathrm{play}}$ is a time, distinct from distance $d_i(\mathbf{x})$ in §2. At steady state, $d_i^{\mathrm{play}}=\delta_i$. During a transition, the delay of event $u$ is the one evaluated at its emission time, not a new offset applied instantaneously to the entire buffer.

Differentiating with respect to time:

$$
\boxed{r_i(t)=\frac{du_i}{dt}=1-\dot d_i^{\mathrm{play}}(t)}.
$$

- To **reduce** the delay, $\dot d^{\mathrm{play}}<0$ and $r>1$: speed up slightly.
- To **increase** the delay, $\dot d^{\mathrm{play}}>0$ and $r<1$: slow down slightly.
- Once the target is reached, $\dot d^{\mathrm{play}}=0$ and $r=1$: only hardware-drift compensation remains.

With $r>0$ and a continuous cursor, there are no seeks, duplicated blocks, or sudden jumps in content. The duration of the played segment changes gradually. A varying delay does, however, produce a frequency shift: for a sinusoid, $f_{\mathrm{out}}=f_{\mathrm{in}}r$ ([Julius O. Smith — Doppler Simulation](https://www.dsprelated.com/freebooks/pasp/Doppler_Simulation.html)). “Click-free” does not automatically mean “imperceptible” or “in phase with neighbors.”

### 47.3 Planning a trajectory with speed and acceleration limits

For a change from $d_0$ to $d_1$ that starts and ends at nominal playback speed, one possible ramp is:

$$
d^{\mathrm{play}}(t)=d_0+(d_1-d_0)P(v),
\quad v=(t-t_s)/H,\quad 0\le v\le1,
$$

$$
P(v)=10v^3-15v^4+6v^5,
\quad P'(v)=30v^2(1-v)^2.
$$

Outside the interval, the trajectory remains at $d_0$ or $d_1$, respectively. The delay's value, velocity, and acceleration join continuously at the endpoints. The maximum of $P'$ is $15/8$ and the maximum of $|P''|$ is $10\sqrt3/3$. Therefore, imposing $|r-1|\le r_{\max}<1$ and $|\dot r|\le a_{\max}$ gives:

$$
\boxed{H\ge\frac{15|d_1-d_0|}{8r_{\max}}},
\qquad
\boxed{H\ge\sqrt{\frac{10\sqrt3\,|d_1-d_0|}{3a_{\max}}}}.
$$

$r_{\max}$ is dimensionless, $a_{\max}$ is in s$^{-1}$, and $H$ is in seconds. As a calculation example, not a universal perceptual threshold: correcting 12 ms with a maximum deviation of 0.1% requires at least **22.5 s with this ramp**, possibly longer because of acceleration, buffer, or coherence constraints. The simple estimate $|\Delta d|/r_{\max}=12$ s would assume staying at the limit throughout and does not include smooth transitions at the ends.

A new plan starts from the **realized** state, not the previous target. If it arrives after a transition has started, the quintic above cannot be restarted as if the delay's velocity were zero: either retain the current plan until a valid transition point, or compute a polynomial using the current initial value and derivatives, checking all limits again. Replacing the delay with $d_1$ directly in the callback is prohibited.

Tracking a moving target also requires its sustained rate of change to be compatible with the limit: $|\dot\delta_i^*|\le r_{\max}$ is a necessary tracking condition for this mechanism. A path changing at 1 m/s requires approximately $1/343.2\simeq0.00291$ s/s of compensation: this exceeds the illustrative 0.1% limit. More computing power does not remove this acoustic limit; the allowed speed, coverage, or speaker participation must be revised.

All six bands follow the same common variation. Any $\epsilon_{i,b}$ remain fixed during ordinary realignment; if they must change, a joint update is planned, checking the inter-band limit throughout the trajectory.

### 47.4 Combining drift and acoustic variation without counting delay twice

Define DAC drift as $\rho_i=f_{\mathrm{out},i}^{\mathrm{actual}}/f_{\mathrm{out}}^{\mathrm{nominal}}-1$. If $f_{\mathrm{src}}$ is the program sample rate, the number of source samples consumed per output sample is:

$$
\boxed{R_i(t)=
\frac{f_{\mathrm{src}}}{f_{\mathrm{out}}^{\mathrm{nominal}}}
\frac{1-\dot d_i^{\mathrm{play}}(t)}{1+\rho_i}}.
$$

With equal nominal sample rates and a fixed delay, this recovers $R_i=1/(1+\rho_i)$ from §28. A fast DAC requires less content per hardware sample; the acoustic factor multiplies clock discipline rather than replacing it. Monotonic-clock drift and DAC drift must be estimated through the relationship between hardware timestamps and the frame counter: they do not necessarily use the same oscillator.

A single content-to-output mapping governs the fractional cursor and its phase. The same $\delta_i$ must not be applied both as a buffer seek and as an additional delay line. The filter's common algorithmic latency enters the scheduler's output compensation only once.

### 47.5 Buffer, neighbor, and sound-quality constraints

Let $u_{\min}$ and $u_{\max}$ be the endpoints of content already decoded and still retained, and $m_-,m_+$ the filter margins. Throughout the transition:

$$
u_{\min}+m_-\le u_i(t)\le u_{\max}-m_+.
$$

Speeding up consumes the future reserve; slowing down requires retaining more past content. Prediction uses conservative throughput and jitter estimates: look-ahead helps but does not make memory infinite. A missing sample cannot be recovered by speeding up further. If the plan is unsustainable, the contribution is reduced, the buffer replenished, and the speaker reintroduced with a valid plan; absolute continuity cannot be guaranteed during a prolonged failure.

Neighboring speakers must not realign while ignoring each other. For fixed paths, microphone $k$ at receive time $t$ hears content approximately indexed by:

$$
u_{ikb}^{\mathrm{heard}}(t)=
u_i(t-\tau_{ikb}-\epsilon_{i,b}).
$$

These trajectories are compared at their respective **emission times**, rather than comparing the delays of two speakers at the same control instant. The planner checks the content offset and, where necessary, the speed difference in overlap regions. Different drifts during correction can produce beating or comb filtering. If the transition does not stay within tolerance, it is lengthened, a group is coordinated, or one source is temporarily attenuated. For moving paths, the propagation map is updated as well.

Simple resampling changes pitch slightly; the shift in cents is $1200\log_2 r$. WSOLA or a phase vocoder can change duration while trying to preserve pitch, but each has its own costs, latencies, and artifacts ([Driedger and Müller — TSM toolbox and DAFx publication](https://www.audiolabs-erlangen.de/resources/MIR/TSMtoolbox/)). Preserving pitch does not guarantee an identical waveform or phase between devices: independent algorithms require specific validation before being used on acoustically overlapping sources.

---

<a id="calcolo-distribuito"></a>

## 48. Real-time computation and server assistance

### 48.1 Distributing work according to its deadline

| Layer | Executes | Output |
| --- | --- | --- |
| Local audio callback | Interpolated reading, preallocated filters, already approved trajectory | Samples meeting hardware deadlines. No network waits, blocking locks, or per-block allocation. |
| Local control | Clock/DAC estimation, buffer and deadline checks, plan application | Realized state and readiness for a transition. |
| Local acoustic analysis | Pilots, correlation, FFT, first arrivals, and confidence | Derived measurements; raw microphone audio stays on the device. |
| Local or DJ/server solver | Graph, constrained least squares, zones, transition planning | Versioned proposal with future validity and activation times. |

With blocks of $N_f$ samples at $f_s$, the callback budget is $N_f/f_s$: for 128 samples at 48 kHz, it is approximately 2.67 ms. This is a deadline, not an allowance to spend the entire interval computing. FFTs and solvers have separate budgets, measured on slow devices and under load as well; update rate, grid size, and iteration count adapt to the capabilities declared in $\mathcal K_i$.

One sparse-graph iteration costs approximately $O(|E|+N)$; with $I$ iterations, the solve costs $O(I(|E|+N))$, not simply $O(N)$. The multiband model and grid add the number of active observations; keeping $K$ and $B$ bounded reduces the cost per iteration but does not guarantee a constant iteration count. The previous solution is reused, stopping is based on residual or budget, and only a feasible solution is published. Map computation and FFTs are not included in this estimate.

### 48.2 The server proposes; the device verifies and executes

A server can aggregate timing residuals, feasibility intervals, clock estimates, relationships between peers, and coarse zone identifiers. It can solve a graph or coordinate groups without receiving precise coordinates, a detailed 3D map, or microphone audio. Acoustic relationships and their granularity must be assessed for privacy before defining a new contract; a cloud helper does not automatically gain access to all local data.

Computational support does not make the server a timing authority: that remains a separate decision, as in PROTOCOL.md §5. Each device executes against its own disciplined audio clock; a late cloud response does not decide when to start a sample. Local operation retains a valid plan when the server is absent.

A future proposal should specify at least: the starting configuration version, reference epoch, measurement timestamps, targets and constraints, a trajectory or the parameters to compute it, a validity interval, and activation on the reference clock. The device confirms only after checking buffer, hardware, confidence, and continuity from the realized state. It rejects expired plans, unrecognized references, and unreachable targets. These are design requirements, not new fields already available in protocol v0.

For a group handoff, readiness is collected and activation is scheduled with a margin. Acknowledgments and versions reduce conflicts, but a network subject to partitions cannot guarantee that everyone always applies the same plan. The case of a neighbor remaining on the old plan is also evaluated, and a reference source is retained or unconfirmed contributions are attenuated. Losing a message must not cause a cursor jump.

### 48.3 Complete loop with a finite budget

```pseudo
onAcousticControlTick():
    snapshot = captureVersionedRealizedState()
    observations = acceptFreshCalibratedMeasurements(snapshot)
    graph = buildSparseOverlapConstraints(observations)

    candidate = solveWithBudget(graph, previousFeasiblePlan)
    if not candidate.isFeasible:
        return keepPreviousPlanOrReduceContribution()

    trajectory = planFromRealizedState(candidate, snapshot)
    if not validateBuffersBandsAndOverlap(trajectory):
        return retainOrScheduleReducedContribution()

    stageVersionedPlanForFutureHardwareTime(trajectory)

onAudioCallback(outputFrames, hardwareTimestamp):
    plan = readPrevalidatedPlanWithoutBlocking()
    mapping = evaluateContinuousContentTimeline(plan, hardwareTimestamp)
    renderInterpolatedAudioIntoPreallocatedBuffer(mapping, outputFrames)
    applyPrevalidatedBandControls(outputFrames)
    writeOutput(outputFrames)
```

Control observes the residual **after** a settling window compatible with propagation, filtering, and measurement. A deadband matched to uncertainty, rate limits, and hysteresis prevent chasing noise. The number of plan changes per second must also be limited: a continuous succession of new targets can prevent any realignment from completing.

---

<a id="esempi-e-verifiche"></a>

## 49. Numerical examples and checks to bring into the simulator

### 49.1 Two speakers at different elevations

Use a constant $c=343.2$ m/s, zero band corrections, and an unobstructed direct path. The coordinates are a synthetic local example:

| Element | Position in m | Distance from the microphone | Propagation time |
| --- | --- | --- | --- |
| Speaker A | $(0,0,0)$ | $\sqrt{404}\simeq20.100$ m | 58.566 ms |
| Speaker B | $(30,0,4)$ | $\sqrt{104}\simeq10.198$ m | 29.715 ms |
| Microphone | $(20,0,2)$ | — | — |

Choose $\delta_A=0$ and $\delta_B\simeq28.851$ ms. The same event arrives from both approximately 58.566 ms after A's emission epoch. If a new measurement, after checking clocks and hardware, shows B arriving 3 ms late relative to A, B's target decreases by 3 ms. B must therefore **speed up temporarily**, not slow down. The planner first checks that the new equilibrium and transition path are also acceptable at the other points in the zone.

### 49.2 Three speakers with inconsistent measurements

Return to the 40, 20, and 50 ms constraints from §46.4, with equal weights, no prior, and $\delta_C=0$. Expressing the unknowns in ms, the cost is proportional to $(\delta_A-\delta_B-40)^2+(\delta_B-20)^2+(\delta_A-50)^2$. Setting the two derivatives to zero gives:

$$
2\delta_A-\delta_B=90,\qquad -\delta_A+2\delta_B=-20.
$$

The least-squares minimum gives:

$$
\delta_A=53.333\ldots\,\mathrm{ms},\qquad
\delta_B=16.666\ldots\,\mathrm{ms},\qquad
\delta_C=0.
$$

The residuals for A−B, B−C, and A−C are −3.333, −3.333, and +3.333 ms, respectively. If the tolerance is 1 ms, the solver has found the minimum but **not an acceptable alignment**. The system must identify incorrect measurements, modify overlaps, or declare the target unreachable.

### 49.3 Recovering 12 ms without a jump

To reduce the delay by 12 ms using the quintic ramp, $r_{\max}=0.001$ and $H=22.5$ s, speed starts at 1, reaches 1.001 halfway through, and returns to 1. The maximum pitch shift with simple resampling is approximately +1.73 cents; this is not a guarantee of imperceptibility. Integrating the excess speed yields exactly 12 ms of recovered content. To increase the delay by 12 ms, the direction is reversed and the minimum speed is 0.999. Both cases must also satisfy acceleration, buffer, and neighbor constraints.

### 49.4 Required checks before implementation in the apps

| Case | Result to verify |
| --- | --- |
| Equal distances, correct clocks | No differential compensation; no cursor drift. |
| One point in a free field | Exact recovery of the formula $(D-d_i)/c$ and delay signs. |
| Hillside, upward-pointing source, obstacle | Use of elevations and per-band maps; no assumption that distance follows the ground. |
| Graph with an inconsistent cycle | Explicit residual; the numerical minimum is not declared coherent if it exceeds tolerance. |
| Disconnected graph that reconnects | Separate anchors and gradual transition, without an instantaneous epoch change. |
| Old or noisy measurements | Reduced weights, version checks, and no chasing noise. |
| ±12 ms delay, with and without DAC drift | Correct speed direction, integrated correction, and return to the disciplined nominal ratio. |
| New target halfway through a ramp | Continuity of the cursor and specified derivatives; limits respected throughout the new plan. |
| Band corrections at their limits | Constraint between every pair, including crossovers and the entire transition. |
| Realignment of overlapping speakers | Content offset at delayed reception times, with beating and phase evaluated throughout the transition. |
| Nearly empty/full buffer, lost message, absent server | No sudden seek; valid plan retained or contribution attenuated and reintroduced. |
| Slow device or interrupted solver | Audio deadline met; last feasible plan, bounded memory, and zero waits in the callback. |
| Loudspeaker facing up, tilted, or away | Per-band relevance and the axis from the output check; ranging coverage lost to the pattern (§52.1, §52.3). |
| Bluetooth route whose codec removes the pilot band | Pilots lost; the output check times the route; one-way ranging from the route (§52.2). |
| Moving device | Rate-matched detection; no silent wrong ranges; radial speed as a by-product (§53.3). |
| Speaker far from every leader | Island rule: it does not follow a flow it can barely hear (§51.4). |
| Dense crowd of phones | Group detection; the smear-versus-level trade-off (§51.5). |

This table is a future verification plan; §50 records which cases the simulator has already run. The arithmetic examples can be checked separately; they do not demonstrate perceptual stability, distributed convergence, or operation on real hardware.

---

<a id="simulator-findings"></a>

## 50. What the simulator has shown

The venue simulator ([`simulator/`](../simulator/AGENTS.md)) runs the model on a 400 × 300 m hill with a PA, ten phones, a listening-point microphone, terrain, buildings, walls, ground, air, noise and music. Every recording is rendered with its exact paths and detected with the real `dsp` kernels, and every estimate is scored against the truth. Its acoustics are first order (no reverberation tail, wind, or crowd absorption), so its numbers guide design; they do not certify it. The findings, and the parts of this model they change:

| Finding | Numbers (simulator) | Consequence here |
| --- | --- | --- |
| Near-ultrasonic pilots are short-range. | 0.38 dB/m at 19 kHz; a phone's 72 dB announce carries 50–60 m. | §15; reach beyond that needs audible bands or relays. |
| Outdoors, a matched filter beats GCC-PHAT. | PHAT discards the ≈20 dB time-bandwidth gain of 50 ms × 2 kHz. | §12: detect with a matched filter and a noise-floor threshold. |
| A microphone away from its loudspeaker breaks two-way ranging. | The DJ app's microphone next to the PA; a phone playing through a Bluetooth speaker metres away. | One-way ranging from that loudspeaker (§52.2). |
| Coded pilots name speakers without confusion. | 16 hopping codes in 3 slots instead of 12; 0 speakers misnamed on the hill; 12 dB near-far rule; 250 ms stagger. | §16; the colors travel with the pilot descriptions (§53.1). |
| A device cannot hear neighbors while it sounds. | Linear cancellation of its own pilot reaches 26 dB; about 50 dB would be needed. | §16: neighbors sound at different times. |
| Clock sync, not acoustics, limits planned alignment. | §9 aligns phones with the PA to 0.14–0.41 ms at ±0.4 ms sync; at ±1.4 ms it can verify nothing and phones stay silent. | §51.3: followers align acoustically, without clock sync. |
| Aligning for one point echoes elsewhere. | Delays chosen for the dance floor make copies > 50 ms apart over half the hill. | §8, §46.6: only speakers audible together are aligned together. |
| Next to the phones, the phones do the waiting. | Each phone is nearer its own listeners than the PA; the PA plays at 0 ms. | §51: the PA leads, phones follow. |
| Orientation costs calibration coverage. | Phones all facing the dance floor: 18 % of detections, 4 two-way pairs; all lying face up: 14 %, none. | §5.1, §52.1. |
| A Bluetooth codec can remove the pilot band. | SBC (≈16 kHz cut): nobody hears the announce, not even the phone itself. | §52.2–§52.3: the per-band output check times it. |
| Movement hides pilots, or worse, misplaces them. | 300 ppm (0.1 m/s) loses the matched-filter peak; at 1.2 m/s: 6 speakers misnamed, ranges up to 3.8 m wrong. | §53.3: read recordings at the matching rate. |
| On the hill only the PA leads. | Every phone holds under 1 % of the power at any point but its own. | §51: the planner's graph shrinks from 132 rows to 40. |
| Following the flow, in time and level, is safe. | 0.04–0.16 ms at every microphone at ±1.4 ms sync; echoes within 10 dB on 26 % of the hill against 21 % for the PA alone (44 % at full level). | §51.3. |
| A dense crowd is a group. | 12 phones within 10 m: the planner finds them incoherent; following smears 3.1 ms next to each phone for +5 dB of level. | §51.5: an open design choice. |

---

<a id="speaker-weights"></a>

## 51. Speaker weights: leaders, followers, islands and groups

§24 and §46.2 weight each measurement by relevance, precision, and age, and solve one delay per speaker. That treats a phone murmuring next to its owner like the PA that covers the whole field: both are unknowns of the same graph, both need a measurement verifiable against the others, and both need clock sync good enough for that measurement. The simulator shows that most speakers do not need this. This section proposes roles derived from how much each speaker matters where it is heard.

### 51.1 Shares of a point

Let $a_{ikb}$ be speaker $i$'s program amplitude at point $k$ in band $b$, relative to the loudest contributor there (the relevance of PROTOCOL §9.3, measured per band by the output check of §52.3). Its **share** of the power there is:

$$
s_{ikb}=\frac{a_{ikb}^2}{\sum_j a_{jkb}^2},\qquad \sum_i s_{ikb}=1.
$$

A point is a device's microphone: the place where listeners are, and the only place anything is verified (§5.2). Every speaker dominates its own microphone, so a speaker's **weight** is its largest share anywhere else:

$$
W_i=\max_{k\ne i,\ b}\ s_{ikb}.
$$

### 51.2 Why a low weight can leave the equations

A contributor with relative amplitude $g$ that arrives $\Delta t$ off the others makes the combined response ripple between $1-g$ and $1+g$ along frequency (a comb filter with teeth $1/\Delta t$ apart):

$$
\text{ripple}_{\mathrm{pp}}=20\log_{10}\frac{1+g}{1-g}\ \mathrm{dB}.
$$

At $g=0.25$ (−12 dB, the §9 masking threshold) it is 4.4 dB; at $g=0.1$ (−20 dB), 1.7 dB; at $g=0.03$ (−30 dB), 0.5 dB. A speaker whose weight is small everywhere except next to itself changes little wherever others dominate, whatever its delay. Its delay matters only where it dominates, and there it can simply play in step with what arrives. Hence the roles:

| Role | Rule | What it does |
| --- | --- | --- |
| **Leader** | $W_i\ge\theta_L$ (0.5 in the simulator), or the host's PA, or a fixed member | An unknown of the planner's graph (§46.4). |
| **Follower** | $W_i<\theta_L$ | Follows the leaders' flow at its microphone, in time and level (§51.3). No plan, no clock sync. |
| **Island** | A follower whose flow is too weak to follow (§51.4) | Leads its own zone: planned with its neighbors. |
| **Group** | Followers that together outweigh the leaders at some point (§51.5) | Planned together, or trimmed in level. |

On the hill every phone holds under 1 % of the power at any point but its own, so only the PA leads. The planner's input shrinks from 132 observation rows to 40, and its unknowns from 11 to 1. Classification costs one pass over the reports; a follower's own work is a correlation it already runs for continuous refinement (PROTOCOL §7).

### 51.3 Following the flow

The leaders' **flow** at a point is the first arrival of their program there, the realized counterpart of the desired field $\Psi$ of §4: $\Phi(\mathbf{x})=\min_j\,[E_j+\tau_j(\mathbf{x})]$ over leaders $j$ audible there, with $E_j$ their emission of an event and $\tau_j$ the shortest acoustic travel time. A follower $i$ hears the flow at its microphone, $A_i=\Phi(\mathbf{m}_i)$, by correlating what it hears with the program it knows (every device has it in advance, §3). It hears its own emission there after its loudspeaker-to-microphone path $d_i$. It makes the two coincide, aiming its own emission at the flow's arrival:

$$
\boxed{E_i=A_i+\frac{\hat d_i-d_i}{c}+b_{\mathrm{late}}},
$$

with $\hat d_i$ the nominal self path it assumes (10 cm for a phone) and $b_{\mathrm{late}}$ a deliberate lateness a few measurement deviations wide (100 µs in the simulator, for 50 µs). Both instants are read in the device's own capture, so neither clock sync nor a plan is involved, and neither is its output latency, which appears on both sides. It tracks changes with the ramps of §47. At $r_{\max}=0.001$ it can follow a flow whose arrival drifts up to 1 ms per second, which covers its own movement up to 0.34 m/s radially; faster, it attenuates.

**A follower is never early.** Travel times obey the triangle inequality along any path, $\tau_j(\mathbf{x})\le\tau_j(\mathbf{y})+\gamma(\mathbf{y},\mathbf{x})/c$, with $\gamma$ the length of the shortest path from $\mathbf{y}$ to $\mathbf{x}$, so $\Phi(\mathbf{x})\le\Phi(\mathbf{y})+\gamma(\mathbf{y},\mathbf{x})/c$. A follower at $\mathbf{s}_i$ emitting at $\Phi(\mathbf{s}_i)$ reaches $\mathbf{x}$ at $\Phi(\mathbf{s}_i)+\gamma(\mathbf{s}_i,\mathbf{x})/c\ge\Phi(\mathbf{x})$. Its lateness there is

$$
e_i(\mathbf{x})=\Phi(\mathbf{s}_i)+\frac{\gamma(\mathbf{s}_i,\mathbf{x})}{c}-\Phi(\mathbf{x})\in\left[0,\ \frac{2\gamma(\mathbf{s}_i,\mathbf{x})}{c}\right].
$$

For one leader in the open, $e_i=0$ straight downstream (on the ray from the leader through the follower, beyond the follower), grows sideways and upstream, and is constant on the hyperboloids with foci at the leader and the follower (§6). The follower's sound travels on *with* the wavefront; upstream it is a late copy, never a pre-echo.

**It follows in level too.** Upstream at distance $r$ its copy arrives $2r/c$ late, at $L_i-20\log_{10}r$ against the flow's level $F_i$ (roughly constant over a few metres). The precedence effect fuses copies up to about 30 ms late, which is $r_e=5.1$ m. A copy at least 10 dB under the flow from there on requires

$$
\boxed{L_i\le F_i+4\ \mathrm{dB}},
$$

with $L_i$ its level at 1 m. The follower measures $F_i$ with the same correlation, and knows $L_i$ from its output check (§52.3). The cap only ever attenuates; the hearing-safety floor of −24 dB still applies.

Simulator results on the hill:

- **At ±1.4 ms clock sync,** where §9 can verify no one-way time and leaves the phones silent, the followers play and arrive within 0.04–0.16 ms of the PA at every microphone that hears both. With ±0.4 ms sync, §9's plans reach 0.14–0.41 ms there.
- **Caps:** the followers' gains come out at 0, 0, −6.9, −7.3 and −13.7 dB.
- **Echoes:** copies within 10 dB of the loudest sound and more than 50 ms late cover 26 % of the hill, against 21 % for the PA alone and 25.5 % for §3's single-point alignment. Every phone at full level, following in time only, gives 44 % (85 % within 20 dB).

**Remote loudspeakers.** A phone playing through a Bluetooth speaker hears the flow where the phone is, but its sound starts metres away, at an unknown distance up to $D$. Aimed as above, it could be up to $2d/c$ early downstream. Unless it knows the distance, it aims $2D/c$ late (17.5 ms for $D=3$ m, inside the fusion window) or is planned as a leader. The Bluetooth phones on the hill are islands anyway.

### 51.4 Islands

A follower that cannot keep under $F_i+4$ dB even at −24 dB hears a flow too weak to matter: it is its zone's only real source. Following that faint flow would put its late copies over its neighbors' zones instead. It is an **island**: it leads its zone and is planned with the speakers heard together with it, or stays silent when there are none (§9's `unmeasured`). On the hill, 5 of 10 phones are islands: the bar's Bluetooth speaker (96 dB against a PA flow reduced by the container row and the horns' pattern), the phone behind the hill, and the three far ones. Letting islands follow the flow at full level brings the echo coverage back to 43 %.

### 51.5 Groups

Many quiet speakers add up. At point $k$, followers audible there (other than $k$'s own) are promoted together when their shares outweigh the leaders' in what $k$ hears from others:

$$
\sum_{f\ne k\ \text{audible}} s_{fkb}\ \ge\ \theta_G\,(1-s_{kkb}),\qquad \theta_G=0.5.
$$

In the simulator's dense crowd (12 phones lying face up within 10 m, 90 m in front of the PA), 9 of 12 are promoted. Neither remedy is satisfying yet:

- **Planning every phone:** the planner finds them incoherent, since each microphone hears neighbors on all sides, and excludes most.
- **Following:** the phones smear 3.1 ms at a listener 1 m from each, for +5 dB of level over the PA alone.
- **Masking the neighbors:** each follower 12 dB under the flow removes the smear and adds nothing.

A group needs a group decision, which is the level and EQ optimizer's job (§19–§22), not only the timing solver's. Three candidates:

- one node per group in the graph, with a common offset over "follow" (aggregating rows as algebraic multigrid coarsens a Laplacian);
- a margin tuned per group between smear and level;
- thinning, where one member per masking radius plays.

### 51.6 Stability and the contract

Roles must not flap. A share must cross its threshold by at least 3 dB and stay there for a dwell time (tens of seconds) before a role changes. A change is a plan change, executed as a ramp (§47).

PROTOCOL §9 already has the first two steps: masked observations (relevance below 0.25) carry no weight, and a speaker heard together with nobody is `unmeasured`. Roles would become planner output: a "follow" entry with a level cap instead of a delay. That is a future contract change, not part of protocol v0.

---

<a id="orientation-and-routes"></a>

## 52. Orientation, output routes, and the output check

### 52.1 Loudspeakers point anywhere

A device's axis is part of its state (§1, §29), not an assumption. With the pattern of §5.1:

- **In the simulator:** phones held towards the dance floor, lying face up on a table, tilted down a slope, or aimed at a rock face; the PA's horns; two Bluetooth speakers.
- **Coverage lost to orientation:** all phones lying face up leave the hill calibration with 14 % of pilot detections and no two-way pair; all facing the dance floor, 18 % and 4 pairs; omnidirectional phones, 21 %.
- **Relevance is per band:** a face-up phone keeps its bass sideways but not its treble. Relevance is therefore measured per band (§52.3), never inferred from one frequency.

### 52.2 Output routes

A phone may play through its own loudspeaker or through a Bluetooth speaker (or another external output). The route changes nearly everything:

| Property | Own loudspeaker | Bluetooth speaker |
| --- | --- | --- |
| Where the sound starts | At the phone, 5–15 cm from its microphone | Metres away, at an unknown distance and orientation |
| Latency | Tens of ms, stable | 150–250 ms more (codec, buffers, radio), varying by device and codec |
| Response | Factory data, known to the device | Unknown: often more bass, and a codec low-pass (SBC often ≈16 kHz) |
| Pilots | Through the loudspeaker | The OS usually routes all of the app's audio there (on iOS, one route for the whole app), pilots included |

Consequences, all seen in the simulator:

- **Pilots can vanish.** Through SBC, the 17.6–20 kHz announce reaches nobody, the phone itself included. Through AAC it passes.
- **Two-way ranging breaks.** It assumes the microphone sits at the loudspeaker. For a remote route, a device ranges one-way from the route instead, as the PA does.
- **The latency bias cancels in one-way ranging.** The device's own latency estimate, from hearing itself, carries the unknown route distance: $\hat L_i=L_i+(d_i-\hat d_i)/c$ (5.4 ms and 7.6 ms high for speakers 1.9 m and 2.5 m away). A one-way time measured with that estimate is $\hat\tau=\tau-(d_i-\hat d_i)/c$. Playback scheduled with the same estimate emits $(d_i-\hat d_i)/c$ early. The two cancel at every listener, so a remote route aligns correctly as long as it uses the same estimate for both.
- **A declared capability is a measurement.** The phone must not claim bands its route cannot play: the output check measures them.

### 52.3 The output check

When a device joins, before it plays, it sounds one soft chirp per band through the route it will play through, 0.1 s each and 15 dB under its program level. Its own microphone and its neighbors' record them. In the simulator:

- **Its own microphone** gives the route latency (within 0.1 ms for a phone's own loudspeaker; high by the route distance over $c$ for a Bluetooth speaker, as above). It also gives the route's response per band, relative to its loudest band. Phones show no band 0 (40–120 Hz); the SBC speaker plays all six bands, band 5 (5–16 kHz) included.
- **A phone behind its own speaker** hears its treble 6–20 dB down, so a band also counts as reproduced when a neighbor hears it within 9 dB of that neighbor's best band.
- **Its neighbors** give its level per band towards each of them. That is a per-band relevance, and the planner's weights (§51.1) use it. At a floor phone the PA carries the bass alone (band 1: PA 1.0, phone 0.43) while the phone is loudest in the mid band. The hill's plans come out the same as from the announce-based estimate.
- **A route the pilots cannot use** (the SBC speaker) is timed from the neighbors' audible arrivals, one-way, and joins the reports.
- **The axis** is fitted to how bands 4 and 5 fall against band 3 at three or more neighbors, with the device's own pattern model; its own response is known for its own loudspeaker. Around a ring of six listeners 15 m away: a face-up phone exactly; phones facing sideways within 15–30°; a phone pointing 30° down 57° off. Neighbors in a plane cannot tell up from down, and elevated neighbors or the ground reflection would be needed. On the hill too few neighbors hear a phone's treble for a fit, and obstacles bias the PA's.

Low bands get little time-bandwidth gain in 0.1 s (8 in band 0), so only the device itself hears them reliably. Measuring bass at the neighbors needs chirps of about 1 s, or analysis decimated to the band. The check is a short, soft jingle at join. Continuous refinement from the program itself (PROTOCOL §7) can take over afterwards.

### 52.4 Privacy

The check, like every calibration, sends only derived values: latencies, per-band levels and their relative response, one-way times, and an axis estimate. Recordings stay on the device that made them.

---

<a id="shared-pilots"></a>

## 53. Shared pilots and rate-matched detection

Dedicated sounds in this design are for offline experiments. Live device recognition and timing use the [calibration policy in PROTOCOL §7](PROTOCOL.md#7-automatic-calibration--planned).

### 53.1 Pilots described over the network

A receiver can only correlate what it knows exactly. Pilots are therefore described, not recorded: the planner or host publishes a small **descriptor** per device, through the helper (LAN or internet) or, without a network, in Bluetooth Low Energy advertisements. Each device synthesizes its own pilot and every reference from the descriptors at its own sample rate. A table of samples made at 48 kHz and played at 44.1 kHz would move a 19 kHz pilot to 17.5 kHz.

| Descriptor field | Example |
| --- | --- |
| Descriptor and code-family version | Frequency hopping, 17.6–20 kHz, 17 sub-bands, 7.08 ms chips |
| Code and chip-phase seed | Code 1–16; the phase hash of PROTOCOL §7 |
| Slot, start on the reference clock, stagger | Slot 2, +250 ms |
| Level and route | 72 dB; own loudspeaker, or Bluetooth with its codec cut |
| Motion | Accelerometer flag; GNSS velocity when moving (±0.1 m/s) |

Codes and slots are colors of §16. The payload fits a 31-byte legacy advertisement once the band plan and seed are fixed per session: 4 bits of code, 3 of slot, and 2 × 8 bits of velocity. Descriptors carry no audio and no coordinates; a velocity is a derived value.

### 53.2 What an FFT can and cannot absorb

Correlating by FFT is exact for any frequency on the reference's time scale. Its limit is time scale. A copy compressed by a factor $s$ has its frequencies moved by $f(s-1)$ and its $T$-second length changed by $T(s-1)$. Against a fixed reference, the peak falls apart once the phase error across the signal approaches π, roughly $|s-1|\gtrsim1/(fT)$. For the 120 ms announce at 18.8 kHz:

| Rate error | Loss at the true lag | What the detector reports |
| --- | --- | --- |
| 50 ppm (0.02 m/s, or cheap clocks) | 0.16 dB | The right lag |
| 100 ppm | 0.65 dB | The right lag |
| 200 ppm | 2.7 dB | The right lag, 81 µs early |
| 300 ppm (0.1 m/s) | 5 dB | A sidelobe 2.5 ms away |
| 3500 ppm (1.2 m/s) | Lost | A sidelobe up to 49 ms away |

Movement shifts 19 kHz by 55 Hz per m/s, about nine 5.86 Hz bins of an 8192-point FFT at 48 kHz, and stretches the announce by 350 µs per m/s. The resulting detections are not missing but wrong. In the simulator a phone dancing at 1.2 m/s was named 6 times for another speaker; ranges came out 0.9 and 3.8 m wrong, and one 131 m wrong (caught only by the location gate). Clock drift is the same effect, much smaller for one announce (20 ppm) but not for long integrations: correlating 10 s of program at 20 ppm slips 200 µs.

A cheaper detector that reads FFT bins directly (energy per sub-band and chip, without correlating) meets the other FFT limit: a tone between two bins spreads over both and loses up to 3.9 dB (1.4 dB with a Hann window), and a shift of a few bins moves it into a neighboring code's sub-band. There the same cure applies: a tone arriving at $f$ lands exactly on bin $k$ of an $N$-point FFT once the recording is read at rate $r=k f_s/(N f)$.

### 53.3 Reading the recording at the right rate

The fix is to **accelerate or decelerate the recording** before correlating, so the copy's frequencies and duration land back on the reference's. A path growing at $L'$ m/s, with the emitter's DAC drifting by $\rho_e$, delivers the pilot compressed by

$$
s=\frac{1+\rho_e}{1+L'/c}.
$$

Reading the recording at positions $n\,r$ with $r=1/s$ (band-limited, fractional) restores it; a copy found at lag $\ell'$ of the warped recording started at $\ell'r$ of the original. Since $r-1\simeq L'/c-\rho_e$, **the matching rate is a radial speed**: $L'\simeq c\,(r-1+\rho_e)$.

- **The resampler:** `dsp`'s kernel is a 64-tap Kaiser-windowed sinc tabulated at 128 phases, 64 multiply-adds per output sample. Its error on a 19 kHz tone is 82 dB down, and it restores a Doppler-compressed chirp across chunk edges.
- **The grid:** rates no more than 200 ppm apart, refined at a quarter and a half step. Up-chirp chips on a linear hop pattern trade delay against Doppler along a ridge: code 1 still correlates at 0.97 of its peak 400 ppm off, code 5 at 0.85 some 2200 ppm off. On a 400 ppm grid such a ghost outscored a true copy lying between two rates.
- **The window:** searching ±1.5 m/s takes 45 rates. The shared GNSS velocities (§53.1) and coarse positions predict each path's $L'=(\mathbf{v}_r-\mathbf{v}_e)\cdot\hat{\mathbf{u}}_{er}$. Searching ±3σ around it takes 11 rates, and the ghosts far off the prediction are excluded by construction. Devices that are still, by their accelerometers, need no search.

Results for a phone dancing at 1.2 m/s in the simulator's quiet field:

- No speaker misnamed.
- Every pair ranged; the two-way ranges within 9 cm.
- The radial speed of most paths within 0.03 m/s.
- On the ridge, a speed can land at the window's edge (0.3 m/s off) while its range stays right.
- The cost: 2.7 s of simulation instead of 0.43 s for the round, for the slots with a moving device.

### 53.4 Design choices still open

- **Doppler-robust codes.** A cubic hop pattern ($k i^3 \bmod 17$, still one pass over every sub-band per code) cuts the worst ghost from 0.97 to 0.60 at the same sidelobes (0.21). Its cross-talk rises from 0.15 to 0.18 and codes may coincide three times instead of once. A quadratic pattern cuts the ghost to 0.45 but doubles the sidelobes.
- **A frequency pilot.** A short tone per code, at its own sub-band's centre, lets the receiver measure the frequency offset directly: FFT, peak interpolation, one resampling to the exact frequency, then one correlation. It avoids searching at the cost of 14 ms per announce. Prototyped in the simulator ([`calibration/pilot.ts`](../simulator/src/calibration/pilot.ts)) with FAFT, the continuous Fourier transform of SinWhisky's circles (`projx-dsp`), instead of an FFT and peak interpolation: a 60 ms tone at 17.3 kHz read once gives a dancer's radial speed within 0.01 m/s at 5–30 m (the 45-rate search within 0.01 m/s too), in about a thirtieth of the search's computation (8–15 ms against about 0.4 s, measured once in Node on this project's arm64 Mac), and reading the announce at that one rate finds it where the search did. Its own code assignment and slot timing are not designed.
- **What speed is for.** A device's radial speeds tell the planner who is moving. A moving device's times describe no fixed point, so it should follow (§51.3), not be ranged.

## 54. Delay budget, the live zone, and hybrid delivery

The adopted, normative form of this section is [`PROTOCOL.md` §10](PROTOCOL.md#10-delay-budget-live-zone-and-hybrid-delivery--planned-planner-side-implemented). §57 revises its growing wavefront beyond the PA's reach (the relay field). The simulator's festival scene (130 phones, out to about 1 km) measured it; the figures are generated in [`simulator/RESULTS.md`](../simulator/RESULTS.md):

- **The PA plays at once, and the network gets the time sound takes.** A speaker plays when the PA's wavefront passes it, so its delay grows with its distance: about 0.3 s at 100 m, 1.5 s at 500 m, and 2.9 s at 1 km, within 0.8 ms of the PA's true arrival. Every delay stays inside a 3 s budget.
- **The live zone.** Near the PA, the wavefront arrives before the program can. Phones there are `late`, and the PA covers them. No phone plays within 50 m, and phones are late out to about 130 m; over a crowded cell alone with TCP, phones with bad links were late up to 436 m.
- **Bluetooth near the booth.** The DJ laptop's seed, forwarded for three hops, gets the program to booth phones sooner than a crowded cell does (a median bound under 60 % of the cell's). Over TCP, the farthest `late` phone falls from 436 m to 216 m.
- **Bluetooth in a saturated cell.** At a crowd rush (the stage mast above 99 % load for 20 s), TCP to every phone froze 15.0 s per phone-minute. Bluetooth repair alone barely helped (11.0 s): every phone on the cell misses the same frames. Offload to elected feeders put 78 of 130 phones on the cells and cut it to 4.5 s, because each relay takes every frame from the first of two or more feeders. With datagrams instead of TCP, 0.74 s.
- **Crowds of friends.** Two phones a metre apart are never coherent at both microphones, so the planner thins every group to one speaker. Its exclusion limit must therefore apply per component: with the old per-solve limit of 8, the first eight thinnings left every other group unplanned and silent.

<a id="guests-loudspeakers"></a>

## 55. Guests' loudspeakers: power, aperture, and aim

Guests do not only bring phones. The simulator's catalogue (`simulator/src/world/speakers.ts`) adds a mini and a 360° Bluetooth speaker, a party boombox, an active PA top with a horn, a column array, and a subwoofer, each with a power (music at 1 m on axis), a passband, and an aperture: the nominal −6 dB coverage, horizontal × vertical. The §5.1 pattern takes one order per plane, $n = \ln 10^{-0.6} / (2 \ln \tfrac{1+\cos(\theta/2)}{2})$ for a coverage $\theta$ (180° gives 1, 90° about 4.4, 360° gives 0), and the two planes multiply. The garden scene puts one of each on a lawn; a sweep moves one at a time 40–240 m out on the PA's axis, on the PA's wavefront at its own position. The figures are generated in [`simulator/RESULTS.md`](../simulator/RESULTS.md#speakers-against-the-pa):

- **The echo is upstream.** On the wavefront a speaker is in step downstream and late upstream by up to twice the listener's distance over $c$. Its power sets how far that reaches, its aim how much of it goes upstream, and its aperture how much leaks there when it is aimed back.
- **An echo-safe level.** The loudest gain that keeps strong echoes (a copy over 50 ms off, within 10 dB) on at most 1 % of the listeners puts the speaker's on-axis level at 1 m a fixed margin over the PA's level where it stands: about 22–24 dB aimed with the flow, 15 dB aimed back, 12–15 dB for an omnidirectional speaker, at 40, 80, and 160 m alike. This is a candidate first rule for the level optimizer (§19–§22), looser than §51's follower cap. A speaker that needs more than the −24 dB band-gain floor (a PA top or column 160 m out, a subwoofer 80 m out) cannot be made safe by a plan.
- **Aim matters for what a speaker adds.** At its echo-safe level, a speaker aimed back at the PA reinforces almost nothing, while one aimed with the flow reinforces up to 13.5 % of the listeners around it. The output check (§52) fits an unknown speaker's axis only roughly (0° to 145° off with a generic pattern); fitting its aperture too is open.
- **Routes the announce cannot use.** A subwoofer reproduces no announce band, and its own code seemed heard through a neighbour's cross-talk, 330 ms off; its output check timed it right. A route's latency should come from the output check whenever the two disagree.
- **Stacks and far components.** A top and a subwoofer on two phones metres apart are incoherent like two friends' phones, and the planner excluded both. A component beyond the PA's announce, with no PA observation, was anchored at 0 ms: 0.39 s ahead of the PA's sound, which is audible there. §56.5 resolves the second (such a component waits); the stack remains open (see the root `AGENTS.md`, Known Gaps).

<a id="appointment-field"></a>

## 56. The appointment field: zero latency at the DJ, a waving delay elsewhere

Adopted, in its normative form, in [PROTOCOL.md §9.4 and §10.3](PROTOCOL.md#94-solving-the-common-delay-and-the-band-gains). The earlier sections time every speaker against one surface, the PA's wavefront $\Psi_h(\mathbf{x})=\tau_h(\mathbf{x})$: a single sound-speed cone. The simulator shows why that is not enough (§50, §55): a speaker on that cone is in step only downstream of itself, speakers point in every direction, and each band carries differently (bass travels and spreads, treble is absorbed and beams). This section replaces the single cone by a field of appointments that follows what listeners actually hear, and adds the one control that can fix what timing cannot: per-band level.

### 56.1 Sound cones and local simultaneity

An emission at $(\mathbf{s}_i,E_i)$ reaches $\mathbf{x}$ on its **sound cone** $t=E_i+\tau_i(\mathbf{x})$, with $\tau_i$ the travel time along the actual path (§5.2). Nothing a speaker does can reach a point before its cone. This is the causal structure relativity describes with light cones, with the speed of sound in the role of $c$, and the "relativistic-like" part of the model is exactly that: **there is no global "now"**. Each listener has its own present, the moment the program reaches it. There is no time dilation and no Lorentz transformation (§46.1): the medium is at rest and sound keeps its speed; only emission instants are planned.

The DJ plays at once: the host's emission is fixed at $E_h=0$ (PROTOCOL §10.1), so around the PA the listeners' present is the PA's cone, $\Psi(\mathbf{x})=\tau_h(\mathbf{x})$. This is the **DJ zone**, with zero added latency. Speakers inside it whose program cannot arrive before the cone are `late` and silent (§54).

### 56.2 The appointment: a listener's own "now"

Away from the PA, a listener at $\mathbf{x}_k$ hears several arrivals $A_{ikb}=E_i+\tau_{ikb}$ per band $b$, at relative amplitudes $a_{ikb}$ (the relevance of PROTOCOL §9.3, under the planned gains). The ear weights them by energy, so the listener's **appointment** is their energy-weighted mean,

$$
\boxed{\psi_{kb}=\frac{\sum_i a_{ikb}^2\,A_{ikb}}{\sum_i a_{ikb}^2}},
$$

and the planner chooses the emissions that minimize the energy-weighted spread around it at every microphone:

$$
J=\sum_{k,b}\sum_i\frac{a_{ikb}^2}{\sigma_{ikb}^2+\sigma_0^2}\,\big(E_i+\tau_{ikb}-\psi_{kb}\big)^2 .
$$

These are the rows of PROTOCOL §9.4 with energy weights; the point nodes $\psi_{kb}$ are the appointments. The appointment field $\psi(\mathbf{x})$ is a surface of delays over the venue. It equals the PA's cone in the DJ zone; where one speaker dominates it follows that speaker's cone, rising at $1/c$ along its rays; between speakers it blends them. Seen against the PA's cone, $z(\mathbf{x})=\psi(\mathbf{x})-\tau_h(\mathbf{x})$ is zero in the DJ zone and **waves** around the speakers, rising upstream of one (its sound arrives after the PA's there) and dipping where one leads a masked PA, much as $z=\sin x+\sin y$ waves over a plane. The reference maps draw it for the hill and the garden ([`docs/graph`](graph/README.md), "the appointment field"). A plan moves the apex of each cone in time; it cannot bend a cone. Where cones of equal weight cross at the wrong time, no emission time fixes both sides (§46.6), and the remaining control is level.

### 56.3 Direction: timing a speaker where its sound goes

A speaker's own microphone describes only its own listeners. A boombox aimed back at the stage sends most of its sound upstream, to other microphones. So a speaker with no partner in the graph (a lone speaker on the PA's wavefront, PROTOCOL §10.3) is timed by every microphone that hears it together with the host:

$$
E_i=\frac{\sum_k w_{ik}\,\big(E_h+\tau_{hk}-\tau_{ik}\big)}{\sum_k w_{ik}},\qquad w_{ik}=\frac{a_{ik}^2}{\sigma_{hk}^2+\sigma_{ik}^2+\sigma_0^2},
$$

with its own microphone's term at full weight. The loudspeaker's aim and pattern (§5.1, §52) enter through $a_{ik}$, measured per band, not through a model. By the triangle inequality, $\tau_{hk}\ge\tau_h(\mathbf{s}_i)-\tau_{ik}$, each term lies between $\tau_h(\mathbf{s}_i)-2\tau_{ik}$ and the front at its own position $\tau_h(\mathbf{s}_i)$: the average is **never later** than the PA's front at the speaker, and only earlier by what its sound takes to reach the listeners it serves. It is kept at most 20 ms ahead of that front, inside the precedence effect's fusion window, so the masked PA still fuses with it (§51.3). In the festival, wavefront phones now play up to that many milliseconds ahead of the PA's front at their own position ([`simulator/RESULTS.md`](../simulator/RESULTS.md)).

### 56.4 Equalization by masking

Where two contributors audible together at a microphone cannot arrive together, a comb filter or an echo results (§51.2). The planner then attenuates the **intruder** in that band until it is masked there:

$$
\boxed{g_{ib}\le 20\log_{10}\!\Big(0.25\cdot10^{-1/20}\,\frac{\max_{j\ne i}a_{jkb}G_{jb}}{a_{ikb}}\Big)}\ \text{dB},
$$

12 dB and a 1 dB margin under the loudest other contributor that plays there (a ripple of 4.4 dB at most, §51.2). Against the host the speaker is always the intruder, however loud: the PA's zero-latency cone is the reference field. Between two speakers the intruder is the one at least 3 dB quieter; equally loud speakers in conflict are a timing conflict and one is thinned instead. A speaker is never cut for its own microphone (its own listeners' now), nor where it conflicts with another speaker at its own microphone (two friends' phones would only cut each other down together). The cut is per band, because bands carry differently: a boombox's 2–5 kHz beams back at the dance floor while its bass is buried under the PA's, so only that band is cut. A band a route cannot reproduce is already unsupported (the output check, §52.3). Hearing safety holds throughout: gains only ever come down, and a cut below −24 dB mutes the band (it is never compensated by raising another).

Observations too imprecise to verify a 1 ms alignment ($\kappa\sigma>\varepsilon_t$) used to be dropped. That hid echoes: in the garden the stage-facing boombox, heard at the table speaker with 0.61 ms uncertainty, arrived 281 ms after the PA there, and nothing noticed. Such an observation is now an **echo guard**: it constrains nothing, but a pair with it fails when it certainly misses, $|\Delta t|-\kappa\sigma>\varepsilon_t$.

### 56.5 No appointment, no plan

A component that neither holds the host nor hears its sound has no appointment to meet: anchoring it at 0 put the garden's back lawn 0.39 s ahead of the PA's sound (§55). With a host in the session it now waits (`unmeasured`) until a host observation arrives, for example from the continuous refinement of PROTOCOL §7. Speakers that will get no plan (waiting, late, excluded, lone without a front) are silent: they neither constrain nor mask anyone, and the relevances at their microphones are taken relative to the loudest contributor that still plays, since their listeners hear whoever does.

### 56.6 What the simulator shows

Figures from the seeded scenes ([`simulator/RESULTS.md`](../simulator/RESULTS.md), [`docs/graph`](graph/README.md)):

- **Garden.** The first §9 slice planned six guests at full level and left strong echoes (a copy over 50 ms late within 10 dB) on about 69 % of the lawn, against 8 % for the PA alone (measured before this change). With the echo guard alone, the planner keeps three guests and returns to the PA's own echoes; with equalization it keeps five (three with a band cut) at 12 %, and the table speaker's microphone goes from 281 ms to in step.
- **Festival.** The same states within a few phones; strong echoes over the field fall slightly (about 11 % to 10 %), and equalization lets a few more phones play than delays alone.
- **Hill.** Unchanged: the echoes upstream of its phones fall where no microphone listens. The planner verifies at microphones only (§5.2), so what it cannot hear it cannot equalize; the reference maps show those areas.

### 56.7 Still open

Level and tone targets beyond masking (§19–§22: bringing up quiet zones, balancing a phone's missing bass against the PA's), a group decision for crowds (§51.5), a stack as one speaker (§55), and listening points between microphones (followers of §51.3 sample the flow where they stand; a denser set of reporting microphones would let the planner see more of the field).

<a id="relay-field"></a>

## 57. The relay field: zero latency at the DJ, a plateau and waves beyond the PA's reach

Adopted, in its normative form, in [PROTOCOL.md §9.4 and §10.5](PROTOCOL.md#105-the-relay-field-a-plateau-and-waves-beyond-the-pas-reach-p2p-57). §54 and §56 time every speaker without the host on the host's wavefront, so the delay grows with the distance: $\tau_h(\mathbf{x})=|\mathbf{x}-\mathbf{s}_h|/c$ is 2.9 s at 1 km and 8.7 s at 3 km. That fits a festival field; it does not fit a party spread over kilometres of countryside, where the PA's sound fades long before the party ends and the speakers next to a listener are what it hears. The relay field keeps the DJ zone and replaces the unbounded cone by a **plateau** with **waves**.

### 57.1 The plateau and relay zones

Let $w_i$ be speaker $i$'s wavefront (§56.3, PROTOCOL §10.3). Around the PA every speaker keeps $E_i=w_i$ while $w_i\le P$, the **plateau** or "right average delay":

$$
P=\min\!\Big(P_{\max},\ \max\big(P_0,\ Q_{0.9}\{m_i : i\ \text{relays}\}\big)\Big),\qquad P_0=600\ \text{ms},\ P_{\max}=1.5\ \text{s},
$$

with $m_i$ the speaker's window minimum (its delivery bound, §54): the plateau rises when the relayed speakers' delivery needs more, "1.5 s if needed", and never further. Beyond it, speakers that hear the host faint (§57.2) and hear each other at all ($a\ge 0.01$, −40 dB, at some microphone, even masked) form a **relay zone** $Z$, which plays on the host's wavefront *shifted as a whole*:

$$
E_i=w_i+A_Z-\bar w_Z,\qquad \bar w_Z=\frac{\sum_{j\in Z} w_j/\sigma_j^2}{\sum_{j\in Z}1/\sigma_j^2},\qquad A_Z=\operatorname{clamp}\big(\min(\bar w_Z,P);\ \max_j(m_j-w_j+\bar w_Z),\ \min_j(P_{\max}-w_j+\bar w_Z)\big).
$$

Inside a zone the delays keep the PA's geometry (one consistent cone, so listeners downstream of two of its speakers hear them together, as on the PA's cone); from zone to zone the anchor resets to the plateau. The local "now" (§56.2) then rises from zero at the DJ to the plateau and **waves** around it beyond: it dips at a zone's loudest speakers and rises to a crest where zones meet, a sawtooth of shifted cones that energy weighting smooths. This is the "mixed delay wave function" the waving-delay picture of §56 anticipated with $z=\sin x+\sin y$; measured, it is closer to an egg-crate of cones ([`docs/graph`](graph/README.md), "Countryside: the waving delay beyond the ridge").

Inside a zone the planner also lets masked neighbours count by their energy: an observation with $0.01\le a<0.25$ between two relaying speakers adds the row $E_i-\psi_{kb}\approx-\tau_{ikb}$ with weight $a_{\rm eff}^2/(\sigma^2+\sigma_0^2)$, without a coherence check. At a phone's microphone its own sound dominates, so a boombox heard there at −20 dB weighs 1 % of the phone's own row: enough to pull a quiet phone onto the boombox's cone, too little to move the boombox. This is the "autocompensation" of the relay field: a near, loud speaker has more influence than a far, quiet one.

### 57.2 A faint host

A speaker hears the host **faint** when, in most of the bands it is heard in (at its own microphone and wherever else it counts), the host's relevance at every such point is under $\rho_r=0.01$. Relevance is referred to a listener 1 m from a phone's loudspeaker (PROTOCOL §9.3), so −40 dB there leaves the host's late copy about 20 dB under the phone within 10 m of it. The decision is per band because bands carry differently: 2.5 km out the PA's treble is gone (air absorption), its mids are at −50 dB, and its bass still carries (it diffracts over hills and is barely absorbed), so a relaying speaker hears the host faint in its own bands while the bass remains the PA's.

A member that finds no host at all cannot time it, and "not measured" (an announce that did not carry, the garden of §55) is not "inaudible". The report says which: `hostInaudible` (PROTOCOL §9.3) means the member correlated the known program for seconds (§7's continuous refinement) and found it under its noise in every band. Such a member relays with no front of its own; without the flag it waits (§56.5).

### 57.3 The ceiling and the relay guard

Where the host is still heard (not faint) the speaker follows its wavefront up to $P_{\max}$ and stops there; every speaker's window is capped at $\max(P_{\max},m_i)$, so a pair with an audible host past the ceiling fails and is equalized (§56.4). A relayed speaker is off the host's front; wherever it is heard and the host is still audible there ($a_h\ge\rho_r$, yet masked, so §9's pairs do not see it) and the two certainly miss each other ($|\Delta t|-\kappa\sigma>\varepsilon_t$), that band of the speaker is cut until the host masks it:

$$
g_{ib}\le 20\log_{10}\!\Big(0.25\cdot10^{-1/20}\,\frac{\max_{j\ne i}a_{jkb}G_{jb}}{a_{ikb}}\Big)\ \text{dB}.
$$

This is the per-band volume change the environment calls for: 1 km from a PA the speaker's low and mid bands, which the PA still reaches, are cut, and its treble, which the air took from the PA, keeps playing. Below −24 dB the band is muted; the speaker's last band stays at −24 dB (lowered, not silenced).

### 57.4 Lowered, not excluded

§9's first slice excluded the worst speaker of an incoherent component (§54: one of each group of friends). The relay field lowers it instead: in every band where it fails a pair, down to masked at each failing point, its own microphone included (its listeners then hear the neighbour it conflicted with). It keeps playing, and its masked observations still time it (their energy is small, so it does not move the others); if that timing would put it before its window opens (its sound goes upstream, towards the host), it is `late`. Only a speaker that cannot be lowered any further is excluded. A speaker whose delivery promises nothing (a window that is a single instant) is `late` and no longer pins its component to that instant.

The DJ zone is unchanged: near the PA a phone whose program cannot arrive before the PA's sound stays `late` and silent, since playing after the PA's front there would be an echo, however low.

### 57.5 What the simulator shows

The first countryside scene (200 devices over 3 km: a valley with hills, a ridge at 1.4 km, two hamlets of stone houses, 198 phones in groups of friends, 30 of them on guests' loudspeakers; oracle calibration per band; measured 2026-09-28, before the scene was redrawn):

- **Everyone plays within 1.5 s.** Following the PA's wavefront, 49 of 198 phones play (69 excluded, 48 over the budget) and 8 of the 30 guests' loudspeakers; with the relay field, 158 play (129 of them lowered in some band) and 29 of the 30. The longest delay falls from 3 s to 1.5 s, and beyond 1 km listeners hear the program a median 1.07 s after the DJ (3.8 s before, and up to 8.7 s).
- **The delay waves.** Beyond the ridge the relayed zones play 0.4–0.94 s after the DJ, and the local now over the party ground there spans 0.7–1.6 s: a crest between zones, a dip at each.
- **Lowering is what makes it possible.** With the relay field but exclusion instead of lowering, only 44 phones play and the far valley's local now goes back to 3.6 s.
- **Echoes are the price.** Strong echoes (a copy over 50 ms late within 10 dB) cover 51 % of the party ground against 18 % before, when most of it was silent, and 24 % of the listeners 3 m from a phone against 15 %; the music reaches 60 dB for 91 % of those listeners against 60 %. Between groups a few tens of metres apart that no microphone hears together, copies arrive up to their distance over $c$ apart, and a hamlet's facades add their own reflections. With a 1.5 s ceiling the PA's late copy adds echoes 0.6–1.5 km out, where it still carries; a 3 s ceiling and a 1.5 s plateau bring the party ground's strong echoes from 51 % to 46 %, and leave the ones between speakers.
- **The festival** (130 phones out to 1.1 km, where the PA carries): phones past 500 m stop at the ceiling with the bands the PA still reaches cut, the parking lot relays at 0.6 s instead of being over the budget, and groups of friends are lowered rather than thinned (4 excluded instead of 23).

The countryside was then redrawn around a centre stage (400 devices 1.5 km around a PA sounding all around, 398 phones scattered at random, 200 of them on guests' loudspeakers; [`simulator/RESULTS.md`](../simulator/RESULTS.md#countryside), [`simulator/COUNTRYSIDE_EXPERIMENTS.md`](../simulator/COUNTRYSIDE_EXPERIMENTS.md), [`docs/graph`](graph/README.md)):

- **The relay field holds in every direction.** Following the wavefront (4.4 s to the edge), 82 of 398 phones play and 36 of the 200 loudspeakers; with the relay field 313 and 171, at most 1.5 s. The PA carries over most of this party, so far speakers mostly stop at the ceiling with its bands cut rather than relaying at the plateau.
- **Lowering needs a budget that grows with the component.** The relay zone is one component of about 300 speakers; with 8 exclusions per component 85 of them stayed incoherent, with a tenth of the component none do.
- **Echoes grow with the speakers.** With 200 loudspeakers, strong echoes cover 63 % of the party ground (58 % following the wavefront), and strong pre-echoes 28 % (21 %, §59). Until 2026-10-06 the simulator left every phone's loudspeaker out of a listener more than 300 m away, guests' PA tops included, and read 56 % and 24 %: the few far loud speakers of the wavefront plan echo upstream over most of the party once they are heard.
- **The PA can be timed from the program at every microphone.** Rendered captures of a Beethoven excerpt, correlated per band, time it at 385 of 399 microphones out to 1.5 km with a median error of 0.06 ms; the bass does not time in seconds of music (its correlation peak is too wide), the mids time to tens of microseconds. Plans from those measurements are close to those from the assumed correlation. Listening back, the microphones confirm the plans where the PA's front leads, and disagree with the model in the relay zones (agreeing on a strong echo at 45–77 % of microphones beyond 100 m; since 2026-10-06 the model counts every loudspeaker over the night's noise, and only what arrives while the microphone listens).

### 57.6 Still open

- **Level targets between zones** (§19–§22). Only one source's cone is consistent everywhere; with many comparable speakers the only remedy for the echoes between them is level: each listener dominated by one speaker by 10 dB or more. The microphones sit at the speakers, so the planner does not see the listeners between zones; a coverage rule (each zone's level where its neighbours begin) or more reporting microphones is needed.
- **Rhythm across bands.** Relevance is relative per band, so the planner cannot weigh a far PA's bass rumble (seconds late) against a relayed speaker's mids. Reports would need each band's level above the noise.
- **The ceiling.** 1.5 s keeps delays short but puts the PA's late copy against speakers 0.6–1.5 km out wherever it still carries; a longer ceiling there, or a gentler ramp from the wavefront to the plateau, remains to be compared by ear.
- **Dense crowds** (§51.5) remain: lowering keeps friends' phones playing but does not align them.
- **Pre-echoes from the clamps.** The ceiling and the plateau put far speakers at one of two instants, and the step between them plays some speakers before sound from their neighbours (or the host) reaches their listeners: §59.

<a id="level-regulation"></a>

## 58. Level regulation: the party level at every zone's edge

Adopted, in its normative form, in [PROTOCOL.md §9.4 step 10](PROTOCOL.md#94-solving-the-common-delay-and-the-band-gains). Until here band gains only came down to resolve timing: masking an intruder (§56.4), the relay guard (§57.3), lowering (§57.4). Level regulation is §19–§23's volume and EQ: every speaker band is set so the field reaches the party's level where its listeners are, never louder than its user set (gains ≤ 0).

### 58.1 Levels in reports

Relevance is relative to the loudest contributor at a point, per band, so it cannot compare one point with another or one band with another. A report may carry `bandLevelDb` (PROTOCOL §9.3): per band, the level in dB SPL of the loudest contributor it observed, the level relevance is relative to. Then every observation has an absolute level $L_{ikb}=\ell_{kb}+20\log_{10}a_{ikb}$ and an energy $c_{ikb}=10^{L_{ikb}/10}$ (§19's $c_{ki,b}$ for $q=1$). It is a derived value, measured as relevance is: no audio leaves the device.

### 58.2 Where the listeners are: zone edges

The microphones sit at the loudspeakers (a phone's, 1 m from it by convention, or a guest's loudspeaker a metre or two away). Regulating levels there would equalize what a listener hears with an ear next to the speaker: at 1.5 m a boombox is 25 dB louder than at 30 m, and no gain can make those equal. The listeners a speaker serves stand around it, out to where the next speaker takes over. So each playing speaker $k$ has a **zone** of radius

$$
r_k=\operatorname{clamp}\Big(	frac12\min\{d_{kj} : j\ 	ext{plays},\ d_{kj}>8\ 	ext{m}\},\ 4,\ 40\Big)\ 	ext{m},
$$

$d_{kj}$ from the propagation times between them (343 m/s; distance only sets spreading here, nothing is timed with it), and friends' phones within 8 m counting as one group. Its **zone edge** in band $b$ is the microphone's arrivals referred to a listener $r_k$ away: an arrival from $d$ (at least 1 m) is taken from $\sqrt{d^2+r_k^2}$,

$$
E^{
m edge}_{kb}=\sum_i c_{ikb}\,q_{ib}\,rac{d_{ik}^2}{d_{ik}^2+r_k^2},
$$

so the speaker's own loudspeaker and its group fall by about $20\log_{10}r_k$ and far sources barely change. No coordinates are needed: only the times and levels already reported.

### 58.3 The party level

The target $T$ is the **party level**: the median, over playing speakers, of their own level at their zone's edge in the middle bands (2–3) at neutral gains, within 50–93 dB SPL. It is the typical speaker's reach, so regulation brings the loud ones (a PA top, a boombox, a column) towards it and leaves the typical and the quiet ones alone: "nearer speakers are attenuated so all reach the listeners at the same level", where the listeners are. The target is flat across the six bands (the program's own balance), so a band that sticks out (a subwoofer's bass, a horn's treble) comes down most: a six-band EQ.

### 58.4 The cost, and why not §22's normalized step

Per point, a dead-zone quadratic on the level $L=10\log_{10}E$ (the host's and held members' energy fixed): $(L-T-3)^2$ above $T+3$ dB; $(T-6-L)^2$ below $T-6$ dB at zone edges (coverage: a speaker stays up where its own listeners need it); nothing between. Each microphone of a playing speaker is also held under a **hearing ceiling** of 96 dB SPL per band, with ten times the weight. §20's terms complete it: adjacent active bands tied by $0.1\,(g_b-g_{b+1})^2$ (an EQ, not a notch) and every cut costing $0.1\,g^2$, the change penalty against neutral (inside a dead zone nothing else would hold a band up, and the spectral term alone dragged every band down to the most cut one).

§22 proposes $q\leftarrow q-\eta\sum_k c\,e/\sum_k c$, normalized by the speaker's share. The simulator showed why not: a speaker whose share at a point is 1 % (a phone next to the PA) gets the same step as one whose share is 100 %, though cutting it barely changes that point; it was driven to −24 dB for nothing. The adopted solver takes Gauss–Seidel coordinate Newton steps in dB: for $g_{ib}$, the gradient $\sum_p
ho'_p\,s_{ip}$ and curvature $\sum_p(
ho''_p s_{ip}^2+
ho'_p s_{ip}(1-s_{ip})\ln 10/10)$, $s_{ip}$ its energy share at point $p$ (the exact derivatives of $L$), each step at most 6 dB, projected onto $[-24\ 	ext{dB}, g^{
m cap}]$ where $g^{
m cap}$ is what timing left. Deterministic, and converged in tens of sweeps for 500 speakers.

### 58.5 Never unmasking

Regulation runs once timing is settled (it moves no delay and no state). Lowering the loudest contributor at a microphone raises everything it masked there relative to it, and an arrival that was masked need not be coherent (§56.4). So the result is checked like §9's step 5 with the delays already chosen: where a pair now fails, the arrivals other than the point's loudest come down with it until masked again (they were masked: nothing audible is lost); one that cannot (the host, a held member, one already at −24 dB) raises that loudest back and pins it. First tried the other way round (always raising the loudest back), the check undid most of the regulation; regulating inside the timing loop instead let the masking it changed reshape the components (in the countryside, 101 speakers incoherent and 41 waiting).

### 58.6 An echo guard at zone edges (option)

Evening levels between incoherent neighbours makes them alike, which is what an echo needs (two copies within 10 dB, over 50 ms apart). The option `levelEchoGuard` judges every zone edge: a source farther than $r_k$ arrives anywhere within $\pm r_k/c$ of its arrival at the microphone, the speaker's own loudspeaker $r_k/c$ later; going down from the loudest, one that may land more than 50 ms off a louder one kept there is cut to 10 dB under the loudest, and the loudest yields under the host. It is off by default: on the plain it takes strong echoes 30 m from the speakers from 78 % to 76 %, but raises them 5 m away, where most listeners stand, from 40 % to 49 %, and leaves the party ground at 85–86 % ([`RESULTS.md`](../simulator/RESULTS.md#plain); with the 112 dB rig and phones beyond 250 m of a listener left out, it took the ground from 76 % to 64 % and 30 m from 70 % to 61 %).

### 58.7 What the simulator shows

The plain (500 speakers within 1 km of the DJ set, whose modest 100 dB monitors are the reference point of propagation but not the loudest source, 220 on guests' loudspeakers, every owner at their own volume; [`simulator/RESULTS.md`](../simulator/RESULTS.md#plain), [`docs/graph`](graph/README.md)):

- **The loud come down, the typical stay.** The party level is 61.0 dB at a zone's edge. PA tops' own level there falls from 73.1 to 65.2 dB (median volume −11.2 → −16.2 dB), columns' from 58.1 to 51.1 dB, boomboxes' from 65.4 to 58.3 dB, while phones on their own loudspeakers move 2 dB; the loudest phone's zone edge goes from 73.2 to 67.6 dB.
- **An EQ, not only a volume.** The spread of a speaker's six bands at its zone's edge falls at the 90th percentile from 19.5 to 16.9 dB. The spread of everything listeners 5 m from the speakers hear rises from 15.1 to 17.2 dB (median), as far loud speakers that fill in a phone's missing bands come down (20.7 → 20.0 dB while phones beyond 250 m of a listener were left out).
- **A modest DJ set leaves regulation more to do.** With a 112 dB rig (the plain until 2026-10-05) the PA carried within 40 dB out to 1 km and the relay guard muted the mid bands of most far speakers (at 1 kHz 239 of 402 playing speakers silent), so regulation acted on what remained. With the DJ's 100 dB monitors, and the DJ zone playing (PROTOCOL §10.7), 140 of 447 are silent at 1 kHz, and regulation takes 256 playing speakers down 1 dB or more in some band (195 with the rig).
- **Echoes barely fall.** Strong echoes go from 46 to 40 % of the listeners 5 m from a speaker and from 79 to 78 % at 30 m, and stay at 85 % of the party ground, with strong pre-echoes on 43–46 % of it (§59). Until 2026-10-06, with phones beyond 250 m of a listener left out, they read 37 → 36 %, 70 → 72 % and 76 → 81 % (47–49 %, 70 % and 74–76 % with the 112 dB rig). Lowering the loud ones evens levels between incoherent neighbours. Only dominance (one speaker 10 dB over the others where they could echo) removes those echoes, which is the echo guard's trade (§58.6) or fewer speakers.
- **Elsewhere.** In the garden every guest is regulated (the boombox with the flow 6–15 dB down per band) and the hill gains a microphone where the PA and a phone are now aligned (0.27 ms). In the countryside the same 313 phones play, 299 of them lowered in some band (263 before); strong echoes stay at 56 % of the party ground and those within 20 dB fall from 69 % to 65 % (measured with the 300 m cutoff of §59.8; 63 % with every loudspeaker heard).

### 58.8 Still open

- **Dominance as a target.** The echoes between zones need one speaker per area 10 dB over the others. The simulator tests a fixed-leader prototype that elects the strongest projected contributor per band where the microphone saw a timing conflict. The PA and the elected leaders keep their gains. The pass limits cuts by a projected near-speaker level floor and keeps previously masked observations masked. Edges where those protections prevent a cut retain their conflicts. The relay plan's delays stay fixed. The experiment compares the prototype against level regulation and the existing echo guard on the same listening points. §59.4 shows why timing alone cannot remove those echoes. [Simulator trial](../simulator/AGENTS.md#relay-zone-dominance-trial)
- **Levels above the noise** in reports (a far listener's party level is bounded by the ambient), and tone targets other than the program's own balance (a dance floor wants more bass).
- **Measured zones.** The zone radius comes from the nearest speaker; where people stand is not known. Listening microphones between zones (§57.6) would replace the model's spreading with measurements.

<a id="causal-field"></a>

## 59. The causal field: sound cones, echo conservation, and one-way audibility

**Status: proposal.** Nothing here changes PROTOCOL §9–§10 yet. §56 and §57 borrow the cones of relativity: every emission spreads on its own sound cone, and every listener has its own "now". This section takes the rest of that picture seriously, the causal order between emissions, and adds what relativity has no counterpart for: relations that run one way only (power, aim, height, band, wind, and the ear's own arrow of time). It records a flaw of the relay field that the simulator now measures (§59.1), proves why some echoes cannot be timed away by any plan (§59.4), and proposes a planner that is computable from today's reports (§59.7).

### 59.1 What the relay field does far from the DJ

The relay field (§57) has two constants: the **ceiling** (1.5 s), where the host still carries, and the **plateau** (0.6 s), where it is faint. Each relay zone is anchored to one of them on its own, and most zones are one to three friends. So a large share of the far speakers sits at exactly one of two instants, whatever their place, power or aim, and the sound-front animations show the far party starting at once ([`docs/graph`](graph/README.md)):

| Playing phones, countryside ([`RESULTS.md`](../simulator/RESULTS.md#countryside)) | 300–600 m | 600–900 m | 900–1 200 m | over 1 200 m |
| --- | --- | --- | --- | --- |
| At the 1.5 s ceiling | 17 | 55 | 38 | 18 |
| At the 0.6 s plateau | 1 | 6 | 16 | 13 |
| Median planned delay | 1.44 s | 1.50 s | 1.08 s | 1.00 s |

That is 128 of the 355 playing phones at one instant and 36 at another; on the plain 62 of 447 sit at the ceiling.

Two consequences follow:

- **The delay surface is not monotone.** It rises on the host's cone to the ceiling around 500 m, stays there where the host still carries, and drops to the plateau where the host turns faint: 0.9 s within a few hundred metres, faster than sound crosses that distance. Beyond about 600 m a farther speaker often plays earlier.
- **Pre-echoes.** A copy of the program that arrives more than 20 ms before the loudest sound at a listener is heard on its own. Backward masking covers only a few to about twenty milliseconds, and the louder sound comes second. With every loudspeaker heard ([`RESULTS.md`](../simulator/RESULTS.md)), strong pre-echoes (a copy within 10 dB of the loudest) cover 9 % of the festival's field (2 % with the PA alone), 28 % of the countryside's party ground with the relay field (21 % following the PA's wavefront), and 43 % of the plain's, with level regulation. Their causes sit on the two sides of §59.4's conserved lateness ([`docs/graph`](graph/README.md), "Countryside: pre-echoes"). Following the host's wavefront, most are the host heard first and a louder speaker's late copy second: a loud speaker heard upstream of itself (§59.3's upstream branch). With the relay field, most are a speaker heard first and the host, still the louder sound, second (speakers stopped at the ceiling or the plateau, ahead of its front), and the rest one speaker before a louder one (neighbouring relay zones shifted by different amounts). The relay guard (§57.3) cuts such a speaker to 13 dB under the host at the microphone. That threshold is the comb-filter rule for copies that arrive together (§51.2), not one for copies a second apart.

The scenes' randomness is not the cause. Aims, powers and volumes are drawn per speaker and reach the planner through the measured relevances. The clamps are what ignore them.

### 59.2 The causal order of two emissions

Let speaker $i$ emit an event at $E_i$ and speaker $j$ at $E_j$, and let $\tau_{ij}$ be the travel time of $i$'s sound to $j$'s listeners (measured at $j$'s microphone). In the language of light cones the pair is one of three kinds:

| Class | Condition | What listeners hear |
| --- | --- | --- |
| Timelike | $E_j-E_i>\tau_{ij}$ | $i$'s copy reaches $j$'s listeners before $j$ plays: a **pre-echo** there, if $i$ is audible there. |
| Null | $E_j-E_i=\tau_{ij}$ | In step at $j$ (the follower of §51.3, the wavefront of §56.3); $j$'s copy arrives $\tau_{ij}+\tau_{ji}$ late at $i$. |
| Spacelike | $\lvert E_j-E_i\rvert<\tau_{ij}$ | Each copy arrives late at the other's listeners, by $\tau_{ij}-(E_j-E_i)$ at $j$ and $\tau_{ji}+(E_j-E_i)$ at $i$. |

The host's cone is null along every ray. A flat plateau is spacelike between any two speakers. The relay field's step from the ceiling to the plateau is timelike across it. Physics forbids none of these. The ear forbids one of them: a timelike pair in an audible direction is a pre-echo.

### 59.3 The "hole" a speaker makes is a quadric

Put the host at the origin and a speaker at distance $D$, playing on the host's front with a lead $\lambda\ge0$ (§56.3: $E_i=D/c-\lambda$). At a listener $\mathbf{x}$, its arrival minus the host's is

$$
z(\mathbf{x})=-\lambda+\frac{D+\|\mathbf{x}-\mathbf{s}_i\|-\|\mathbf{x}\|}{c}=-\lambda+\frac{D}{c}\,(1-\cos\nu),
$$

where $\nu$ is the hyperbolic coordinate of the prolate spheroidal coordinates whose foci are the host and the speaker ($\|\mathbf{x}\|-\|\mathbf{x}-\mathbf{s}_i\|=D\cos\nu$). The deformation is constant on confocal hyperboloids (§6), and it has two branches:

- **Downstream** (distance $u>0$ past the speaker along the ray, offset $v$ across it):
  $$z\simeq-\lambda+\frac{v^2D}{2c\,u\,(u+D)}.$$
  This is a parabolic channel: quadratic in $v$, in step (or $\lambda$ ahead) along the ray, late beside it. The channel where $z\le\varepsilon$ is $\lvert v\rvert\le\sqrt{2c(\varepsilon+\lambda)\,u(u+D)/D}$ wide: 3.8 m on each side 20 m past a speaker 500 m out at $\varepsilon=1$ ms, and 21 m at the 30 ms of fusion.
- **Upstream** ($u<0$): $z\simeq-\lambda+2\lvert u\rvert/c$. This is a straight ramp, the late copy of §51.3 and §55.

So the "hole" is neither a dip nor symmetric. It is a channel down the ray and a cone rising behind the speaker. It carries the speaker's energy share (§51.1), which falls off on other surfaces (§59.5). The waves of the appointment field (§56.2, §57.1) are energy-weighted sums of these quadrics.

### 59.4 Echo conservation

Write the **lateness** of $i$ at $j$'s listeners as $\ell_{i\to j}=E_i+\tau_{ij}-E_j$: positive for a late copy, negative for an early one. Around any closed walk of audible arrivals $i_1\to i_2\to\cdots\to i_m\to i_1$, the emissions cancel:

$$
\boxed{\sum_{k=1}^{m}\ell_{i_k\to i_{k+1}}=\sum_{k=1}^{m}\tau_{i_ki_{k+1}}},
$$

whatever the plan. In particular, for two speakers that hear each other:

$$
\boxed{\ell_{i\to j}+\ell_{j\to i}=\tau_{ij}+\tau_{ji}}\qquad(=2d_{ij}/c\ \text{in still air}).
$$

The emissions are a potential, the latenesses are its differences plus a fixed term, and loop sums do not depend on the potential. This is the flux of a gauge field through a loop: a plan chooses where the lateness goes, never how much there is. The "hole" goes up and down: what a speaker gains in step downstream it pays upstream. Three consequences:

1. **Speakers that hear each other both ways, more than about 17 m apart, echo on one side.** With an echo threshold of 50 ms on both sides, $2d/c\le0.1$ s, so $d\le17$ m; for 1 ms alignment, 34 cm. Beyond that, one direction must be made inaudible there (masked by level, per band), or one of them must be silent. No timing does it. This is why the echoes between relay zones and on the plain do not fall (§57.6, §58.7). Dominance is not one option among several: it is the only control that acts on the invariant.
2. **Causality is free; alignment is not.** Forbidding pre-echoes means $\ell_{i\to j}\ge-\lambda$ for every audible arrival, that is $E_j-E_i\le\tau_{ij}+\lambda$. This is a system of difference constraints whose loops all have non-negative sums ($\sum\tau+m\lambda\ge0$), so it is always feasible: equal emissions satisfy it. With the host's emission fixed and delivery windows, it fails only for speakers whose program cannot arrive before the host's sound (`late`, as today). Forbidding late echoes ($\ell\le\varepsilon$) is infeasible on any loop longer than $m\,c\,\varepsilon$.
3. **The latest causal schedule is the host's cone through the audible graph:** $E_j\le\min_{\text{paths }h\to j}\sum(\tau+\lambda)$. Following the wavefront is the null limit. Anything earlier is allowed, as long as no audible arrival becomes timelike.

### 59.5 Two geometries on one pair

For speakers $i$ and $j$ and a listener at distances $r_i$ and $r_j$:

$$
\Delta t_{ij}=E_i-E_j+\frac{r_i-r_j}{c},\qquad
\Delta L_{ij,b}=P_{ib}-P_{jb}+D_{ib}-D_{jb}-20\log_{10}\frac{r_i}{r_j}-\alpha_b\,(r_i-r_j),
$$

with $P$ the levels at 1 m, $D$ the patterns towards the listener and $\alpha_b$ the air's absorption in band $b$.

- **Timing** is constant on hyperboloids: a difference of distances, the prolate spheroidal $\nu$.
- **Level**, in free field, is constant on **Apollonius spheres**: a ratio of distances, the bipolar coordinate $\ln(r_i/r_j)$.
- **A delay slides the first family and a gain the second.** The two families cross everywhere except on the line through the two speakers.

So a pair's coherent region (a slab between two hyperboloids, §46.6) and its masked region (outside an Apollonius sphere around the quieter speaker) can each be moved, but not made to coincide. The region where the two are comparable and out of step is an Apollonius shell minus a hyperbolic slab.

**Air absorption** adds a term of the timing family, $\alpha_b(r_i-r_j)$. At the countryside's 16 °C and 65 % humidity (ISO 9613-1, as the simulator computes it), $\alpha$ is 0.4 dB/km at 125 Hz, 4.2 dB/km at 1 kHz and 97 dB/km at 8 kHz. A copy with 300 m more path therefore loses 0.1, 1.3 and 29 dB.

- **In the treble** the air itself masks long echoes, and dominance lines up with timing.
- **In the bass and the low mids** dominance stays Apollonian and crosses timing.
- **Each band has its own audibility graph:** dense and long-range in bands 0–2, sparse in band 5.
- **Patterns and height make the graph directed.** $D_{ib}$ towards $j$ differs from $D_{jb}$ towards $i$, which bends each speaker's spheres differently, so "audible at" is a directed relation.

### 59.6 What runs one way

- **Level, always.** Power, aim, height and band make $i\to j$ audible while $j\to i$ is not. The planner's input is a directed graph per band; §56.4's intruder rule already looks at one direction at a time.
- **Time, with wind.** In still air, travel times are reciprocal ($\tau_{ij}=\tau_{ji}$, the acoustic reciprocity theorem), temperature gradients included. Wind breaks this.
  - Travel time becomes a Randers (Finsler) metric, as in Zermelo's navigation problem: $dt\simeq ds/c-\mathbf{w}\cdot d\mathbf{s}/c^2$, so $\tau_{ij}-\tau_{ji}\simeq-2\int\mathbf{w}\cdot d\mathbf{s}/c^2$. In a 5 m/s wind that is 86 ms over 1 km.
  - Two-way ranging (§50) assumes reciprocity, and the clock offset it derives absorbs half the difference: $d\,w_\parallel/c^2$, 4.3 ms between phones 100 m apart in that wind, four times the 1 ms tolerance.
  - One-way times measured against a synchronized clock carry no such bias, and the planner's rows are already one-way.
  - Wind also refracts sound (louder downwind, a shadow upwind), which measured relevances include.
  - The simulator now applies the first-order timing term for optional uniform horizontal wind to every acoustic path. In a 5 m/s wind at 20 °C, a direct 100 m path differs by 8.49 ms between directions, with 4.24 ms of one-way error from the reciprocal average. On a rendered 38 m phone pair, the report measured 38.206 m and its reciprocal time was 1.61 ms late downwind. The oracle applies the directed correction to one-way observations and cancels it for reciprocal phone pairs. The model uses fixed path geometry and the still-air level model. [Simulator validation](../simulator/AGENTS.md#what-it-has-shown-so-far)
  - An optional linear wind profile adds a constant horizontal velocity gradient per metre of elevation. Each straight leg integrates the wind at its mean height. A direct ray bends in its vertical plane in the weak-shear limit. For chord length $L$, along-path distance $s$, and projected shear $g$, its normal displacement is $g\,s(L-s)/(2c)$ and its travel-time advance relative to the straight path in the same wind is $g^2 L^3/(24c^3)$. The bent ray changes departure and arrival angles, terrain clearance, and spreading and absorption along the path. Terrain and walls can shadow the ray. Reflections, transmission and diffraction still use straight legs. [Sound rays in moving air](https://arxiv.org/abs/1102.2409)
  - In a flat-field test with a 5 m/s base wind and 0.2 (m/s)/m shear, the existing planner reported both phones aligned. At six downwind listeners where both phones and the PA were within 10 dB, worst spread was 1.908 ms with reciprocal observations and 0.050 ms with directed observations and ideal clocks. The rendered 38 m probe pair still estimates the reciprocal average within 0.01 ms and is 1.70 ms late when used as a downwind time. [Validation and reproduction](../simulator/AGENTS.md#what-it-has-shown-so-far)
  - The same test now varies each phone's residual independently within its seeded uncertainty and applies the residual again during playback. A simulator policy uses directed phone-to-phone times when their clock and detection uncertainty fit within half the squared verification margin for a comparable pair. Otherwise it uses the reciprocal range if the return path exists. At 0.1 ms uncertainty all 96 listener trials had three comparable arrivals within 1 ms using directed times. At 0.25 ms the gate preserved three comparable arrivals in 84 trials by taking the reciprocal range, while none of those 84 reached 1 ms. The gate preserves coverage in this case at the cost of the reciprocal wind bias. [Validation and reproduction](../simulator/AGENTS.md#what-it-has-shown-so-far)
- **Perception: the precedence effect is an arrow of time.** Within about 30 ms a lead and a lag fuse into one sound, whichever is louder (while the lag is not more than about 10 dB louder). Beyond that window they separate, and an early copy is heard at levels where a late one would still be masked: forward masking lasts much longer than backward masking.
  - The planner's single symmetric tolerance $\varepsilon_t$ and fixed 12 dB masking threshold (§56.4) describe copies that arrive together.
  - Copies further apart need a **masking kernel** $K(\Delta t)$: how loud a copy may be, against the loudest arrival, at lateness $\Delta t$ and still go unheard. It is asymmetric in sign.
  - Starting values, to be set by ear (the prototype of §59.9 uses them): 0 dB within ±30 ms (fusion; within ±1 ms the comb ripple of §51.2 remains §9's concern); falling to −10 dB at 100 ms late and −20 dB at 300 ms late and beyond; −20 dB for any copy more than 30 ms early. A first draft of this section put the early side at 5 ms; the prototype showed why not: a speaker compressed 25 ms ahead of a louder host (§59.7 step 5) fuses with it, and treating it as a pre-echo muted most of the festival's DJ zone.
- **Echoes off structures.** An image source leaves at its speaker's emission, so it is a parallel edge $i\to j$ with a longer $\tau$ and a level of its own. It can be aimed away from or attenuated, never retimed, and it enters echo conservation like any other edge.

### 59.7 A planner on the causal field (proposal)

Everything below uses only what reports carry today (one-way times, uncertainties, relevances, `bandLevelDb`). It costs about one shortest-path search per band: $O(E\log V)$, with $E\approx NK$ (§17).

1. **A directed graph per band.** Add an edge $i\to j$ in band $b$ when $i$'s arrival at $j$'s microphone is within 20 dB of the loudest arrival there (the widest that $K$ lets matter).
2. **The flow order.** Run a shortest-path search (Dijkstra) from the host over these edges with lengths $\tau_{ij}$. It gives each speaker its acoustic distance $T_j$ from the host: upstream and downstream without coordinates.
3. **Cut against the flow, by level.**
   - An edge $i\to j$ with $T_i>T_j$ runs upstream and carries the large lateness of §59.4's pair. It must be masked under $K$ at that lateness: $i$'s band $b$ is cut until masked at $j$ (§56.4's cut, judged with $K$ instead of 12 dB). If cutting $j$'s edge the other way costs less, that one is cut instead and the order is swapped locally.
   - The cost is the decibels a speaker loses at its own listeners, weighted by its share there (§51.1).
   - Longer loops are broken the same way: every backward edge relative to the flow order is cut. This is the usual heuristic for a minimum feedback arc set, with local swaps of the order to lower its cost.
4. **Time what remains.** Use today's energy-weighted least squares (§56.2), plus a hard row $E_j\le E_i+\tau_{ij}+\lambda$ for every audible edge, so nothing plays timelike after something it can hear.
   - On the directed acyclic graph left after step 3, one sweep in flow order suffices: $E_j=\operatorname{clamp}\big(\text{energy-weighted mean of }E_i+\tau_{ij}\text{ over its parents};\ m_j,\ \min_i(E_i+\tau_{ij}+\lambda)\big)$. This is the follower of §51.3 with many leaders.
5. **Keep the budget without flat clamps.**
   - **Precedence compression.** Let each downstream edge carry up to $W$ of lateness ($0\le\ell_{i\to j}\le W$, $W\approx20$–$30$ ms, where $K$ is 0 dB): $E_j=E_i+\tau_{ij}-W$ along the flow, never below $E_i-\tau_{ji}-\lambda$. The program's front then moves faster than sound, at $c/(1-cW/d)$ for hops $d$ apart: about twice $c$ for speakers 20 m apart, a quarter faster for 50 m. The field stays monotone outwards and never becomes timelike. By §59.4 the upstream edge's lateness grows by the same $W$, so the upstream copies must still be masked. Compression moves lateness into the window the ear forgives; it creates none.
   - **Horizons**, where compression cannot meet the budget (speakers too sparse). A horizon is a closed band where the emission field steps down by $\Delta$: a double layer in the emission potential, allowed only where both of its sides are masked. Inner arrivals at outer listeners must be under $K(+\Delta)$ (late copies), and outer arrivals at inner listeners under $K(-\Delta)$ (early copies). Place it where the host and the inner speakers are faint in every band they would carry across. In the bass, where they rarely are, cut the outer speakers' bass and let the host's carry (the relay guard's rule, judged with $K$).
   - **The relay field is the degenerate case:** infinite compression inside each zone, and a horizon wherever the host turns faint, with only the host's side of the step checked, at 13 dB.
6. **Level regulation** (§58) runs afterwards, unchanged. Its "never unmask" check is then judged with $K$.

### 59.8 What the simulator measures now

Since 2026-10-06 the simulator measures what this section is about ([`simulator/AGENTS.md`](../simulator/AGENTS.md)):

- **Pre-echoes.** At every listener, the loudest copy more than 20 ms before the loudest arrival, against it (`preEchoDb`). These appear in [`RESULTS.md`](../simulator/RESULTS.md) (the festival's field, the countryside's party ground and its groups, the plain's rings and ground) and in the maps (the festival, the countryside and the plain; the hill's and the garden's captions count them).
- **No distance cutoff.** A phone's loudspeaker is left out of a listening point only when even its loudest possible copy there stays under the ambient noise in a critical band. Before, every phone beyond 150–300 m was left out of the maps and figures, guests' PA tops and subwoofers included, and with them most of their echoes. With every loudspeaker heard, strong echoes in the countryside following the PA's wavefront cover 58 % of the party ground instead of 25 %, and on the plain 85 % instead of 76–81 %.
- **Fronts with their aim.** The sound-front animations draw each speaker's front fading out at its reach in each direction, through its pattern and the air. Speakers playing only their mids and treble (phones, and every speaker the relay guard cut in the bass) show their aim; a PA top's bass carries all around.
- **The clamps.** `RESULTS.md` counts, per distance band, the speakers held at the ceiling and at the plateau.

### 59.9 What the prototype shows

§59.7 is prototyped in the simulator ([`simulator/src/party/causal.ts`](../simulator/src/party/causal.ts)), on top of the relay field's plan: its players, the DJ set's delay and its band gains (level regulation included), with new timing and new cuts. Measured in [`RESULTS.md`](../simulator/RESULTS.md#the-causal-field-prototype), with every loudspeaker heard:

| Scene | Phones playing | Party ground: strong echoes | strong pre-echoes | 3 m from a phone: strong echoes | strong pre-echoes | at 60 dB | At 1.5 s / 0.6 s |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Festival, relay field → causal | 121 → 113 | 27 → 8 % | 9 → 2 % | 14 → 7 % | 4 → 5 % | 92 → 90 % | 24 / 2 → 0 / 3 |
| Countryside | 355 → 309 | 63 → 33 % | 28 → 13 % | 35 → 37 % | 8 → 14 % | 81 → 59 % | 128 / 36 → 1 / 0 |
| Plain | 447 → 334 | 85 → 85 % | 43 → 42 % | 33 → 57 % | 14 → 31 % | 70 → 39 % | 62 / 3 → 2 / 7 |

- **Where speakers stand in groups along the host's flow (the festival), it does what §59 predicts.** Echoes and pre-echoes fall by two thirds to three quarters over the field and halve next to the phones, for 8 phones muted. Nobody sits at the clamps any more.
- **Over the countryside it halves the party ground's echoes and pre-echoes, at a price.** 46 speakers are muted, and listeners 3 m from a phone hear the music at 60 dB less often (59 % against 81 %), with more pre-echoes there (14 % against 8 %). Most far speakers sit past a horizon, where the 124 dB PA still carries in some band, and the kernel mutes those bands.
- **On the plain it gains nothing.** Hundreds of comparable speakers scattered at random leave no flow to follow and no band to keep: 108 muted, the ground unchanged, and near listeners worse off. §59.4's loops are everywhere there, and only dominance (one speaker per area, §58.8) can break them.

Five rules came out of building it, and are now part of §59.7 as prototyped:

1. **Compress against the last audible copy, not the first,** and never run more than the compression ahead of the host's front where the host is heard at all (§56.3's lead cap). Compressing against the first copy let chains of speakers run ahead of the host by a hop's compression each, and the host then landed late wherever it still carried.
2. **Judge audibility at the zone edge, timing at the microphone.** Timed at the edge, a speaker plays up to $r/c$ early for its nearest listeners (up to 117 ms at 40 m). A speaker can be in step on one ring around it only, and the nearest listeners are the ones it serves.
3. **A horizon steps the clock down by whole steps** of the budget minus the reset, keeping the flow's shape past it. Stepped down to one value, the far party sat at one instant again (200 countryside speakers at 0.6 s).
4. **A speaker cannot play ahead of an audible host in a band.** Cutting it until the host masks it at its zone edge leaves it loud and early near itself, with a ring between where the two are comparable. It is muted in that band, judged at its own microphone too.
5. **The kernel fuses within ±30 ms either way.** With the early side at 5 ms, a phone compressed 25 ms ahead of a louder host counted as a pre-echo, and most of the festival's DJ zone was muted.

### 59.10 Still open

- **$K$'s values,** set by ear with music. Dance music fuses differently from a classical excerpt, and a beat repeats.
- **Atmospheric propagation:** test the linear-shear prototype with real paths and clock residuals. Model focusing, lateral bending, refracted reflections and different vertical profiles.
- **The planner itself:** prototyped in the simulator (§59.9); not a contract. Before the helper: keep more speakers where the host still carries (band-limited horizons instead of muting whole bands, or a longer budget there), test listeners between the microphones rather than only at them, and combine it with dominance for scenes like the plain.
- **Where a horizon may run** when the host's bass carries everywhere (the countryside's 124 dB PA): cut far speakers' bass, or accept a longer budget there.
- **What the planner knows.** It cannot mask what no microphone hears. Calibration ranges guests' loudspeakers to about 150 m (the simulator's oracle), while a PA top carries a kilometre. Timing them from the program, as the PA is timed (§57.5), would extend the graph.
- **Groups of friends** (§51.5) are loops shorter than the fusion window. Under $K$ they do not echo; they comb, so the group decision stays a matter of level.

## 60. Stereo and surround over a crowd of single loudspeakers

Adopted normatively in [`PROTOCOL.md` §11](PROTOCOL.md#11-stereo-and-surround--implemented-planner-wire-cores-live-playback-planned). This section says why it is built that way, and what it cannot do.

### 60.1 What a listener needs

A stereo system places a sound between two loudspeakers for one listener in the middle. A party has no middle. What can hold for everyone is weaker, and it is what matters most:

1. every channel is audible (nobody loses the guitar that is panned right);
2. the channels come from different directions, in the layout's order (left from the left);
3. each channel still arrives once, on its appointment (§56).

Localization in a dense field of many loudspeakers follows the energy vector of each channel (Gerzon): $\mathbf e_c=\sum_i E_{ci}\,\mathbf u_i/\sum_i E_{ci}$, with $E_{ci}=m_{ci}^2P_i/d_i^2$ and $\mathbf u_i$ the direction towards speaker $i$. For stereo the image is $\tfrac12(\mathbf e_R-\mathbf e_L)\cdot\hat{\mathbf r}$, with $\hat{\mathbf r}$ the listener's right.

### 60.2 Why it is bounded

Put speakers on a line across the audience, each leaning by $s_i\in[-1,1]$ (−1 all left, +1 all right). Midway between neighbours $i$ and $i+1$ the image is proportional to $s_{i+1}-s_i$. Summed along the line it telescopes to $s_n-s_1\le2$: the image is a budget shared by the whole row, however many speakers stand in it. A row of $n$ speakers can give each gap at most $2/(n-1)$.

This is §59.4's echo conservation again, in space instead of time. A strong image somewhere (L beside R) must be paid back by a mirrored gap next to it (R beside L). Alternating speakers does exactly that, and mirrors about as many listeners as it serves. A side split spends the whole budget on one gap, in the middle, and leaves everyone else with a single channel.

Depth is what saves it. Speakers in different rows, and of different power, are not on one line, and the stage itself plays true stereo wherever it is heard. The planner looks for those arrangements by descent on the cost, instead of a rule for the whole field. The image it finds is modest. In the simulator's festival, countryside and plain, 5–23 % of the listeners in front of the stage hear stereo in place, 1–15 % hear it mirrored, and at most 2 % miss a channel ([`CHANNEL_EXPERIMENTS.md`](../simulator/CHANNEL_EXPERIMENTS.md)). The rest hear every channel without a clear direction. Splitting the plain by side puts 59 % in place, mirrors 29 % and takes a channel from 83 %.

### 60.3 Two fronts

A stage $B$ wide has two fronts. At bearing $\theta$ off its axis they pass $B\sin\theta/c$ apart: 23 ms at the side of an 8 m stage. A phone on the midpoint is up to half of that off each front, far beyond $\varepsilon_t=1$ ms, and off by a different amount than its neighbours. Offsetting L by $-\delta$ and R by $+\delta$ puts each channel on its own front, and neighbours stay coherent channel by channel. The offset never changes the common delay, so §9's solve is untouched.

### 60.4 Sides without coordinates

Distances between phones fix their arrangement only up to a rotation and a mirror image, and a mirrored party would swap left and right everywhere. The host's two loudspeakers break the symmetry: they are told apart by what they play. Two ranges give each phone's place in the stage's frame, except whether it stands in front of the stage or behind it. A listener behind it faces the other way, so a phone placed on the wrong side leans the wrong way. The distances between phones settle this wherever they link a group to the rest of the party. An isolated group stays ambiguous.

The place across the stage has error $\sigma_x\approx(d/B)\,c\,\sigma_\Delta$: with $B=8$ m and $\sigma_\Delta=50$ µs, 0.2 m at 100 m and 2 m at 1 km. Only the difference of the two times matters, so the clock error between phone and DJ set, the limit of §9, drops out.

### 60.5 Still open

- Whether the modest image is worth its bitrate by ear, against mono with a stereo stage.
- Precedence. The energy vector ignores that the first copy of a channel draws the image to itself.
- Phones with two loudspeakers, and guests' stereo loudspeakers, can play an image of their own at close range.
- Telling the front of the stage from the back for a group that hears nobody else. In the countryside most groups behind the stage are like that.
