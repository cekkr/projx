# Modello matematico e algoritmico per un Sound System P2P distribuito

## 1. Obiettivo

**Stato: proposta di modello, non implementata.** Questo documento esplora un'estensione spaziale e multibanda. Il contratto attuale rimane [PROTOCOL.md](PROTOCOL.md); formule, strutture e pseudo-codice qui sotto non introducono nuovi messaggi wire o capacità già disponibili nelle app.

Si considera un insieme distribuito di $N$ speaker $S=\{S_1,\ldots,S_N\}$ connessi attraverso una rete P2P. Ogni speaker è descritto da:

$$
S_i=\left(
\mathbf{s}_i,R_i,D_i,\mathcal{K}_i,H_i,
\mathbf{V}_{c,i},V_{d,i},\boldsymbol{\epsilon}_i,C_i
\right).
$$

| Simbolo | Significato |
| --- | --- |
| $\mathbf{s}_i=(x_i,y_i,z_i)$ | Posizione tridimensionale nel modello locale. |
| $R_i\in SO(3)$ | Rotazione dal riferimento della cassa a quello dell'ambiente, rappresentabile con un quaternione unitario. Include inclinazione verso l'alto o il basso e rotazione sul proprio asse. |
| $D_i(\mathbf{u},f)$ | Diagramma di radiazione complesso su tutta la sfera: ampiezza e fase nella direzione locale unitaria $\mathbf{u}$, per frequenza. Non presuppone un cono o un unico asse di emissione. |
| $\mathcal{K}_i$ | Capacità: bande riproducibili, risposta calibrata, limiti di livello, latenza hardware, filtri disponibili e possibilità di correzioni temporali per banda. |
| $H_i(\mathbf{x},f)$ | Mappa del trasferimento acustico dalla cassa al punto 3D $\mathbf{x}$, comprensiva dell'ambiente, a controlli di compensazione neutri. |
| $\mathbf{V}_{c,i}=[V_{c,i,0},\ldots,V_{c,i,5}]$ | Sei guadagni di ampiezza in dB, regolabili separatamente per banda di equalizzazione. |
| $V_{d,i}=\delta_i$ | Un unico ritardo programmato comune allo speaker; il simbolo $V_d$ indica un tempo, non un volume. |
| $\boldsymbol{\epsilon}_i=[\epsilon_{i,0},\ldots,\epsilon_{i,5}]$ | Piccole correzioni temporali opzionali delle bande, vincolate come in §14. |
| $C_i$ | Clock locale, offset, drift e incertezza temporale. |

Il volume globale $V_i$ e i sei valori $\mathrm{EQ}_{i,b}$ sono una possibile parametrizzazione degli stessi guadagni: $V_{c,i,b}=V_i+\mathrm{EQ}_{i,b}$ (§23). Qui «canale» indica una banda di frequenza, non un canale stereo o una sorgente spaziale indipendente.

Una cassa può irradiare prevalentemente verso l'alto, in più lobi oppure in tutte le direzioni. Può essere quasi omnidirezionale nei bassi e direzionale negli alti. Anche una sorgente idealmente omnidirezionale produce una copertura non uniforme in presenza di terreno, edifici e ostacoli: la copertura è descritta da $H_i$, non dal solo orientamento.

I guadagni delle bande sono variabili distinte, soggette ai limiti della stessa cassa. I ritardi restano invece legati a $V_{d,i}$: non si trattano le sei bande come sei speaker con tempi di emissione arbitrari.

L'obiettivo è approssimare un campo acustico spazio-temporale desiderato:

$$
\boxed{\text{audio digitale}\rightarrow\text{emissione locale}
\rightarrow\text{propagazione fisica}\rightarrow\text{percezione spaziale coerente}}
$$

Posizioni e mappe dettagliate restano locali; la calibrazione è automatica e non richiede distanze, orientamenti o ritardi digitati dall'utente. Audio microfonico e coordinate precise non vengono persistiti o trasmessi. Qualunque futuro scambio di stime derivate richiederà un contratto compatibile con i principi di privacy di AppX.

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

