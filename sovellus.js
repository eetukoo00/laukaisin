// =====================================================================
//  Etälaukaisin – web-sovellus
//  Kartta (MML maastokartta), laitteen ja oman GPS-sijainnin näyttö,
//  laukaisu ja komennot netin (MQTT, EMQX) kautta. Laiteohjelmisto v0.2.
// =====================================================================
'use strict';

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------
//  Asetukset (localStorage)
// ---------------------------------------------------------------------
const OLETUS = {
  pin: '', mmlAvain: '',
  mqttOsoite: 'p8ada172.aka.eu-central-1.emqxsl.com', mqttKayttaja: '', mqttSalasana: '', laiteId: '',   // ei yhteisiä oletustunnuksia: jokaisella omat
  kanava: 'netti', karttataso: 0,
  laite: null,         // viimeisin tunnettu laitteen tila {lat, lon, ...}
  reitti: [],          // laitteen kulkema reitti [[lat, lon, aika_ms], ...]
  seurantaS: 0,        // laitteen ilmoittama seurantaväli (s), 0 = pois
};

// MML:n avoimen rajapinnan avain syötetään asetuksiin. Avainta ei kirjoiteta koodiin, koska repo on julkinen.
const mmlAvain = () => as.mmlAvain;

// Demotila: osoitteen perään ?demo. Simuloitu laite, mitään ei lähetetä.
const DEMO = new URLSearchParams(location.search).has('demo');
const AVAIN = DEMO ? 'etalaukaisin-demo' : 'etalaukaisin';
const DEMO_OLETUS = {
  pin: '1234', laiteId: 'demo',
  laite: { lukko: 120, auki: 75, lat: 62.2426, lon: 25.7473, akku: 86, lataus: false, signaali: 64, ankkuri: true, sat: 9 },
};

function lueAsetukset() {
  const pohja = DEMO ? { ...OLETUS, ...DEMO_OLETUS } : { ...OLETUS };
  try { return { ...pohja, ...JSON.parse(localStorage.getItem(AVAIN) || '{}') }; }
  catch { return pohja; }
}
function tallennaAsetukset() {
  try { localStorage.setItem(AVAIN, JSON.stringify(as)); } catch { /* yksityinen tila */ }
}
const as = lueAsetukset();
// Vanhan (HiveMQ / vetoliina) version asetukset nykyisiin
if (!DEMO && (as.laiteId === 'liina1' || /hivemq/i.test(as.mqttOsoite || ''))) {
  as.laiteId = ''; as.mqttOsoite = OLETUS.mqttOsoite; as.mqttKayttaja = ''; as.mqttSalasana = '';
}

// ---------------------------------------------------------------------
//  Ilmoitukset ja vastaukset
// ---------------------------------------------------------------------
let ilmoitusAjastin;
function ilmoita(teksti) {
  const el = $('ilmoitus');
  el.textContent = teksti;
  el.classList.add('nakyy');
  clearTimeout(ilmoitusAjastin);
  ilmoitusAjastin = setTimeout(() => el.classList.remove('nakyy'), 3500);
}
function vastaus(teksti, laji = '') {
  const el = $('vastaus');
  el.textContent = teksti;
  el.className = 'vastaus ' + laji;
}

// ---------------------------------------------------------------------
//  Kartta
// ---------------------------------------------------------------------
const kartta = L.map('kartta', { zoomControl: false, attributionControl: true })
  .setView([64.5, 26.0], 5);

const MML_ATTR = '&copy; <a href="https://www.maanmittauslaitos.fi/" target="_blank">Maanmittauslaitos</a>';
const TASOT = [
  { nimi: 'Maastokartta', mml: 'maastokartta', tiedosto: 'png' },
  { nimi: 'Ilmakuva', mml: 'ortokuva', tiedosto: 'jpg' },
  { nimi: 'Taustakartta', mml: 'taustakartta', tiedosto: 'png' },
];

let pohjataso;
function asetaPohjataso() {
  if (pohjataso) kartta.removeLayer(pohjataso);
  const t = TASOT[as.karttataso % TASOT.length];
  if (mmlAvain()) {
    const url = `https://avoin-karttakuva.maanmittauslaitos.fi/avoin/wmts/1.0.0/${t.mml}/default/WGS84_Pseudo-Mercator/{z}/{y}/{x}.${t.tiedosto}?api-key=${encodeURIComponent(mmlAvain())}`;
    pohjataso = L.tileLayer(url, { maxZoom: 19, maxNativeZoom: 16, attribution: MML_ATTR });
  } else {
    pohjataso = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap',
    });
  }
  pohjataso.addTo(kartta);
  return mmlAvain() ? t.nimi : 'OpenStreetMap (lisää MML-avain asetuksista)';
}
asetaPohjataso();

