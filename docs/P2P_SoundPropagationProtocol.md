# Modello matematico e algoritmico per un Sound System P2P distribuito

## 1. Obiettivo

Si considera un insieme distribuito di $N$ speaker:

$$
S=\{S_1,S_2,\ldots,S_N\}
$$

connessi attraverso una rete P2P.

Ogni speaker può avere:

$$
S_i=
\left(
\mathbf{s}_i,
\mathbf{o}_i,
V_i,
\mathbf{EQ}_i,
\delta_i,
C_i
\right)
$$

dove:

$$
\mathbf{s}_i=(x_i,y_i,z_i)
$$

è la posizione tridimensionale;

$$
\mathbf{o}_i
$$

è l'orientamento dello speaker; !! Da correggere: uno speaker sì può avere un orientamento, ma può anche puntare verso l'alto o puntare in tutte le direzioni: quindi uno speaker ha bisogno di una mappatura del suono che può cambiare per ogni frequenza in conformità col terreno, edifici etc. Queste funzioni degli speaker, possono essere separate per canale di frequenza per il volume ma non oltre un limite di pochi ms per il delay, di fatto rendendo il volume V_c_i (il volume per canale di equalizzazione) indipendenti per lo stesso speaker, ma il V_d_i (il delay di produzione del suono) piuttosto legato.

$$
V_i
$$

è il volume complessivo;

$$
\mathbf{EQ}_i=
[\mathrm{EQ}_{i,0},\ldots,\mathrm{EQ}_{i,5}]
$$

rappresenta i sei canali di equalizzazione;

$$
\delta_i
$$

è il ritardo programmato di emissione;

$$
C_i
$$

descrive clock locale, offset e drift temporale.

L'obiettivo non è soltanto sincronizzare la riproduzione digitale dello stesso file audio.

Si vuole produrre nello spazio un campo acustico coerente:

$$
\boxed{
\text{audio digitale}
\rightarrow
\text{emissione locale}
\rightarrow
\text{propagazione fisica}
\rightarrow
\text{percezione spaziale coerente}
}
$$

Il sistema deve quindi considerare contemporaneamente rete, geometria, propagazione, fase, intensità, risposta in frequenza, riflessioni e posizione relativa degli speaker.

---

## 2. Tre tempi differenti

È fondamentale distinguere tre domini temporali.

### 2.1 Tempo di rete

Il pacchetto contenente l'audio raggiunge lo speaker al tempo:

$$
T_i^{\mathrm{net}}
$$

Questo tempo è affetto da:

$$
L_i=\text{latenza}
$$

e:

$$
J_i=\text{jitter}.
$$

Non deve determinare direttamente quando lo speaker suonerà.

---

### 2.2 Tempo di emissione

Lo speaker viene programmato per iniziare un dato campione audio al tempo globale:

$$
T_i^{\mathrm{emit}}.
$$

---

### 2.3 Tempo di arrivo acustico

Il suono arriva in un punto dello spazio $\mathbf{x}$ al tempo:

$$
\boxed{
T_i^{\mathrm{arrival}}(\mathbf{x})
=
T_i^{\mathrm{emit}}
+
\frac{d_i(\mathbf{x})}{c}
}
$$

dove:

$$
d_i(\mathbf{x})
=
\|\mathbf{x}-\mathbf{s}_i\|
$$

e $c$ è la velocità del suono.

A circa $20\,{}^\circ\mathrm{C}$:

$$
c\simeq343\,\mathrm{m/s}.
$$

Una correzione semplice rispetto alla temperatura è:

$$
c(T)\simeq331.3+0.606T
$$

con $T$ espresso in °C.

---

## 3. Il look-ahead del DJ

Supponiamo che il sistema riceva il contenuto musicale:

$$
L_{\mathrm{pre}}=10\,\mathrm{s}
$$

prima della sua effettiva esecuzione.

Questi 10 secondi non sono un delay acustico.

Sono una **finestra temporale di pianificazione**.

Se un campione appartiene all'evento musicale:

$$
T_0
$$

ogni peer deve riceverlo prima di:

$$
T_i^{\mathrm{emit}}-T_{\mathrm{decode}}.
$$

Quindi la condizione minima è:

$$
T_i^{\mathrm{net}}
<
T_i^{\mathrm{emit}}-T_{\mathrm{decode}}.
$$

La rete può quindi avere latenze diverse purché:

$$
\boxed{
T_i^{\mathrm{net}}\ll T_i^{\mathrm{emit}}
}
$$

