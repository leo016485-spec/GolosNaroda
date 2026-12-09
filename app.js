'use strict';
const byId = (id) => document.getElementById(id);
const key = 'moscow-infrastructure-registry-v1';
const capture = byId('capture');
const form = byId('record');
const file = byId('file');
const coordinates = byId('coordinates');
const address = byId('address');
const findAddress = byId('find-address');
const addressStatus = byId('address-status');
const description = byId('description');
const problemType = byId('problem-type');
const districtFilter = byId('district-filter');
const topicFilter = byId('topic-filter');
const workflowFilter = byId('workflow-filter');
const sortFilter = byId('report-sort');
const districtsByAO = window.MOSCOW_DISTRICTS || {};
const problemCatalog = window.MOSCOW_PROBLEM_TYPES || [];
const districtOf = (record) => record.route?.district || 'Район уточняется';
const confirmed = byId('confirmed');
const save = byId('save');
const status = byId('capture-status');
const searchStatus = byId('search-status');
const formatTime = new Intl.DateTimeFormat('ru', {dateStyle:'short', timeStyle:'short', timeZone:'Europe/Moscow'});
let locationRequest = 0;
let locationLookupRequest = 0;
let searchPoint = null;
let query = '';

function readRecords() {
  const stored = localStorage.getItem(key);
  return stored ? JSON.parse(stored).map((record, index) => ({
    ...record,
    id: record.id || 'legacy-' + record.created + '-' + index,
    route: record.route || routeFor(record),
    due: record.due || record.created + routeFor(record).days * day
  })) : [];
}

function distanceKm(first, second) {
  const rad = Math.PI / 180;
  const halfLat = (second.lat - first.lat) * rad / 2;
  const halfLon = (second.lon - first.lon) * rad / 2;
  const a = Math.sin(halfLat) ** 2 + Math.cos(first.lat * rad) * Math.cos(second.lat * rad) * Math.sin(halfLon) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, a)));
}

