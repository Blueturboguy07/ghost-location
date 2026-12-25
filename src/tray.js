import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import './style.css';
import './tray.css';

const api = window.ghost;
const $ = selector => document.querySelector(selector);
const pointLabel = ({ lat, lng }) => `${lat.toFixed(5)}, ${lng.toFixed(5)}`;

// Appearance is chosen in the main window; both windows share its storage.
function applyTheme() {
  const theme = localStorage.getItem('ghost.theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}
applyTheme();
window.addEventListener('storage', applyTheme);

const map = L.map('map', { zoomControl: false, minZoom: 2, maxZoom: 19, worldCopyJump: true }).setView([41.8827, -87.6233], 11);
map.attributionControl.setPrefix(false);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>' }).addTo(map);
const pin = L.marker([0, 0], { keyboard: false, icon: L.divIcon({ className: 'ghost-map-pin', html: '<div class="pin-halo"></div><div class="pin-head"><span></span></div>', iconSize: [48, 58], iconAnchor: [24, 54] }) });

let selected = null, active = null, busy = false, error = '', placed = false;

function render() {
  const same = active && selected && active.latitude === selected.latitude && active.longitude === selected.longitude;
  $('#status').classList.toggle('active', Boolean(active) && !error);
  $('#status').classList.toggle('error', Boolean(error));
  $('#status').textContent = error || (busy ? 'Working…' : active ? active.label : selected ? selected.label : 'Click the map to choose a place.');
  $('#set').textContent = active ? 'Move here' : 'Set location';
  $('#set').disabled = busy || !selected || Boolean(same);
  $('#stop').hidden = !active;
  $('#stop').disabled = busy;
}
function select(point, zoom) {
  selected = point; error = '';
  pin.setLatLng([point.latitude, point.longitude]).addTo(map);
  if (zoom) map.setView([point.latitude, point.longitude], zoom);
  render();
}
function onState(state) {
  active = state.macBrowser?.open ? state.macBrowser.place : null;
  // Start at the running location, or the last place used in Ghost.
  const start = active || state.recentPlaces?.[0];
  if (!placed && start) { placed = true; select({ latitude: start.latitude, longitude: start.longitude, label: start.label }, 13); }
  render();
}
async function run(action) {
  if (busy) return;
  busy = true; error = ''; render();
  try { onState(await action()); } catch (failure) { error = failure.message; }
  busy = false; render();
}

map.on('click', ({ latlng }) => { const point = latlng.wrap(); placed = true; hideResults(); select({ latitude: point.lat, longitude: point.lng, label: pointLabel(point) }); });
$('#set').onclick = () => run(() => api.setMacBrowser(selected));
$('#stop').onclick = () => run(() => api.closeMacBrowser());
$('#main').onclick = () => api.openMain();

function hideResults() { $('#results').hidden = true; $('#results').replaceChildren(); }
let searchId = 0;
$('#search').onsubmit = async event => {
  event.preventDefault();
  const query = $('#query').value.trim();
  if (!query) { hideResults(); return; }
  const id = ++searchId;
  try {
    const found = await api.searchPlaces(query);
    if (id !== searchId) return;
    $('#results').replaceChildren(...(found.length ? found.slice(0, 5).map(place => {
      const item = document.createElement('li'), button = document.createElement('button');
      const name = document.createElement('strong'), detail = document.createElement('span');
      const [first, ...rest] = place.label.split(', ');
      name.textContent = first; detail.textContent = rest.join(', ');
      button.type = 'button'; button.append(name, detail);
      button.onclick = () => { placed = true; hideResults(); select({ latitude: place.latitude, longitude: place.longitude, label: place.label }, 14); };
      item.append(button); return item;
    }) : [Object.assign(document.createElement('li'), { textContent: 'No places found.', className: 'empty' })]));
    $('#results').hidden = false;
  } catch (failure) { if (id === searchId) { hideResults(); error = failure.message; render(); } }
};
$('#query').oninput = () => { if (!$('#query').value) { searchId++; hideResults(); } };
window.addEventListener('keydown', event => { if (event.key === 'Escape') { if ($('#results').hidden) api.hidePanel(); else hideResults(); } });

api.onState(onState);
api.getState().then(onState);