e il buffer assorba jitter e ritrasmissioni.

Il network distribuisce quindi il **futuro**, mentre l'acustica decide esattamente quando quel futuro deve essere trasformato in suono.

---

## 4. Campo temporale desiderato

La parte più importante consiste nel non imporre necessariamente:

$$
T_i^{\mathrm{emit}}=T_j^{\mathrm{emit}}.
$$

Questo produrrebbe riproduzione digitale simultanea, ma non necessariamente propagazione acustica corretta.

Introduciamo invece un **campo temporale desiderato**:

$$
\Psi(\mathbf{x})
$$

che indica quando il fronte acustico dovrebbe raggiungere ogni punto dello spazio.

Un'onda proveniente da una sorgente virtuale $\mathbf{o}$ può essere descritta da:

$$
\boxed{
\Psi(\mathbf{x})
=
\frac{\|\mathbf{x}-\mathbf{o}\|}{c}
}
$$

e quindi:

$$
T^{\mathrm{desired}}(\mathbf{x})
=
T_0+\Psi(\mathbf{x}).
$$

Il sound system distribuito cerca di approssimare questo campo.

Per lo speaker $i$:

$$
T_i^{\mathrm{arrival}}(\mathbf{x})
=
T_0+\delta_i+
\frac{\|\mathbf{x}-\mathbf{s}_i\|}{c}.
$$

Definiamo quindi l'errore temporale:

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

Idealmente:

$$
r_i(\mathbf{x})=0.
$$

---

## 5. Geometria e trigonometria

Per ogni punto:

$$
\mathbf{x}=(x,y,z)
$$

e speaker:

$$
\mathbf{s}_i=(x_i,y_i,z_i)
$$

la distanza è:

$$
d_i=
\sqrt{
(x-x_i)^2+
(y-y_i)^2+
(z-z_i)^2
}.
$$

L'azimut rispetto allo speaker può essere espresso da:

$$
\theta_i=
\operatorname{atan2}(y-y_i,x-x_i)
$$

e l'elevazione:

$$
\phi_i=
\operatorname{atan2}
\left(
z-z_i,
\sqrt{(x-x_i)^2+(y-y_i)^2}
\right).
$$

Questi angoli permettono di introdurre la direttività dello speaker:

$$
D_i(\theta,\phi,f).
$$

Uno speaker infatti non irradia necessariamente la stessa energia in ogni direzione.

---

## 6. Punti e superfici di reset temporale

Consideriamo due speaker $i$ e $j$.

La differenza dei tempi d'arrivo in $\mathbf{x}$ è:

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

I punti nei quali i due segnali arrivano contemporaneamente soddisfano:

$$
\Delta t_{ij}(\mathbf{x})=0.
$$

Quindi:

$$
\boxed{
d_i(\mathbf{x})-d_j(\mathbf{x})
=
c(\delta_j-\delta_i)
}
$$

In due dimensioni questa relazione genera generalmente una **iperbole**.

In tre dimensioni genera un **iperboloide**.

Questa superficie rappresenta un vero e proprio:

$$
\boxed{\text{reset temporale}}
$$

tra i due speaker.

Se:

$$
\delta_i=\delta_j
$$

si ottiene:

$$
d_i=d_j,
$$

ovvero il piano bisettore tra le due sorgenti.

---

## 7. Caso monodimensionale: posizione esatta del reset

Consideriamo due speaker posti su una stessa linea e separati da:

$$
D.
$$

Poniamo lo speaker $i$ a $x=0$ e lo speaker $j$ a $x=D$.

Nel segmento compreso tra loro:

$$
d_i=x
$$

e:

$$
d_j=D-x.
$$

La condizione di simultaneità è:

$$
\delta_i+\frac{x}{c}
=
\delta_j+\frac{D-x}{c}.
$$

Da cui:

$$
2x=D+c(\delta_j-\delta_i)
$$

e quindi:

$$
\boxed{
x_{\mathrm{reset}}
=
\frac{
D+c(\delta_j-\delta_i)
}{2}
}
$$

Questa formula è estremamente utile.

Modificando semplicemente:

$$
\delta_j-\delta_i
$$

si può **spostare fisicamente nello spazio il punto nel quale il fronte acustico passa da uno speaker all'altro**.

Non è quindi obbligatorio sincronizzare tutto ovunque.

Si può progettare dove la sincronizzazione debba avvenire.

---

## 8. Zone di assestamento

Nel mondo reale non serve imporre:

$$
\Delta t=0
$$

con precisione matematica assoluta.