function validPoint(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

const day = 86400000;
const zones = [
  ['Тверской', 55.765, 37.606],
  ['Пресненский', 55.756, 37.575],
  ['Арбат', 55.749, 37.593],
  ['Басманный', 55.765, 37.655]
];
const routes = {
  road: ['Дорожная служба', 'ГИБДД', 'Демо-подрядчик', 7],
  housing: ['Управляющая компания', 'Жилинспекция', 'Демо-УК', 10],
  light: ['Служба освещения', 'Администрация района', 'Демо-электросеть', 5],
  eco: ['Департамент природопользования', 'Экологический надзор', 'Демо-экослужба', 14],
  integrity: ['Антикоррупционное подразделение', 'Прокуратура', 'Демо-подразделение', 30],
  other: ['Администрация района', 'Городская диспетчерская', 'Демо-исполнитель', 14]
};

function parsePoint(value) {
  const pair = value.trim().match(/^([+-]?\d+(?:\.\d+)?)\s*[,;\s]\s*([+-]?\d+(?:\.\d+)?)$/);
  if (!pair) return null;
  const [, lat, lon] = pair.map(Number);
  return validPoint(lat, lon) ? {lat,lon} : null;
}

function categoryKey(category) {
  if (/дороге|Инфраструктурный/.test(category)) return 'road';
  if (/крыши|ЖКХ/.test(category)) return 'housing';
  if (/Освещение/.test(category)) return 'light';
  if (category === 'Экология') return 'eco';
  if (category === 'Коррупция') return 'integrity';
  return 'other';
}

function routeFor(record) {
  // The four points above are demo markers, not district boundaries.
  // Never use their distance to guess a real user's district.
  const district = record.demoDistrict || 'Район уточняется';
  const [recipient, agency, company, days] = routes[categoryKey(record.category)];
  return {district, recipient, agency, company: company + ' · ' + district, days};
}

const sessionStart = Date.now();
const sampleTimeKey = key + '-sample-time';
let sampleTime = sessionStart;
try {
  sampleTime = Number(localStorage.getItem(sampleTimeKey)) || sessionStart;
  localStorage.setItem(sampleTimeKey, String(sampleTime));
} catch {}
const sampleRecords = [
  [0, 'Яма на дороге', 'ул. Тверская, 18', 0.001, 0.002, 2, null],
  [0, 'Освещение и электричество', 'Страстной бульвар, 6', -0.001, 0.005, 5, null],
  [0, 'Протечка крыши', 'ул. Малая Дмитровка, 10', 0.003, 0.003, 10.1, null],
  [1, 'Яма на дороге', 'ул. Красная Пресня, 12', 0.002, -0.001, 9, null],
  [1, 'Экология', 'Звенигородское шоссе, 3', 0.004, -0.003, 4, null],
  [2, 'Освещение и электричество', 'ул. Арбат, 27', 0.001, -0.001, 6, 2],
  [2, 'Протечка крыши', 'Сивцев Вражек, 16', -0.002, 0.002, 12, 4],
  [3, 'Инфраструктурный провал', 'ул. Старая Басманная, 15', 0.002, -0.001, 1, null],
  [3, 'ЖКХ', 'ул. Новая Басманная, 21', 0.004, 0.003, 13, 7]
].map(([zone, category, address, dLat, dLon, age, resolution], index) => {
  const [, lat, lon] = zones[zone];
  const created = sampleTime - age * day;
  const record = {id: 'demo-' + index, category, address: 'Москва, ' + address, lat: lat + dLat,
    lon: lon + dLon, created, author: 'Демонстрационная запись', demo:true, responded: created + .4 * day};
  record.demoDistrict = zones[zone][0];
  record.route = routeFor(record);
  record.due = created + record.route.days * day;
  record.photo = 'demo-photo.svg';
  if (resolution !== null) {
    record.closed = created + resolution * day;
    record.proof = 'demo-photo.svg';
  }
  return record;
});

const textNode = (tag, value, className = '') => {
  const element = document.createElement(tag);
  element.textContent = value;
  element.className = className;
  return element;
};
const buttonFor = (label, action, className) => {
  const button = textNode('button', label, className);
  button.type = 'button';
  button.addEventListener('click', action);
  return button;
};
const clock = new Intl.DateTimeFormat('ru', {hour:'2-digit', minute:'2-digit', timeZone:'Europe/Moscow'});
const date = new Intl.DateTimeFormat('ru', {dateStyle:'short', timeZone:'Europe/Moscow'});
const labels = {pending:'На проверке', work:'В работе', late:'Просрочено', done:'Устранено', rejected:'Отклонено'};
const workflowLabels = {review:'На проверке', assigned:'Назначено', in_progress:'В работе', overdue:'Просрочено', resolved:'На подтверждении', closed:'Устранено', rejected:'Отклонено'};
const aiPriorityLabels = {low:'низкий', normal:'обычный', high:'высокий', critical:'критический'};
const stateOf = (record) => record.status === 'rejected' || record.moderationStatus === 'rejected' ? 'rejected'
  : record.closed && record.proof ? 'done' : record.status === 'review' ? 'pending'
  : record.status === 'overdue' || (record.due && record.due <= Date.now() && !record.closed) ? 'late'
  : !record.due ? 'pending' : 'work';
const labelOf = (record, state = stateOf(record)) => record.statusLabel || workflowLabels[record.status] || labels[state] || state;
const wasLate = (record) => Boolean(record.due && (record.closed ? record.closed > record.due : Date.now() >= record.due));
const addressOf = (record) => record.address || record.lat.toFixed(5) + ', ' + record.lon.toFixed(5);
const timeLeft = (millis) => {
  const minutes = Math.max(0, Math.floor(millis / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return (days ? days + ' дн. ' : '') + hours + ' ч. ' + minutes % 60 + ' мин.';
};
let published = [];
let notifications = [];
let all = [];
let visible = [];
let selected = null;
let previousStates = '';
const viewport = byId('map');
const background = textNode('canvas', '', 'map-background');
background.setAttribute('aria-hidden', 'true');
const pins = textNode('div', '', 'map-pins');
const controls = textNode('div', '', 'map-controls');
const credit = textNode('div', '', 'map-credit');
credit.textContent = 'Схема Москвы · без детализации улиц';
viewport.tabIndex = 0;
viewport.append(background, pins, controls, credit);

let yandex = null;
let yandexMapsFailed = false;
let reportMapInstance = null;
let reportMapPlacemark = null;
let reportMapRetryTimer = null;
let reportMapRetryCount = 0;
const reportMapCenter = [55.758, 37.617];

function reportMapStatus(message, state = 'pending', label = '') {
  const statusNode = byId('report-map-status');
  const stateNode = byId('report-map-state');
  if (statusNode) statusNode.textContent = message;
  if (stateNode) {
    stateNode.className = 'chip ' + state;
    stateNode.textContent = label || (state === 'done' ? 'Точка выбрана' : state === 'late' ? 'Карта недоступна' : 'Ожидает точки');
  }
}

function reportMapFallback(message) {
  const host = byId('report-map');
  if (!host || reportMapInstance) return;
  clearTimeout(reportMapRetryTimer);
  reportMapRetryTimer = null;
  host.classList.remove('map-loading');
  host.classList.add('map-fallback');
  host.replaceChildren(textNode('p', 'Интерактивная карта временно недоступна. Используйте адрес или укажите координаты вручную — форма продолжит работать.'));
  reportMapStatus(message, 'late');
}

function syncReportMapPoint(point, center = true) {
  if (!reportMapInstance || !reportMapPlacemark) return;
  const coords = [point.lat, point.lon];
  reportMapPlacemark.geometry.setCoordinates(coords);
  reportMapPlacemark.options.set('visible', true);
  if (center) reportMapInstance.setCenter(coords, Math.max(15, reportMapInstance.getZoom()), {duration: 250});
  reportMapStatus('Метка установлена: ' + point.lat.toFixed(6) + ', ' + point.lon.toFixed(6), 'done');
}

function chooseReportMapPoint(coords) {
  const lat = Number(coords?.[0]);
  const lon = Number(coords?.[1]);
  if (!validPoint(lat, lon)) return;
  setPoint({lat, lon}, 'Место выбрано на карте. Проверьте адрес и подтвердите его.');
}

function createReportMap() {
  const host = byId('report-map');
  const api = globalThis.ymaps;
  if (!host || !api || reportMapInstance || !capture.open) return;
  host.classList.remove('map-fallback', 'map-loading');
  host.replaceChildren();
  reportMapInstance = new api.Map(host, {
    center: reportMapCenter,
    zoom: 11,
    controls: ['zoomControl']
  }, {suppressMapOpenBlock: true, minZoom: 9, maxZoom: 19});
  reportMapInstance.behaviors.enable('scrollZoom');
  reportMapPlacemark = new api.Placemark(reportMapCenter, {
    hintContent: 'Место проблемы',
    balloonContent: 'Перетащите метку, чтобы уточнить место.'
  }, {draggable: true, visible: false, preset: 'islands#redIcon'});
  reportMapInstance.geoObjects.add(reportMapPlacemark);
  reportMapInstance.events.add('click', (event) => chooseReportMapPoint(event.get('coords')));
  reportMapPlacemark.events.add('dragend', (event) => {
    const target = event.get('target');
    chooseReportMapPoint(target.geometry.getCoordinates());
  });
  const point = parsePoint(coordinates.value);
  if (point) syncReportMapPoint(point);
  else reportMapStatus('Кликните по карте, чтобы поставить метку.', 'pending', 'Выберите точку');
  setTimeout(() => reportMapInstance?.container.fitToViewport(), 0);
}

function ensureReportMap() {
  const host = byId('report-map');
  if (!host || !capture.open || reportMapInstance) return;
  if (globalThis.ymaps) {
    clearTimeout(reportMapRetryTimer);
    reportMapRetryTimer = null;
    host.classList.remove('map-fallback');
    host.classList.add('map-loading');
    reportMapStatus('Подключаем карту…', 'pending', 'Карта готовится');
    globalThis.ymaps.ready(() => createReportMap());
    return;
  }
  if (yandexMapsFailed || reportMapRetryCount >= 40) {
    reportMapFallback('Яндекс.Карты недоступны. Используйте адрес или координаты ниже.');
    return;
  }
  reportMapRetryCount += 1;
  host.classList.add('map-loading');
  reportMapStatus('Подключаем Яндекс.Карты…', 'pending', 'Карта готовится');
  clearTimeout(reportMapRetryTimer);
  reportMapRetryTimer = setTimeout(ensureReportMap, 250);
}

function resetReportMap() {
  clearTimeout(reportMapRetryTimer);
  reportMapRetryTimer = null;
  reportMapRetryCount = 0;
  if (reportMapPlacemark) {
    reportMapPlacemark.options.set('visible', false);
    reportMapPlacemark.geometry.setCoordinates(reportMapCenter);
  }
  if (reportMapInstance) {
    reportMapInstance.setCenter(reportMapCenter, 11, {duration: 0});
    setTimeout(() => reportMapInstance?.container.fitToViewport(), 0);
  }
  if (byId('report-map')) byId('report-map').classList.remove('map-loading');
  reportMapStatus('Карта загрузится после открытия формы.', 'pending', 'Ожидает точки');
}

async function geocoderRequest(params) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch('/api/geocode?' + new URLSearchParams(params), {signal: controller.signal});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Сервис определения адреса недоступен.');
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Сервис определения адреса не ответил вовремя.');
    if (error instanceof TypeError) throw new Error('Не удалось подключиться к серверу определения адреса.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeGeoResult(result) {
  const rawText = [result.address, result.city, result.district, result.state]
    .filter(Boolean).join(' ').toLocaleLowerCase('ru').replaceAll('ё', 'е');
  let district = '';
  let ao = '';
  for (const [name, districts] of Object.entries(districtsByAO)) {
    const found = districts.find((item) => rawText.includes(item.toLocaleLowerCase('ru').replaceAll('ё', 'е')));
    if (found) {
      district = found;
      ao = name;
      break;
    }
  }
  return {...result, district: district || result.district || '', ao};
}

async function geocodeAddress(value) {
  return normalizeGeoResult(await geocoderRequest({q: value}));
}

async function reverseGeocode(point) {
  return normalizeGeoResult(await geocoderRequest({lat: point.lat, lon: point.lon}));
}

function showGeoCheck(info) {
  if (!info) {
    addressStatus.className = 'muted fine';
    addressStatus.textContent = 'Адрес не удалось проверить. Сверьте точку вручную.';
    return;
  }
  if (reportMapInstance && info.address) reportMapStatus('Метка: ' + info.address, 'done');
  if (info.isMoscow) {
    const area = info.ao || 'административный округ не определён';
    const district = info.district ? ' · ' + info.district : '';
    addressStatus.className = 'muted fine';
    addressStatus.textContent = 'Проверка карты: Москва · ' + area + district + '.';
    if (!address.value.trim() && info.address) {
      address.value = info.address;
      refreshRoute();
    }
    return;
  }
  addressStatus.className = 'status fine';
  if (info.isMoscowRegion) {
    addressStatus.textContent = 'Карта определила Московскую область, а не Москву. Firefox мог дать приблизительную точку; если это ЦАО, найдите координаты по адресу ниже.';
  } else {
    addressStatus.textContent = 'Карта не определила эту точку как Москву. Проверьте координаты или найдите их по точному адресу.';
  }
}
const radians = Math.PI / 180;
const tileSize = 256;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const map = {
  zoom: 11,
  center: [55.758, 37.617],
  project([lat, lon], zoom = this.zoom) {
    const world = tileSize * 2 ** zoom;
    const y = Math.asinh(Math.tan(clamp(lat, -85.05112878, 85.05112878) * radians));
    return [(lon + 180) / 360 * world, (1 - y / Math.PI) / 2 * world];
  },
  unproject([x, y], zoom = this.zoom) {
    const world = tileSize * 2 ** zoom;
    return [Math.atan(Math.sinh(Math.PI * (1 - 2 * clamp(y, 0, world) / world))) / radians,
      ((x / world * 360) % 360 + 360) % 360 - 180];
  },
  origin() {
    const [x, y] = this.project(this.center);
    return [x - viewport.clientWidth / 2, y - viewport.clientHeight / 2];
  },
  setView(point, zoom = this.zoom) {
    this.zoom = clamp(zoom, 2, 19);
    this.center = this.unproject(this.project(point));
    if (yandex) yandex.instance.setCenter(this.center, this.zoom);
    else drawMap();
  },
  fitBounds(points, {maxZoom, padding}) {
    for (let zoom = maxZoom; zoom >= 2; zoom--) {
      const projected = points.map((point) => this.project(point, zoom));
      const xs = projected.map(([x]) => x);
      const ys = projected.map(([, y]) => y);
      const minX = Math.min(...xs), maxX = Math.max(...xs);
      const minY = Math.min(...ys), maxY = Math.max(...ys);
      if (zoom > 2 && (maxX - minX > viewport.clientWidth - 2 * padding[0] ||
          maxY - minY > viewport.clientHeight - 2 * padding[1])) continue;
      this.zoom = zoom;
      this.setView(this.unproject([(minX + maxX) / 2, (minY + maxY) / 2]), zoom);
      break;
    }
  }
};

const river = [
  [55.812,37.386],[55.794,37.418],[55.788,37.454],[55.769,37.441],
  [55.756,37.459],[55.745,37.499],[55.750,37.525],[55.746,37.550],
  [55.730,37.561],[55.721,37.550],[55.714,37.564],[55.720,37.588],
  [55.738,37.608],[55.746,37.625],[55.740,37.649],[55.725,37.657],
  [55.712,37.674],[55.698,37.671],[55.690,37.650],[55.677,37.664],
  [55.665,37.705],[55.644,37.753]
];
const mapLabels = [
  ...zones,
  ['Хамовники',55.728,37.57],['Сокольники',55.793,37.68],
  ['Измайлово',55.795,37.755],['Дорогомилово',55.739,37.537],
  ['Лефортово',55.752,37.704],['Мещанский',55.784,37.62]
];

function drawMap() {
  if (yandex) return;
  const width = viewport.clientWidth;
  const height = viewport.clientHeight;
  const ratio = window.devicePixelRatio || 1;
  background.width = width * ratio;
  background.height = height * ratio;
  const ctx = background.getContext('2d');
  ctx.scale(ratio, ratio);
  const dark = document.documentElement.dataset.theme === 'dark';
  ctx.fillStyle = dark ? '#102136' : '#e6edf4';
  ctx.fillRect(0, 0, width, height);
  const [left, top] = map.origin();
  const at = (lat, lon) => {
    const [x, y] = map.project([lat, lon]);
    return [x - left, y - top];
  };
  const grid = 64;
  ctx.strokeStyle = dark ? '#26394f' : '#cddae7';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = ((-left % grid) + grid) % grid; x < width; x += grid) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  for (let y = ((-top % grid) + grid) % grid; y < height; y += grid) {
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();

  ctx.beginPath();
  river.forEach(([lat, lon], index) => {
    const [x, y] = at(lat, lon);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = dark ? '#346887' : '#7fb4d6';
  ctx.lineWidth = clamp(6 * 2 ** (map.zoom - 11), 2, 120);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.fillStyle = dark ? '#b9ccdf' : '#37506b';
  ctx.textAlign = 'center';
  if (map.zoom >= 11) {
    ctx.font = '600 13px system-ui';
    for (const [label, lat, lon] of mapLabels) {
      const [x, y] = at(lat, lon);
      ctx.fillText(label, x, y - 22);
    }
  } else {
    ctx.font = '700 16px system-ui';
    ctx.fillText('Москва', ...at(55.75, 37.62));
  }
  drawMarkers();
}

function drawMarkers() {
  pins.replaceChildren();
  const [left, top] = map.origin();
  const world = tileSize * 2 ** map.zoom;
  const centerX = left + viewport.clientWidth / 2;
  const buckets = new Map();
  for (const record of visible) {
    const [rawX, y] = map.project([record.lat, record.lon]);
    const x = rawX + Math.round((centerX - rawX) / world) * world;
    if (x < left - 30 || x > left + viewport.clientWidth + 30 ||
        y < top - 30 || y > top + viewport.clientHeight + 30) continue;
    const key = map.zoom < 14 ? Math.floor(x / 90) + ':' + Math.floor(y / 90) : record.id;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({record, x, y});
  }
  for (const items of buckets.values()) {
    const {record} = items[0];
    const cluster = items.length > 1;
    const x = items.reduce((sum, item) => sum + item.x, 0) / items.length;
    const y = items.reduce((sum, item) => sum + item.y, 0) / items.length;
    const marker = buttonFor(cluster ? String(items.length) : '', () => {
      if (cluster) map.setView(map.unproject([x, y]), Math.min(14, map.zoom + 2));
      else showDetail(record.id);
    }, 'map-marker ' + (cluster ? 'cluster' : categoryKey(record.category) + ' ' + stateOf(record)));
    marker.title = cluster ? 'Дефектов: ' + items.length : addressOf(record);
    marker.setAttribute('aria-label', marker.title);
    marker.style.left = x - left + 'px';
    marker.style.top = y - top + 'px';
    pins.append(marker);
  }
}

function panMap(dx, dy) {
  const [x, y] = map.project(map.center);
  map.center = map.unproject([x + dx, y + dy]);
  drawMap();
}

for (const [symbol, step, label] of [['+', 1, 'Приблизить'], ['−', -1, 'Отдалить']]) {
  const button = buttonFor(symbol, () => map.setView(map.center, map.zoom + step));
  button.setAttribute('aria-label', label);
  controls.append(button);
}

const touches = new Map();
let pinchDistance = 0;

function getPinchDistance() {
  const [first, second] = touches.values();
  return Math.hypot(first.x - second.x, first.y - second.y);
}

viewport.addEventListener('pointerdown', (event) => {
  if (yandex || event.button !== 0 || touches.size >= 2 || event.target.closest('button, a')) return;
  touches.set(event.pointerId, {x:event.clientX, y:event.clientY});
  viewport.setPointerCapture(event.pointerId);
  if (touches.size === 2) pinchDistance = getPinchDistance();
});
viewport.addEventListener('pointermove', (event) => {
  const previous = touches.get(event.pointerId);
  if (!previous) return;
  touches.set(event.pointerId, {x:event.clientX, y:event.clientY});
  if (touches.size === 1) {
    panMap(previous.x - event.clientX, previous.y - event.clientY);
    return;
  }
  const distance = getPinchDistance();
  const ratio = distance / Math.max(1, pinchDistance);
  if (ratio > 1.5 || ratio < 1 / 1.5) {
    map.setView(map.center, map.zoom + (ratio > 1 ? 1 : -1));
    pinchDistance = distance;
  }
});
viewport.addEventListener('lostpointercapture', (event) => touches.delete(event.pointerId));
viewport.addEventListener('wheel', (event) => {
  if (yandex || !event.deltaY) return;
  event.preventDefault();
  const zoom = clamp(map.zoom - Math.sign(event.deltaY), 2, 19);
  if (zoom === map.zoom) return;
  const rect = viewport.getBoundingClientRect();
  const dx = event.clientX - rect.left - viewport.clientWidth / 2;
  const dy = event.clientY - rect.top - viewport.clientHeight / 2;
  const [x, y] = map.project(map.center);
  const scale = 2 ** (zoom - map.zoom);
  map.setView(map.unproject([(x + dx) * scale - dx, (y + dy) * scale - dy], zoom), zoom);
}, {passive:false});
viewport.addEventListener('keydown', (event) => {
  if (yandex || event.target !== viewport) return;
  const offsets = {ArrowLeft:[-80,0], ArrowRight:[80,0], ArrowUp:[0,-80], ArrowDown:[0,80]};
  if (offsets[event.key]) panMap(...offsets[event.key]);
  else if (event.key === '+' || event.key === '-') map.setView(map.center, map.zoom + (event.key === '+' ? 1 : -1));
  else return;
  event.preventDefault();
});
new ResizeObserver(drawMap).observe(viewport);

function drawYandexMarkers() {
  yandex.clusterer.removeAll();
  yandex.clusterer.add(visible.map((record) => {
    const marker = new window.ymaps.Placemark([record.lat, record.lon], {
      markerClass:categoryKey(record.category) + ' ' + stateOf(record)
    }, {
      iconLayout:yandex.layout,
      iconShape:{type:'Rectangle', coordinates:[[-15,-15],[15,15]]},
      openBalloonOnClick:false
    });
    marker.events.add('click', () => showDetail(record.id));
    return marker;
  }));
}

function enableYandexMaps() {
  const key = document.querySelector('[name="yandex-maps-api-key"]').content.trim();
  if (!key) {
    yandexMapsFailed = true;
    return;
  }
  const provider = byId('map-provider');
  const host = textNode('div', '', 'yandex-map');
  host.style.visibility = 'hidden';
  viewport.append(host);
  const script = document.createElement('script');
  script.src = 'https://api-maps.yandex.ru/2.1/?lang=ru_RU&apikey=' + encodeURIComponent(key);
  script.async = true;
  provider.textContent = 'Загружаются Яндекс Карты…';
  let pending = true;
  let instance;
  const fail = () => {
    if (!pending) return;
    pending = false;
    yandexMapsFailed = true;
    clearTimeout(timeout);
    yandex = null;
    if (instance) instance.destroy();
    host.remove();
    provider.textContent = 'Яндекс Карты недоступны. Показана резервная схема.';
    if (capture.open) reportMapFallback('Яндекс.Карты недоступны. Используйте адрес или координаты ниже.');
  };
  const timeout = setTimeout(fail, 10000);
  script.onerror = fail;
  script.onload = () => {
    if (!pending || !window.ymaps) return fail();
    const api = window.ymaps;
    api.ready(() => {
      if (!pending) return;
      try {
        instance = new api.Map(host, {center:map.center, zoom:map.zoom, controls:['zoomControl']}, {minZoom:2, maxZoom:19});
        instance.behaviors.enable('scrollZoom');
        const clusterer = new api.Clusterer({maxZoom:13, clusterOpenBalloonOnClick:false});
        instance.geoObjects.add(clusterer);
        const layout = api.templateLayoutFactory.createClass('<span class="yandex-pin map-marker {{ properties.markerClass }}"></span>');
        yandex = {instance, clusterer, layout};
        yandexMapsFailed = false;
        drawYandexMarkers();
        instance.events.add('boundschange', () => {
          map.center = instance.getCenter();
          map.zoom = instance.getZoom();
        });
        pending = false;
        clearTimeout(timeout);
        host.style.visibility = '';
        viewport.classList.add('has-yandex');
        for (const element of [background, pins, controls, credit]) element.style.display = 'none';
        viewport.removeAttribute('tabindex');
        provider.textContent = 'Подложка · Яндекс Карты';
        if (capture.open) ensureReportMap();
      } catch {
        fail();
      }
    }, fail);
  };
  document.head.append(script);
}

function addPhotos(container, sources, alt) {
  const list = (Array.isArray(sources) ? sources : [sources]).filter(Boolean);
  if (!list.length) return;
  const gallery = textNode('div', '', 'photo-gallery');
  list.forEach((src, index) => {
    const card = textNode('figure', '', 'photo-card');
    const image = document.createElement('img');
    image.src = src;
    image.alt = list.length > 1 ? `${alt} ${index + 1} из ${list.length}` : alt;
    image.className = 'photo';
    image.loading = 'lazy';
    card.append(image);
    if (list.length > 1) card.append(textNode('figcaption', `Фото ${index + 1} из ${list.length}`, 'muted fine'));
    gallery.append(card);
  });
  container.append(gallery);
}

function showDetail(id) {
  selected = id;
  drawDetail();
  if (id && window.matchMedia('(max-width: 52rem)').matches) byId('detail').scrollIntoView({block:'nearest'});
}

function drawDetail() {
  const panel = byId('detail');
  const record = all.find((item) => item.id === selected);
  panel.hidden = !record;
  panel.replaceChildren();
  if (!record) return;
  const state = stateOf(record);
  const header = textNode('div', '', 'section-head');
  header.append(textNode('span', labelOf(record, state), 'chip ' + state), buttonFor('Закрыть', () => showDetail(null)));
  panel.append(header, textNode('h3', record.category),
    ...(record.problemType ? [textNode('p', record.problemType, 'problem-type-label')] : []),
    textNode('p', addressOf(record)),
    textNode('p', 'Автор · ' + (record.author || 'Скрыт'), 'muted fine'),
    textNode('p', 'Исполнитель · ' + (record.assignee || record.route?.company || 'Уточняется'), 'muted fine'),
    textNode('p', 'Зафиксировано · ' + formatTime.format(record.created), 'muted fine'));
  if (record.description) panel.append(textNode('p', record.description, 'report-description'));
  addPhotos(panel, state === 'done' ? record.proof : (record.photos?.length ? record.photos : record.photo),
    state === 'done' ? 'Подтверждение устранения' : 'Фото дефекта');
  if (!record.demo) panel.append(textNode('p', 'Номер · ' + record.id, 'muted fine'));
  if (record.route?.source) {
    const source = textNode('a', 'Источник срока');
    source.href = record.route.source;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    panel.append(textNode('p', 'Основание · ' + record.route.basis, 'muted fine'), source);
  }
  if (record.assignmentNote) panel.append(textNode('p', 'Комментарий исполнителю · ' + record.assignmentNote, 'muted fine'));
  if (record.moderationStatus === 'pending') panel.append(textNode('p', 'Обращение находится на проверке модератора и пока не опубликовано для остальных посетителей.', 'muted fine'));
  if (record.moderationStatus === 'rejected') panel.append(textNode('p', 'Обращение отклонено модератором.', 'late'));
  if (!record.due) panel.append(textNode('p', 'Исполнитель и срок требуют подтверждения.', 'muted fine'));
  if (state === 'done') panel.append(textNode('p', 'Устранено · подтверждено фото', 'done'));
  if (state === 'work' || state === 'late') {
    panel.append(textNode('p', state === 'late' ? 'Просрочено на' : record.demo ? 'До окончания демо-срока' : 'До окончания срока', 'muted fine'),
      textNode('strong', '', 'timer ' + state));
    updateTimer();
  }
  if (wasLate(record)) panel.append(buttonFor('Открыть черновик жалобы', () => openComplaint(record)));
  const timeline = textNode('ul', '', 'history');
  const events = [[record.created,'Зарегистрировано'], [record.responded,'Первый ответ'],
    [wasLate(record) ? record.due : null,'Истёк срок · доступен черновик жалобы'], [record.closed,'Устранено']];
  for (const [at, label] of events.filter(([at]) => at).sort((a,b) => a[0] - b[0])) {
    timeline.append(textNode('li', formatTime.format(at) + ' · ' + label));
  }
  panel.append(textNode('h3', 'История обращения'), timeline);
  if (record.mine && state !== 'done') {
    panel.append(buttonFor('Подтвердить устранение', () => openProof(record)));
  }
}

function openProof(record) {
  const body = openReport('Фото устранения');
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/jpeg,image/png,image/webp';
  input.setAttribute('aria-label', 'Фотография устранения');
  const preview = textNode('div', '');
  const feedback = textNode('p', '', 'status');
  let editor;
  let revision = 0;
  const publish = buttonFor('Опубликовать фото', async () => {
    publish.disabled = input.disabled = true;
    try {
      await authRequest('resolve', {id:record.id, photo:editor.jpeg()});
      await syncRegistry();
      byId('report-dialog').close();
    } catch (error) {
      feedback.textContent = error.message;
      publish.disabled = input.disabled = false;
    }
  }, 'primary');
  publish.disabled = true;
  input.onchange = async () => {
    const request = ++revision;
    editor = null;
    publish.disabled = true;
    preview.replaceChildren();
    feedback.textContent = '';
    if (!input.files.length) return;
    try {
      const next = await makePhotoEditor(input.files[0]);
      if (request !== revision) return;
      editor = next;
      preview.append(next.element);
      publish.disabled = false;
    } catch (error) {
      if (request === revision) feedback.textContent = error.message;
    }
  };
  body.append(input, preview, publish, feedback);
}

function updateTimer() {
  const timer = byId('detail').querySelector('.timer');
  const record = all.find((item) => item.id === selected);
  if (timer && record) timer.textContent = timeLeft(Math.abs(record.due - Date.now()));
}

function openReport(title) {
  byId('report-title').textContent = title;
  const body = byId('report-body');
  body.replaceChildren();
  if (!byId('report-dialog').open) byId('report-dialog').showModal();
  return body;
}

function openComplaint(record) {
  const body = openReport('Черновик обращения в прокуратуру');
  const draft = [
    'Прошу рассмотреть обращение о возможном бездействии по сообщению о дефекте.',
    'Местоположение: ' + addressOf(record) + '. Координаты: ' + record.lat + ', ' + record.lon + '.',
    'Категория: ' + record.category + '. Зафиксировано: ' + formatTime.format(record.created) + '.',
    ...(record.description ? ['Что видно на фото: ' + record.description] : []),
    'Предполагаемый адресат: ' + record.route.recipient + '. Истечение срока: ' + formatTime.format(record.due) + '.',
    ...(record.route.source ? ['Основание срока: ' + record.route.basis + '. Источник: ' + record.route.source] : []),
    'Прошу проверить обстоятельства, определить ответственное ведомство и сообщить о результатах рассмотрения.'
  ].join('\n\n');
  const field = document.createElement('textarea');
  field.rows = 9;
  field.setAttribute('aria-label', 'Текст черновика');
  field.value = draft;
  body.append(textNode('p', 'Черновик сформирован локально. Для подачи требуется проверка сведений и сроков.', 'muted'), field,
    buttonFor('Скачать черновик', () => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([field.value], {type:'text/plain;charset=utf-8'}));
      link.download = 'appeal-' + record.id + '.txt';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }));
}

function renderLog() {
  const log = byId('log');
  log.replaceChildren();
  const events = [];
  const sort = sortFilter.value;
  byId('log-heading').textContent = sort === 'newest' ? 'Журнал событий' : 'Обращения';
  for (const record of visible) {
    if (sort !== 'newest') {
      events.push({record, state:stateOf(record), at:record.closed || (wasLate(record) ? record.due : record.created)});
      continue;
    }
    events.push({record, state:record.due ? 'work' : 'pending', at:record.created});
    if (wasLate(record)) events.push({record, state:'late', at:record.due});
    if (stateOf(record) === 'done') events.push({record, state:'done', at:record.closed});
  }
    const sortValue = {address:addressOf, district:districtOf, topic:(record) => record.problemType || record.category}[sort];
  events.sort((a,b) => (sortValue ? sortValue(a.record).localeCompare(sortValue(b.record), 'ru', {numeric:true}) : 0) || b.at - a.at);
  for (const {record, state, at} of events) {
    const row = textNode('li', '');
    const suffix = state === 'late' ? ', +' + timeLeft((record.closed || Date.now()) - record.due)
      : state === 'done' ? ', ' + timeLeft(record.closed - record.created) : '';
    const button = buttonFor('', () => {
      map.setView([record.lat, record.lon], 15);
      showDetail(record.id);
    }, 'event');
    button.append(textNode('time', '[' + clock.format(at) + ']', 'muted'),
      textNode('span', '●', state), textNode('span', labelOf(record, state) + ': ' + addressOf(record) + ' (' + record.category + suffix + ')'));
    row.append(button);
    log.append(row);
  }
  if (!events.length) log.append(textNode('li', 'Событий по запросу нет.', 'muted'));
}

function grouped(field) {
  const groups = new Map();
  for (const record of all) {
    if (record.demo || record.local) continue;
    const name = record.route?.[field] || "Уточняется";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(record);
  }
  return [...groups].map(([name, records]) => {
    const closed = records.filter((record) => stateOf(record) === 'done');
    return {name, records, closed, onTime: closed.filter((record) => record.closed <= record.due).length,
      late: records.filter(wasLate).length};
  });
}

function average(records, field) {
  const eligible = records.filter((record) => record[field]);
  return eligible.length ? timeLeft(eligible.reduce((sum, record) => sum + record[field] - record.created, 0) / eligible.length) : '—';
}

function table(id, headers, rows) {
  const root = byId(id);
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  const body = table.createTBody();
  for (const title of headers) {
    const th = textNode('th', title);
    th.scope = 'col';
    header.append(th);
  }
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().append(value);
  }
  root.replaceChildren(table);
}

function showCompany(group) {
  const body = openReport(group.name);
  const open = group.records.filter((record) => stateOf(record) !== 'done');
  if (!open.length) body.append(textNode('p', 'Нерешённых дефектов нет.'));
  for (const record of open) {
    const late = stateOf(record) === 'late';
    body.append(buttonFor(addressOf(record) + ' · ' + (!record.due ? 'срок уточняется' : (late ? 'просрочено на ' : 'осталось ') + timeLeft(Math.abs(record.due - Date.now()))), () => {
      byId('report-dialog').close();
      map.setView([record.lat, record.lon], 15);
      showDetail(record.id);
    }, 'company-link ' + (late ? 'late' : 'work')));
  }
}

function renderBoard() {
  const districts = grouped('district');
  table('districts', ['Район','Зарегистрировано','Устранено в срок','Просрочено','Среднее время реакции'],
    districts.map((group) => [group.name, group.records.length, group.onTime, group.late, average(group.records, 'responded')]));
  for (const [id, score] of [['responsible', (group) => group.onTime], ['problematic', (group) => group.late]]) {
    const ranked = districts.filter((group) => score(group)).sort((a, b) => score(b) / b.records.length - score(a) / a.records.length);
    byId(id).replaceChildren(...ranked.map((group) => textNode('li', group.name + ' · ' + score(group) + ' из ' + group.records.length)));
    if (!ranked.length) byId(id).append(textNode('li', 'Пока нет данных.', 'muted'));
  }
  const ratio = (group) => group.late / group.records.length;
  table('companies', ['Организация','Жалобы','Доля просроченных','Средний срок устранения'],
    grouped('company').sort((a, b) => ratio(b) - ratio(a)).map((group) =>
      [buttonFor(group.name, () => showCompany(group), 'company-link'), group.records.length,
        Math.round(ratio(group) * 100) + '%', average(group.closed, 'closed')]));
  table('agencies', ['Ведомство','Поступило','Закрыто в срок','Подготовлено жалоб','Отправлено в прокуратуру'],
    grouped('agency').map((group) => [group.name, group.records.length, group.onTime, group.late, '0']));
}

function fillFilter(select, values) {
  const choices = [...new Map(values.map((value) => typeof value === 'string'
    ? [value, {value, label:value}] : [value.value, value])).values()]
    .sort((a,b) => a.label.localeCompare(b.label, 'ru'));
  if (choices.map((choice) => choice.value).join('\u0000') === Array.from(select.options).slice(1).map((option) => option.value).join('\u0000')) return;
  const current = select.value;
  select.length = 1;
  for (const choice of choices) select.add(new Option(choice.label, choice.value));
  if (choices.some((choice) => choice.value === current)) select.value = current;
}

function fillProblemTypes(category, selected = '') {
  problemType.replaceChildren(new Option(category ? 'Выберите конкретную проблему' : 'Сначала выберите категорию', ''));
  for (const group of problemCatalog.filter((item) => !category || item.category === category)) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = group.title;
    for (const item of group.items) optgroup.append(new Option(item, item));
    problemType.append(optgroup);
  }
  if (selected && [...problemType.options].some((option) => option.value === selected)) problemType.value = selected;
}

function fillDistrictFilter() {
  const current = districtFilter.value;
  districtFilter.length = 1;
  for (const [okrug, districts] of Object.entries(districtsByAO)) {
    const group = document.createElement('optgroup');
    group.label = okrug;
    for (const district of districts) group.append(new Option(district, district));
    districtFilter.append(group);
  }
  if ([].concat(...Object.values(districtsByAO)).includes(current)) districtFilter.value = current;
}

function renderDistrictDirectory() {
  const root = byId('district-directory');
  if (!root || root.children.length) return;
  const title = textNode('p', 'Районы Москвы · 12 округов · 132 района', 'muted fine');
  root.append(title);
  for (const [okrug, districts] of Object.entries(districtsByAO)) {
    const section = document.createElement('section');
    section.append(textNode('h3', okrug));
    const list = textNode('div', '', 'district-list');
    for (const district of districts) {
      list.append(buttonFor(district, () => {
        districtFilter.value = district;
        query = '';
        byId('query').value = '';
        render();
      }, 'district-pill'));
    }
    section.append(list);
    root.append(section);
  }
}

function render() {
  let local = [];
  try { local = readRecords().map((record) => ({...record, local:true, demo:true})); } catch {}
  all = [...published, ...local, ...(published.length ? [] : sampleRecords)];
  fillDistrictFilter();
  renderDistrictDirectory();
  fillFilter(topicFilter, problemCatalog.flatMap((group) => group.items).concat(
    all.map((record) => record.problemType || record.category)));
  fillFilter(workflowFilter, Object.entries(workflowLabels).map(([value, label]) => ({value, label})));
  visible = all.filter((record) =>
    (!districtFilter.value || districtOf(record) === districtFilter.value) &&
    (!topicFilter.value || (record.problemType || record.category) === topicFilter.value) &&
    (!workflowFilter.value || record.status === workflowFilter.value || (workflowFilter.value === 'overdue' && stateOf(record) === 'late')) &&
    (searchPoint ? distanceKm(record, searchPoint) <= 1 : addressOf(record).toLocaleLowerCase('ru').includes(query)));
  if (selected && !all.some((record) => record.id === selected)) selected = null;
  byId('in-work').textContent = all.filter((record) => stateOf(record) === 'work').length;
  byId('late-today').textContent = all.filter((record) => wasLate(record) && date.format(record.due) === date.format(Date.now())).length;
  byId('map-total').textContent = 'На карте · ' + visible.length;
  previousStates = all.map((record) => stateOf(record) + wasLate(record)).join() + date.format(Date.now());
  if (yandex) drawYandexMarkers();
  else drawMap();
  drawDetail();
  renderLog();
  renderBoard();
  if (profile && byId("account-dialog").open) renderCabinet();
}

function focusSearch() {
  if (searchPoint) map.setView([searchPoint.lat, searchPoint.lon], 15);
  else if ((query || districtFilter.value || topicFilter.value || workflowFilter.value) && visible.length === 1) map.setView([visible[0].lat, visible[0].lon], 15);
  else if ((query || districtFilter.value || topicFilter.value || workflowFilter.value) && visible.length) map.fitBounds(visible.map((record) => [record.lat, record.lon]), {maxZoom:15, padding:[30, 30]});
  else if (!query && !districtFilter.value && !topicFilter.value && !workflowFilter.value) map.setView([55.758, 37.617], 11);
}

let routePreview;
function refreshRoute() {
  clearTimeout(routePreview);
  routePreview = null;
  const category = byId('category').value;
  const address = byId('address').value.trim();
  const point = parsePoint(coordinates.value);
  const preview = byId('route');
  if (!category || !point) {
    preview.textContent = [
      !category && 'общую категорию',
      !point && 'корректные координаты',
    ].filter(Boolean).join(' и ') + ' для проверки.';
    return;
  }
  if (!address) {
    preview.textContent = 'Адрес можно оставить пустым; для автоматической маршрутизации укажите его полностью.';
    return;
  }
  preview.textContent = 'Проверяем справочник…';
  routePreview = setTimeout(async () => {
    const request = routePreview;
    try {
      const {route, duplicates} = await authRequest('route-preview', {category,address,...point});
      if (request !== routePreview) return;
      const routeText = route
        ? route.recipient + ' · ' + route.company + ' · ' + route.days + ' дн. · ' + route.basis
        : 'Подтверждённый маршрут отсутствует. Обращение будет опубликовано со статусом «На проверке».';
      const duplicateText = duplicates?.length
        ? ' Возможные дубли: ' + duplicates.map((item) => item.address).join('; ') + '.' : '';
      preview.textContent = routeText + duplicateText;
    } catch (error) {
      if (request === routePreview) preview.textContent = error.message;
    }
  }, 250);
}

function getLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Геолокация недоступна. Можно указать координаты вручную.'));
      return;
    }
    let best;
    let watch;
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (watch !== undefined) navigator.geolocation.clearWatch(watch);
      if (best) resolve(best);
      else reject(error || new Error('Не удалось определить местоположение. Можно указать координаты вручную.'));
    };
    const timer = setTimeout(() => finish(), 15000);
    try {
      watch = navigator.geolocation.watchPosition(({coords}) => {
        const point = {lat:coords.latitude, lon:coords.longitude, accuracy:coords.accuracy};
        if (!validPoint(point.lat, point.lon)) return;
        if (!best || (Number.isFinite(point.accuracy) &&
            (!Number.isFinite(best.accuracy) || point.accuracy < best.accuracy))) best = point;
        // A fix within roughly a building's size is good enough; stop watching
        // instead of keeping the browser GPS active indefinitely.
        if (Number.isFinite(point.accuracy) && point.accuracy <= 50) finish();
      }, (error) => {
        if (error.code === error.PERMISSION_DENIED) finish(new Error('Доступ к геолокации запрещён. Разрешите его для этого сайта или укажите координаты вручную.'));
      }, {enableHighAccuracy:true, maximumAge:0, timeout:15000});
    } catch {
      finish(new Error('Геолокация недоступна. Можно указать координаты вручную.'));
    }
  });
}