const laiteKuvake = L.divIcon({
  className: '', iconSize: [34, 34], iconAnchor: [17, 17],
  html: '<div class="merkki-laite"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"><path d="M12 3v14M5 12a7 7 0 0 0 14 0M8 6h8"/></svg></div>',
});
const omaKuvake = L.divIcon({ className: '', iconSize: [18, 18], iconAnchor: [9, 9], html: '<div class="merkki-oma"></div>' });

let laiteMerkki = null, omaMerkki = null, omaTarkkuus = null, valiViiva = null;
let omaSijainti = null;
let reittiViiva = null;
const REITTI_MAX = 500;

function piirraReitti() {
  const pisteet = (as.reitti || []).map((p) => [p[0], p[1]]);
  if (!reittiViiva) reittiViiva = L.polyline(pisteet, { color: '#f2c14e', weight: 3, opacity: .9 }).addTo(kartta);
  else reittiViiva.setLatLngs(pisteet);
}
function lisaaReittiin(lat, lon) {
  if (!Array.isArray(as.reitti)) as.reitti = [];
  as.reitti.push([lat, lon, Date.now()]);
  if (as.reitti.length > REITTI_MAX) as.reitti.splice(0, as.reitti.length - REITTI_MAX);
  piirraReitti();
}
let ensimmainenKohdistus = true;

function piirraLaite() {
  const l = as.laite;
  if (!l || l.lat == null) return;
  const p = [l.lat, l.lon];
  if (!laiteMerkki) {
    laiteMerkki = L.marker(p, { icon: laiteKuvake, zIndexOffset: 1000 }).addTo(kartta);
    laiteMerkki.on('click', () => {
      laiteMerkki.bindPopup(laitePopup()).openPopup();
    });
  } else laiteMerkki.setLatLng(p);
  paivitaEtaisyys();
}

function laitePopup() {
  const l = as.laite;
  const aika = l.gpsAika ? ' · ' + suhteellinenAika(l.gpsAika) : '';
  const nav = `https://www.google.com/maps/dir/?api=1&destination=${l.lat},${l.lon}`;
  return `<b>Laite</b>${aika}<br>${l.lat.toFixed(5)}, ${l.lon.toFixed(5)}<br>` +
    `<a href="${nav}" target="_blank" rel="noopener">Navigoi tänne →</a>`;
}