Definiamo una tolleranza:

$$
\varepsilon_t.
$$

Una zona temporalmente coerente può essere definita come:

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

Possiamo aggiungere un vincolo sull'intensità:

$$
|L_i(\mathbf{x})-L_j(\mathbf{x})|
<
\varepsilon_L
$$

ottenendo una zona di assestamento:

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

Nelle zone $Z_{ij}$ è possibile effettuare un hand-off graduale della responsabilità acustica da uno speaker all'altro.

---

## 9. Fase

Per una frequenza $f$:

$$
\lambda=\frac{c}{f}.
$$

La fase dovuta a un delay $\Delta t$ è:

$$
\Delta\varphi=
2\pi f\Delta t.
$$

Due segnali sono in fase quando:

$$
\Delta\varphi=2\pi m
$$

con:

$$
m\in\mathbb{Z}.
$$

Quindi:

$$
\boxed{
\Delta t=\frac{m}{f}
}
$$

e geometricamente:

$$
d_i-d_j+
c(\delta_i-\delta_j)
=
m\frac{c}{f}.
$$

Esistono quindi molte superfici di allineamento di fase per una singola frequenza.

Tuttavia, per un segnale musicale broadband, la condizione realmente robusta è:

$$
m=0
$$

cioè:

$$
\Delta t\simeq0.
$$

Una compensazione di $2\pi$ valida a 1 kHz non è infatti necessariamente valida a 500 Hz o 8 kHz.

---

## 10. Coerenza broadband

Per valutare più frequenze contemporaneamente si può definire:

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

Con:

$$
-1\le C_{ij}\le1.
$$

Valori vicini a:

$$
C=1
$$

indicano elevata coerenza.

Una versione normalizzata tra 0 e 1 è:

$$
C'=\frac{1+C}{2}.
$$

Questa quantità può essere usata per decidere se due speaker possano collaborare nella stessa zona o debbano invece essere separati temporalmente.

---

## 11. Misurazione della propagazione tramite microfoni

Ogni speaker può utilizzare un microfono per misurare ciò che riceve dagli altri peer.

Il campo registrato dal microfono $j$ è:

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

dove:

$$
p_i(t)
$$

è il segnale di misura emesso dal peer $i$;

$$
h_{ji}(t)
$$

è la risposta impulsiva del percorso $i\rightarrow j$;

$$
m(t)
$$

è il contenuto musicale;

$$
n(t)
$$

è il rumore.

Nel dominio delle frequenze:

$$
Y_j(f)
=
\sum_iH_{ji}(f)P_i(f)+N(f).
$$

---

## 12. Pilot acustici e FFT

Il sistema può associare ai peer segnali pilota noti.

Questi possono essere, a seconda dell'hardware:

segnali near-ultrasonic o ultrasonic, chirp, sequenze pseudo-casuali, codici ortogonali, piccoli gruppi OFDM oppure segnali contenuti nello spettro udibile ma mascherati dal contenuto musicale.

L'obiettivo è conoscere esattamente:

$$
P_i(f).
$$

Il ricevitore può quindi stimare:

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

quando i pilot risultano sufficientemente separabili.

Una stima basata sugli spettri incrociati è:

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

ed è generalmente più robusta in presenza di rumore.

---

## 13. Canali di misura e canali di controllo sono differenti

L'equalizzatore possiede sei soli gradi di libertà:

$$
B=6.
$$

La misura FFT può invece possedere:

$$
M\gg6
$$

bin.

Per esempio:

$$
M=512
$$

o:

$$
M=2048.
$$

Questo permette di misurare dettagliatamente:

$$
H_{ji}(f_0),
H_{ji}(f_1),
\ldots,
H_{ji}(f_M)
$$

e soltanto successivamente comprimere l'informazione nei sei canali di controllo.

Una possibile suddivisione iniziale è:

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

Per ogni banda:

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

In questo modo l'algoritmo può sapere, per esempio, che:

$$
S_i\rightarrow S_j
$$

trasmette molto efficacemente i bassi ma pochissimo gli alti.

---

## 14. Group delay

La risposta in frequenza contiene anche informazione temporale.

Il group delay è:

$$
\boxed{
\tau_g(f)
=
-\frac{1}{2\pi}
\frac{d\arg H(f)}{df}
}
$$

e può essere utilizzato per stimare come diverse componenti spettrali raggiungano il ricevitore.

Nella pratica conviene inoltre calcolare la risposta impulsiva:

$$
h(t)=\operatorname{IFFT}(H(f))
$$

