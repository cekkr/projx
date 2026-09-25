# Modello matematico e algoritmico per un Sound System P2P distribuito

Per una lettura guidata, partire dalle sezioni finali: ricostruiscono il ragionamento e rimandano alle formule di dettaglio.

| Percorso | Contenuto |
| --- | --- |
| [§46 — Dallo spazio alle equazioni](#guida-spazio-temporale) | Quote, microfoni, compensazione, sistema fra vicini e adattamento delle zone. |
| [§47 — Raccordo senza salti](#raccordo-senza-salti) | Accelerazione/decelerazione, drift, traiettorie e buffer. |
| [§48 — Dispositivi e server](#calcolo-distribuito) | Budget di calcolo, piani versionati e gestione dei ritardi di rete. |
| [§49 — Esempi e verifiche](#esempi-e-verifiche) | Calcoli numerici e casi da validare nel simulatore. |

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

Il sound system distribuito cerca di approssimare questo campo. La scelta di una sorgente virtuale è un esempio; §46.5 definisce come adattare il campo fra zone usando le misure e i vincoli delle casse.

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

Nelle zone $Z_{ij}$ si può progettare un hand-off graduale della responsabilità acustica da uno speaker all'altro, verificando anche fase e bande. §46.6 distingue lo spostamento del confine dalla larghezza fisicamente ottenibile della zona coerente.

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

Uno scambio a quattro timestamp può fornire una stima dell'offset. Qui A è lo speaker sul clock locale, B il riferimento, quindi $\theta=\text{referenceClock}-\text{localClock}$ come in PROTOCOL.md §2.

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

Il sistema deve inoltre stimare il drift del clock audio. Sia $C_i$ qui il tempo ricavato dal contatore dei frame del DAC diviso per il sample rate nominale, e $\Delta t$ l'intervallo sul riferimento; il drift del clock monotono va stimato separatamente:

$$
\rho_i
=
\frac{\Delta C_i}{\Delta t}-1.
$$

Per sample rate nominali uguali, il rapporto di consumo dei campioni sorgente per campione hardware è:

$$
R_i
\simeq
\frac{1}{1+\rho_i}.
$$

Questa disciplina evita che due DAC nominalmente entrambi a 48 kHz si separino progressivamente nel tempo. La formula riguarda il drift; il cambiamento del delay acustico richiede la traiettoria di §47, che compone i due fattori senza salti del cursore.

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

Questo è il caso locale con campo e pesi fissati di §24. §46.4–§46.5 estende il calcolo a un sistema accoppiato fra vicini e zone; §47 trasforma il target in una traiettoria eseguibile.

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

        evaluate one continuous content-to-hardware timeline

        resample with combined clock-drift and acoustic-transition ratio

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

Questo è il costo del singolo aggiornamento locale, con numero di osservazioni per vicino limitato. La convergenza può richiedere più iterazioni; griglia, FFT e pianificazione delle transizioni hanno costi ulteriori, esplicitati in §48.1.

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

Il solver non necessita quindi di una barriera globale per ogni iterazione. Questo non elimina la necessità di piani versionati e coordinamento nelle transizioni acustiche: §48.2 tratta anche vicini rimasti alla vecchia configurazione.

---

## 38. Pacchetti P2P

Non serve trasmettere continuamente audio analizzato o FFT complete.

Un messaggio di controllo può essere piccolo:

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

Le FFT complete rimangono locali.

Si scambiano principalmente grandezze già elaborate. Questa struttura è illustrativa: §48.2 descrive validità, versionamento e approvazione locale necessari per un futuro contratto, non ancora definiti dal protocollo v0.

---

## 39. Stabilità prima dell'ottimalità

Il filtro qui sotto regolarizza i target del controllo. Per il delay non basta aggiornare una variabile a ogni tick: il riaggancio del contenuto deve seguire la traiettoria continua di §47.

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

    planAndStageContinuousTransitionFromRealizedState()
```

Il realtime audio esegue parallelamente una configurazione già validata; filtri, buffer e linee di ritardo sono preallocati. La latenza comune del DSP è inclusa nella compensazione di output dello scheduler:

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

Con un grafo e un insieme di osservazioni limitati per cassa, il costo del singolo aggiornamento locale può restare dell'ordine di:

$$
\boxed{
O(NKB)
}
$$

con $K$ numero limitato di vicini acustici e:

$$
B=6.
$$

Il modello mira a un **campo acustico P2P distribuito e auto-calibrante**, nel quale rete, geometria e DSP cooperano per approssimare un fronte sonoro spazio-temporale desiderato. Questa stima non include tutte le iterazioni del solver o la costruzione delle mappe: la procedura completa e i suoi limiti sono descritti in §46–§49.

---

<a id="guida-spazio-temporale"></a>

## 46. Guida passo a passo: dalla collina al sistema di equazioni

Questa sezione collega le formule precedenti in un procedimento di progetto. Le scelte di ottimizzazione e controllo qui proposte sono **da implementare e validare**. Nelle derivazioni i tempi sono in secondi e le distanze in metri; gli istanti operativi restano interi in nanosecondi su clock monotono. Si lavora su differenze rispetto a un'epoca vicina per preservare la precisione.

### 46.1 Passo 1 — Descrivere lo spazio e scegliere quale evento musicale seguire

Un terreno rappresentabile come superficie ha quota $z=g(x,y)$. Un punto di ascolto può essere $\mathbf{x}_k=(x_k,y_k,g(x_k,y_k)+h_k)$, con $h_k$ altezza locale del microfono o delle orecchie. Per balconi, sottopassi o più livelli sovrapposti serve invece una mesh o un volume 3D, non una sola funzione $g$.

Con sorgente $\mathbf{s}_i$, il percorso diretto libero ha lunghezza:

$$
d_{ik}=\sqrt{(x_k-x_i)^2+(y_k-y_i)^2+(z_k-z_i)^2},
\qquad \tau_{ik}=d_{ik}/c.
$$

L'altitudine conta attraverso questa geometria e le condizioni del mezzo. Il suono in aria non deve seguire la pendenza del terreno come un pedone: se il segmento diretto è libero si usa quel segmento; altrimenti entrano diffrazione, riflessioni e misure (§5). Se la velocità varia lungo un percorso $\gamma$, l'approssimazione per raggi usa $\tau_\gamma=\int_\gamma ds/c(\mathbf{x})$, senza pretendere che questo sostituisca un modello d'onda completo.

Per tenere insieme spazio e tempo, seguiamo **lo stesso evento musicale**, identificato dal tempo di contenuto $u$ rispetto all'inizio del programma. In una configurazione temporaneamente fissa:

$$
\underbrace{A_{ikb}(u)}_{\text{arrivo dell'evento}}
=\underbrace{T_0+u}_{\text{epoca del contenuto}}
+\underbrace{\delta_i+\epsilon_{i,b}}_{\text{ritardo controllato}}
+\underbrace{\tau_{ikb}}_{\text{percorso acustico}}.
$$

$T_0$ è un'epoca sul clock di riferimento; la latenza di output comune è già compensata dallo scheduler (§4 di PROTOCOL.md). $\tau_{ikb}$ include il residuo fisico calibrato della banda, secondo §24. L'arrivo desiderato è $T_0+u+\psi_k$, con $\psi_k=\Psi(\mathbf{x}_k)$.

Nel caso ideale, un evento emesso all'istante $E_i$ genera nello spazio-tempo la superficie $\|\mathbf{x}-\mathbf{s}_i\|=c(t-E_i)$, con $t\ge E_i$: a tempo fissato è una sfera, lungo la coordinata temporale è un cono degli arrivi. Aggiungere delay sposta il vertice nel tempo; ostacoli e mezzo ne modificano la propagazione. Questo rende visibile il ruolo del tempo senza confonderlo con l'altitudine.

L'immagine «teatrale» è utile: a ogni evento si assegna un appuntamento in ciascuna zona. La descrizione corretta è una **geometria spazio-temporale classica**, non trigonometria relativistica: non si introducono dilatazione del tempo o trasformazioni di Lorentz. Si modificano le emissioni di sorgenti distribuite; la velocità fisica del suono resta quella del mezzo.

### 46.2 Passo 2 — Trasformare ciò che sente il microfono in un vincolo temporale

Il microfono $k$ rileva il primo arrivo affidabile del pilot di $i$. Dopo la conversione al clock di riferimento e la compensazione della latenza di acquisizione:

$$
\widehat{\tau}_{ikb}=\widehat{A}_{ikb}-\widehat{E}_{ib},
$$

con $\widehat{E}_{ib}$ istante stimato di effettiva emissione acustica, non di invio del pacchetto. Sottrarre la latenza hardware una seconda volta sarebbe un errore. Una differenza tra timestamp non calibrati confonde propagazione, clock e hardware.

Se lo stesso microfono confronta due pilot:

$$
\widehat{\tau}_{ikb}-\widehat{\tau}_{jkb}
=(\widehat{A}_{ikb}-\widehat{A}_{jkb})
-(\widehat{E}_{ib}-\widehat{E}_{jb}).
$$

Questo permette anche slot distinti, purché si sottragga la differenza delle emissioni. L'offset costante del ricevitore si cancella nella differenza, ma rimangono drift durante la misura e incertezza degli emettitori. Correlare la musica può aiutare; periodicità, echi e autoascolto possono però selezionare il picco sbagliato. Si applicano gate, confidenza e scadenza delle misure (§12–§14), senza trattare una correlazione come misura infallibile.

Un possibile peso è:

$$
w_{ikb}=\frac{p_{ikb}}{\sigma_{ikb}^2+\sigma_0^2}
\exp(-\mathrm{age}_{ikb}/T_{\mathrm{valid}}),
$$

con $p$ rilevanza acustica e priorità di ascolto, $\sigma$ incertezza temporale e $\sigma_0$ pavimento positivo che evita pesi infiniti. Si normalizzano i pesi prima del solver. Nessuna misura valida significa peso zero, non ritardo zero. Un microfono descrive il proprio punto: non dimostra automaticamente l'allineamento di un'intera zona.

### 46.3 Passo 3 — Risolvere prima il caso di un solo punto

Con correzioni di banda nulle e un unico arrivo desiderato $\psi_k$:

$$
\delta_i+\tau_{ik}=\psi_k
\quad\Longrightarrow\quad
\delta_i=\psi_k-\tau_{ik}.
$$

Scegliendo $\psi_k=\max_i\tau_{ik}$ si ottiene proprio la compensazione del contratto corrente:

$$
\delta_i=\frac{D-d_{ik}}c,\qquad D=\max_i d_{ik}.
$$

La cassa più lontana parte prima; le più vicine aspettano. Per più punti, ogni punto chiede in generale un valore diverso di $\delta_i$. La media pesata di §24 è il minimo dei quadrati degli errori rispetto a un campo $\psi$ fissato, non una soluzione esatta in ogni punto.

Se due casse devono coincidere nel punto $k$, sottraiamo i loro tempi di arrivo:

$$
\boxed{\delta_i-\delta_j=b_{ij,k,b}},
\qquad
b_{ij,k,b}=\tau_{jkb}+\epsilon_{j,b}-\tau_{ikb}-\epsilon_{i,b}.
$$

Il segno conta: se $i$ impiega 20 ms e $j$ 60 ms per raggiungere lo stesso punto, $i$ deve avere **40 ms di ritardo in più**. Lo stesso vincolo si può ricavare da un errore di arrivo misurato $m_{ij,k,b}$, normalizzato allo stesso evento di contenuto:

$$
b_{ij,k,b}=\delta_i^{\mathrm{current}}-\delta_j^{\mathrm{current}}-m_{ij,k,b}.
$$

Per questo il feedback deve riportare a quale configurazione e a quali istanti si riferisce. Usare una misura vecchia come se descrivesse il piano appena applicato fa inseguire al controller un errore già corretto.

### 46.4 Passo 4 — Collegare le zone con un grafo e risolvere i conflitti

Durante una finestra di stima si assume una configurazione quasi stazionaria; per pilot emessi in transizione si sottrae la traiettoria effettivamente eseguita ai rispettivi istanti. Per ogni sovrapposizione affidabile manteniamo una riga $\delta_i-\delta_j\simeq b_{ij,k,b}$. La matrice sparsa $\mathsf{B}$ ha $+1$ nella colonna $i$, $-1$ nella colonna $j$ e zero altrove. Accumulando punti e bande:

$$
\mathsf{B}\boldsymbol{\delta}\simeq\mathbf{b}.
$$

Una proposta di costo è:

$$
J_{\mathrm{graph}}=\frac12\|\mathsf{W}^{1/2}
(\mathsf{B}\boldsymbol{\delta}-\mathbf{b})\|^2
+\frac12\sum_i\gamma_i(\delta_i-\bar\delta_i)^2.
$$

$\mathsf{W}$ contiene i pesi delle misure; $\bar\delta_i$ è un riferimento dal campo desiderato o dall'ultima configurazione valida. $\gamma_i$ esprime quanto conservarlo. Ponendo il gradiente a zero si ottiene:

$$
\boxed{(\mathsf{B}^{\top}\mathsf{W}\mathsf{B}+\Gamma)
\boldsymbol{\delta}
=\mathsf{B}^{\top}\mathsf{W}\mathbf{b}+\Gamma\bar{\boldsymbol{\delta}}},
\qquad \Gamma=\operatorname{diag}(\gamma_i).
$$

$\mathsf{L}=\mathsf{B}^{\top}\mathsf{W}\mathsf{B}$ è una Laplaciana pesata: ogni riga confronta una cassa con i vicini. Le sole differenze non fissano un'epoca assoluta, perché aggiungere la stessa costante a tutti i delay le lascia invariate. Occorre un ancoraggio temporale per ogni componente connessa, oppure un prior assoluto di peso positivo nella componente. Unire componenti prima scollegate richiede un raccordo, non l'applicazione istantanea dei rispettivi riferimenti.

I cicli possono essere incompatibili. Se le misure chiedono $\delta_A-\delta_B=40$ ms, $\delta_B-\delta_C=20$ ms e $\delta_A-\delta_C=50$ ms, le prime due richiederebbero 60 ms nella terza. Il minimo quadratico distribuisce il residuo secondo i pesi; non elimina magicamente l'incoerenza. Si controllano outlier e percorsi sbagliati prima di adattare la riproduzione. Una loss robusta, ad esempio Huber, può ridurre il peso dei grandi residui attraverso iterazioni di minimi quadrati ripesati.

Metodi di calcolo:

| Caso | Metodo proposto | Condizioni |
| --- | --- | --- |
| Poche casse, vincoli inattivi | QR del sistema pesato o Cholesky del sistema ancorato | Evitare l'inversa esplicita; verificare rango e condizionamento. |
| Grafo grande e sparso | Gradiente coniugato precondizionato | Matrice simmetrica definita positiva dopo ancoraggio; arresto con budget e residuo. |
| Limiti su delay, buffer o bande | Minimi quadrati vincolati / programmazione quadratica | I vincoli entrano nel solver; troncare dopo una soluzione libera non equivale in generale a risolvere il problema vincolato. |
| Soluzione locale distribuita | Aggiornamenti di gradiente proiettato con passi controllati | Stime versionate, ritardi di messaggio limitati e monitoraggio della convergenza. |

Queste sono applicazioni proposte dei metodi di [Boyd e Vandenberghe, *Convex Optimization*](https://web.stanford.edu/~boyd/cvxbook/), non una garanzia che l'intero problema acustico sia convesso. A grafo e pesi fissati, un aggiornamento è $\boldsymbol\delta^{n+1}=\Pi_{\mathcal F}(\boldsymbol\delta^n-\eta\nabla J)$, dove $\mathcal F$ contiene i vincoli. Per il quadratico sincrono è sufficiente $0<\eta<2/\lambda_{\max}(\mathsf{L}+\Gamma)$; la stessa condizione da sola non garantisce stabilità con messaggi arbitrariamente obsoleti o topologia variabile. Un'iterazione numerica non è un comando immediato al DAC.

### 46.5 Passo 5 — Appianare o dilatare il campo desiderato fra zone

Finora $\psi_k$ era fissato. Per adattarlo introduciamo $\psi_k=\psi_k^0+v_k$, dove $\psi^0$ è il campo di riferimento (§4) e $v_k$ la deformazione cercata. Su una griglia di ascolto con archi $\mathcal E_X$ proponiamo:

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

Ogni termine ha uno scopo distinto:

1. Il primo avvicina gli arrivi reali agli appuntamenti assegnati alle zone.
2. Il secondo evita deformazioni molto diverse fra celle vicine; riducendone il peso dove le misure lo giustificano si permette più adattamento locale.
3. Il terzo conserva il campo di riferimento e, con ancoraggi adeguati, impedisce che tutto il sistema trasli liberamente nel tempo.
4. Il quarto limita la variazione rispetto alla soluzione precedente; la traiettoria udibile resta comunque regolata da §47.

I pesi $a_{kl}$ tengono conto della discretizzazione e della distanza fra celle; i coefficienti vanno normalizzati coerentemente prima di confrontarli. Con pesi, correzioni di banda e assegnazioni fissati, i residui sono affini nelle incognite: si risolve un quadratico sparso. Si possono aggiungere limiti lineari su $v_k$, sui delay realizzabili e sulle differenze fra celle, ad esempio $|\psi_l-\psi_k|\le g_{\max}\|\mathbf{x}_l-\mathbf{x}_k\|$, con $g_{\max}$ budget progettuale in s/m. Non è una nuova legge sulla velocità del suono.

Si può risolvere il sistema congiunto oppure alternare un passo su $\delta$ e uno su $\psi$, a pesi congelati, controllando costo e fattibilità. Copertura, gain e pesi vengono rivisti in un ciclo esterno più lento, con isteresi e confronti sulla stessa finestra di misura. Cambiarli tutti in ogni iterazione può produrre oscillazioni e non gode automaticamente delle proprietà del singolo quadratico.

«Appianare» significa ridurre la variazione degli appuntamenti fra zone; «dilatare» significa distribuire quella variazione su più spazio. Entrambe sono richieste al campo sintetizzato da più casse. Non cambiano i tempi di viaggio dei singoli percorsi né consentono arrivi anteriori a quanto buffer, hardware ed emissioni rendono possibile. Un target resta un compromesso verificato mediante il campo complesso di §18.

### 46.6 Passo 6 — Distinguere spostamento del confine e larghezza della zona coerente

Per due casse ferme, con correzioni di banda fisse:

$$
\Delta t_{ij,b}(\mathbf{x})=\delta_i-\delta_j
+\epsilon_{i,b}-\epsilon_{j,b}
+\tau_{i,b}(\mathbf{x})-\tau_{j,b}(\mathbf{x}).
$$

Cambiare i delay aggiunge una costante e **sposta** la superficie $\Delta t=0$. Non modifica direttamente il suo gradiente spaziale. Lungo una coordinata locale $s$ normale al confine sulla superficie di ascolto, con gradiente non nullo, la semilarghezza della regione $|\Delta t|<\varepsilon_t$ è approssimativamente:

$$
w_{\mathrm{half}}\simeq
\frac{\varepsilon_t}{|\partial\Delta t/\partial s|}.
$$

Sul segmento 1D di §7, $\partial\Delta t/\partial x=2/c$: la larghezza totale è $c\varepsilon_t$, indipendente dai delay finché la regione non è tagliata dagli estremi del segmento. Con $c=343.2$ m/s e tolleranza 1 ms, è appena 34.32 cm. Spostando $\delta_j-\delta_i$ di 10 ms si sposta il centro di 1.716 m, senza allargare quella regione.

Per ottenere un raccordo utile più ampio si possono coinvolgere altre casse, cambiare responsabilità per banda, attenuare contributi incompatibili o scegliere una zona con geometria più favorevole. Una tolleranza temporale maggiore amplia matematicamente la zona ma peggiora il requisito; non è un miglioramento gratuito. La zona in cui prevale una cassa può essere molto più ampia della zona in cui due casse sono realmente coerenti. Ai punti di gradiente nullo l'approssimazione lineare non vale e si valuta direttamente la mappa.

### 46.7 Passo 7 — Verificare il piano prima di trasformarlo in suono

Per ogni candidato si verificano: arrivi per banda e relativa incertezza, fase nei crossover, attenuazione, latenza disponibile e copertura dei punti ascoltati. Una condizione conservativa è $|\widehat{\Delta t}|+\kappa\sigma_{\Delta t}\le\varepsilon_t$, dichiarando come si stima l'incertezza e senza sommare come indipendenti errori di clock correlati. Un errore sotto soglia solo nella stima centrale non basta.

La causalità va verificata per ogni evento: se $T_i^{\mathrm{ready}}(u)$ è l'istante sul riferimento in cui il contenuto è pronto e $L_i^{\mathrm{out}}$ la latenza dalla consegna al DAC all'emissione, allora $T_0+u+\delta_i\ge T_i^{\mathrm{ready}}(u)+L_i^{\mathrm{out}}+M_i$, con margine $M_i$. Il buffer impone anche un limite superiore. Un offset negativo rispetto a $T_0$ è ammissibile solo se il contenuto è già disponibile in anticipo; non è un'emissione prima di averlo ricevuto. L'ancoraggio del grafo deve rispettare questi intervalli e l'epoca della sessione.

Il risultato del solver è un **target** $(\boldsymbol\delta^*,\boldsymbol\epsilon^*,\mathbf V_c^*)$. Il passo successivo calcola una traiettoria raggiungibile dal piano effettivamente in riproduzione. Target non fattibili, misura insufficiente o solver scaduto mantengono l'ultimo piano valido oppure riducono il contributo della cassa coinvolta.

---

<a id="raccordo-senza-salti"></a>

## 47. Dal nuovo delay alla riproduzione continua, senza skip

### 47.1 Tre correzioni diverse, un solo cursore del contenuto

Occorre distinguere:

| Grandezza | Cosa corregge | Come entra nel sistema |
| --- | --- | --- |
| Offset del clock | Conversione fra orologi | Scheduling; aggiornare la stima non deve saltare il cursore del contenuto. |
| Drift del clock audio | DAC che consuma campioni troppo velocemente o lentamente | Rapporto nominale di resampling continuamente stimato. |
| Nuovo delay acustico | Cambiamento del campo e delle zone | Piccola variazione temporanea della velocità del contenuto fino al nuovo ritardo. |

Il sample rate hardware può rimanere fisso. Cambia il punto del contenuto letto a ogni campione di output, tramite interpolazione/resampling. La lettura frazionaria evita di spostarsi bruscamente fra indici interi; qualità e costo del filtro vanno misurati ([Julius O. Smith — Delay-Line and Signal Interpolation](https://www.dsprelated.com/freebooks/pasp/Delay_Line_Signal_Interpolation.html)).

### 47.2 Derivazione del verso corretto: quando accelerare e quando rallentare

Sia $t$ il tempo di emissione riferito a $T_0$, e $u_i(t)$ il tempo del contenuto effettivamente emesso. Definiamo il ritardo comune realizzato $d_i^{\mathrm{play}}(t)$:

$$
u_i(t)=t-d_i^{\mathrm{play}}(t).
$$

Qui $d_i^{\mathrm{play}}$ è un tempo, distinto dalla distanza $d_i(\mathbf{x})$ di §2. A regime vale $d_i^{\mathrm{play}}=\delta_i$. Durante una transizione il delay dell'evento $u$ è quello valutato al suo istante di emissione, non un nuovo offset applicato istantaneamente a tutto il buffer.

Derivando rispetto al tempo:

$$
\boxed{r_i(t)=\frac{du_i}{dt}=1-\dot d_i^{\mathrm{play}}(t)}.
$$

- Se bisogna **ridurre** il delay, $\dot d^{\mathrm{play}}<0$ e $r>1$: si accelera leggermente.
- Se bisogna **aumentare** il delay, $\dot d^{\mathrm{play}}>0$ e $r<1$: si rallenta leggermente.
- Raggiunto il target, $\dot d^{\mathrm{play}}=0$ e $r=1$: resta soltanto la compensazione del drift hardware.

Con $r>0$ e cursore continuo non si eseguono seek, duplicazioni di blocchi o salti improvvisi di contenuto. Si cambia gradualmente la durata della porzione riprodotta. Un delay variabile produce però una variazione di frequenza: per una sinusoide $f_{\mathrm{out}}=f_{\mathrm{in}}r$ ([Julius O. Smith — Doppler Simulation](https://www.dsprelated.com/freebooks/pasp/Doppler_Simulation.html)). «Senza click» non significa automaticamente «impercettibile» o «in fase con i vicini».

### 47.3 Pianificare una traiettoria con limiti di velocità e accelerazione

Per un cambiamento da $d_0$ a $d_1$ che inizia e termina a velocità nominale, una possibile rampa è:

$$
d^{\mathrm{play}}(t)=d_0+(d_1-d_0)P(v),
\quad v=(t-t_s)/H,\quad 0\le v\le1,
$$

$$
P(v)=10v^3-15v^4+6v^5,
\quad P'(v)=30v^2(1-v)^2.
$$

Fuori dall'intervallo la traiettoria resta rispettivamente a $d_0$ o $d_1$. Posizione, velocità e accelerazione del delay si raccordano agli estremi. Il massimo di $P'$ è $15/8$ e quello di $|P''|$ è $10\sqrt3/3$. Quindi, imponendo $|r-1|\le r_{\max}<1$ e $|\dot r|\le a_{\max}$:

$$
\boxed{H\ge\frac{15|d_1-d_0|}{8r_{\max}}},
\qquad
\boxed{H\ge\sqrt{\frac{10\sqrt3\,|d_1-d_0|}{3a_{\max}}}}.
$$

$r_{\max}$ è adimensionale, $a_{\max}$ è in s$^{-1}$, $H$ è in secondi. Come esempio di calcolo, non soglia percettiva universale: correggere 12 ms con deviazione massima dello 0.1% richiede almeno **22.5 s con questa rampa**, eventualmente di più per accelerazione, buffer o coerenza. La semplice stima $|\Delta d|/r_{\max}=12$ s presupporrebbe di restare sempre al limite e non include i raccordi.

Il nuovo piano parte dallo stato **realizzato**, non dal target precedente. Se arriva a transizione iniziata, la quintica sopra non può essere riavviata come se la velocità fosse zero: si conserva il piano in corso fino a un raccordo valido oppure si calcola un polinomio con posizione e derivate iniziali correnti, verificandone nuovamente tutti i limiti. È vietato sostituire il delay con $d_1$ direttamente nel callback.

Per seguire un target in movimento serve anche che la sua variazione sostenuta sia compatibile con il limite: $|\dot\delta_i^*|\le r_{\max}$ è una condizione necessaria per il tracking con questo meccanismo. Un percorso che varia di 1 m/s richiede circa $1/343.2\simeq0.00291$ s/s di compensazione: supera il limite illustrativo dello 0.1%. Più capacità di calcolo non elimina questo limite acustico; si rivedono velocità consentita, copertura o partecipazione della cassa.

Le sei bande seguono la stessa variazione comune. Le eventuali $\epsilon_{i,b}$ restano ferme durante il riaggancio ordinario; se devono cambiare si pianifica un aggiornamento congiunto, controllando il limite fra bande per tutta la traiettoria.

### 47.4 Comporre drift e variazione acustica senza contare due volte il delay

Definiamo il drift del DAC come $\rho_i=f_{\mathrm{out},i}^{\mathrm{actual}}/f_{\mathrm{out}}^{\mathrm{nominal}}-1$. Se $f_{\mathrm{src}}$ è il sample rate del programma, il numero di campioni sorgente consumati per campione di output è:

$$
\boxed{R_i(t)=
\frac{f_{\mathrm{src}}}{f_{\mathrm{out}}^{\mathrm{nominal}}}
\frac{1-\dot d_i^{\mathrm{play}}(t)}{1+\rho_i}}.
$$

Con sample rate nominali uguali e delay fisso si ritrova $R_i=1/(1+\rho_i)$ di §28. Un DAC veloce richiede meno contenuto per campione hardware; il fattore acustico si moltiplica, non sostituisce la disciplina del clock. Il drift del clock monotono e quello del DAC vanno stimati tramite la relazione fra timestamp hardware e contatore dei frame: non sono necessariamente lo stesso oscillatore.

Una sola mappatura contenuto→output governa il cursore frazionario e la sua fase. Non si applica lo stesso $\delta_i$ sia come seek nel buffer sia come ulteriore linea di ritardo. La latenza algoritmica comune del filtro entra una volta sola nella compensazione di output dello scheduler.

### 47.5 Vincoli di buffer, vicini e qualità del suono

Siano $u_{\min}$ e $u_{\max}$ gli estremi del contenuto già decodificato e ancora trattenuto, e $m_-,m_+$ i margini del filtro. Per tutta la transizione:

$$
u_{\min}+m_-\le u_i(t)\le u_{\max}-m_+.
$$

Accelerare consuma la riserva futura; rallentare richiede di trattenere più passato. La previsione usa throughput conservativo e jitter: il look-ahead aiuta ma non rende infinita la memoria. Un campione mancante non viene recuperato aumentando ulteriormente la velocità. Se il piano non è sostenibile si riduce il contributo, si ricostituisce il buffer e si rientra con un piano valido; in un guasto prolungato la continuità assoluta non è garantibile.

Le casse vicine non devono riagganciarsi ignorandosi. Per percorsi fissi, il microfono $k$ all'istante di ricezione $t$ sente contenuto approssimativamente indicizzato da:

$$
u_{ikb}^{\mathrm{heard}}(t)=
u_i(t-\tau_{ikb}-\epsilon_{i,b}).
$$

Si confrontano queste traiettorie ai rispettivi **tempi di emissione**, non i delay di due casse allo stesso istante di controllo. Il planner controlla lo scarto di contenuto e, dove necessario, la differenza di velocità nelle sovrapposizioni. Derive diverse durante la correzione possono produrre battimenti o comb filtering. Se il raccordo non mantiene la tolleranza si allunga la transizione, si coordina un gruppo oppure si attenua temporaneamente una delle sorgenti. Per percorsi in movimento si aggiorna anche la mappa di propagazione.

Il semplice resampling cambia leggermente intonazione; la variazione in cent è $1200\log_2 r$. WSOLA o phase vocoder possono cambiare durata cercando di preservare l'intonazione, ma hanno costi, latenze e artefatti propri ([Driedger e Müller — TSM toolbox e pubblicazione DAFx](https://www.audiolabs-erlangen.de/resources/MIR/TSMtoolbox/)). Preservare l'intonazione non garantisce identica forma d'onda o fase tra dispositivi: algoritmi indipendenti richiedono una validazione specifica prima di usarli su sorgenti acusticamente sovrapposte.

---

<a id="calcolo-distribuito"></a>

## 48. Calcolo in tempo reale e aiuto del server

### 48.1 Distribuire il lavoro secondo la sua scadenza

| Livello | Esegue | Output |
| --- | --- | --- |
| Callback audio locale | Lettura interpolata, filtri preallocati, traiettoria già approvata | Campioni con deadline hardware. Nessuna attesa di rete, lock bloccante o allocazione per blocco. |
| Controllo locale | Stima clock/DAC, verifica buffer e scadenze, applicazione dei piani | Stato realizzato e disponibilità a una transizione. |
| Analisi acustica locale | Pilot, correlazione, FFT, primi arrivi e confidenza | Misure derivate; il microfono grezzo resta sul dispositivo. |
| Solver locale o su DJ/server | Grafo, minimi quadrati vincolati, zone, pianificazione di transizioni | Proposta versionata con istanti di validità e attivazione futuri. |

Con blocchi da $N_f$ campioni a $f_s$, il budget del callback è $N_f/f_s$: per 128 campioni a 48 kHz è circa 2.67 ms. È una deadline, non il tempo da spendere interamente nei calcoli. FFT e solver hanno budget separati, misurati anche su dispositivi lenti e sotto carico; frequenza di aggiornamento, dimensione della griglia e numero di iterazioni si adattano alle capacità dichiarate in $\mathcal K_i$.

Un'iterazione del grafo sparso costa circa $O(|E|+N)$; con $I$ iterazioni il costo del solve è $O(I(|E|+N))$, non semplicemente $O(N)$. Il modello multibanda e la griglia aggiungono il numero di osservazioni attive; mantenere $K$ e $B$ limitati riduce il costo per iterazione, non garantiscono un numero costante di iterazioni. Si riusa la soluzione precedente, si arresta per residuo o budget e si pubblica solo una soluzione fattibile. Il calcolo della mappa e le FFT non sono inclusi in questa stima.

### 48.2 Il server propone, il dispositivo verifica ed esegue

Un server può aggregare residui temporali, intervalli di fattibilità, stime di clock, relazioni fra peer e identificatori di zona grossolani. Può risolvere un grafo o coordinare gruppi senza ricevere coordinate precise, mappa 3D dettagliata o audio dei microfoni. Relazioni acustiche e loro granularità devono essere valutate per la privacy prima di definire un nuovo contratto; un helper cloud non ottiene automaticamente accesso a tutti i dati locali.

Il supporto al calcolo non rende il server un'autorità temporale: quella scelta resta separata, come in PROTOCOL.md §5. Ogni dispositivo esegue contro il proprio clock audio disciplinato; una risposta cloud tardiva non decide quando far partire un campione. Il funzionamento locale conserva un piano valido quando il server è assente.

Una proposta futura dovrebbe indicare almeno: versione della configurazione di partenza, epoca del riferimento, timestamp delle misure, target e vincoli, traiettoria o parametri per calcolarla, intervallo di validità e attivazione su clock di riferimento. Il dispositivo conferma solo dopo aver verificato buffer, hardware, confidenza e continuità rispetto allo stato realizzato. Rifiuta piani scaduti, riferimenti non riconosciuti e target non raggiungibili. Sono requisiti di progetto, non nuovi campi già disponibili nel protocollo v0.

Per un handoff di gruppo si raccolgono le disponibilità e si programma l'attivazione con margine. Conferme e versioni riducono i conflitti, ma una rete soggetta a partizioni non garantisce che tutti applichino sempre lo stesso piano. Si valuta anche il caso di un vicino rimasto al vecchio piano e si conserva una sorgente di riferimento oppure si attenuano i contributi non confermati. La perdita di un messaggio non deve causare un salto del cursore.

### 48.3 Ciclo completo con budget finito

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

Il controllo osserva il residuo **dopo** una finestra di assestamento compatibile con propagazione, filtro e misura. Deadband commisurata all'incertezza, limiti alle variazioni e isteresi evitano di inseguire il rumore. Anche il numero di cambi di piano al secondo va limitato: una successione di target sempre nuovi può impedire qualunque riaggancio.

---

<a id="esempi-e-verifiche"></a>

## 49. Esempi numerici e verifiche da portare nel simulatore

### 49.1 Due casse a quote diverse

Usiamo $c=343.2$ m/s costante, correzioni di banda nulle e percorso diretto libero. Le coordinate sono un esempio sintetico locale:

| Elemento | Posizione in m | Distanza dal microfono | Tempo di propagazione |
| --- | --- | --- | --- |
| Cassa A | $(0,0,0)$ | $\sqrt{404}\simeq20.100$ m | 58.566 ms |
| Cassa B | $(30,0,4)$ | $\sqrt{104}\simeq10.198$ m | 29.715 ms |
| Microfono | $(20,0,2)$ | — | — |

Scegliamo $\delta_A=0$ e $\delta_B\simeq28.851$ ms. Lo stesso evento arriva da entrambe a circa 58.566 ms dall'epoca di emissione di A. Se una nuova misura, dopo controllo di clock e hardware, mostra B in ritardo di 3 ms rispetto ad A, il target di B diminuisce di 3 ms. B deve quindi **accelerare temporaneamente**, non rallentare. Il planner controlla prima che il nuovo equilibrio e il percorso di transizione siano accettabili anche negli altri punti della zona.

### 49.2 Tre casse con misure incompatibili

Riprendiamo i vincoli 40, 20 e 50 ms di §46.4, con pesi uguali, nessun prior e $\delta_C=0$. Espresse le incognite in ms, il costo è proporzionale a $(\delta_A-\delta_B-40)^2+(\delta_B-20)^2+(\delta_A-50)^2$. Annullando le due derivate si ottiene:

$$
2\delta_A-\delta_B=90,\qquad -\delta_A+2\delta_B=-20.
$$

Il minimo quadratico dà:

$$
\delta_A=53.333\ldots\,\mathrm{ms},\qquad
\delta_B=16.666\ldots\,\mathrm{ms},\qquad
\delta_C=0.
$$

I residui di A−B, B−C e A−C sono rispettivamente −3.333, −3.333 e +3.333 ms. Se la tolleranza è 1 ms, il solver ha trovato il minimo ma **non un allineamento accettabile**. Il sistema deve individuare misure errate, modificare le sovrapposizioni o dichiarare il target non raggiungibile.

### 49.3 Recuperare 12 ms senza salto

Per diminuire il delay di 12 ms con la rampa quintica, $r_{\max}=0.001$ e $H=22.5$ s, la velocità parte da 1, raggiunge 1.001 a metà e torna a 1. La variazione massima d'intonazione del resampling semplice è circa +1.73 cent; non è una garanzia di impercettibilità. L'integrale della velocità in eccesso restituisce esattamente 12 ms di contenuto recuperato. Per aumentare il delay di 12 ms il verso è opposto e la velocità minima è 0.999. Entrambi i casi devono soddisfare anche accelerazione, buffer e vincoli con i vicini.

### 49.4 Casi di verifica richiesti prima dell'implementazione nelle app

| Caso | Risultato da verificare |
| --- | --- |
| Distanze uguali, clock corretti | Nessuna compensazione differenziale; nessuna deriva del cursore. |
| Un punto in campo libero | Recupero esatto della formula $(D-d_i)/c$ e dei segni dei ritardi. |
| Collina, sorgente verticale, ostacolo | Uso delle quote e delle mappe per banda; nessuna assunzione di distanza lungo il terreno. |
| Grafo con ciclo incoerente | Residuo esplicito; il minimo numerico non viene dichiarato coerente se supera la tolleranza. |
| Grafo disconnesso che si ricongiunge | Ancoraggi distinti e raccordo graduale, senza cambio istantaneo di epoca. |
| Misure vecchie o rumorose | Riduzione dei pesi, verifica della versione e nessuna rincorsa al rumore. |
| Delay ±12 ms, con e senza drift DAC | Verso corretto della velocità, integrale della correzione e ritorno al rapporto nominale disciplinato. |
| Nuovo target a metà rampa | Continuità del cursore e delle derivate previste; rispetto dei limiti sull'intero nuovo piano. |
| Correzioni delle bande ai limiti | Vincolo fra qualunque coppia, inclusi crossover e tutta la transizione. |
| Riaggancio di casse sovrapposte | Scarto del contenuto ai tempi ritardati di ricezione, battimenti e fase valutati lungo il raccordo. |
| Buffer quasi vuoto/pieno, messaggio perso, server assente | Nessun seek improvviso; piano valido conservato o contributo attenuato e reinserito. |
| Dispositivo lento o solver interrotto | Deadline audio rispettata; ultimo piano fattibile, memoria limitata, zero attese nel callback. |

Questa tabella è un piano di verifica futuro. Gli esempi aritmetici possono essere controllati separatamente; non dimostrano stabilità percettiva, convergenza distribuita o funzionamento su hardware reale.
