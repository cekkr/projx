# Mathematical and algorithmic model for a distributed P2P sound system

For a guided reading, start with the final sections: they develop the reasoning step by step and refer back to the detailed formulas.

| Reading path | Contents |
| --- | --- |
| [§46 — From space to equations](#guida-spazio-temporale) | Elevation, microphones, compensation, equations between neighbors, and zone adaptation. |
| [§47 — Realignment without jumps](#raccordo-senza-salti) | Acceleration/deceleration, drift, trajectories, and buffers. |
| [§48 — Devices and server](#calcolo-distribuito) | Computational budgets, versioned plans, and handling network delays. |
| [§49 — Examples and checks](#esempi-e-verifiche) | Numerical calculations and cases to validate in the simulator. |

## 1. Objective

**Status: proposed model; a first slice is adopted.** This document explores a spatial and multiband extension. The contract remains [PROTOCOL.md](PROTOCOL.md): its §9 adopts the six bands and bounded band controls (§13–§14, §19), measurement weights and the delay graph with its checks (§46.2–§46.7), quintic realignment (§47), and verify-then-execute plans (§48.2), with the helper as the default planner. Everything else here, including the formulas, structures, and pseudocode, introduces no wire messages or capabilities.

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

Positions and detailed maps remain local; calibration is automatic and does not require users to enter distances, orientations, or delays. Microphone audio and precise coordinates are neither persisted nor transmitted. Any future exchange of derived estimates will require a contract compatible with AppX's privacy principles.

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

The nonnegative weights reflect acoustic relevance, confidence, and listening priority. Muted bands, unreliable measurements, and uncovered zones have zero weight. With zones, weights, and $\epsilon$ corrections fixed, the optimal unconstrained **common** delay is:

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

This discipline prevents two DACs, both nominally running at 48 kHz, from progressively drifting apart. The formula concerns drift; changing the acoustic delay requires the trajectory in §47, which combines the two factors without cursor jumps.

---

## 29. Local speaker state

```pseudo
struct SpeakerState {

    id

    position[3]
    orientationQuaternion[4]
    directivityModel                 // D_i(direction, frequency)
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

    discoverAcousticNeighbours()

    assignPilotResources()

    buildInitialAcousticGraph()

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

This table is a future verification plan. The arithmetic examples can be checked separately; they do not demonstrate perceptual stability, distributed convergence, or operation on real hardware.