In conformità a [PROTOCOL.md §3](PROTOCOL.md#3-acoustic-compensation), per aria secca:

$$
c(T)=331.3\sqrt{1+T/273.15}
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

## 5. Geometria, radiazione e mappa acustica 3D

### 5.1 Direzione nel riferimento della cassa

Per un punto $\mathbf{x}\ne\mathbf{s}_i$:

$$
d_i(\mathbf{x})=\|\mathbf{x}-\mathbf{s}_i\|,
\qquad
\mathbf{u}_i(\mathbf{x})=R_i^\top
\frac{\mathbf{x}-\mathbf{s}_i}{d_i(\mathbf{x})}.
$$

Azimut ed elevazione si ricavano da $\mathbf{u}_i=(u_x,u_y,u_z)$:

$$
\theta_i=\operatorname{atan2}(u_y,u_x),
\qquad
\phi_i=\operatorname{atan2}(u_z,\sqrt{u_x^2+u_y^2}).
$$

Si valuta quindi $D_i(\mathbf{u}_i,f)$, equivalentemente $D_i(\theta_i,\phi_i,f)$. Il diagramma copre tutta la sfera, comprese le direzioni verticali; ai poli si usa direttamente il vettore, senza richiedere un azimut definito. Una normalizzazione possibile è $\max_{\mathbf{u}}|D_i(\mathbf{u},f)|=1$, separando la sensibilità assoluta della cassa. Per una sorgente idealmente omnidirezionale $D_i=1$ e $R_i$ non modifica la radiazione.

La dipendenza della direttività da angolo e frequenza è illustrata anche nel modello [COMSOL — Loudspeaker Driver](https://doc.comsol.com/6.4/doc/com.comsol.help.models.aco.loudspeaker_driver/loudspeaker_driver.html). Un diagramma sferico non presuppone simmetria di rotazione.

### 5.2 Dalla radiazione alla propagazione nell'ambiente

$D_i$ descrive la sorgente; $H_i(\mathbf{x},f)$ descrive ciò che raggiunge il punto. Una possibile approssimazione per percorsi è:

$$
H_i(\mathbf{x},f)=F_i(f)
\sum_{p\in\mathcal{P}_i(\mathbf{x})}
D_i(\mathbf{u}_{i,p},f)\,
G_{i,p}(\mathbf{x},f)\,
e^{-j2\pi f\tau_{i,p}(\mathbf{x})}.
$$

$F_i$ è la risposta elettroacustica di riferimento, esclusa la latenza hardware comune già compensata dallo scheduler. Ogni percorso $p$ ha una direzione di partenza locale $\mathbf{u}_{i,p}$, un tempo di viaggio $\tau_{i,p}$ e un fattore complesso $G_{i,p}$ per divergenza geometrica, assorbimento, riflessioni e diffrazione. La fase dovuta al tempo di viaggio è già nell'esponenziale e non va contata di nuovo in $G_{i,p}$.

Terreno, edifici e ostacoli modificano i percorsi e i loro coefficienti in modo dipendente dalla frequenza. Una riflessione può raggiungere il pubblico anche se la cassa punta verso l'alto; un ostacolo può creare coperture molto diverse tra bassi e alti. Una singola distanza o un cono di apertura non rappresentano questi casi.

La somma di percorsi è un'approssimazione, non un solver d'onda completo: vicino alla cassa o in campi complessi si preferiscono trasferimenti misurati. Si memorizzano campioni locali di $H_i$, confidenza e istante della misura su una griglia adattiva (§35). Le misure tra peer vincolano solo i punti osservati; interpolazione e modello non rendono automaticamente nota tutta la mappa 3D. Movimento, rotazione o variazioni ambientali richiedono una nuova stima.

Per banda si ricava una mappa energetica:

$$
c_{i,b}(\mathbf{x})=
\frac{\sum_{f\in B_b}w_f|H_i(\mathbf{x},f)|^2}
{\sum_{f\in B_b}w_f},
\qquad c_{ki,b}=c_{i,b}(\mathbf{x}_k).
$$

Si conservano separatamente primo arrivo affidabile, fase e dispersione temporale: la sola energia non basta per sincronizzare. Le formule geometriche di §2–§9 sono il caso di percorso diretto in campo libero, con correzioni di banda nulle; ostacoli e percorsi multipli richiedono $H_i$ e tempi misurati. In quel caso le superfici di uguale arrivo non sono necessariamente iperboloidi.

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

Questa quantità può contribuire a decidere se due speaker possano collaborare nella stessa zona. $\Delta\phi_{ij,b}$ deve includere fase dei trasferimenti, filtri e correzioni $\epsilon$ non già conteggiate in $\Delta t_{ij}$. Le bande prive di energia o confidenza non partecipano alla media. Uno score basso suggerisce di rivedere guadagni e copertura sotto il vincolo sui delay di §14, senza autorizzare separazioni temporali arbitrarie.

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

Se il percorso diretto è ostruito, questa è una lunghezza di percorso equivalente, non necessariamente la distanza euclidea. La misura deve inoltre separare offset di clock e latenze di acquisizione/emissione dal tempo di propagazione.

### 14.1 Un ritardo comune, correzioni di banda limitate

Per ogni banda attiva $b$ definiamo il ritardo comandato:

$$
\boxed{\delta_{i,b}=V_{d,i}+\epsilon_{i,b}},
\qquad V_{d,i}=\delta_i.
$$

Fissiamo la convenzione $\min_b\epsilon_{i,b}=0$ e imponiamo:

$$
\boxed{0\le\epsilon_{i,b}\le\Delta_i^{\mathrm{band}}},
\qquad
\boxed{\max_b\delta_{i,b}-\min_b\delta_{i,b}\le\Delta_i^{\mathrm{band}}}.
$$

Il limite è sullo scarto **fra qualunque coppia di bande**, non soltanto fra bande adiacenti. Come parametro iniziale di progetto si può sperimentare $\Delta_i^{\mathrm{band}}\le3\,\mathrm{ms}$; non è una soglia universale di inudibilità né una garanzia di coerenza di fase. Il valore definitivo va validato per hardware, filtri e contenuto. Per esempio, correzioni di 0, 1 e 3 ms rispettano un limite di 3 ms; correzioni di 0, 2 e 4 ms lo violano anche se ogni scarto adiacente è soltanto 2 ms. In assenza di supporto o calibrazione affidabile, $\Delta_i^{\mathrm{band}}=0$ e tutte le bande condividono esattamente lo stesso ritardo.

Il vincolo riguarda l'emissione della cassa, non le differenze di arrivo prodotte dall'ambiente: un'eco può essere molto più tarda e non autorizza un delay indipendente della relativa banda. Inoltre un equalizzatore a sei bande non implica sei linee di ritardo: le correzioni richiedono una realizzazione DSP compatibile, dichiarata in $\mathcal{K}_i$.

La fase dei filtri e la risposta della cassa introducono a loro volta group delay ([Julius O. Smith — Phase and Group Delay](https://www.dsprelated.com/freebooks/filters/Phase_Group_Delay.html)). Perciò il solo limite sui parametri $\epsilon$ non basta: la calibrazione deve verificare anche la dispersione effettiva della catena di emissione, inclusi EQ e crossover, sulle bande utili e nelle zone di sovrapposizione. Se $\ell_{i,b}$ è il ritardo residuo calibrato della catena nella banda, rispetto alla latenza comune, si richiede anche $\max_b(\ell_{i,b}+\epsilon_{i,b})-\min_b(\ell_{i,b}+\epsilon_{i,b})\le\Delta_i^{\mathrm{band}}$. Le stime devono avere confidenza sufficiente e la verifica della risposta completa deve coprire la dispersione interna alle bande, che una sola media non descrive. Non si deve contare due volte la latenza comune né invertire automaticamente il group delay ambientale per ricavare $\epsilon$.

Il solver temporale mantiene $V_{d,i}$ come variabile principale e usa eventuali $\epsilon_{i,b}$ soltanto per piccole correzioni calibrate. Se la coerenza richiede correzioni oltre il limite, si rivedono copertura e guadagni o si esclude la banda dalla collaborazione. Ogni soluzione deve essere causale e rientrare nel look-ahead disponibile. Nell'implementazione futura ritardi e istanti saranno interi in nanosecondi su clock monotono, applicati contro il clock audio hardware.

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

Sia $X(f)$ lo spettro del programma musicale e $W_{i,b}(f)$ la risposta complessa del filtro di banda, inclusa la sua fase. Il controllo della cassa è:

$$
U_i(f)=\sum_{b=0}^{5}W_{i,b}(f)\,
10^{V_{c,i,b}/20}\,e^{-j2\pi f\epsilon_{i,b}}.
$$

I filtri sono progettati per ricostruire il segnale a guadagni unitari e correzioni nulle, con latenza comune nota. Nella formula $W_{i,b}$ è riferito al tempo di emissione: la latenza comune del banco, compensata dallo scheduler, è rimossa dalla sua fase; restano le differenze di fase fra bande. Questa è una possibile realizzazione a banco di filtri; altre architetture EQ devono fornire la propria risposta complessa equivalente.

La pressione nel punto $\mathbf{x}_k$ è:

$$
\boxed{P_k(f)=X(f)\sum_i H_i(\mathbf{x}_k,f)\,
U_i(f)\,e^{-j2\pi fV_{d,i}}}.
$$

Qui $H_{ki}(f)=H_i(\mathbf{x}_k,f)$ è il trasferimento di §5. Non contiene i guadagni e i ritardi di controllo già espressi in $U_i$ e $V_{d,i}$. Le misure con controlli attivi devono tenerne conto e riferirsi alla stessa configurazione di riferimento, senza dividere per bande mute o non eccitate.

Il livello quadratico di pressione è proporzionale a $|P_k(f)|^2$ e include le interferenze. Solo in condizioni di propagazione appropriate lo si può convertire direttamente in intensità mediante l'impedenza acustica. È il modello da usare per verificare fase e transizioni fra bande; il modello energetico seguente è un'approssimazione per il controllo lento.

---

## 19. Modello semplificato per il controllo real-time

Definiamo $q_{i,b}=10^{V_{c,i,b}/10}$ come fattore di potenza **relativo** al livello di riferimento consentito dall'utente, non come potenza acustica assoluta. Per bande sufficientemente separate e contributi la cui interferenza è trascurabile o mediata:

$$
\boxed{E_{k,b}\simeq E_b^{\mathrm{ref}}
\sum_{i\in N(k)}c_{ki,b}q_{i,b}}.
$$

$E_b^{\mathrm{ref}}$ è l'energia del programma nella banda; nelle formule di ottimizzazione successive $E_{k,b}$ e il target $T_{k,b}$ sono normalizzati per questa energia, così che $E_{k,b}\simeq\sum_i c_{ki,b}q_{i,b}$. Le bande senza energia utile non forniscono un errore affidabile. L'errore è $e_{k,b}=E_{k,b}-T_{k,b}$.

Con lo stesso programma emesso da più casse, i termini incrociati possono essere importanti: questo modello non prevede cancellazioni, rinforzi di fase o l'effetto dei delay. Il risultato va verificato con §18 nelle regioni di sovrapposizione.

Le bande hanno guadagni distinti, ma condividono potenza disponibile, headroom e limiti hardware. Per quelle attive si impone $-24\le V_{c,i,b}\le0$ dB, quindi $10^{-24/10}\le q_{i,b}\le1$; una banda non supportata è esclusa e muta. I limiti hardware possono restringere ulteriormente l'insieme ammissibile. Il guadagno ricostruito, anche ai crossover e durante le transizioni, non deve amplificare rispetto al livello scelto dall'utente. Ogni aggiornamento di §21–§22 va proiettato su questi vincoli, inclusi quelli condivisi; un target irraggiungibile non autorizza boost.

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

Per ogni banda attiva:

$$
V_{c,i,b}=g_{i,b}=10\log_{10}(q_{i,b}).
$$

Con tutte e sei le bande attive, una parametrizzazione equivalente è:

$$
\boxed{V_i=\frac16\sum_{b=0}^{5}V_{c,i,b}},
\qquad
\boxed{\mathrm{EQ}_{i,b}=V_{c,i,b}-V_i}.
$$

Ne segue $\sum_b\mathrm{EQ}_{i,b}=0$. Con meno bande attive la media usa soltanto quelle; per le bande mute $q=0$ si conserva un flag di esclusione e non si calcola $\log(0)$.

Un valore EQ relativo positivo non autorizza amplificazione: il controllo effettivo resta $V_i+\mathrm{EQ}_{i,b}=V_{c,i,b}\le0$ dB, con verifica della risposta ricostruita di §19. Sono sei controlli di livello distinti, non sette gradi di libertà. La regolarizzazione spettrale di §20 ne favorisce la continuità senza imporre che siano uguali.

Questa libertà sui livelli non si estende ai ritardi: $\delta_{i,b}=V_{d,i}+\epsilon_{i,b}$ conserva il vincolo comune di §14.

---

## 24. Ottimizzazione temporale per zone e bande

Discretizziamo l'ambiente in punti $X=\{\mathbf{x}_1,\ldots,\mathbf{x}_M\}$. La zona $\Omega_{i,b}$ identifica i punti nei quali la banda $b$ della cassa $i$ contribuisce utilmente. Sia $\tau_{i,k,b}$ il primo arrivo affidabile stimato per quella banda, dopo la compensazione della latenza hardware comune; in campo libero ideale vale $d_i(\mathbf{x}_k)/c$.

Definiamo:

$$
r_{i,k,b}=V_{d,i}+\epsilon_{i,b}+\tau_{i,k,b}-\Psi(\mathbf{x}_k),
$$

$$
J_i^{\mathrm{time}}=
\sum_b\sum_{\mathbf{x}_k\in\Omega_{i,b}}
w_{ikb}\,r_{i,k,b}^2.
$$

I pesi non negativi riflettono rilevanza acustica, confidenza e priorità di ascolto. Bande mute, misure inaffidabili e zone non coperte hanno peso nullo. A zone, pesi e correzioni $\epsilon$ fissati, il ritardo **comune** ottimale non vincolato è:

$$
\boxed{V_{d,i}^*=
\frac{\sum_{k,b}w_{ikb}
[\Psi(\mathbf{x}_k)-\tau_{i,k,b}-\epsilon_{i,b}]}
{\sum_{k,b}w_{ikb}}}.
$$

Si proietta poi il risultato sull'intervallo realizzabile dal buffer e dallo scheduler. Se il denominatore è nullo, si mantiene l'ultima configurazione valida o si sospende il contributo, senza inventare un ritardo. Con $\epsilon=0$ e tempi uguali fra bande si recupera la media pesata geometrica.

Le eventuali correzioni per banda vengono ottimizzate congiuntamente sotto il limite di §14; non si risolvono sei problemi temporali indipendenti. Un primo arrivo rilevato in una sola banda non dimostra automaticamente coerenza broadband: fase, crossover ed echi restano da verificare con §18 e §27.

---

## 25. Zone di copertura per frequenza

La copertura è un volume 3D dipendente dalla banda, anche se una visualizzazione può mostrarne una sezione sul piano degli ascoltatori. Non è necessariamente un cono o una regione connessa.

Per ogni banda definiamo uno score di progetto:

$$
S_{i,b}(\mathbf{x})=F_b\left(
c_{i,b}(\mathbf{x}),q_{i,b},r_{i,b}(\mathbf{x}),
\mathrm{confidence}_{i,b}(\mathbf{x}),\mathcal{K}_i
\right),
$$

che considera contributo previsto, errore temporale, affidabilità e capacità effettive. Fra le casse ammissibili:

$$
\operatorname{owner}_b(\mathbf{x})=\arg\max_i S_{i,b}(\mathbf{x}).
$$

Se nessuna cassa è idonea, il punto resta non coperto in quella banda. Sono possibili più owner nelle transizioni, dopo verifica della coerenza. Un punto può ricevere i bassi soprattutto da una cassa e gli alti da un'altra, ma tutte le assegnazioni devono rispettare i ritardi comuni dei rispettivi speaker.

Queste mappe sono obiettivi e pesi del solver: un solo $V_{c,i,b}$ agisce su tutta la mappa della cassa in quella banda. Non permette di impostare volumi diversi punto per punto o di orientare elettronicamente un diffusore privo di tale capacità. Analogamente, i pesi spaziali del handoff in §26 descrivono una transizione da approssimare tramite le sorgenti disponibili, non un controllo indipendente del volume in ogni punto.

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
    orientationQuaternion[4]
    directivityModel                 // D_i(direction, frequency)
    capabilities                    // supported bands, limits, DSP support
    localTransferMap                // H_i(position, frequency), confidence
    coverageZonesByBand[6]

    bandGainDb[6]                    // V_c,i,b; canonical level controls
    activeBand[6]

    emissionOffsetNs                // V_d,i; common to all bands
    bandDelayCorrectionNs[6]         // epsilon_i,b; zero by default
    maxBandDelaySpreadNs             // calibrated limit, at most 3 ms in trial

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
    firstArrivalNs[6]
    groupDelayNs[6]

    confidence[6]
    lastMeasurementMonotonicNs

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
            max(link.confidence * link.magnitude)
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
        -(nowMonotonicNs - link.lastMeasurementMonotonicNs)
        / STALE_TIME_CONSTANT_NS
    )
```

---

## 32. Solver temporale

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

    stageSmoothCommonDelay(targetOffsetNs)
    validateEffectiveBandDelaySpread()

```

Le variazioni devono essere graduali e rispettare i vincoli anche durante la transizione; applicare un salto sul confine di un blocco non basta a evitare artefatti. Le medie pesate dello pseudo-codice richiedono aritmetica che preservi la precisione dei nanosecondi, senza convertire timestamp assoluti in floating point.

Il realtime audio non deve ricevere discontinuità temporali.

---

## 33. Solver locale volume/EQ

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

## 34. Loop real-time completo

Il sistema dovrebbe possedere più scale temporali.

```pseudo
AUDIO CALLBACK
    every audio block:

        read future audio from buffer

        discipline local sample clock

        apply common fractional delay

        apply prevalidated six-band filters, gains
        and bounded optional band delay corrections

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

    timestampMonotonicNs

    residual[6]

    relativeBandPower[6]

    emissionOffsetNs
    bandDelayCorrectionNs[6]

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

Se uno speaker viene spostato, ruotato, spento oppure aggiunto, o cambia un ostacolo significativo, il sistema non deve immediatamente modificare tutto.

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

    smoothlyCommitNewParameters()
```

Il realtime audio esegue parallelamente una configurazione già validata; filtri, buffer e linee di ritardo sono preallocati. La latenza comune del DSP è inclusa nella compensazione di output dello scheduler:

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
            emissionOffsetNs
        )

    frame =
        applyPrevalidatedBandFilterBank(
            frame,
            bandGainDb,
            bandDelayCorrectionNs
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

Nel caso geometrico ideale, con fase residua nulla, un reset di fase per la banda $b$:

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

Nel modello generale si verifica la differenza di fase completa di §18 e si usano gli arrivi per banda di §24. Queste regioni sono candidate al trasferimento progressivo della responsabilità del fronte sonoro da uno speaker all'altro, entro i limiti dei controlli disponibili.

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
posizioni + radiazione 3D + delay comune + reset surfaces
        ↓
campo di propagazione desiderato

ACOUSTIC OPTIMIZATION LAYER
        ↓
microfoni + FFT + pilot
        ↓
H(f)
        ↓
guadagni per banda + correzioni temporali limitate + copertura 3D per banda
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