e ricercare il primo percorso significativo.

La distanza acustica stimata può quindi essere:

$$
d_{ji}
\simeq
c
\left(
\tau_{\mathrm{direct}}-\tau_{\mathrm{hardware}}
\right).
$$

Questa misura permette di ottenere una distanza acustica anche senza conoscere esattamente la posizione geometrica dei peer.

---

## 15. Frequenze non udibili

L'utilizzo di frequenze sopra la normale banda musicale può rendere la misura quasi invisibile all'ascoltatore, ma non deve essere assunto automaticamente che ogni frequenza scelta sia realmente impercettibile.

La banda utilizzabile dipende da sample rate, risposta del tweeter, risposta del microfono, filtri ADC/DAC, non linearità e ambiente.

Con:

$$
f_s=48\,\mathrm{kHz}
$$

la frequenza di Nyquist è:

$$
24\,\mathrm{kHz}.
$$

La regione disponibile sopra la normale banda musicale è quindi relativamente piccola.

Inoltre le frequenze elevate vengono assorbite e direzionate molto più fortemente.

Questo, però, non rappresenta soltanto un problema: è esattamente uno dei fenomeni che il sistema vuole misurare.

---

## 16. Assegnazione dei pilot con algebra discreta

Con migliaia di speaker non è possibile assegnare una frequenza unica a ciascuno.

Costruiamo quindi un grafo:

$$
G_P=(V,E_P)
$$

dove:

$$
(i,j)\in E_P
$$

se i pilot di $i$ e $j$ potrebbero interferire nella stessa regione.

Il problema dei pilot diventa quindi un problema di **colorazione del grafo**.

Si cerca:

$$
\operatorname{color}(i)\in\{1,\ldots,C\}
$$

tale che:

$$
(i,j)\in E_P
\Rightarrow
\operatorname{color}(i)\neq \operatorname{color}(j).
$$

Lo stesso pilot può quindi essere riutilizzato da speaker sufficientemente lontani.

Ogni colore può rappresentare una combinazione:

$$
\boxed{
\text{frequency slot}
+
\text{time slot}
+
\text{code}
}
$$

rendendo possibile uno spatial reuse simile a quello delle reti wireless.

Pseudo-codice:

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

## 17. Grafo acustico sparso

Non è necessario mantenere:

$$
N^2
$$

relazioni.

Ogni speaker mantiene soltanto i peer acusticamente significativi:

$$
N_i=
\{j_1,j_2,\ldots,j_K\}.
$$

Con:

$$
K\ll N.
$$

Ad esempio:

$$
K=16
$$

oppure:

$$
K=32.
$$

Un arco viene mantenuto se:

$$
\max_b A_{ji,b}>A_{\mathrm{min}}
$$

oppure se il peer appartiene ai $K$ contributori più importanti.

La complessità passa quindi da:

$$
O(N^2)
$$

a:

$$
\boxed{
O(NK)
}
$$

e per $K$ costante:

$$
O(N).
$$

---

## 18. Modello fisico completo

Nel dominio delle frequenze la pressione risultante nel punto $k$ può essere descritta da:

$$
\boxed{
P_k(f)
=
\sum_i
H_{ki}(f)
A_i(f)
e^{-j2\pi f\delta_i}
}
$$

dove:

$$
H_{ki}(f)
$$

contiene:

propagazione, attenuazione, direttività, riflessioni, fase, assorbimento dell'ambiente e caratteristiche dello speaker.

L'intensità è proporzionale a:

$$
|P_k(f)|^2.
$$

Questo è il modello più accurato, ma non necessariamente quello più conveniente per un'ottimizzazione continua su migliaia di peer.

---

## 19. Modello semplificato per il controllo real-time

Per il controllo lento di volume ed equalizzazione si può utilizzare un modello energetico.

Definiamo:

$$
q_{i,b}
$$

come potenza emessa dallo speaker $i$ nella banda $b$.

La relazione misurata tra speaker $i$ e punto $k$ è:

$$
c_{ki,b}.
$$

La potenza percepita diventa approssimativamente:

$$
\boxed{
E_{k,b}
=
\sum_{i\in N(k)}
c_{ki,b}q_{i,b}
}
$$

Il target è:

$$
T_{k,b}.
$$

L'errore:

$$
e_{k,b}
=
E_{k,b}-T_{k,b}.
$$

---

## 20. Funzione costo per volume ed EQ

Una funzione costo semplice è:

$$
J_E=
\frac12
\sum_{k,b}
w_{k,b}
e_{k,b}^2.
$$