function setPoint(point, source) {
  const lookup = ++locationLookupRequest;
  coordinates.value = point.lat.toFixed(6) + ', ' + point.lon.toFixed(6);
  syncReportMapPoint(point);
  coordinates.setCustomValidity('');
  confirmed.checked = false;
  const accuracy = Number.isFinite(point.accuracy) ? Math.max(1, Math.round(point.accuracy)) : null;
  const quality = accuracy
    ? ` Точность браузера примерно ±${accuracy} м${accuracy > 500 ? '. Проверьте точку вручную — позиция может быть приблизительной.' : '.'}`
    : '';
  const geoSource = byId('geo-source');
  geoSource.textContent = source + quality;
  geoSource.className = accuracy > 500 ? 'status fine' : 'muted fine';
  addressStatus.className = 'muted fine';
  addressStatus.textContent = 'Проверяем координаты по карте…';
  reverseGeocode(point).then((info) => {
    if (lookup !== locationLookupRequest) return;
    showGeoCheck(info);
  }).catch(() => {
    if (lookup === locationLookupRequest) showGeoCheck(null);
  });
  refreshRoute();
}

async function locate() {
  const request = ++locationRequest;
  status.textContent = 'Запрашиваем геолокацию браузера…';
  try {
    const point = await getLocation();
    if (request !== locationRequest) return;
    setPoint(point, 'Геолокация браузера получена. Проверьте координаты и подтвердите место.');
    status.textContent = '';
  } catch (error) {
    if (request === locationRequest) status.textContent = error.message;
  }
}