function paivitaEtaisyys() {
  const l = as.laite;
  if (!l || l.lat == null || !omaSijainti) { $('tEtaisyys').textContent = '–'; return; }
  const m = kartta.distance(omaSijainti, [l.lat, l.lon]);
  $('tEtaisyys').textContent = m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',')} km`;
  const viiva = [omaSijainti, [l.lat, l.lon]];
  if (!valiViiva) valiViiva = L.polyline(viiva, { color: '#e5484d', weight: 2, dashArray: '6 6', opacity: .8 }).addTo(kartta);
  else valiViiva.setLatLngs(viiva);
}

function kohdistaLaitteeseen() {
  const l = as.laite;
  if (!l || l.lat == null) { ilmoita('Laitteen sijaintia ei vielä tiedetä. Paina "Hae sijainti".'); return false; }
  kartta.setView([l.lat, l.lon], Math.max(kartta.getZoom(), 14));
  return true;
}

// Oma sijainti puhelimen GPS:stä
function aloitaOmaSijainti() {
  if (!('geolocation' in navigator)) return;
  navigator.geolocation.watchPosition((pos) => {
    omaSijainti = [pos.coords.latitude, pos.coords.longitude];
    if (!omaMerkki) {
      omaTarkkuus = L.circle(omaSijainti, { radius: pos.coords.accuracy, color: '#3d8bfd', weight: 1, fillOpacity: .12 }).addTo(kartta);
      omaMerkki = L.marker(omaSijainti, { icon: omaKuvake }).addTo(kartta);
    } else {
      omaMerkki.setLatLng(omaSijainti);
      omaTarkkuus.setLatLng(omaSijainti).setRadius(pos.coords.accuracy);
    }
    // Demo: siirretään simuloitu laite noin 400 m päähän käyttäjästä
    if (DEMO && !as.demoSijoitettu) {
      as.demoSijoitettu = true;
      kasitteleTila({ lat: omaSijainti[0] + 0.0028, lon: omaSijainti[1] + 0.0045 });
      kartta.fitBounds([omaSijainti, [as.laite.lat, as.laite.lon]], { padding: [60, 60] });
    }
    if (ensimmainenKohdistus && !(as.laite && as.laite.lat != null)) {
      kartta.setView(omaSijainti, 14);
    }
    ensimmainenKohdistus = false;
    paivitaEtaisyys();
  }, (err) => {
    if (err.code === err.PERMISSION_DENIED) ilmoita('Salli sijainti selaimen asetuksista, niin näet oman paikkasi.');
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
}

$('naytaLaite').onclick = kohdistaLaitteeseen;
$('naytaOma').onclick = () => {
  if (omaSijainti) kartta.setView(omaSijainti, Math.max(kartta.getZoom(), 14));
  else ilmoita('Omaa sijaintia haetaan…');
};
$('karttatasoNappi').onclick = () => {
  as.karttataso = (as.karttataso + 1) % TASOT.length;
  tallennaAsetukset();
  ilmoita(asetaPohjataso());
};

// Alapaneelin korkeus karttanappien sijoittelua varten
new ResizeObserver(([e]) => {
  document.documentElement.style.setProperty('--alapaneeli', e.target.offsetHeight + 'px');
}).observe($('alapaneeli'));

// ---------------------------------------------------------------------
//  Laitteen tila
// ---------------------------------------------------------------------
function suhteellinenAika(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (isNaN(s)) return '';
  if (s < 60) return 'juuri nyt';
  if (s < 3600) return `${Math.round(s / 60)} min sitten`;
  if (s < 86400) return `${Math.round(s / 3600)} h sitten`;
  return new Date(iso).toLocaleDateString('fi-FI');
}

function naytaTila() {
  const l = as.laite || {};
  const ank = $('tAnkkuri');
  if (l.ankkuri == null) { ank.textContent = '–'; ank.className = ''; }
  else { ank.textContent = l.ankkuri ? 'Paikallaan' : 'IRTI'; ank.className = l.ankkuri ? 'hyva' : 'huono'; }
  const akku = $('tAkku');
  if (l.akku == null) { akku.textContent = l.usb ? 'USB' : '–'; akku.className = ''; }
  else {
    akku.textContent = `${l.akku} %${l.lataus ? ' ⚡' : ''}`;
    akku.className = l.akku < 20 ? 'huono' : '';
  }
  piirraLaite();
}

function kasitteleTila(data) {
  as.laite = { ...(as.laite || {}), ...data, vastaanotettu: new Date().toISOString() };
  tallennaAsetukset();
  naytaTila();
naytaSeuranta(as.seurantaS);
piirraReitti();
  paivitaYhteysTeksti();
  paivitaDemoNappi();
}

// Tekstiviestin linkki voi avata sovelluksen muodossa  #p=60.12345,24.12345
function lueSijaintiOsoitteesta() {
  const m = location.hash.match(/p=(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (!m) return;
  kasitteleTila({ lat: parseFloat(m[1]), lon: parseFloat(m[2]), gpsAika: new Date().toISOString() });
  history.replaceState(null, '', location.pathname + location.search);
  kohdistaLaitteeseen();
  ilmoita('Laitteen sijainti päivitetty tekstiviestistä.');
}

// ---------------------------------------------------------------------
//  MQTT-yhteys
// ---------------------------------------------------------------------
let mqttAsiakas = null;
let laiteVerkossa = null;     // true / false / null (ei tiedossa)
let odottava = null;          // { komento, ajastin }

// Laite-ID päätyy MQTT-aiheeseen: jokerimerkit (+ #) ja kauttaviiva eivät kelpaa
const idKelpaa = (id) => /^[A-Za-z0-9_-]{1,64}$/.test(id || '');
const asetuksetValmiit = () => idKelpaa(as.laiteId) && !!as.mqttKayttaja && !!as.mqttSalasana;
const aihe = (osa) => `laukaisin/${as.laiteId}/${osa}`;

function asetaYhteys(valo, teksti) {
  $('yhteysValo').className = 'valo ' + valo;
  $('yhteysTeksti').textContent = teksti;
}
if (DEMO) {
  const m = document.createElement('b');
  m.className = 'demo-merkki';
  m.textContent = 'DEMO';
  $('yhteysPilleri').insertBefore(m, $('yhteysValo'));

  // "Aloita alusta" -nappi: palauttaa demon alkutilaan (ankkuri paikallaan, alkuperäinen sijainti)
  const n = document.createElement('button');
  n.id = 'demoPalauta';
  n.className = 'demo-palauta';
  n.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>Aloita demo alusta';
  n.onclick = palautaDemo;
  $('vastaus').after(n);
}

function palautaDemo() {
  localStorage.removeItem(AVAIN);
  location.reload();
}

function paivitaDemoNappi() {
  const n = document.getElementById('demoPalauta');
  if (n) n.classList.toggle('korosta', as.laite?.ankkuri === false);
}
paivitaDemoNappi();

function paivitaYhteysTeksti() {
  if (!mqttAsiakas) { asetaYhteys('virhe', 'Nettiyhteyttä ei ole asetettu'); return; }
  if (laiteVerkossa === 'estetty') { asetaYhteys('virhe', 'Ei oikeutta tähän laitteeseen'); return; }
  if (!mqttAsiakas.connected) { asetaYhteys('odottaa', 'Yhdistetään palvelimeen…'); return; }
  const paiv = as.laite?.aika ? ' · ' + suhteellinenAika(as.laite.aika) : '';
  if (laiteVerkossa === 'gps') asetaYhteys('odottaa', 'Laite hakee GPS-sijaintia…');
  else if (laiteVerkossa === true) asetaYhteys('ok', 'Laite verkossa' + paiv);
  else if (laiteVerkossa === false) asetaYhteys('virhe', 'Laite ei ole verkossa' + paiv);
  else asetaYhteys('odottaa', 'Odotetaan laitetta…');
}
setInterval(paivitaYhteysTeksti, 30000);

function yhdistaMqtt() {
  if (mqttAsiakas) { mqttAsiakas.end(true); mqttAsiakas = null; }
  laiteVerkossa = null;
  if (DEMO) {
    mqttAsiakas = { connected: true, end() {} };
    laiteVerkossa = true;
    kasitteleTila({ aika: new Date().toISOString() });
    return;
  }
  if (!as.mqttOsoite || !asetuksetValmiit()) { paivitaYhteysTeksti(); return; }

  const osoite = as.mqttOsoite.includes('://') ? as.mqttOsoite : `wss://${as.mqttOsoite}:8084/mqtt`;
  mqttAsiakas = mqtt.connect(osoite, {
    username: as.mqttKayttaja || undefined,
    password: as.mqttSalasana || undefined,
    clientId: 'web-' + Math.random().toString(16).slice(2, 10),
    reconnectPeriod: 4000,
    connectTimeout: 15000,
    clean: true,
  });
  paivitaYhteysTeksti();

  mqttAsiakas.on('connect', () => {
    const asiakas = mqttAsiakas;
    asiakas.subscribe(aihe('tila'), { qos: 1 }, (virhe, luvat) => {
      if (asiakas !== mqttAsiakas) return;
      if (virhe || (luvat || []).some((l) => l.qos >= 128)) {
        asiakas.end(true);
        laiteVerkossa = 'estetty'; paivitaYhteysTeksti();
        vastaus('Tunnuksella ei ole oikeutta tähän laitteeseen. Tarkista laite-ID ja käyttäjä.', 'virhe');
      }
    });
    paivitaYhteysTeksti();
  });
  mqttAsiakas.on('reconnect', paivitaYhteysTeksti);
  mqttAsiakas.on('offline', paivitaYhteysTeksti);
  mqttAsiakas.on('error', (e) => {
    const auth = /auth|Not authorized|Bad User|password/i.test(e.message || '');
    asetaYhteys('virhe', auth ? 'Väärä käyttäjä tai salasana' : 'Palvelinvirhe');
    if (auth) mqttAsiakas.end(true);
  });
  mqttAsiakas.on('message', (topic, payload) => {
    if (topic !== aihe('tila')) return;
    const teksti = payload.toString();
    if (teksti === 'offline') { laiteVerkossa = false; paivitaYhteysTeksti(); return; }   // laitteen testamentti
    let m; try { m = JSON.parse(teksti); } catch { return; }
    if (m.tyyppi === 'tila') {
      if (!m.online) { laiteVerkossa = false; paivitaYhteysTeksti(); return; }
      laiteVerkossa = true;                            // tilaviesti tulee vain yhteyden ollessa auki: GPS-haku on ohi
      if (m.seuranta_s != null) naytaSeuranta(m.seuranta_s);
      kasitteleTila({
        akku: m.akku >= 0 ? m.akku : null, usb: !!m.usb, lataus: !!m.lataa,
        ankkuri: !!m.ankkuri, signaali: m.signaali, aika: new Date().toISOString(),
        lukko: m.lukko ?? null, auki: m.auki ?? null,
      });
      latausTila(m.latausmoodi_s);
      if (odottava && odottava.komento === 'TILA') {     // TILA-komennon vastaus on itse tilaviesti
        const akku = m.akku >= 0 ? `${m.akku} %` : (m.usb ? 'USB' : '–');
        kasitteleVastaus({ komento: 'TILA', ok: true,
          teksti: `Tila päivitetty: akku ${akku}, signaali ${m.signaali} %, ankkuri ${m.ankkuri ? 'paikallaan' : 'irti'}` });
      }
    } else if (m.tyyppi === 'vastaus') {
      if (m.komento === 'SIJAINTI' && m.ok) {          // GPS-haku alkoi, laite katkaisee yhteyden hetkeksi
        laiteVerkossa = 'gps'; paivitaYhteysTeksti();
        vastaus(m.viesti);
        return;
      }
      laiteVerkossa = true; paivitaYhteysTeksti();     // myös "Paikkaa ei saatu": laite on palannut verkkoon
      kasitteleVastaus({ komento: m.komento, teksti: m.viesti, ok: m.ok });
    } else if (m.tyyppi === 'sijainti') {
      laiteVerkossa = true;
      lisaaReittiin(+m.lat, +m.lon);
      kasitteleTila({ lat: m.lat, lon: m.lon, gpsAika: new Date().toISOString(), aika: new Date().toISOString() });
      if (m.seuranta) {                                   // seurannan automaattinen paikka: ei värinää eikä kohdistusta
        const klo = new Date().toLocaleTimeString('fi-FI', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        if (!odottava) vastaus(`Seuranta · paikka päivitetty klo ${klo}`, 'ok');
        return;
      }
      kasitteleVastaus({ komento: 'SIJAINTI', ok: true,
        teksti: `Sijainti (${m.hakuaika_s ?? '?'} s): ${(+m.lat).toFixed(5)}, ${(+m.lon).toFixed(5)}` });
    }
  });
}