Aggiungiamo una penalizzazione sulle variazioni temporali:

$$
J_{\mathrm{smooth}}
=
\frac{\lambda}{2}
\sum_{i,b}
(q_{i,b}-q_{i,b}^{\mathrm{old}})^2.
$$

Aggiungiamo regolarizzazione spettrale:

$$
J_{\mathrm{spectral}}
=
\frac{\mu}{2}
\sum_{i,b}
(q_{i,b+1}-q_{i,b})^2.
$$

La funzione completa diventa:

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

Questo impedisce che l'algoritmo produca continuamente EQ aggressive e instabili.

---

## 21. Aggiornamento distribuito

Il gradiente locale è:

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

Per le bande interne:

$$
R_{\mathrm{spectral}}
=
\mu
(2q_{i,b}-q_{i,b-1}-q_{i,b+1}).
$$

L'aggiornamento è:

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

con learning rate:

$$
\eta\ll1.
$$

---

## 22. Normalizzazione rispetto al numero di peer

Per evitare che uno speaker con 30 vicini reagisca trenta volte più violentemente di uno speaker con due vicini:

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

e quindi:

$$
q_{i,b}^{\mathrm{new}}
=
q_{i,b}-\eta G_{i,b}.
$$

---

## 23. Conversione in volume + sei bande EQ

Una volta ottenute le potenze:

$$
q_{i,b}
$$

si convertono in dB:

$$
g_{i,b}
=
10\log_{10}(q_{i,b}).
$$

Il volume globale può essere:

$$
\boxed{
V_i=
\frac16\sum_{b=0}^{5}g_{i,b}
}
$$

e quindi:

$$
\boxed{
\mathrm{EQ}_{i,b}=g_{i,b}-V_i
}
$$

ottenendo automaticamente:

$$
\sum_b \mathrm{EQ}_{i,b}\simeq0.
$$

L'EQ modifica quindi la forma dello spettro, mentre $V_i$ rappresenta il livello medio.

---

## 24. Ottimizzazione temporale per zone

Discretizziamo l'ambiente in punti:

$$
X=
\{\mathbf{x}_1,\ldots,\mathbf{x}_M\}.
$$

Per ogni speaker definiamo una zona di responsabilità:

$$
\Omega_i.
$$

Cerchiamo il delay che minimizza:

$$
J_i^{\mathrm{time}}
=
\sum_{\mathbf{x}_k\in\Omega_i}
w_{ik}
\left[
\delta_i+
\frac{d_i(\mathbf{x}_k)}c
-
\Psi(\mathbf{x}_k)
\right]^2.
$$

Se la zona è già assegnata, la soluzione possiede una forma particolarmente semplice:

$$
\boxed{
\delta_i^*
=
\frac{
\sum_k
w_{ik}
\left[
\Psi(\mathbf{x}_k)
-
\frac{d_i(\mathbf{x}_k)}c
\right]
}{
\sum_k w_{ik}
}
}
$$

Quindi non è necessario eseguire un solver pesante per ogni speaker.

Il delay ottimale è sostanzialmente la media pesata del delay necessario nella sua zona.

---

## 25. Zone di copertura

L'ambiente può essere diviso attraverso una variante acustica dei diagrammi di Voronoi.

Non utilizziamo soltanto la distanza.

Definiamo uno score:

$$
S_i(\mathbf{x})
=
F
\left(
d_i,
D_i,
P_i,
H_i,
r_i
\right).
$$

Il punto viene assegnato allo speaker con score maggiore:

$$
\operatorname{owner}(\mathbf{x})
=
\arg\max_i S_i(\mathbf{x}).
$$

È possibile permettere due o tre owner nelle zone di transizione.

Queste regioni sono precisamente quelle dove diventano importanti le superfici di reset.

---

## 26. Handoff acustico

Vicino al confine tra due zone non si effettua un cambio:

```text
Speaker A = 100%
Speaker B = 0%

↓

Speaker A = 0%
Speaker B = 100%
```

ma un crossfade spaziale.

Definiamo due pesi:

$$
w_i(\mathbf{x})+w_j(\mathbf{x})=1.
$$

Una funzione smooth può essere:

$$
w_i=
\frac{1}
{1+e^{-kz}}
$$

e:

$$
w_j=1-w_i
$$

dove $z$ rappresenta la distanza firmata dalla superficie di handoff.

Idealmente il centro del crossfade coincide con:

$$
\Delta t_{ij}\simeq0.
$$

Quindi:

$$
\boxed{
\text{volume handoff}
+
\text{reset temporale}
}
$$

avvengono nella stessa regione.

---

## 27. Non inseguire ogni riflessione con il delay

La risposta:

$$
H_{ji}(f)
$$

contiene il percorso diretto e numerose riflessioni.

Non è desiderabile modificare continuamente il delay dello speaker per tentare di compensare ogni eco ambientale.

Conviene separare:

$$
\boxed{
\text{direct path}
\rightarrow
\text{timing}
}
$$

da:

$$
\boxed{
\text{total energy response}
\rightarrow
\mathrm{EQ}\text{/volume}
}
$$

Il timing utilizza soprattutto il primo arrivo significativo della risposta impulsiva.

L'EQ può invece considerare l'intera risposta energetica.

---

## 28. Clock distribuito

Ogni speaker deve conoscere:

$$
T_{\mathrm{global}}
$$

con sufficiente precisione.

Uno scambio a quattro timestamp può fornire una stima dell'offset.

Se:

$$
t_1
$$

è l'invio da A,

$$
t_2
$$

la ricezione da B,

$$
t_3
$$

la risposta da B,

$$
t_4
$$

la ricezione da A,

una stima dell'offset è:

$$
\boxed{
\theta
\simeq
\frac{
(t_2-t_1)+(t_3-t_4)
}{2}
}
$$

mentre il round trip approssimativo è:

$$
\mathrm{RTT}=
(t_4-t_1)-(t_3-t_2).
$$

Il clock deve inoltre stimare il drift:

$$
\rho_i
=
\frac{\Delta C_i}{\Delta t}-1.
$$

Lo speaker può correggere lentamente il sample rate mediante resampling asincrono:

$$
r_i
\simeq
\frac{1}{1+\rho_i}.
$$

Questo evita che due DAC nominalmente entrambi a 48 kHz si separino progressivamente nel tempo.

---

## 29. Stato locale di uno speaker

```pseudo
struct SpeakerState {

    id

    position[3]
    orientation[3]

    globalVolumeDb
    eqDb[6]

    emissionOffset

    clockOffset
    clockDrift

    neighbours[MAX_K]

    audioBuffer
}
```

Ogni collegamento acustico:

```pseudo
struct AcousticLink {

    peerId

    magnitude[6]
    directDelay
    groupDelay[6]

    confidence
    lastMeasurement

    pilotResource
}
```

---

## 30. Elaborazione del microfono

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

        directDelay =
            detectFirstReliableArrival(h)

        for band in 0..5:

            magnitude[band] =
                rmsMagnitude(
                    H,
                    BAND[band]
                )

            groupDelay[band] =
                estimateGroupDelay(
                    H,
                    BAND[band]
                )

        confidence =
            estimateSNRAndCoherence(
                H,
                peer
            )

        updateLinkEMA(
            peer,
            magnitude,
            directDelay,
            groupDelay,
            confidence
        )
```

L'uso di EMA impedisce che una singola misura rumorosa modifichi la configurazione:

$$
H_t=
\alpha H_{\mathrm{measurement}}
+
(1-\alpha)H_{t-1}.
$$

---

## 31. Aggiornamento del grafo acustico

```pseudo
function rebuildAcousticNeighbours():

    for link in measuredLinks:

        influence =
            link.confidence
            * max(link.magnitude)
            * freshness(link)

        link.score = influence

    sort measuredLinks by score descending

    neighbours =
        first K links

    remove links where:
        score < MIN_INFLUENCE
```

Con:

```pseudo
freshness(link) =
    exp(
        -(now - link.lastMeasurement)
        / STALE_TIME_CONSTANT
    )
```

---

## 32. Solver temporale

```pseudo
function updateEmissionDelay(speaker):

    numerator   = 0
    denominator = 0

    for point in speaker.coverageZone:

        desiredArrival =
            desiredTimeField(point)

        propagation =
            distance(
                speaker.position,
                point.position
            ) / speedOfSound

        requiredOffset =
            desiredArrival
            - propagation

        weight =
            point.weight

        numerator +=
            weight * requiredOffset

        denominator +=
            weight

    targetOffset =
        numerator / denominator

    speaker.emissionOffset =
        smooth(
            speaker.emissionOffset,
            targetOffset,
            DELAY_ADAPT_RATE
        )