async function locateByAddress() {
  const value = address.value.trim();
  if (value.length < 3) {
    addressStatus.className = 'status fine';
    addressStatus.textContent = 'Сначала укажите улицу и номер дома.';
    address.focus();
    return;
  }
  const request = ++locationLookupRequest;
  findAddress.disabled = true;
  addressStatus.className = 'status fine';
  addressStatus.textContent = 'Ищем адрес на карте…';
  try {
    const result = await geocodeAddress(/москва/i.test(value) ? value : 'Москва, ' + value);
    if (request !== locationLookupRequest) return;
    if (result.address) address.value = result.address;
    setPoint({lat: result.lat, lon: result.lon}, 'Координаты получены по адресу. Проверьте место и подтвердите его.');
    // The forward-geocoding result is more specific than a second reverse request.
    showGeoCheck(result);
  } catch (error) {
    if (request === locationLookupRequest) {
      addressStatus.className = 'status fine';
      addressStatus.textContent = error.message;
    }
  } finally {
    findAddress.disabled = false;
  }
}

function verifyManualPoint() {
  const point = parsePoint(coordinates.value);
  if (!point) return;
  syncReportMapPoint(point);
  const lookup = ++locationLookupRequest;
  addressStatus.className = 'muted fine';
  addressStatus.textContent = 'Проверяем введённые координаты по карте…';
  reverseGeocode(point).then((info) => {
    if (lookup === locationLookupRequest) showGeoCheck(info);
  }).catch(() => {
    if (lookup === locationLookupRequest) showGeoCheck(null);
  });
}