function kasitteleVastaus(v) {
  latausVastaus(v);
  if (odottava) { clearTimeout(odottava.ajastin); odottava = null; }
  const virhe = v.ok != null ? !v.ok : /VIRHE|Väärä|ei saatu|EI havaita|ei ollut/i.test(v.teksti || '');
  vastaus(v.teksti, virhe ? 'virhe' : 'ok');
  if (v.komento === 'SIJAINTI' && !virhe) setTimeout(kohdistaLaitteeseen, 300);
  if (navigator.vibrate) navigator.vibrate(virhe ? [200, 100, 200] : 120);
}

// ---------------------------------------------------------------------
//  Demolaite: toimii kuten oikea laiteohjelmisto, mutta selaimessa
// ---------------------------------------------------------------------
let demoLataus;
function demoKomento(komento) {
  const l = as.laite;
  const k = komento.trim().toUpperCase();
  const nimi = k.split(' ')[0];
  const vastaa = (teksti, viive, muutos = {}) => setTimeout(() => {
    kasitteleTila({ ...muutos, aika: new Date().toISOString() });
    kasitteleVastaus({ komento: nimi, teksti });
  }, viive);

  if (nimi === 'LAUKAISE') {
    if (k.slice(8).trim() !== as.pin) return vastaa('Väärä koodi.', 1200);
    if (!l.ankkuri) return vastaa('Ankkuri ei ollut paikallaan. Salpa avattu varmuuden vuoksi.', 2000);
    return vastaa(`OK, ankkuri irti (yritys 1). Akku ${l.akku} %`, 2500,
      { ankkuri: false, akku: Math.max(5, l.akku - 1) });
  }
  if (nimi === 'SEURANTA') {
    const v = parseInt(k.slice(9), 10) || 0;
    return vastaa(v ? `Seuranta ${v} s välein (demossa ei liikettä)` : 'Seuranta pois', 1200);
  }
  if (nimi === 'LATAA') {
    if (k.slice(5).trim() !== as.pin) return vastaa('Väärä koodi.', 800);
    demoLataus = setTimeout(() => demoKomento(`LUKITSE ${as.pin}`), 31000);
    return vastaa('Salpa auki 30 s. Paina ankkuri pohjaan.', 1000, { ankkuri: false });
  }
  if (nimi === 'KULMAT') {
    const [, a, b, koodi] = k.split(' ');
    if (koodi !== as.pin) return vastaa('Väärä koodi.', 800);
    return vastaa(`Tallennettu: lukko ${a}, auki ${b}`, 800, { lukko: +a, auki: +b });
  }
  if (nimi === 'LUKITSE' && k.slice(7).trim() !== as.pin) return vastaa('Väärä koodi.', 800);
  if (nimi === 'LUKITSE') clearTimeout(demoLataus);
  if (nimi === 'LUKITSE') return vastaa('Lukittu. Ankkuri paikallaan.', 1800, { ankkuri: true });
  if (nimi === 'TILA') {
    return vastaa(`Akku ${l.akku} % (3,9${l.akku % 10} V). Signaali ${l.signaali} %. ` +
      `Ankkuri ${l.ankkuri ? 'paikallaan' : 'IRTI'}`, 1500);
  }
  if (nimi === 'SIJAINTI') {
    laiteVerkossa = 'gps';
    paivitaYhteysTeksti();
    // Laite "liikkuu" hieman, jotta päivitys näkyy kartalla
    const lat = l.lat + (Math.random() - 0.5) * 0.002;
    const lon = l.lon + (Math.random() - 0.5) * 0.004;
    return setTimeout(() => {
      laiteVerkossa = true;
      kasitteleTila({ lat, lon, sat: 8, gpsAika: new Date().toISOString(), aika: new Date().toISOString() });
      kasitteleVastaus({ komento: 'SIJAINTI', teksti: `Sijainti (6 s, 8 sat): ${lat.toFixed(6)}, ${lon.toFixed(6)}` });
    }, 6000);
  }
  return vastaa('Tuntematon komento. Kirjoita APUA.', 1000);
}