```

Le variazioni devono essere molto lente oppure applicate soltanto sui confini dei blocchi audio.

Il realtime audio non deve ricevere discontinuità temporali.

---

## 33. Solver locale volume/EQ

```pseudo
function optimizeSpeakerEQ():

    gradient[6] = 0
    normalization[6] = EPSILON

    for peer in neighbours:

        age =
            now - peer.lastMeasurement

        ageWeight =
            exp(-age / MEASUREMENT_TAU)

        confidence =
            peer.confidence * ageWeight

        residual =
            peer.latestAcousticResidual

        for band in 0..5:

            coupling =
                peer.magnitude[band]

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

    convertPowerToVolumeAndEQ()
```

---

## 34. Loop real-time completo

Il sistema dovrebbe possedere più scale temporali.

```pseudo
AUDIO CALLBACK
    every audio block:

        read future audio from buffer

        discipline local sample clock

        apply fractional delay

        apply global volume

        apply 6-band EQ

        output to DAC
```

Il callback audio non esegue mai FFT globali, graph solving o ottimizzazione.

Un secondo thread:

```pseudo
FAST CONTROL LOOP

    update clock offset
    update sample-rate drift

    maintain playback schedule

    apply already-calculated
    delay/EQ parameters
```

Un terzo:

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

E un loop ancora più lento:

```pseudo
TOPOLOGY LOOP

    rebuild coverage zones

    detect moved/added/removed speakers

    recolor pilot graph if needed

    recompute reset surfaces

    recompute emission offsets
```

---

## 35. Discretizzazione adattiva dello spazio

Non conviene campionare uniformemente ogni centimetro della stanza.

Si può partire da celle grandi e suddividerle soltanto dove il campo varia rapidamente.

In 2D:

$$
\text{quadtree}
$$

e in 3D:

$$
\text{octree}.
$$

Una cella viene raffinata se:

$$
|\nabla E|>\tau_E
$$

oppure:

$$
|\nabla\Delta t|>\tau_t.
$$

Si concentra quindi il calcolo vicino a:

confini tra speaker, zone di forte interferenza, superfici di reset e variazioni acustiche significative.

Le zone uniformi richiedono pochissimi punti.

---

## 36. Complessità

Con:

$$
B=6
$$

bande e:

$$
K
$$

vicini acustici per speaker, il controllo locale richiede circa:

$$
O(BK)
$$

operazioni principali per speaker.

Per esempio:

$$
B=6,\qquad K=24
$$

produce circa:

$$
144
$$

contributi principali per iterazione.

Globalmente:

$$
\boxed{
O(NBK)
}
$$

e quindi, per $B$ e $K$ costanti:

$$
\boxed{
O(N)
}
$$

rispetto al numero di speaker.

È questa la proprietà che permette al sistema di scalare.

---

## 37. Approccio asincrono P2P

Non è necessario che:

$$
S_1,S_2,\ldots,S_N
$$

eseguano simultaneamente la stessa iterazione.

Ogni nodo può utilizzare:

$$
\text{latest known state}
$$

dei peer.

Il peso di una misura vecchia diminuisce secondo:

$$
w_{\mathrm{age}}
=
e^{-\Delta t/\tau}.
$$

Questo rende possibile un algoritmo asincrono:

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

Il sistema non necessita quindi di una barriera globale.

---

## 38. Pacchetti P2P

Non serve trasmettere continuamente audio analizzato o FFT complete.

Un messaggio di controllo può essere piccolo:

```pseudo
struct AcousticStatePacket {

    speakerId

    timestamp

    residual[6]

    outputPower[6]

    emissionOffset

    clockQuality

    confidence
}
```

Le FFT complete rimangono locali.

Si scambiano principalmente grandezze già elaborate.

---

## 39. Stabilità prima dell'ottimalità

Una soluzione numericamente ottima ma oscillante è inutilizzabile.

Il sistema deve preferire:

$$
\boxed{
\text{stabilità}
>
\text{rapidità}
>
\text{ottimalità assoluta}
}
$$

L'aggiornamento dovrebbe quindi seguire:

$$
X_{\mathrm{new}}
=
(1-\alpha)X_{\mathrm{old}}
+
\alpha X_{\mathrm{target}}
$$

con:

$$
0<\alpha\ll1.
$$

Esempio:

$$
\alpha=0.05.
$$

Possono inoltre essere imposti limiti:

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

## 40. Cambio di configurazione significativo

Se uno speaker viene spostato, spento oppure aggiunto, il sistema non deve immediatamente modificare tutto.

Si calcola un indicatore:

$$
\Delta\mathrm{topology}.
$$

Soltanto se:

$$
\Delta\mathrm{topology}>\tau_{\mathrm{topology}}
$$

si ricostruiscono zone e reset surfaces.

In caso contrario prosegue il solver locale.

---

## 41. Un possibile algoritmo complessivo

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

Durante l'esecuzione:

```pseudo
while running:

    receiveFutureAudio()

    updateClockModel()

    measurePilotChannels()

    estimateAcousticLinks()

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

    smoothlyCommitNewParameters()