function parseGps(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;
  for (let marker = 2; marker + 4 <= view.byteLength;) {
    if (view.getUint8(marker) !== 0xff) return null;
    const code = view.getUint8(marker + 1);
    if (code === 0xda || code === 0xd9) return null;
    if (code === 0xff) { marker++; continue; }
    const size = view.getUint16(marker + 2);
    const end = marker + 2 + size;
    if (size < 2 || end > view.byteLength) return null;
    if (code === 0xe1 && size >= 16 && view.getUint32(marker + 4) === 0x45786966 && view.getUint16(marker + 8) === 0) {
      return tiffGps(new DataView(buffer, marker + 10, end - marker - 10));
    }
    marker = end;
  }
  return null;
}

function tiffGps(tiff) {
  const order = tiff.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const little = order === 0x4949;
  if (tiff.getUint16(2, little) !== 42) return null;
  function findEntry(offset, tag) {
    const count = tiff.getUint16(offset, little);
    if (offset + 2 + count * 12 > tiff.byteLength) return null;
    for (let index = 0; index < count; index++) {
      const entry = offset + 2 + index * 12;
      if (tiff.getUint16(entry, little) === tag) return entry;
    }
    return null;
  }
  const pointer = findEntry(tiff.getUint32(4, little), 0x8825);
  if (pointer === null || tiff.getUint16(pointer + 2, little) !== 4) return null;
  const gps = tiff.getUint32(pointer + 8, little);
  function angle(refTag, valueTag, positive, negative) {
    const ref = findEntry(gps, refTag);
    const value = findEntry(gps, valueTag);
    if (ref === null || value === null || tiff.getUint16(value + 2, little) !== 5 || tiff.getUint32(value + 4, little) !== 3) return NaN;
    const direction = String.fromCharCode(tiff.getUint8(ref + 8));
    if (direction !== positive && direction !== negative) return NaN;
    const base = tiff.getUint32(value + 8, little);
    const component = (offset) => tiff.getUint32(offset, little) / tiff.getUint32(offset + 4, little);
    return (direction === negative ? -1 : 1) * (component(base) + component(base + 8) / 60 + component(base + 16) / 3600);
  }
  const lat = angle(1, 2, 'N', 'S');
  const lon = angle(3, 4, 'E', 'W');
  return validPoint(lat, lon) ? {lat, lon} : null;
}