// ---------------------------------------------------------------------
//  Komentojen lähetys
// ---------------------------------------------------------------------
function lahetaNetti(komento) {
  if (!mqttAsiakas || !mqttAsiakas.connected) {
    vastaus('Ei yhteyttä palvelimeen. Tarkista puhelimen netti ja asetukset.', 'virhe');
    return false;
  }
  const odotusS = komento === 'SIJAINTI' ? 240 : 45;
  if (DEMO) demoKomento(komento);
  // Aikaleima: laite ei suorita yli minuutin vanhaa komentoa (esim. jonossa odottanutta laukaisua)
  else mqttAsiakas.publish(aihe('komento'), `${komento} T=${Math.floor(Date.now() / 1000)}`, { qos: 1 });
  if (odottava) clearTimeout(odottava.ajastin);
  const nimi = komento.split(' ')[0];
  odottava = {
    komento: nimi,
    ajastin: setTimeout(() => {
      odottava = null;
      if (laiteVerkossa === 'gps') { laiteVerkossa = false; paivitaYhteysTeksti(); }
      if (latausVaihe === 'odottaa') latausNayta('alku', 'Laite ei vastannut. Tarkista salvan asento ennen kuin jatkat.', 'virhe');
      vastaus('Laite ei vastannut. Se voi olla katveessa tai sammuksissa – komento ei jää jonoon.', 'virhe');
    }, odotusS * 1000),
  };
  vastaus(nimi === 'SIJAINTI' ? 'Laite hakee GPS-sijaintia (enintään 2 min)…' : 'Lähetetty, odotetaan kuittausta…');
  return true;
}