```

Il realtime audio esegue parallelamente:

```pseudo
audioCallback():

    frame =
        getTimestampedAudioFrame()

    frame =
        asynchronousResample(
            frame,
            clockDrift
        )

    frame =
        fractionalDelay(
            frame,
            emissionOffset
        )

    frame =
        applySixBandEQ(
            frame,
            eqDb
        )

    frame *=
        dbToLinear(
            globalVolumeDb
        )

    output(frame)
```

---

## 42. Interpretazione matematica globale

L'intero sound system può essere considerato come uno stato:

$$
X(t)=
[
X_1(t),
X_2(t),
\ldots,
X_N(t)
].
$$

Ogni peer applica una funzione locale:

$$
X_i(t+1)
=
F_i
\left(
X_i(t),
\{X_j(t)\}_{j\in N(i)}
\right).
$$

Globalmente:

$$
\boxed{
X(t+1)=F(X(t))
}
$$

e il sistema cerca un punto stabile:

$$
\boxed{
X^*=F(X^*)
}
$$

senza che nessun peer debba necessariamente conoscere l'intero stato globale.

---

## 43. Significato dei “punti di reset”

Il concetto di reset può quindi assumere una definizione matematica precisa.

Un reset temporale è:

$$
\Delta t_{ij}(\mathbf{x})\simeq0.
$$

Un reset di fase per la banda $b$:

$$
\operatorname{wrap}
\left(
2\pi f_b\Delta t_{ij}
\right)
\simeq0.
$$

Un reset energetico:

$$
L_i(\mathbf{x},b)
\simeq
L_j(\mathbf{x},b).
$$

Un reset acustico completo può quindi essere definito come una regione nella quale:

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

e:

$$
\boxed{
C_{ij}>C_{\mathrm{min}}.
}
$$

Queste regioni sono i punti ideali per trasferire progressivamente la responsabilità del fronte sonoro da uno speaker all'altro.

---

## 44. Conseguenza concettuale

Il sistema non cerca di far comportare migliaia di speaker come se fossero fisicamente nello stesso punto.

Cerca invece di costruire un **campo spazio-temporale continuo utilizzando sorgenti discrete**.

La quantità fondamentale non è quindi:

$$
\text{“quando deve suonare questo speaker?”}
$$

ma:

$$
\boxed{
\text{“quando deve arrivare questo suono in questo punto dello spazio?”}
}
$$

Da questa quantità vengono ricavati:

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
\text{zona di responsabilità}
$$

e:

$$
\text{handoff verso gli altri speaker}.
$$

---

## 45. Architettura finale

Il sistema può essere interpretato come quattro livelli sovrapposti:

```text
P2P CONTENT LAYER
        ↓
audio anticipato + timestamp

DISTRIBUTED CLOCK LAYER
        ↓
clock + drift + scheduling

SPATIOTEMPORAL LAYER
        ↓
posizioni + delay + reset surfaces
        ↓
campo di propagazione desiderato

ACOUSTIC OPTIMIZATION LAYER
        ↓
microfoni + FFT + pilot
        ↓
H(f)
        ↓
6-band EQ + volume + coverage zones
```

La parte P2P garantisce che l'informazione sia già disponibile.

La geometria decide dove il fronte sonoro deve trovarsi.

La misura FFT determina cosa l'ambiente stia realmente facendo al suono.

Il grafo acustico identifica soltanto le relazioni fisicamente rilevanti.

L'ottimizzatore locale modifica lentamente volume ed equalizzazione.

Il realtime audio thread applica infine una soluzione già calcolata senza effettuare operazioni computazionalmente imprevedibili.

In questo modo il sistema può passare concettualmente da poche casse a un numero molto elevato di speaker senza trasformarsi in un problema globale $O(N^2)$, conservando invece un comportamento locale dell'ordine di:

$$
\boxed{
O(NKB)
}
$$

con $K$ numero limitato di vicini acustici e:

$$
B=6.
$$

Il risultato non è semplicemente un sistema di speaker sincronizzati, ma un **campo acustico P2P distribuito e auto-calibrante**, nel quale rete, geometria e DSP cooperano per approssimare un fronte sonoro spazio-temporale desiderato.