const MAX_PHOTOS = 10;
let photoEditors = [];
let photoRevision = 0;
let reportId;
function clearPhoto() {
  photoRevision++;
  photoEditors = [];
  byId('photo-editor').replaceChildren();
}

function validateImage(image) {
  if (!image || !['image/jpeg', 'image/png', 'image/webp'].includes(image.type)) throw new Error('Выберите фотографию в формате JPEG, PNG или WebP.');
  if (image.size > 12 * 1024 * 1024) throw new Error('Фотография должна быть не больше 12 МБ.');
}

file.addEventListener('change', async () => {
  const request = ++locationRequest;
  locationLookupRequest++;
  clearPhoto();
  coordinates.value = '';
  coordinates.setCustomValidity('');
  confirmed.checked = false;
  byId('geo-source').className = 'muted fine';
  byId('geo-source').textContent = 'Ожидаем координаты.';
  addressStatus.className = 'muted fine';
  addressStatus.textContent = 'Адрес поможет заменить неточную геолокацию компьютера.';
  refreshRoute();
  status.textContent = '';
  const images = Array.from(file.files || []);
  if (!images.length) return;
  if (images.length > MAX_PHOTOS) {
    file.value = '';
    status.textContent = `Можно прикрепить не больше ${MAX_PHOTOS} фотографий.`;
    return;
  }
  try { images.forEach(validateImage); }
  catch (error) {
    file.value = '';
    status.textContent = error.message;
    return;
  }
  const revision = photoRevision;
  const editorTask = (async () => {
    const editors = [];
    for (const [index, image] of images.entries()) {
      const editor = await makePhotoEditor(image, `Фото ${index + 1} из ${images.length}`);
      if (photoRevision !== revision) return;
      editors.push(editor);
    }
    photoEditors = editors;
    byId('photo-editor').append(...editors.map((editor) => editor.element));
  })().catch((error) => { if (photoRevision === revision) status.textContent = error.message; });
  let point = null;
  for (const image of images) {
    try {
      if (image.type === 'image/jpeg') point = parseGps(await image.arrayBuffer());
    } catch {}
    if (point) break;
  }
  await editorTask;
  if (request !== locationRequest) return;
  if (point) setPoint(point, 'Координаты из фотографии. Подтвердите, что они относятся к месту дефекта.');
  else await locate();
});

async function makePhotoEditor(image, title = '') {
  validateImage(image);
  const bitmap = await createImageBitmap(image);
  const element = textNode('div', '', 'photo-tools');
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-label', 'Предпросмотр фотографии');
  const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  const masks = [];
  let start;
  let draft;
  let pointer;
  const paint = () => {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(original, 0, 0);
    ctx.fillStyle = '#111';
    for (const [x,y,w,h] of masks) ctx.fillRect(x,y,w,h);
    if (draft) ctx.fillRect(...draft);
    undo.disabled = !masks.length;
  };
  const original = document.createElement('canvas');
  original.width = canvas.width;
  original.height = canvas.height;
  original.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const at = (event) => {
    const rect = canvas.getBoundingClientRect();
    return [clamp((event.clientX - rect.left) / rect.width,0,1) * canvas.width,
      clamp((event.clientY - rect.top) / rect.height,0,1) * canvas.height];
  };
  const undo = buttonFor('Отменить последнее закрытие', () => { masks.pop(); paint(); });
  canvas.onpointerdown = (event) => {
    if (pointer !== undefined || event.button !== 0) return;
    pointer = event.pointerId;
    start = at(event);
    canvas.setPointerCapture(pointer);
  };
  canvas.onpointermove = (event) => {
    if (event.pointerId !== pointer) return;
    const [x,y] = at(event);
    draft = [start[0], start[1], x - start[0], y - start[1]];
    paint();
  };
  canvas.onpointerup = (event) => {
    if (event.pointerId === pointer && draft && Math.abs(draft[2]) >= 3 && Math.abs(draft[3]) >= 3) masks.push(draft);
  };
  canvas.onlostpointercapture = (event) => {
    if (event.pointerId !== pointer) return;
    pointer = draft = undefined;
    paint();
  };
  if (title) element.append(textNode('strong', title, 'photo-label'));
  element.append(textNode('p', 'Закройте лица и номера: выделите участок снимка пальцем или мышью.', 'muted fine'), canvas, undo);
  paint();
  return {element, jpeg() { draft = undefined; paint(); return canvas.toDataURL('image/jpeg', .78); }};
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  status.textContent = '';
  const point = parsePoint(coordinates.value);
  if (!point) {
    coordinates.setCustomValidity('Укажите широту и долготу через запятую.');
    coordinates.reportValidity();
    return;
  }
  if (!confirmed.checked) return;
  if (!description.value.trim()) {
    description.setCustomValidity('Опишите, что вызывает беспокойство на фото.');
    description.reportValidity();
    return;
  }
  if (!photoEditors.length) {
    status.textContent = 'Дождитесь загрузки фотографий.';
    return;
  }
  const photos = photoEditors.map((editor) => editor.jpeg());
  if (photos.reduce((total, photo) => total + photo.length, 0) > 20_000_000) {
    status.textContent = 'Суммарный размер фотографий слишком большой. Выберите снимки меньшего размера.';
    return;
  }
  const submission = {id:reportId, category:byId('category').value, problemType:problemType.value,
    address:byId('address').value.trim(),
    ...point, description:description.value.trim(),
    publicAuthor:byId('public-author').checked};
  if (photos.length === 1) submission.photo = photos[0];
  else submission.photos = photos;
  save.disabled = true;
  status.textContent = photos.length > 1 ? `Обрабатываем ${photos.length} фотографий…` : 'Обрабатываем фотографию…';
  try {
    const result = await authRequest('publish', submission);
    const {record} = result;
    syncRevision++;
    published = [record, ...published.filter((item) => item.id !== record.id)];
    capture.close();
    query = '';
    searchPoint = null;
    byId('query').value = '';
    districtFilter.value = topicFilter.value = workflowFilter.value = '';
    searchStatus.textContent = result.duplicates?.length
      ? 'Обращение принято на проверку. Найдены похожие обращения — модератор проверит дубликат.'
      : 'Обращение принято на проверку. После одобрения оно появится в публичном реестре.';
    map.setView([record.lat, record.lon], 16);
    selected = record.id;
    render();
    syncRegistry().catch(() => {});
  } catch (error) {
    status.textContent = error.name === 'QuotaExceededError' ? 'Локальное хранилище заполнено.' : error.message;
  } finally { save.disabled = false; }
});

byId('add').addEventListener('click', async () => {
  await sessionReady;
  if (!profile) {
    account.click();
    authStatus.textContent = 'Войдите для публикации обращения.';
    return;
  }
  reportId = globalThis.crypto?.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2);
  reportMapRetryCount = 0;
  capture.showModal();
  ensureReportMap();
  setTimeout(() => reportMapInstance?.container.fitToViewport(), 0);
});
byId('close-capture').addEventListener('click', () => { if (!save.disabled) capture.close(); });
capture.addEventListener('cancel', (event) => { if (save.disabled) event.preventDefault(); });
capture.addEventListener('close', () => {
  resetReportMap();
  locationRequest++;
  locationLookupRequest++;
  clearPhoto();
  form.reset();
  fillProblemTypes('');
  coordinates.setCustomValidity('');
  description.setCustomValidity('');
  status.textContent = '';
  byId('geo-source').className = 'muted fine';
  byId('geo-source').textContent = 'Координаты берутся из фотографии или уточняются перед фиксацией.';
  addressStatus.className = 'muted fine';
  addressStatus.textContent = 'Адрес поможет заменить неточную геолокацию компьютера.';
  refreshRoute();
});
byId('locate').addEventListener('click', locate);
findAddress.addEventListener('click', locateByAddress);
description.addEventListener('input', () => description.setCustomValidity(''));
coordinates.addEventListener('input', () => {
  coordinates.setCustomValidity('');
  locationRequest++;
  locationLookupRequest++;
  confirmed.checked = false;
  status.textContent = '';
  byId('geo-source').className = 'muted fine';
  byId('geo-source').textContent = 'Координаты указаны вручную.';
  addressStatus.className = 'muted fine';
  addressStatus.textContent = 'Координаты указаны вручную. Сверьте их с адресом.';
});
coordinates.addEventListener('change', verifyManualPoint);
address.addEventListener('input', () => {
  addressStatus.className = 'muted fine';
  addressStatus.textContent = 'Адрес изменён. Нажмите «Найти координаты по адресу», чтобы обновить точку.';
});
form.addEventListener('input', refreshRoute);
byId('category').addEventListener('change', () => {
  fillProblemTypes(byId('category').value);
  refreshRoute();
});

for (const filter of [districtFilter, topicFilter, workflowFilter, sortFilter]) {
  filter.addEventListener('change', () => {
    if (filter !== sortFilter) selected = null;
    render();
    if (filter !== sortFilter) focusSearch();
  });
}