function laheta(komento) {
  return lahetaNetti(komento);
}
// Salpaa liikuttavat tai säätävät komennot: laukaisukoodi viimeisenä. Laite tarkistaa koodin.
function lahetaKoodilla(komento) {
  if (!as.pin) { avaaAsetukset(); ilmoita('Aseta ensin laukaisukoodi.'); return false; }
  return laheta(`${komento} ${as.pin}`);
}

function naytaSeuranta(s) {
  as.seurantaS = +s || 0;
  document.querySelectorAll('[data-seuranta]').forEach((b) =>
    b.setAttribute('aria-pressed', String(+b.dataset.seuranta === as.seurantaS)));
}
document.querySelectorAll('[data-seuranta]').forEach((b) => {
  b.onclick = () => {
    const s = +b.dataset.seuranta;
    if (s === as.seurantaS) return;
    if (s > 0 && !as.seurantaS) { as.reitti = []; piirraReitti(); }   // uusi seuranta, uusi reitti
    if (laheta(`SEURANTA ${s}`)) naytaSeuranta(s);
  };
});

$('paivitaSijainti').onclick = () => laheta('SIJAINTI');
$('paivitaTila').onclick = () => laheta('TILA');
$('lukitse').onclick = () => {
  if (confirm('Lukitse salpa? Laita ankkuri paikalleen ensin.')) lahetaKoodilla('LUKITSE');
};

// ---------------------------------------------------------------------
//  Ankkurin lataus: salpa auki, laite lukitsee itse omalla ajastimellaan
// ---------------------------------------------------------------------
const LATAUS_S = 30;
let latausVaihe = 'alku';        // alku | odottaa | auki | lukitaan
let latausLoppu = 0, latausKello = null;
let saadot = { lukko: null, auki: null };

function latausNayta(vaihe, tulos = '', laji = '') {
  latausVaihe = vaihe;
  const auki = vaihe === 'auki' || vaihe === 'lukitaan';
  $('latausAlku').hidden = auki;
  $('latausAuki').hidden = !auki;
  $('latausAvaa').disabled = vaihe === 'odottaa';
  $('latausLukitse').disabled = vaihe === 'lukitaan';
  $('saato').hidden = vaihe !== 'alku';
  $('latausVaroitus').hidden = !(as.laite && as.laite.ankkuri);
  $('latausTulos').textContent = tulos;
  $('latausTulos').className = 'lataus-tulos ' + laji;
  if (!auki) { clearInterval(latausKello); latausKello = null; }
}
function latausLaskuri(sekunnit) {
  latausLoppu = Date.now() + sekunnit * 1000;
  clearInterval(latausKello);
  const paivita = () => {
    const s = Math.ceil((latausLoppu - Date.now()) / 1000);
    $('latausLuku').textContent = Math.max(0, s);
    if (s <= 0 && latausVaihe === 'auki') {
      latausNaytaLukitaan('Aika loppui, laite lukitsee salvan. Pidä ankkuri pohjassa…');
    }
    if (s < -20) latausNayta('alku', 'Laite ei vahvistanut lukitusta. Älä luota salpaan ennen kuin olet tarkistanut sen.', 'virhe');
  };
  latausKello = setInterval(paivita, 250);
  paivita();
}
function latausNaytaLukitaan(teksti) { latausNayta('lukitaan', teksti); }