byId('search').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = byId('query').value.trim();
  searchPoint = parsePoint(value);
  query = searchPoint ? '' : value.toLocaleLowerCase('ru');
  searchStatus.textContent = searchPoint ? 'Поиск в радиусе 1 км от указанных координат.' : '';
  selected = null;
  render();
  focusSearch();
});
byId('query').addEventListener('input', () => {
  if (byId('query').value) return;
  query = '';
  searchPoint = null;
  searchStatus.textContent = '';
  selected = null;
  render();
  focusSearch();
});
byId('nearby').addEventListener('click', async () => {
  searchStatus.textContent = 'Запрашиваем геолокацию браузера…';
  try {
    searchPoint = await getLocation();
    query = '';
    byId('query').value = searchPoint.lat.toFixed(6) + ', ' + searchPoint.lon.toFixed(6);
    searchStatus.textContent = 'Поиск в радиусе 1 км от вашего местоположения.';
    selected = null;
    render();
    focusSearch();
  } catch (error) { searchStatus.textContent = error.message; }
});
const themeKey = key + '-theme';
let profile = '';
let profileRole = '';
function preference(name) {
  try { return localStorage.getItem(name); } catch { return null; }
}
function remember(name, value) {
  try { localStorage.setItem(name, value); } catch {}
}
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  byId('brand-logo').src = '/logo.svg';
  byId('theme').textContent = theme === 'dark' ? '☀' : '☾';
  byId('theme').title = theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему';
  byId('theme').setAttribute('aria-label', byId('theme').title);
}
const account = document.querySelector('[data-account]');
let oauthConfig = {google:false, yandex:false};
function applyProfile(value) {
  profile = value;
  account.textContent = value ? 'Личный кабинет' : 'Вход / регистрация';
}
function applyOAuthOptions(options = oauthConfig) {
  options = options || {};
  oauthConfig = {google:Boolean(options.google), yandex:Boolean(options.yandex)};
  const google = byId('google-login');
  const yandex = byId('yandex-login');
  google.hidden = !oauthConfig.google;
  yandex.hidden = !oauthConfig.yandex;
  byId('oauth-options').hidden = Boolean(profile) || !(oauthConfig.google || oauthConfig.yandex);
}
applyTheme(preference(themeKey) || 'dark');
byId('theme').onclick = () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(theme);
  remember(themeKey, theme);
  drawMap();
};
const authForm = byId('profile-form');
const authStatus = byId('auth-status');
const password = byId('password');
const repeat = byId('password-repeat');
let authMode = 'login';