function latausVastaus(v) {
  if (v.komento === 'LATAA') {
    const ok = v.ok != null ? v.ok : !/Väärä|kesken/i.test(v.teksti || '');
    if (ok) { latausNayta('auki'); latausLaskuri(LATAUS_S); }
    else latausNayta('alku', v.teksti, 'virhe');
  } else if (v.komento === 'LUKITSE' && (latausVaihe === 'auki' || latausVaihe === 'lukitaan')) {
    if (/Väärä koodi/i.test(v.teksti || '')) {     // salpa ei liikkunut, laitteen oma ajastin lukitsee
      latausNayta('auki', 'Laite hylkäsi koodin, salpa on yhä auki. Pidä ankkuri pohjassa, laite lukitsee itse.', 'virhe');
      return;
    }
    const ok = v.ok != null ? v.ok : true;
    latausNayta('alku', ok ? 'Lukittu, ankkuri paikallaan. Päästä irti varovasti ja kelaa naru kireälle.'
      : 'Salpa kääntyi kiinni, mutta anturi ei näe ankkuria. Tarkista lukitus itse ennen kuin päästät irti.', ok ? 'ok' : 'virhe');
    $('latausVaroitus').hidden = true;
  } else if (v.komento === 'KULMAT' && $('lataus').open) {
    latausNayta('alku', v.teksti, v.ok === false ? 'virhe' : 'ok');
  }
}
// Laitteen oma jäljellä oleva aika tarkentaa laskuria
function latausTila(jaljella) {
  if (latausVaihe === 'auki' && jaljella > 0) latausLaskuri(jaljella);
}
function naytaSaadot() {
  $('saatoLukko').textContent = saadot.lukko == null ? '–' : saadot.lukko + '°';
  $('saatoAuki').textContent = saadot.auki == null ? '–' : saadot.auki + '°';
}
$('avaaLataus').onclick = () => {
  if (!as.pin) { avaaAsetukset(); ilmoita('Aseta ensin laukaisukoodi.'); return; }
  const l = as.laite || {};
  saadot = { lukko: l.lukko ?? null, auki: l.auki ?? null };
  naytaSaadot();
  if (latausVaihe === 'alku') latausNayta('alku');
  $('lataus').showModal();
};
$('latausAvaa').onclick = () => {
  if (as.laite && as.laite.ankkuri && !confirm('Ankkuri on paikallaan ja lähtee ulos, kun salpa avataan. Avataanko?')) return;
  if (!laheta(`LATAA ${as.pin}`)) { latausNayta('alku', 'Ei yhteyttä. Komentoa ei lähetetty.', 'virhe'); return; }
  latausNayta('odottaa', 'Avataan salpaa…');
};
$('latausLukitse').onclick = () => {
  if (lahetaKoodilla('LUKITSE')) latausNaytaLukitaan('Lukitaan… Pidä ankkuri pohjassa.');
  else $('latausTulos').textContent = 'Ei yhteyttä. Pidä ankkuri pohjassa, laite lukitsee itse.';
};
$('latausSulje').onclick = () => $('lataus').close();
document.querySelectorAll('[data-saato]').forEach((b) => {
  b.onclick = () => {
    const n = b.dataset.saato;
    if (saadot[n] == null) { latausNayta('alku', 'Laite ei ole vielä kertonut kulmia. Paina ensin Päivitä tila.', 'virhe'); return; }
    saadot[n] = Math.max(0, Math.min(180, saadot[n] + +b.dataset.d));
    naytaSaadot();
  };
});
$('saatoTallenna').onclick = () => {
  if (saadot.lukko == null || saadot.auki == null) return;
  if (lahetaKoodilla(`KULMAT ${saadot.lukko} ${saadot.auki}`)) $('latausTulos').textContent = 'Tallennetaan…';
};