async function authRequest(action, data) {
  if (location.protocol === 'file:') throw Error('Откройте сайт через сервер приложения.');
  const controller = new AbortController();
  const timeoutMs = ['ai-analyze', 'ai-help'].includes(action) ? 130000 : action === 'publish' ? 30000 : 8000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const options = data === undefined ? {} : {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
  };
  options.signal = controller.signal;
  try {
    const response = await fetch('/api/' + action, options);
    if (!response.headers.get('Content-Type')?.includes('application/json')) throw Error('Сервер учётных записей недоступен.');
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw Error('Сервер не ответил за ' + timeoutMs / 1000 + ' секунд. Проверьте, запущен ли server.py.');
    if (error instanceof TypeError) throw Error('Не удалось подключиться к серверу. Запустите server.py и обновите страницу.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function setAuthMode(mode) {
  authMode = mode;
  const register = mode === 'register';
  authStatus.textContent = '';
  password.value = repeat.value = '';
  byId('repeat-label').hidden = !register;
  repeat.required = register;
  password.minLength = register ? 8 : 1;
  password.autocomplete = register ? 'new-password' : 'current-password';
  byId('auth-submit').textContent = register ? 'Зарегистрироваться' : 'Войти';
  byId('login-tab').setAttribute('aria-pressed', String(!register));
  byId('register-tab').setAttribute('aria-pressed', String(register));
}

function updateAccount(name, role = '', oauth = oauthConfig) {
  applyProfile(name || '');
  applyOAuthOptions(oauth);
  profileRole = role || '';
  byId('auth-tabs').hidden = Boolean(profile);
  authForm.hidden = Boolean(profile);
  byId('sign-out').hidden = !profile;
  byId('cabinet').hidden = !profile;
  byId('admin-panel').hidden = !['admin', 'moderator', 'operator'].includes(profileRole);
  byId('account-title').textContent = profile ? 'Личный кабинет · ' + profile : 'Вход / регистрация';
  if (['admin', 'moderator', 'operator'].includes(profileRole)) renderAdmin();
}

async function renderAdmin() {
  const target = byId('admin-records');
  if (!target || !['admin', 'moderator', 'operator'].includes(profileRole)) return;
  target.replaceChildren(textNode('p', 'Загрузка данных…', 'muted fine'));
  try {
    const data = await authRequest('admin');
    byId('admin-role').textContent = ({admin:'ADMIN', moderator:'MODERATOR', operator:'OPERATOR'})[data.role] || data.role;
    const aiStatus = byId('admin-ai-status');
    if (data.ai?.enabled) {
      aiStatus.textContent = 'Режим Ollama настроен · использовано за последние 24 часа: ' + data.ai.used + ' из ' + data.ai.limit + ' · модель: ' + data.ai.model;
    } else {
      aiStatus.textContent = data.ai?.error
        ? 'ИИ (Ollama) отключён: ' + data.ai.error
        : 'ИИ (Ollama) не активирован: запустите Ollama и загрузите модель. Анализ запускается только вручную.';
    }
    const can = (operation) => operation === 'ai-analyze' || data.role === 'admin' ||
      (data.role === 'moderator' && ['approve', 'reject'].includes(operation)) ||
      (data.role === 'operator' && ['respond', 'assign', 'set-status'].includes(operation));
    for (const [key, value] of Object.entries(data.stats)) byId('admin-' + key).textContent = value;
    const analyticsRoot = byId('admin-analytics');
    analyticsRoot.replaceChildren();
    for (const [status, count] of Object.entries(data.analytics.byStatus || {})) {
      const item = textNode('div', '', 'analytics-item');
      item.append(textNode('strong', String(count)), textNode('span', workflowLabels[status] || status));
      analyticsRoot.append(item);
    }
    target.replaceChildren();
    for (const record of data.records) {
      const item = textNode('article', '', 'admin-record');
      const body = textNode('div', '');
      body.append(textNode('strong', record.category),
        ...(record.problem_type ? [textNode('span', 'Проблема: ' + record.problem_type, 'muted fine')] : []),
        textNode('span', 'ID: ' + record.id, 'muted fine'),
        textNode('span', record.address, 'muted fine'),
        textNode('span', 'Автор: ' + record.username, 'muted fine'),
        textNode('span', 'Статус: ' + (workflowLabels[record.status] || record.status), 'muted fine'),
        textNode('span', 'Модерация: ' + record.moderation_status, 'muted fine'),
        textNode('span', 'Исполнитель: ' + (record.assignee || 'не назначен'), 'muted fine'),
        textNode('span', 'Событий в истории: ' + (record.events?.length || 0), 'muted fine'));
      if (record.ai?.status === 'completed' && record.ai.result) {
        const result = record.ai.result;
        body.append(textNode('span', 'ИИ: ' + result.category + ' · приоритет: ' +
          (aiPriorityLabels[result.priority] || result.priority) + ' · уверенность: ' +
          Math.round(result.confidence * 100) + '%', 'muted fine'),
          textNode('span', 'Резюме ИИ: ' + result.summary, 'muted fine'));
        if (result.privacy_warning) body.append(textNode('span', 'Предупреждение ИИ: ' + result.privacy_warning, 'rejected fine'));
      } else if (record.ai?.status === 'error') {
        body.append(textNode('span', 'Последний анализ ИИ не выполнен: ' + record.ai.error, 'rejected fine'));
      }
      const actions = textNode('div', '', 'admin-actions');
      if (record.moderation_status === 'pending' && can('approve')) {
        actions.append(buttonFor('Одобрить', () => adminAction(record.id, 'approve')),
          buttonFor('Отклонить', () => adminAction(record.id, 'reject')));
      }
      if (can('assign')) actions.append(buttonFor('Назначить', () => adminAction(record.id, 'assign')));
      if (!record.responded && can('respond')) actions.append(buttonFor('Зафиксировать ответ', () => adminAction(record.id, 'respond')));
      if (can('set-status') && record.status !== 'in_progress' && record.status !== 'closed') {
        actions.append(buttonFor('В работу', () => adminAction(record.id, 'set-status', {status:'in_progress'})));
      }
      if (data.role === 'admin') {
        actions.append(buttonFor('Объединить', () => adminAction(record.id, 'merge')),
          buttonFor('Удалить', () => adminAction(record.id, 'delete'), 'danger'));
      }
      if (data.ai?.enabled && can('ai-analyze') && record.ai?.status !== 'completed') {
        actions.append(buttonFor(record.ai?.status === 'error' ? 'Повторить анализ ИИ' : 'Анализировать ИИ',
          () => adminAction(record.id, 'ai-analyze')));
      }
      item.append(body, actions);
      target.append(item);
    }
    if (!data.records.length) target.append(textNode('p', 'Обращений пока нет.', 'muted'));
    const users = byId('admin-users-list');
    users.hidden = data.role !== 'admin';
    if (users.previousElementSibling) users.previousElementSibling.hidden = data.role !== 'admin';
    users.replaceChildren();
    for (const user of data.role === 'admin' ? data.users || [] : []) {
      const row = textNode('div', '', 'admin-user');
      const name = textNode('span', user.username + ' · ' + user.role);
      const select = document.createElement('select');
      for (const role of ['user','moderator','operator','admin']) select.add(new Option(role, role));
      select.value = user.role;
      select.onchange = () => adminAction(null, 'set-role', {userId:user.id, role:select.value});
      row.append(name, select);
      users.append(row);
    }
  } catch (error) {
    target.replaceChildren(textNode('p', error.message, 'status'));
  }
}

async function adminAction(id, operation, extra = {}) {
  if (operation === 'delete' && !confirm('Удалить это обращение без возможности восстановления?')) return;
  let aiButton;
  if (operation === 'ai-analyze') {
    aiButton = [...document.querySelectorAll('.admin-actions button')].find((button) =>
      /анализировать ИИ|повторить анализ ИИ/i.test(button.textContent));
    if (aiButton) {
      aiButton.disabled = true;
      aiButton.textContent = 'Анализирую…';
    }
  }
  const data = {...extra, id, operation};
  if (operation === 'reject') {
    const note = prompt('Причина отклонения:');
    if (!note) return;
    data.note = note;
  }
  if (operation === 'assign') {
    const assignee = prompt('Исполнитель или организация:');
    if (!assignee) return;
    data.assignee = assignee;
    data.note = prompt('Комментарий исполнителю (необязательно):') || '';
  }
  if (operation === 'merge') {
    const targetId = prompt('ID обращения, с которым объединить текущую запись:');
    if (!targetId) return;
    data.targetId = targetId.trim();
  }
  try {
    await authRequest(operation === 'ai-analyze' ? 'ai-analyze' : 'admin-action', data);
    await renderAdmin();
    await syncRegistry();
  } catch (error) {
    byId('auth-status').textContent = error.message;
    if (operation === 'ai-analyze') await renderAdmin();
  }
}

const noticeButton = byId('notifications');
let syncRevision = 0;
async function syncRegistry() {
  const request = ++syncRevision;
  const data = await authRequest('reports');
  if (request !== syncRevision) return;
  const changed = JSON.stringify(published) !== JSON.stringify(data.records);
  const noticesChanged = JSON.stringify(notifications) !== JSON.stringify(data.notifications);
  published = data.records;
  notifications = data.notifications;
  const unread = notifications.filter((item) => !item.read).length;
  noticeButton.hidden = !profile;
  noticeButton.textContent = unread ? 'Уведомления · ' + unread : 'Уведомления';
  if (changed) render();
  else if (noticesChanged && profile && byId('account-dialog').open) renderCabinet();
}
const noticeLabels = {
  registered:'Обращение принято', routed:'Назначен исполнитель и срок', response:'Получен первый ответ',
  late:'Срок истёк · черновик жалобы готов', closed:'Устранено · фото опубликовано'
};

function openCabinetRecord(id) {
  const record = published.find((item) => item.id === id && item.mine);
  if (!record) return;
  byId('account-dialog').close();
  map.setView([record.lat, record.lon], 15);
  showDetail(record.id);
  if (!window.matchMedia('(max-width: 52rem)').matches) byId('detail').scrollIntoView({block:'nearest'});
}

function renderCabinet() {
  const reports = byId('my-reports');
  const notices = byId('my-notices');
  const unread = notifications.filter((notice) => !notice.read).length;
  byId('cabinet-unread').textContent = unread ? '· ' + unread + ' новых' : '';
  reports.replaceChildren();
  notices.replaceChildren();
  for (const record of published.filter((item) => item.mine)) {
    const row = textNode('li', '');
    const state = stateOf(record);
    const button = buttonFor(record.category + ' · ' + addressOf(record), () => openCabinetRecord(record.id), 'company-link');
    row.append(button, textNode('span', labelOf(record, state), 'chip ' + state));
    reports.append(row);
  }
  if (!reports.children.length) reports.append(textNode('li', 'У вас пока нет обращений.', 'muted'));
  for (const notice of notifications) {
    const row = textNode('li', '');
    const button = buttonFor((notice.read ? '' : '● ') + (noticeLabels[notice.kind] || 'Изменение статуса') + ' · ' +
      (notice.address || notice.category), async () => {
      try {
        await authRequest('notification-read', {event:notice.event});
        notice.read = true;
        openCabinetRecord(notice.id);
        syncRegistry().catch(() => {});
      } catch (error) {
        authStatus.textContent = error.message;
      }
    }, 'company-link');
    row.append(button, textNode('p', formatTime.format(notice.at), 'muted fine notice-time'));
    notices.append(row);
  }
  if (!notices.children.length) notices.append(textNode('li', 'Уведомлений пока нет.', 'muted'));
}

noticeButton.onclick = () => {
  account.click();
  byId('my-notices').scrollIntoView({block:'nearest'});
};

const showSyncError = (error) => {
  if (!profile) searchStatus.textContent = error.message;
};
const sessionReady = authRequest('session')
  .then(result => updateAccount(result.username, result.role, result.oauth))
  .catch(showSyncError);
sessionReady.then(() => syncRegistry().catch(showSyncError));
setInterval(() => syncRegistry().catch(showSyncError), 15000);

const aiAssistant = byId('ai-assistant');
const aiAssistantToggle = byId('ai-assistant-toggle');
const aiAssistantPanel = byId('ai-assistant-panel');
const aiAssistantStatus = byId('ai-assistant-status');
const aiAssistantAnswer = byId('ai-assistant-answer');
const aiHelpForm = byId('ai-help-form');
const aiTour = byId('ai-tour');
const tourSteps = [
  ['.intro', 'Здесь коротко объясняется, как работает платформа и что произойдёт после отправки обращения.'],
  ['#add', 'Кнопка «Сообщить о дефекте» открывает форму нового обращения с фото, описанием и координатами.'],
  ['#district-filter', 'Здесь можно отфильтровать обращения по району Москвы, теме и статусу.'],
  ['#map', 'На карте отображаются опубликованные обращения. Нажмите на отметку, чтобы открыть подробности.'],
  ['[data-account]', 'В личном кабинете доступны ваши обращения, уведомления и вход в аккаунт.'],
];
let tourStep = -1;

function openAiAssistant() {
  aiAssistantPanel.hidden = false;
  aiAssistantToggle.setAttribute('aria-expanded', 'true');
}
function closeAiAssistant() {
  stopTour();
  aiAssistantPanel.hidden = true;
  aiAssistantToggle.setAttribute('aria-expanded', 'false');
}
function clearTourFocus() {
  document.querySelectorAll('.tour-focus').forEach((element) => element.classList.remove('tour-focus'));
}
function stopTour() {
  clearTourFocus();
  tourStep = -1;
  aiTour.hidden = true;
  byId('ai-assistant-actions').hidden = false;
  aiHelpForm.hidden = true;
}
let aiAnswerTimer;
function animateAiAnswer(text) {
  clearInterval(aiAnswerTimer);
  aiAssistantAnswer.hidden = false;
  aiAssistantAnswer.textContent = '';
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    aiAssistantAnswer.textContent = text;
    return;
  }
  let position = 0;
  aiAnswerTimer = setInterval(() => {
    position = Math.min(position + 3, text.length);
    aiAssistantAnswer.textContent = text.slice(0, position);
    if (position >= text.length) clearInterval(aiAnswerTimer);
  }, 14);
}
function showTourStep() {
  clearTourFocus();
  const [selector, text] = tourSteps[tourStep];
  const target = document.querySelector(selector);
  if (target) {
    target.classList.add('tour-focus');
    target.scrollIntoView({behavior: 'smooth', block: 'center'});
  }
  byId('ai-tour-progress').textContent = `Шаг ${tourStep + 1} из ${tourSteps.length}`;
  byId('ai-tour-text').textContent = text;
  byId('ai-tour-next').textContent = tourStep === tourSteps.length - 1 ? 'Готово' : 'Дальше';
}
function startTour() {
  openAiAssistant();
  byId('ai-assistant-actions').hidden = true;
  aiHelpForm.hidden = true;
  aiTour.hidden = false;
  aiAssistantStatus.textContent = '';
  tourStep = 0;
  showTourStep();
}
aiAssistantToggle.onclick = () => aiAssistantPanel.hidden ? openAiAssistant() : closeAiAssistant();
byId('ai-assistant-close').onclick = closeAiAssistant;
byId('ai-tour-start').onclick = startTour;
byId('ai-tour-close').onclick = stopTour;
byId('ai-tour-next').onclick = () => {
  if (tourStep >= tourSteps.length - 1) return stopTour();
  tourStep += 1;
  showTourStep();
};
byId('ai-help-start').onclick = () => {
  byId('ai-assistant-actions').hidden = true;
  aiHelpForm.hidden = false;
  aiTour.hidden = true;
  aiAssistantAnswer.hidden = true;
  aiAssistantAnswer.textContent = '';
  aiAssistantStatus.textContent = '';
  byId('ai-help-problem').focus();
};
byId('ai-help-back').onclick = () => {
  aiHelpForm.hidden = true;
  byId('ai-assistant-actions').hidden = false;
  aiAssistantStatus.textContent = '';
};
aiHelpForm.onsubmit = async (event) => {
  event.preventDefault();
  const submit = aiHelpForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  aiAssistantStatus.textContent = 'ИИ готовит подсказку…';
  aiAssistantAnswer.hidden = true;
  try {
    const result = await authRequest('ai-help', {problem: byId('ai-help-problem').value.trim()});
    aiAssistantStatus.textContent = '';
    animateAiAnswer(result.reply);
  } catch (error) {
    aiAssistantStatus.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
};
byId('login-tab').onclick = () => setAuthMode('login');
byId('register-tab').onclick = () => setAuthMode('register');
byId('admin-refresh').onclick = renderAdmin;
account.onclick = () => {
  setAuthMode('login');
  if (profile) renderCabinet();
  byId('account-dialog').showModal();
};
byId('account-dialog').addEventListener('close', () => authForm.reset());
authForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const mode = authMode;
  const username = byId('author').value.trim();
  if (mode === 'register' && password.value !== repeat.value) {
    authStatus.textContent = 'Пароли должны совпадать.';
    return;
  }
  const submit = byId('auth-submit');
  submit.disabled = true;
  byId('login-tab').disabled = byId('register-tab').disabled = true;
  authStatus.textContent = '';
  try {
    await sessionReady;
    const result = await authRequest(mode, {username, password:password.value, repeat:repeat.value});
    updateAccount(result.username, result.role, oauthConfig);
    syncRegistry().catch(() => {});
    authForm.reset();
    byId('account-dialog').close();
  } catch (error) {
    authStatus.textContent = error.message;
  } finally {
    submit.disabled = false;
    byId('login-tab').disabled = byId('register-tab').disabled = false;
  }
});
byId('sign-out').onclick = async () => {
  const button = byId('sign-out');
  button.disabled = true;
  try {
    await authRequest('logout', {});
    updateAccount('', '');
    syncRevision++;
    noticeButton.hidden = true;
    notifications = [];
    published = published.map((record) => ({...record, mine:false}));
    render();
    syncRegistry().catch(() => {});
    byId('account-dialog').close();
  } catch (error) {
    authStatus.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
window.addEventListener('storage', (event) => { if (event.key === key || event.key === null) render(); });
fillProblemTypes('');
refreshRoute();
render();
enableYandexMaps();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('/sw.js?v=6').catch(() => {});
}
setInterval(() => {
  const snapshot = all.map((record) => stateOf(record) + wasLate(record)).join() + date.format(Date.now());
  if (snapshot !== previousStates) render();
  else updateTimer();
}, 1000);