// ---------------------------------------------------------------------
//  Liu'uta laukaistaksesi
// ---------------------------------------------------------------------
(function liuku() {
  const kisko = $('liuku'), nuppi = $('liukuNuppi'), tayte = $('liukuTayte'), teksti = $('liukuTeksti');
  let alkuX = 0, siirto = 0, vetaa = false;
  const maksimi = () => kisko.clientWidth - nuppi.offsetWidth - 8;

  function aseta(x) {
    siirto = Math.max(0, Math.min(x, maksimi()));
    nuppi.style.left = (4 + siirto) + 'px';
    tayte.style.width = (siirto + nuppi.offsetWidth / 2 + 4) + 'px';
    kisko.setAttribute('aria-valuenow', Math.round(siirto / maksimi() * 100));
    if (siirto === 0) tayte.style.width = '0';
  }
  function palauta() {
    kisko.classList.add('palaa');
    aseta(0);
    setTimeout(() => kisko.classList.remove('palaa'), 260);
  }
  function valmisLaukaisuun() {
    if (!as.pin) { avaaAsetukset(); ilmoita('Aseta ensin laukaisukoodi.'); return false; }
    return true;
  }
  function laukaise() {
    if (!valmisLaukaisuun()) return;
    if (navigator.vibrate) navigator.vibrate(60);
    if (!laheta(`LAUKAISE ${as.pin}`)) return;
    teksti.textContent = 'LÄHETETTY';
    setTimeout(() => { teksti.textContent = "LIU'UTA → LAUKAISE"; }, 2500);
  }

  nuppi.addEventListener('pointerdown', (e) => {
    vetaa = true; alkuX = e.clientX - siirto;
    nuppi.setPointerCapture(e.pointerId);
  });
  nuppi.addEventListener('pointermove', (e) => { if (vetaa) aseta(e.clientX - alkuX); });
  const lopeta = () => {
    if (!vetaa) return;
    vetaa = false;
    if (siirto >= maksimi() * 0.92) laukaise();
    palauta();
  };
  nuppi.addEventListener('pointerup', lopeta);
  nuppi.addEventListener('pointercancel', lopeta);
  // Näppäimistö: Enter kahdesti peräkkäin
  let viimeEnter = 0;
  kisko.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (Date.now() - viimeEnter < 1500) { laukaise(); viimeEnter = 0; }
    else { viimeEnter = Date.now(); ilmoita('Paina Enter uudelleen laukaistaksesi.'); }
  });
})();

// ---------------------------------------------------------------------
//  Asetusikkuna
// ---------------------------------------------------------------------
const KENTAT = ['pin', 'mmlAvain', 'mqttOsoite', 'mqttKayttaja', 'mqttSalasana', 'laiteId'];

if (DEMO) {
  $('demoRivi').innerHTML = 'Olet demotilassa (laukaisukoodi 1234). <a href="#" id="demoAlusta">Aloita alusta</a> · <a href="./">Poistu demosta</a>';
  $('demoAlusta').onclick = (e) => { e.preventDefault(); palautaDemo(); };
}

function avaaAsetukset() {
  const f = $('asetusLomake');
  KENTAT.forEach((k) => { f.elements[k].value = as[k] || ''; });
  $('asetukset').showModal();
}
$('asetuksetNappi').onclick = avaaAsetukset;
$('asetukset').addEventListener('close', () => {
  if ($('asetukset').returnValue !== 'tallenna') return;
  const f = $('asetusLomake');
  const uusiId = f.elements.laiteId.value.trim();
  if (uusiId && !idKelpaa(uusiId)) { ilmoita('Laite-ID:ssä saa olla vain kirjaimia a–z, numeroita, - ja _. Ei tallennettu.'); return; }
  const vanha = { ...as };
  KENTAT.forEach((k) => { as[k] = f.elements[k].value.trim(); });
  if (!as.mqttOsoite) as.mqttOsoite = OLETUS.mqttOsoite;
  tallennaAsetukset();
  if (vanha.mmlAvain !== as.mmlAvain) asetaPohjataso();
  if (['mqttOsoite', 'mqttKayttaja', 'mqttSalasana', 'laiteId'].some((k) => vanha[k] !== as[k])) yhdistaMqtt();
  paivitaYhteysTeksti();
  ilmoita('Asetukset tallennettu.');
});

// ---------------------------------------------------------------------
//  Käynnistys
// ---------------------------------------------------------------------
as.kanava = 'netti';
naytaTila();
if (as.laite && as.laite.lat != null) kartta.setView([as.laite.lat, as.laite.lon], 14);
lueSijaintiOsoitteesta();
window.addEventListener('hashchange', lueSijaintiOsoitteesta);
aloitaOmaSijainti();
yhdistaMqtt();
if (DEMO) ilmoita('Demotila: laite on simuloitu. Laukaisukoodi 1234.');
else if (!asetuksetValmiit() || !as.pin) setTimeout(avaaAsetukset, 400);
