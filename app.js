(() => {
  'use strict';

  const DEFAULT_RADIUS_METERS = 50;
  const DEFAULT_MINUTES_AHEAD = 20;
  const MAX_STOPS_FOR_BOARDS = 20;
  const ALLOWED_RADII = [25, 50, 100, 150, 250, 500, 1000];
  const ALLOWED_DURATIONS = [10, 15, 20, 30, 45, 60, 90, 120];
  const REJSEPLAN_GATE_URL = 'https://www.rejseplan.dk/gate';
  // HAFAS product bitmask: 32 (Bus / Bybus) + 64 (X-bus / Ekspresbus / S-bus) + 128 (Natbus)
  const BUS_PRODUCTS_BITMASK = 224;
  const BUS_PRODUCT_CLASSES = new Set([32, 64, 128]);
  const TICK_INTERVAL_MS = 10_000;
  const AUTO_REFRESH_MS = 60_000;

  const STORAGE_KEYS = {
    theme: 'afgange_theme',
    apiKey: 'afgange_rejseplanen_key',
    source: 'afgange_data_source',
    radius: 'afgange_radius_meters',
    duration: 'afgange_duration_minutes',
    sort: 'afgange_sort_mode',
  };

  function readSavedNumber(key, allowed, fallback) {
    const val = Number(localStorage.getItem(key));
    return allowed.includes(val) ? val : fallback;
  }

  function readSavedSort() {
    const val = localStorage.getItem(STORAGE_KEYS.sort);
    return val === 'platform' ? 'platform' : 'time';
  }

  // Preset areas on Aalborg Busterminal (centroids covering all bays within 50 m)
  const PRESET_AREAS = {
    'aalborg-a': {
      id: 'aalborg-a',
      label: 'Aalborg Busterminal — Perron afsnit A',
      lat: 57.04320,
      lon: 9.91837,
      radius: 50,
    },
    'aalborg-b': {
      id: 'aalborg-b',
      label: 'Aalborg Busterminal — Perron afsnit B',
      lat: 57.04209,
      lon: 9.91786,
      radius: 50,
    },
    'aalborg-c': {
      id: 'aalborg-c',
      label: 'Aalborg Busterminal — Perron afsnit C',
      lat: 57.04139,
      lon: 9.91883,
      radius: 50,
    },
  };

  // Application State
  const state = {
    source: localStorage.getItem(STORAGE_KEYS.source) || 'live',
    apiKey: localStorage.getItem(STORAGE_KEYS.apiKey) || '',
    radius: readSavedNumber(STORAGE_KEYS.radius, ALLOWED_RADII, DEFAULT_RADIUS_METERS),
    duration: readSavedNumber(STORAGE_KEYS.duration, ALLOWED_DURATIONS, DEFAULT_MINUTES_AHEAD),
    sort: readSavedSort(),
    activeTab: 'departures',
    hasServerProxy: false,
    hasServerKey: false,
    activePresetId: null,
    coords: null, // { lat, lon, accuracy, label, isGps }
    stops: [],
    departures: [],
    lastFetchedAt: null,
    isLoading: false,
    demoAnchorMs: Date.now(),
  };

  // Leaflet Map State (lazy-initialized when user opens Kort tab)
  const mapState = {
    instance: null,
    tileLayer: null,
    overlayGroup: null,
    stopMarkers: new Map(),
    lastFitKey: '',
  };

  // DOM References
  const dom = {
    headerClock: document.getElementById('header-clock'),
    btnModeIndicator: document.getElementById('btn-mode-indicator'),
    modeLabel: document.getElementById('mode-label'),
    btnThemeToggle: document.getElementById('btn-theme-toggle'),
    btnSettingsToggle: document.getElementById('btn-settings-toggle'),
    btnSettingsClose: document.getElementById('btn-settings-close'),
    settingsPanel: document.getElementById('settings-panel'),
    locationName: document.getElementById('location-name'),
    coordsDisplay: document.getElementById('coords-display'),
    gpsAccuracy: document.getElementById('gps-accuracy'),
    btnLocate: document.getElementById('btn-locate'),
    btnRefresh: document.getElementById('btn-refresh'),
    selectRadius: document.getElementById('select-radius'),
    selectDuration: document.getElementById('select-duration'),
    selectSort: document.getElementById('select-sort'),
    lastUpdated: document.getElementById('last-updated'),
    boardHint: document.getElementById('board-hint'),
    stopsHeading: document.getElementById('stops-heading'),
    footerSummary: document.getElementById('footer-summary'),
    sourceDemo: document.getElementById('source-demo'),
    sourceLive: document.getElementById('source-live'),
    sourceApi2: document.getElementById('source-api2'),
    apiKeyBox: document.getElementById('api-key-box'),
    inputApiKey: document.getElementById('input-api-key'),
    btnSaveKey: document.getElementById('btn-save-key'),
    manualCoordsForm: document.getElementById('manual-coords-form'),
    inputLat: document.getElementById('input-lat'),
    inputLon: document.getElementById('input-lon'),
    noticeBanner: document.getElementById('notice-banner'),
    tabDepartures: document.getElementById('tab-departures'),
    tabMap: document.getElementById('tab-map'),
    tabDepCount: document.getElementById('tab-dep-count'),
    tabStopsCount: document.getElementById('tab-stops-count'),
    panelDepartures: document.getElementById('panel-departures'),
    panelMap: document.getElementById('panel-map'),
    stopsMap: document.getElementById('stops-map'),
    mapHint: document.getElementById('map-hint'),
    btnMapRecenter: document.getElementById('btn-map-recenter'),
    departureCount: document.getElementById('departure-count'),
    departuresList: document.getElementById('departures-list'),
    emptyState: document.getElementById('empty-state'),
    emptyTitle: document.getElementById('empty-title'),
    emptyDescription: document.getElementById('empty-description'),
    btnOpenPresets: document.getElementById('btn-open-presets'),
    stopsCountLabel: document.getElementById('stops-count-label'),
    stopsList: document.getElementById('stops-list'),
    presetButtons: Array.from(document.querySelectorAll('[data-preset-id]')),
  };

  // =========================================================================
  // Math & Time Helpers
  // =========================================================================

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c);
  }

  function formatClock(date) {
    return date.toLocaleTimeString('da-DK', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  function formatHHMM(date) {
    return date.toLocaleTimeString('da-DK', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }

  function getCopenhagenOffsetMs(utcMs) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Copenhagen',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(utcMs));

    const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
    const asCphUtcMs = Date.UTC(
      map.year,
      map.month - 1,
      map.day,
      map.hour % 24,
      map.minute,
      map.second
    );
    return asCphUtcMs - utcMs;
  }

  function parseHafasDateTimeMs(dateStr, timeStr) {
    if (!dateStr || !timeStr) return null;
    const d = String(dateStr).trim();
    const t = String(timeStr).trim();
    if (d.length < 8 || t.length < 6) return null;

    const year = Number(d.slice(0, 4));
    const month = Number(d.slice(4, 6));
    const day = Number(d.slice(6, 8));
    const dayOffset = t.length > 6 ? Number(t.slice(0, -6)) : 0;
    const hour = Number(t.slice(-6, -4));
    const minute = Number(t.slice(-4, -2));
    const second = Number(t.slice(-2));

    if ([year, month, day, dayOffset, hour, minute, second].some((n) => !Number.isFinite(n))) {
      return null;
    }

    const utcGuessMs = Date.UTC(year, month - 1, day + dayOffset, hour, minute, second);
    const firstOffset = getCopenhagenOffsetMs(utcGuessMs);
    const adjustedMs = utcGuessMs - firstOffset;
    const secondOffset = getCopenhagenOffsetMs(adjustedMs);
    return utcGuessMs - secondOffset;
  }

  function parseApi2DateTimeMs(dateStr, timeStr) {
    if (!dateStr || !timeStr) return null;
    const dateParts = String(dateStr).split('-').map(Number);
    const timeParts = String(timeStr).split(':').map(Number);
    if (dateParts.length !== 3 || timeParts.length < 2) return null;
    const [year, month, day] = dateParts;
    const [hour, minute, second = 0] = timeParts;
    if ([year, month, day, hour, minute, second].some((n) => !Number.isFinite(n))) {
      return null;
    }
    const utcGuessMs = Date.UTC(year, month - 1, day, hour, minute, second);
    const firstOffset = getCopenhagenOffsetMs(utcGuessMs);
    const adjustedMs = utcGuessMs - firstOffset;
    const secondOffset = getCopenhagenOffsetMs(adjustedMs);
    return utcGuessMs - secondOffset;
  }

  function cleanApi2BusLine(dep) {
    const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
    const candidate = product.line || product.displayNumber || product.num || dep.name || '';
    const cleaned = String(candidate)
      .replace(/^(X\s*Bus|Eks\.?bus|Ekspresbus|Bybus|Natbus|Telebus|Flexbus|Bus)\s+/i, '')
      .trim();
    return cleaned || String(dep.name || '?').trim();
  }

  function isApi2BusDeparture(dep) {
    const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
    const cat = String(product.catOut || product.catOutS || dep.type || '').toUpperCase();
    const cls = Number(product.cls);
    if (!Number.isNaN(cls) && BUS_PRODUCT_CLASSES.has(cls)) return true;
    if (/BUS|EXB|NB|TB|X-BUS/i.test(cat)) return true;
    if (/BUS/i.test(String(dep.name || ''))) return true;
    if (/^(IC|ICL|RE|S|M|LET|F|TOG|LYN|REG)$/i.test(cat)) return false;
    return true;
  }

  function cleanHafasBusLine(prod) {
    if (!prod) return '?';
    const ctx = prod.prodCtx || {};
    const candidate = prod.nameS || ctx.line || prod.number || prod.name || ctx.name || '';
    const cleaned = String(candidate)
      .replace(/^(X\s*Bus|Eks\.?bus|Ekspresbus|Bybus|Natbus|Telebus|Flexbus|Bus)\s+/i, '')
      .trim();
    return cleaned || String(prod.name || '?').trim();
  }

  function isBusProduct(prod) {
    if (!prod) return false;
    const cls = Number(prod.cls);
    if (Number.isFinite(cls) && BUS_PRODUCT_CLASSES.has(cls)) return true;

    const ctx = prod.prodCtx || {};
    const cat = String(ctx.catOutL || ctx.catOut || ctx.catOutS || '').toUpperCase();
    const name = String(prod.name || ctx.name || '').toUpperCase();
    if (/BUS|EXB|NB|TB|X-BUS|BYBUS|NATBUS|FLEXBUS/.test(cat)) return true;
    if (/BUS/.test(name) && !/TOGBUS/.test(name)) return true;
    if (/^(IC|ICL|RE|S|S-TOG|M|METRO|LET|LETBANE|F|FÆRGE|TOG|LYN|REG)$/.test(cat.trim())) return false;
    return false;
  }

  function getBusBadgeClass(line, category = '') {
    const upper = String(line).toUpperCase().trim();
    const cat = String(category || '').toUpperCase().trim();
    if (upper.endsWith('X') || /X\s*BUS|EKSPRES/.test(cat)) return 'type-x';
    if (upper.endsWith('N') || /NATBUS/.test(cat)) return 'type-night';
    if (upper.endsWith('A')) return 'type-a';
    if (upper.endsWith('S') || upper.endsWith('C')) return 'type-s';
    if (/BYBUS/.test(cat)) return 'type-std';
    if (/^BUS$|^REGIONAL/.test(cat)) return 'type-regional';
    return 'type-std';
  }

  function extractPlatformLabel(stopName, platform) {
    const text = String(stopName || '');
    const areaMatch = text.match(/\bOmråde\s+([A-Z]\d+[A-Z]?|[A-Z]\s*\/\s*Fjernbus)\b/i);
    if (areaMatch) {
      return areaMatch[1].replace(/\s*\/\s*/, ' / ').trim();
    }
    const bayMatch = text.match(/\b(?:Perron|Felt|Standplads|Plads|Spor)\s+([A-Z0-9]+)\b/i);
    if (bayMatch) {
      return bayMatch[1].trim();
    }
    const fallback = String(platform || '').trim();
    return fallback || '';
  }

  // =========================================================================
  // Theme & UI Controls
  // =========================================================================

  function initTheme() {
    const saved = localStorage.getItem(STORAGE_KEYS.theme);
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved || (prefersDark ? 'dark' : 'light');
    applyTheme(theme);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_KEYS.theme, theme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'dark' ? '#12161c' : '#f5f3ee');
    }
    updateMapTiles(theme);
  }

  function toggleSettings(forceOpen) {
    const isCurrentlyOpen = !dom.settingsPanel.hidden;
    const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : !isCurrentlyOpen;
    dom.settingsPanel.hidden = !nextOpen;
    dom.btnSettingsToggle.setAttribute('aria-expanded', String(nextOpen));
  }

  function showNotice(message, type = 'info') {
    if (!message) {
      dom.noticeBanner.hidden = true;
      dom.noticeBanner.textContent = '';
      dom.noticeBanner.className = 'notice-banner';
      return;
    }
    dom.noticeBanner.hidden = false;
    dom.noticeBanner.textContent = message;
    dom.noticeBanner.className = `notice-banner${type !== 'info' ? ` is-${type}` : ''}`;
  }

  function updateModeUI() {
    const isHafasLive = state.source === 'live';
    const isApi2Live = state.source === 'api2';
    const isLive = isHafasLive || isApi2Live;

    dom.modeLabel.textContent = isApi2Live
      ? 'API 2.0 Live'
      : isHafasLive
        ? 'Rejseplanen Live'
        : 'Demo';
    dom.btnModeIndicator.classList.toggle('is-live', isLive);
    dom.sourceLive.checked = isHafasLive;
    dom.sourceApi2.checked = isApi2Live;
    dom.sourceDemo.checked = !isLive;
    dom.inputApiKey.value = state.apiKey;
  }

  function setLocateButtonState(isLocating) {
    dom.btnLocate.disabled = isLocating;
    const labelSpan = dom.btnLocate.querySelector('span');
    if (labelSpan) {
      labelSpan.textContent = isLocating ? 'Finder GPS…' : 'Brug min GPS';
    }
  }

  // =========================================================================
  // Data Fetching: Demo Mode & Rejseplanen HAFAS (Live, keyless)
  // =========================================================================

  function generateDemoData(lat, lon) {
    const now = Date.now();
    if (now - state.demoAnchorMs > 12 * 60_000) {
      state.demoAnchorMs = now;
    }

    // Generate simulated nearby stops relative to the user's exact GPS coordinates
    const candidateStops = [
      {
        id: 'demo-stop-1',
        name: 'Stoppested A (Område A2)',
        lat: lat + 0.00014,
        lon: lon + 0.00010,
        routes: [
          { line: '1A', category: 'Bybus', direction: 'Centrum / Banegården', offsetMin: 2, delayMin: 0 },
          { line: '14', category: 'Bybus', direction: 'Nordbyen', offsetMin: 6, delayMin: 1 },
          { line: '200S', category: 'Bus', direction: 'Station Nord', offsetMin: 13, delayMin: 0 },
          { line: '1A', category: 'Bybus', direction: 'Centrum / Banegården', offsetMin: 25, delayMin: 0 },
          { line: '14', category: 'Bybus', direction: 'Nordbyen', offsetMin: 42, delayMin: 0 },
        ],
      },
      {
        id: 'demo-stop-2',
        name: 'Stoppested B (Område B1)',
        lat: lat - 0.00031,
        lon: lon - 0.00019,
        routes: [
          { line: '42', category: 'Bus', direction: 'Sydhavnen', offsetMin: 4, delayMin: 0 },
          { line: '910X', category: 'X Bus', direction: 'Rutebilstationen', offsetMin: 11, delayMin: 2 },
          { line: '42', category: 'Bus', direction: 'Sydhavnen', offsetMin: 19, delayMin: 0 },
        ],
      },
      {
        id: 'demo-stop-far',
        name: 'Stoppested C (Område C3)',
        lat: lat + 0.00066,
        lon: lon,
        routes: [
          { line: '18', category: 'Bybus', direction: 'Østbyen', offsetMin: 3, delayMin: 0 },
          { line: '52', category: 'Bus', direction: 'Aars', offsetMin: 14, delayMin: 0 },
        ],
      },
    ].map((stop) => ({
      ...stop,
      dist: haversineMeters(lat, lon, stop.lat, stop.lon),
    }));

    const activeRadius = getEffectiveRadius();
    const stopsInRange = candidateStops
      .filter((s) => s.dist <= activeRadius)
      .sort((a, b) => a.dist - b.dist);

    const departures = [];
    for (const stop of stopsInRange) {
      for (const route of stop.routes) {
        const scheduledMs = state.demoAnchorMs + route.offsetMin * 60_000;
        const effectiveMs = scheduledMs + (route.delayMin || 0) * 60_000;
        departures.push({
          id: `${stop.id}-${route.line}-${route.offsetMin}`,
          line: route.line,
          category: route.category || '',
          direction: route.direction,
          stopName: stop.name,
          stopDist: stop.dist,
          scheduledMs,
          effectiveMs,
          delayMin: route.delayMin || 0,
          cancelled: false,
        });
      }
    }

    return {
      stops: stopsInRange,
      departures,
    };
  }

  async function fetchFromServerProxy(lat, lon, provider = 'hafas') {
    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lon),
      radius: String(getEffectiveRadius()),
      duration: String(state.duration),
      provider,
    });
    const headers = {};
    if (provider === 'api2' && state.apiKey) {
      headers['X-Rejseplanen-Key'] = state.apiKey;
    }

    const response = await fetch(`/api/departures?${params.toString()}`, { headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Serverfejl (${response.status})`);
    }
    return data;
  }

  async function callHafasGate(svcReqL) {
    const payload = {
      id: `afg${Date.now().toString(36)}`,
      ver: '1.96',
      lang: 'da',
      auth: { type: 'AID', aid: 'nextgen' },
      client: { id: 'HAFAS', type: 'WEB', name: 'Rejseplan', l: 'vs_webapp' },
      svcReqL,
    };

    const response = await fetch(REJSEPLAN_GATE_URL, {
      method: 'POST',
      headers: {
        accept: '*/*',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw new Error(`Rejseplanen svarede med HTTP ${response.status}.`);
    }

    const data = await response.json();
    if (data.err && data.err !== 'OK') {
      throw new Error(`Rejseplanen API-fejl (${data.err}): ${data.errTxt || 'Ukendt fejl'}`);
    }
    return data;
  }

  async function fetchDirectlyFromRejseplanen(lat, lon) {
    const radius = getEffectiveRadius();
    const duration = state.duration;
    const searchRadius = radius + Math.min(120, Math.max(40, Math.round(radius * 0.4)));
    const maxLoc = Math.min(50, Math.max(25, Math.ceil(radius / 10)));
    const locData = await callHafasGate([
      {
        meth: 'LocGeoPos',
        req: {
          ring: {
            cCrd: { x: Math.round(lon * 1e6), y: Math.round(lat * 1e6) },
            maxDist: searchRadius,
          },
          getStops: true,
          getPOIs: false,
          maxLoc,
          locFltrL: [{ type: 'PROD', mode: 'INC', value: String(BUS_PRODUCTS_BITMASK) }],
        },
        id: '0',
      },
    ]);

    const locSvc = (locData.svcResL || [])[0] || {};
    if (locSvc.err && locSvc.err !== 'OK') {
      if (locSvc.err === 'LOCATION' || locSvc.err === 'NO_MATCH') {
        return { stops: [], departures: [] };
      }
      throw new Error(`Kunne ikke finde stoppesteder (${locSvc.err}): ${locSvc.errTxt || 'Ukendt fejl'}`);
    }

    const rawLocs = (locSvc.res && locSvc.res.locL) || [];
    const seenStopIds = new Set();
    const stops = rawLocs
      .filter((loc) => loc && (loc.extId || loc.lid))
      .map((loc) => {
        const sLat = loc.crd && Number.isFinite(loc.crd.y) ? loc.crd.y / 1e6 : NaN;
        const sLon = loc.crd && Number.isFinite(loc.crd.x) ? loc.crd.x / 1e6 : NaN;
        const computedDist = !Number.isNaN(sLat) && !Number.isNaN(sLon)
          ? haversineMeters(lat, lon, sLat, sLon)
          : Number(loc.dist);
        const apiDist = Number(loc.dist);
        const dist = Number.isFinite(apiDist) && Number.isFinite(computedDist)
          ? Math.min(apiDist, computedDist)
          : Number.isFinite(computedDist) ? computedDist : apiDist;

        return {
          id: String(loc.extId || loc.lid),
          lid: loc.lid || '',
          name: loc.name || 'Ukendt stoppested',
          lat: sLat,
          lon: sLon,
          dist,
        };
      })
      .filter((s) => {
        if (!Number.isFinite(s.dist) || s.dist > radius) return false;
        if (seenStopIds.has(s.id)) return false;
        seenStopIds.add(s.id);
        return true;
      })
      .sort((a, b) => a.dist - b.dist);

    if (stops.length === 0) {
      return { stops: [], departures: [] };
    }

    const stopsToQuery = stops.slice(0, MAX_STOPS_FOR_BOARDS);
    const maxJny = duration > 30 ? 300 : 200;

    const boardRequests = stopsToQuery.map((stop, idx) => ({
      meth: 'StationBoard',
      req: {
        type: 'DEP',
        stbLoc: stop.lid
          ? { lid: stop.lid, extId: stop.id, name: stop.name, type: 'S' }
          : { extId: stop.id, name: stop.name, type: 'S' },
        dur: duration,
        maxJny,
        jnyFltrL: [{ type: 'PROD', mode: 'INC', value: String(BUS_PRODUCTS_BITMASK) }],
      },
      id: String(idx),
    }));

    const boardData = await callHafasGate(boardRequests);
    const seenDepIds = new Set();
    const departures = [];

    for (const svcRes of boardData.svcResL || []) {
      if (!svcRes || (svcRes.err && svcRes.err !== 'OK')) continue;
      const stop = stopsToQuery[Number(svcRes.id)];
      if (!stop) continue;

      const resObj = svcRes.res || {};
      const prodL = (resObj.common && resObj.common.prodL) || [];
      const locL = (resObj.common && resObj.common.locL) || [];
      const jnyL = resObj.jnyL || [];

      for (let idx = 0; idx < jnyL.length; idx++) {
        const jny = jnyL[idx];
        if (!jny) continue;

        const stbStop = jny.stbStop || {};
        const stopLoc = typeof stbStop.locX === 'number' ? locL[stbStop.locX] : null;

        // Ignore meta-station expansions for stops outside our matched 50 m stop
        if (stopLoc && stopLoc.extId && String(stopLoc.extId) !== stop.id) {
          continue;
        }

        const prodIdx = typeof stbStop.dProdX === 'number' ? stbStop.dProdX : jny.prodX;
        const prod = typeof prodIdx === 'number' ? prodL[prodIdx] : null;
        if (!isBusProduct(prod)) continue;

        const scheduledMs = parseHafasDateTimeMs(jny.date, stbStop.dTimeS);
        const rtMs = parseHafasDateTimeMs(jny.date, stbStop.dTimeR);
        const effectiveMs = rtMs || scheduledMs;
        if (!effectiveMs) continue;

        const depKey = `${stop.id}-${jny.jid || idx}-${stbStop.dTimeS || ''}`;
        if (seenDepIds.has(depKey)) continue;
        seenDepIds.add(depKey);

        const delayMin = scheduledMs && rtMs
          ? Math.round((rtMs - scheduledMs) / 60_000)
          : 0;

        const platform = (stbStop.dPltfR && stbStop.dPltfR.txt) || (stbStop.dPltfS && stbStop.dPltfS.txt) || '';
        const category = String((prod && prod.prodCtx && (prod.prodCtx.catOutL || prod.prodCtx.catOut)) || '').trim();

        departures.push({
          id: depKey,
          line: cleanHafasBusLine(prod),
          category,
          direction: jny.dirTxt || 'Ukendt retning',
          stopName: (stopLoc && stopLoc.name) || stop.name,
          stopDist: stop.dist,
          platform,
          scheduledMs: scheduledMs || effectiveMs,
          effectiveMs,
          delayMin,
          cancelled: Boolean(stbStop.dCncl || jny.isCncl),
        });
      }
    }

    return {
      stops: stops.map(({ lid, ...rest }) => rest),
      departures,
    };
  }

  async function fetchDirectlyFromRejseplanenApi2(lat, lon) {
    if (!state.apiKey) {
      throw new Error('Indtast din Rejseplanen API 2.0 nøgle (accessId) under Indstillinger, eller vælg "Rejseplanen Live (uden API-nøgle)".');
    }

    const base = 'https://www.rejseplanen.dk/api';
    const radius = getEffectiveRadius();
    const duration = state.duration;
    const stopsParams = new URLSearchParams({
      accessId: state.apiKey,
      originCoordLat: lat.toFixed(6),
      originCoordLong: lon.toFixed(6),
      r: String(radius),
      products: String(BUS_PRODUCTS_BITMASK),
      maxNo: '30',
      format: 'json',
      lang: 'da',
    });

    const stopsRes = await fetch(`${base}/location.nearbystops?${stopsParams.toString()}`);
    if (!stopsRes.ok) {
      throw new Error(`Rejseplanen API 2.0 svarede med HTTP ${stopsRes.status}. Tjek din API-nøgle.`);
    }
    const stopsJson = await stopsRes.json();
    const rawItems = stopsJson.stopLocationOrCoordLocation || [];

    const stops = rawItems
      .map((item) => item.StopLocation || item)
      .filter((s) => s && (s.extId || s.id))
      .map((s) => {
        const sLat = Number(s.lat);
        const sLon = Number(s.lon);
        const computedDist = !Number.isNaN(sLat) && !Number.isNaN(sLon)
          ? haversineMeters(lat, lon, sLat, sLon)
          : Number(s.dist);
        const dist = Number.isFinite(Number(s.dist)) ? Math.min(Number(s.dist), computedDist) : computedDist;
        return {
          id: String(s.extId || s.id),
          name: s.name || 'Ukendt stoppested',
          lat: sLat,
          lon: sLon,
          dist,
        };
      })
      .filter((s) => Number.isFinite(s.dist) && s.dist <= radius)
      .sort((a, b) => a.dist - b.dist);

    if (stops.length === 0) {
      return { stops: [], departures: [] };
    }

    const boardRequests = stops.slice(0, MAX_STOPS_FOR_BOARDS).map(async (stop) => {
      const boardParams = new URLSearchParams({
        accessId: state.apiKey,
        id: stop.id,
        duration: String(duration),
        products: String(BUS_PRODUCTS_BITMASK),
        maxJourneys: String(duration > 30 ? 60 : 30),
        format: 'json',
        lang: 'da',
      });
      const res = await fetch(`${base}/departureBoard?${boardParams.toString()}`);
      if (!res.ok) return [];
      const json = await res.json();
      const rawDeps = json.Departure || (json.DepartureBoard && json.DepartureBoard.Departure) || [];
      const list = Array.isArray(rawDeps) ? rawDeps : [rawDeps];

      return list
        .filter((dep) => dep && isApi2BusDeparture(dep))
        .map((dep, idx) => {
          const scheduledMs = parseApi2DateTimeMs(dep.date, dep.time);
          const rtMs = parseApi2DateTimeMs(dep.rtDate || dep.date, dep.rtTime);
          const effectiveMs = rtMs || scheduledMs;
          if (!effectiveMs) return null;

          const delayMin = scheduledMs && rtMs
            ? Math.round((rtMs - scheduledMs) / 60_000)
            : 0;

          const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
          const category = String(product.catOutL || product.catOut || product.catOutS || '').trim();

          return {
            id: `${stop.id}-${dep.JourneyDetailRef?.ref || idx}-${dep.time}`,
            line: cleanApi2BusLine(dep),
            category,
            direction: dep.direction || 'Ukendt retning',
            stopName: dep.stop || stop.name,
            stopDist: stop.dist,
            platform: dep.rtTrack || dep.track || '',
            scheduledMs: scheduledMs || effectiveMs,
            effectiveMs,
            delayMin,
            cancelled: Boolean(dep.cancelled),
          };
        })
        .filter(Boolean);
    });

    const nested = await Promise.all(boardRequests);
    return {
      stops,
      departures: nested.flat(),
    };
  }

  async function refreshDepartures() {
    if (!state.coords) return;

    state.isLoading = true;
    const refreshIcon = dom.btnRefresh.querySelector('.refresh-icon');
    if (refreshIcon) refreshIcon.classList.add('is-spinning');
    dom.btnRefresh.disabled = true;

    if (state.departures.length === 0) {
      renderSkeleton();
    }

    try {
      const { lat, lon } = state.coords;
      let result;

      if (state.source === 'demo') {
        result = generateDemoData(lat, lon);
        showNotice(
          'Demo-tilstand viser simulerede busafgange ved din GPS-position. Skift til Rejseplanen Live under Indstillinger for rigtige realtidsafgange.',
          'info'
        );
      } else if (state.source === 'api2') {
        showNotice('');
        if (state.hasServerProxy) {
          result = await fetchFromServerProxy(lat, lon, 'api2');
        } else {
          result = await fetchDirectlyFromRejseplanenApi2(lat, lon);
        }
      } else {
        showNotice('');
        if (state.hasServerProxy) {
          result = await fetchFromServerProxy(lat, lon, 'hafas');
        } else {
          result = await fetchDirectlyFromRejseplanen(lat, lon);
        }
      }

      state.stops = (result.stops || []).filter((s) => s.dist <= getEffectiveRadius());
      state.departures = result.departures || [];
      state.lastFetchedAt = new Date();
      dom.lastUpdated.textContent = `Opdateret kl. ${formatClock(state.lastFetchedAt)}`;

      renderBoard();
      renderStops();
    } catch (err) {
      console.error('Fejl ved hentning af busafgange:', err);
      const isCorsError = err instanceof TypeError && /fetch|network/i.test(err.message);
      if (isCorsError) {
        showNotice(
          'Browseren blokerede direkte kald til Rejseplanen (CORS). Start den lokale proxy-server med "npm start" eller brug Demo-tilstand.',
          'error'
        );
      } else {
        showNotice(err.message || 'Kunne ikke hente busafgange lige nu.', 'error');
      }
      state.stops = [];
      state.departures = [];
      renderBoard();
      renderStops();
    } finally {
      state.isLoading = false;
      if (refreshIcon) refreshIcon.classList.remove('is-spinning');
      dom.btnRefresh.disabled = false;
    }
  }

  // =========================================================================
  // Filtering, Sorting & Rendering
  // =========================================================================

  function getEffectiveRadius() {
    if (state.activePresetId && PRESET_AREAS[state.activePresetId]) {
      return PRESET_AREAS[state.activePresetId].radius;
    }
    return state.radius;
  }

  function updateConstraintsUI() {
    const activeRadius = getEffectiveRadius();
    const isPresetRadius = Boolean(state.activePresetId && PRESET_AREAS[state.activePresetId]);
    dom.selectRadius.value = String(activeRadius);
    const radiusTag = dom.selectRadius.closest('.constraint-tag');
    if (radiusTag) {
      radiusTag.classList.toggle('is-overridden', isPresetRadius);
      radiusTag.title = isPresetRadius
        ? `Valgt perron-afsnit bruger fast ${activeRadius} m radius (skift radius for at udvide søgningen)`
        : '';
    }
    dom.selectDuration.value = String(state.duration);
    dom.selectSort.value = state.sort;
    dom.boardHint.textContent = `Inden for ${activeRadius} m · 0–${state.duration} min`;
    dom.stopsHeading.textContent = `Stoppesteder inden for ${activeRadius} m`;
    dom.footerSummary.textContent =
      `Viser kun busafgange fra stoppesteder ≤ ${activeRadius} m væk og maks ${state.duration} min frem. Nedtælling opdateres automatisk hvert 10. sekund.`;
  }

  function parsePlatformSortKey(label) {
    const text = String(label || '').trim().toUpperCase();
    if (!text) return { hasPlatform: 1, prefix: '', isUnnumbered: 1, num: Infinity, rest: '' };
    // Match patterns like "A2", "C9", "B10", or "12"
    const match = text.match(/^([A-ZÆØÅ]*)\s*(\d+)(.*)$/);
    if (match) {
      return {
        hasPlatform: 0,
        prefix: match[1] || '',
        isUnnumbered: 0,
        num: Number(match[2]),
        rest: (match[3] || '').trim(),
      };
    }
    // Unnumbered bays like "C / FJERNBUS" sort after numbered bays of the same letter
    const letterMatch = text.match(/^([A-ZÆØÅ]+)/);
    return {
      hasPlatform: 0,
      prefix: letterMatch ? letterMatch[1] : text,
      isUnnumbered: 1,
      num: Infinity,
      rest: text,
    };
  }

  function comparePlatformLabels(aLabel, bLabel) {
    const a = parsePlatformSortKey(aLabel);
    const b = parsePlatformSortKey(bLabel);
    if (a.hasPlatform !== b.hasPlatform) return a.hasPlatform - b.hasPlatform;
    const prefixCmp = a.prefix.localeCompare(b.prefix, 'da');
    if (prefixCmp !== 0) return prefixCmp;
    if (a.isUnnumbered !== b.isUnnumbered) return a.isUnnumbered - b.isUnnumbered;
    if (a.num !== b.num) return a.num - b.num;
    return a.rest.localeCompare(b.rest, 'da', { numeric: true });
  }

  function getFilteredSortedDepartures(nowMs = Date.now()) {
    return state.departures
      .map((dep) => {
        const diffMs = dep.effectiveMs - nowMs;
        const minutesUntil = Math.floor(diffMs / 60_000);
        const platformLabel = extractPlatformLabel(dep.stopName, dep.platform);
        return {
          ...dep,
          diffMs,
          minutesUntil,
          platformLabel,
        };
      })
      .filter((dep) =>
        dep.stopDist <= getEffectiveRadius() &&
        dep.diffMs >= -30_000 &&
        dep.minutesUntil <= state.duration
      )
      .sort((a, b) => {
        if (state.sort === 'platform') {
          const platCmp = comparePlatformLabels(a.platformLabel, b.platformLabel);
          if (platCmp !== 0) return platCmp;
        }
        return a.effectiveMs - b.effectiveMs || a.stopDist - b.stopDist;
      });
  }

  function renderSkeleton() {
    dom.emptyState.hidden = true;
    dom.departuresList.innerHTML = `
      <li class="skeleton-row" aria-hidden="true"></li>
      <li class="skeleton-row" aria-hidden="true"></li>
      <li class="skeleton-row" aria-hidden="true"></li>
    `;
  }

  function renderBoard() {
    const items = getFilteredSortedDepartures();
    dom.departureCount.textContent = String(items.length);
    if (dom.tabDepCount) {
      dom.tabDepCount.textContent = String(items.length);
    }

    if (items.length === 0) {
      const activeRadius = getEffectiveRadius();
      dom.departuresList.innerHTML = '';
      dom.emptyState.hidden = false;
      if (!state.coords) {
        dom.emptyTitle.textContent = 'Venter på GPS-position';
        dom.emptyDescription.textContent =
          `Klik på "Brug min GPS" eller indtast en GPS-position manuelt for at se busafgange inden for ${activeRadius} meter.`;
      } else if (state.stops.length === 0) {
        dom.emptyTitle.textContent = `Ingen busstoppesteder inden for ${activeRadius} m`;
        dom.emptyDescription.textContent =
          `Der blev ikke fundet busstoppesteder tættere end ${activeRadius} meter på den valgte GPS-position.`;
      } else {
        dom.emptyTitle.textContent = `Ingen busafgange de næste ${state.duration} min`;
        dom.emptyDescription.textContent =
          `Der er fundet ${state.stops.length} stoppested(er) inden for ${activeRadius} m, men ingen busafgange inden for de næste ${state.duration} minutter.`;
      }
      if (state.activeTab === 'map') {
        renderMap({ fit: false });
      }
      return;
    }

    dom.emptyState.hidden = true;
    const fragment = document.createDocumentFragment();

    items.forEach((dep, index) => {
      const li = document.createElement('li');
      const mins = Math.max(0, dep.minutesUntil);
      const isNext = state.sort === 'time' && index === 0;
      const isUrgent = mins <= 2 && !dep.cancelled;
      const isSoon = mins > 2 && mins <= 5 && !dep.cancelled;

      li.className = [
        'departure-row',
        isNext ? 'is-next' : '',
        isUrgent ? 'is-urgent' : '',
        isSoon ? 'is-soon' : '',
        dep.cancelled ? 'is-cancelled' : '',
      ].filter(Boolean).join(' ');

      const badge = document.createElement('div');
      badge.className = `bus-badge ${getBusBadgeClass(dep.line, dep.category)}`;
      badge.textContent = dep.line;
      badge.setAttribute('aria-label', `Bus ${dep.line}`);

      const details = document.createElement('div');
      details.className = 'departure-details';

      const direction = document.createElement('div');
      direction.className = 'departure-direction';

      const destSpan = document.createElement('span');
      destSpan.className = 'departure-destination';
      destSpan.textContent = `mod ${dep.direction}`;
      direction.append(destSpan);

      const platformLabel = dep.platformLabel;
      if (platformLabel && !String(dep.direction || '').includes(`(${platformLabel})`)) {
        const platformSpan = document.createElement('span');
        platformSpan.className = 'departure-platform';
        platformSpan.textContent = `(${platformLabel})`;
        direction.append(platformSpan);
      }

      const sub = document.createElement('div');
      sub.className = 'departure-sub';

      const stopSpan = document.createElement('span');
      stopSpan.textContent = dep.stopName;

      const sep1 = document.createElement('span');
      sep1.className = 'meta-sep';
      sep1.setAttribute('aria-hidden', 'true');
      sep1.textContent = '·';

      const distSpan = document.createElement('span');
      distSpan.className = 'stop-dist';
      distSpan.textContent = `${dep.stopDist} m`;

      const sep2 = document.createElement('span');
      sep2.className = 'meta-sep';
      sep2.setAttribute('aria-hidden', 'true');
      sep2.textContent = '·';

      const clockSpan = document.createElement('span');
      clockSpan.className = 'clock-time';
      clockSpan.textContent = `kl. ${formatHHMM(new Date(dep.effectiveMs))}`;

      sub.append(stopSpan, sep1, distSpan, sep2, clockSpan);

      if (dep.cancelled) {
        const chip = document.createElement('span');
        chip.className = 'status-chip is-cancelled';
        chip.textContent = 'Aflyst';
        sub.append(chip);
      } else if (dep.delayMin > 0) {
        const chip = document.createElement('span');
        chip.className = 'status-chip is-delayed';
        chip.textContent = `+${dep.delayMin} min`;
        sub.append(chip);
      }

      details.append(direction, sub);

      const countdown = document.createElement('div');
      countdown.className = 'departure-countdown';

      const readout = document.createElement('div');
      readout.className = 'countdown-readout';

      const label = document.createElement('span');
      label.className = 'countdown-label';
      label.textContent = 'minutter til:';

      const value = document.createElement('span');
      value.className = 'countdown-value';
      value.textContent = String(mins);

      readout.append(label, value);
      countdown.append(readout);

      if (mins === 0 && !dep.cancelled) {
        const note = document.createElement('span');
        note.className = 'countdown-note';
        note.textContent = 'Afgår nu';
        countdown.append(note);
      } else if (isNext && !dep.cancelled) {
        const note = document.createElement('span');
        note.className = 'countdown-note';
        note.textContent = 'Næste afgang';
        countdown.append(note);
      }

      li.append(badge, details, countdown);
      fragment.append(li);
    });

    dom.departuresList.innerHTML = '';
    dom.departuresList.append(fragment);

    if (state.activeTab === 'map') {
      renderMap({ fit: false });
    }
  }

  function renderStops() {
    const count = state.stops.length;
    dom.stopsCountLabel.textContent = `${count} fundet`;
    if (dom.tabStopsCount) {
      dom.tabStopsCount.textContent = String(count);
    }
    if (dom.mapHint) {
      const stopWord = count === 1 ? 'stoppested' : 'stoppesteder';
      dom.mapHint.textContent = `Inden for ${getEffectiveRadius()} m · ${count} ${stopWord}`;
    }
    dom.stopsList.innerHTML = '';

    if (count === 0) {
      const li = document.createElement('li');
      li.className = 'stop-chip';
      li.textContent = state.coords ? `Ingen stoppesteder inden for ${getEffectiveRadius()} m` : 'Ingen GPS-position valgt endnu';
      dom.stopsList.append(li);
      if (state.activeTab === 'map') {
        renderMap({ fit: true });
      }
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const stop of state.stops) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'stop-chip-btn';
      btn.title = 'Vis stoppested på kortet';

      const name = document.createElement('span');
      name.className = 'stop-chip-name';
      name.textContent = stop.name;

      const dist = document.createElement('span');
      dist.className = 'stop-chip-dist';
      dist.textContent = `${stop.dist} m`;

      btn.append(name, dist);
      btn.addEventListener('click', () => {
        switchTab('map', { openStopId: stop.id });
      });

      li.append(btn);
      fragment.append(li);
    }
    dom.stopsList.append(fragment);

    if (state.activeTab === 'map') {
      renderMap({ fit: true });
    }
  }

  // =========================================================================
  // Interactive Map Tab (Leaflet + OpenStreetMap / CartoDB)
  // =========================================================================

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function updateMapTiles() {
    if (!mapState.instance || typeof window.L === 'undefined') return;
    if (mapState.tileLayer) return;

    const L = window.L;
    const osmStreet = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>',
      maxZoom: 19,
    });
    const esriStreet = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles &copy; Esri',
      maxZoom: 19,
    });
    const esriSat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles &copy; Esri',
      maxZoom: 19,
    });

    osmStreet.addTo(mapState.instance);
    mapState.tileLayer = osmStreet;

    L.control.layers(
      {
        'Gadekort': osmStreet,
        'Esri Kort': esriStreet,
        'Satellit': esriSat,
      },
      null,
      { position: 'topright', collapsed: true }
    ).addTo(mapState.instance);

    mapState.instance.on('baselayerchange', (ev) => {
      if (dom.stopsMap) {
        dom.stopsMap.classList.toggle('is-satellite', ev.name === 'Satellit');
      }
    });
  }

  function ensureMapInitialized() {
    if (mapState.instance) return true;
    if (!dom.stopsMap || typeof window.L === 'undefined') {
      return false;
    }

    const startLat = state.coords ? state.coords.lat : 56.2639;
    const startLon = state.coords ? state.coords.lon : 9.5018;
    const startZoom = state.coords ? 17 : 7;

    const map = window.L.map(dom.stopsMap, {
      zoomControl: true,
      scrollWheelZoom: true,
    }).setView([startLat, startLon], startZoom);

    mapState.instance = map;
    mapState.overlayGroup = window.L.featureGroup().addTo(map);
    updateMapTiles();

    // Tap/click on the map moves the search point (manual GPS)
    map.on('click', (e) => {
      const lat = e.latlng.lat;
      const lon = e.latlng.lng;
      state.demoAnchorMs = Date.now();
      setPosition({
        lat,
        lon,
        label: 'Valgt punkt på kort',
        isGps: false,
      });
    });

    return true;
  }

  function getDeparturesForStop(stop, allDepartures) {
    const prefix = `${stop.id}-`;
    return allDepartures.filter((dep) => {
      if (dep.id && String(dep.id).startsWith(prefix)) return true;
      return dep.stopName === stop.name && dep.stopDist === stop.dist;
    });
  }

  function buildStopPopupHtml(stop, stopDeps) {
    const header = `
      <div class="map-popup-header">
        <span class="map-popup-title">${escapeHtml(stop.name)}</span>
        <span class="map-popup-dist">${escapeHtml(stop.dist)} m</span>
      </div>
    `;

    if (stopDeps.length === 0) {
      return `${header}<p class="map-popup-empty">Ingen busafgange inden for de næste ${escapeHtml(state.duration)} min.</p>`;
    }

    const rows = stopDeps
      .slice(0, 5)
      .map((dep) => {
        const mins = Math.max(0, dep.minutesUntil);
        const badgeCls = getBusBadgeClass(dep.line, dep.category);
        const delayTxt = dep.cancelled
          ? ' (Aflyst)'
          : dep.delayMin > 0
            ? ` (+${dep.delayMin})`
            : '';
        const minsTxt = mins === 0 ? 'Nu' : `${mins} min`;
        return `
          <li class="map-popup-item">
            <span class="map-popup-badge ${escapeHtml(badgeCls)}">${escapeHtml(dep.line)}</span>
            <span class="map-popup-dir">mod ${escapeHtml(dep.direction)}</span>
            <span class="map-popup-mins">${escapeHtml(minsTxt)}${escapeHtml(delayTxt)}</span>
          </li>
        `;
      })
      .join('');

    return `${header}<ul class="map-popup-list">${rows}</ul>`;
  }

  function renderFallbackMap(openStopId = null) {
    if (!dom.stopsMap) return;
    const activeRadius = getEffectiveRadius();
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const ringColor = isDark ? '#f5b700' : '#0b6bcb';

    dom.stopsMap.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'fallback-map';

    // Relative radar rings representing 50% and 100% of activeRadius
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'fallback-map-svg');
    svg.setAttribute('viewBox', '0 0 400 400');
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.innerHTML = `
      <circle cx="200" cy="200" r="150" fill="${ringColor}" fill-opacity="0.08" stroke="${ringColor}" stroke-width="2" stroke-dasharray="6 6" />
      <circle cx="200" cy="200" r="75" fill="none" stroke="${ringColor}" stroke-opacity="0.35" stroke-width="1" stroke-dasharray="3 4" />
      <line x1="200" y1="36" x2="200" y2="364" stroke="${ringColor}" stroke-opacity="0.2" stroke-width="1" />
      <line x1="36" y1="200" x2="364" y2="200" stroke="${ringColor}" stroke-opacity="0.2" stroke-width="1" />
      <text x="200" y="28" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor" opacity="0.55">N</text>
      <text x="200" y="382" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor" opacity="0.55">S</text>
      <text x="378" y="204" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor" opacity="0.55">Ø</text>
      <text x="22" y="204" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor" opacity="0.55">V</text>
    `;
    wrap.append(svg);

    const note = document.createElement('div');
    note.className = 'fallback-map-note';
    note.textContent = `Nærkort · Radius ${activeRadius} m`;
    wrap.append(note);

    const userDot = document.createElement('div');
    userDot.className = 'fallback-user-dot map-user-pin';
    wrap.append(userDot);

    if (!state.coords) {
      dom.stopsMap.append(wrap);
      return;
    }

    const { lat, lon } = state.coords;
    const filteredDeps = getFilteredSortedDepartures();
    const metersPerDegLat = 111111;
    const metersPerDegLon = 111111 * Math.cos((lat * Math.PI) / 180);
    const spanMeters = Math.max(activeRadius * 1.35, 30);

    let popupEl = null;
    const openStopPopup = (stop, stopDeps) => {
      if (popupEl) popupEl.remove();
      popupEl = document.createElement('div');
      popupEl.className = 'fallback-popup';
      popupEl.innerHTML = `<button type="button" class="fallback-popup-close" aria-label="Luk">&times;</button>${buildStopPopupHtml(stop, stopDeps)}`;
      popupEl.addEventListener('click', (ev) => ev.stopPropagation());
      popupEl.querySelector('.fallback-popup-close').addEventListener('click', () => {
        popupEl.remove();
        popupEl = null;
        mapState.selectedFallbackStopId = null;
      });
      mapState.selectedFallbackStopId = stop.id;
      wrap.append(popupEl);
    };

    for (const stop of state.stops) {
      if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
      const dxMeters = (stop.lon - lon) * metersPerDegLon;
      const dyMeters = (stop.lat - lat) * metersPerDegLat;
      const pctX = Math.max(8, Math.min(92, 50 + (dxMeters / spanMeters) * 42));
      const pctY = Math.max(10, Math.min(90, 50 - (dyMeters / spanMeters) * 42));

      const stopDeps = getDeparturesForStop(stop, filteredDeps);
      const pinText = stopDeps.length > 0 ? String(stopDeps.length) : '•';
      const pinCls = stopDeps.length > 0 ? 'map-stop-pin' : 'map-stop-pin has-no-deps';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fallback-stop-btn';
      btn.style.left = `${pctX}%`;
      btn.style.top = `${pctY}%`;
      btn.title = `${stop.name} (${stop.dist} m)`;
      btn.innerHTML = `<div class="${pinCls}">${escapeHtml(pinText)}</div>`;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openStopPopup(stop, stopDeps);
      });
      wrap.append(btn);

      if ((openStopId || mapState.selectedFallbackStopId) === stop.id) {
        openStopPopup(stop, stopDeps);
      }
    }

    // Tap empty radar area to move search point
    wrap.addEventListener('click', (ev) => {
      const rect = wrap.getBoundingClientRect();
      const relX = (ev.clientX - rect.left) / rect.width - 0.5;
      const relY = 0.5 - (ev.clientY - rect.top) / rect.height;
      const newLat = lat + (relY * 2 * spanMeters) / metersPerDegLat;
      const newLon = lon + (relX * 2 * spanMeters) / metersPerDegLon;
      mapState.selectedFallbackStopId = null;
      state.demoAnchorMs = Date.now();
      setPosition({
        lat: newLat,
        lon: newLon,
        label: 'Valgt punkt på kort',
        isGps: false,
      });
    });

    dom.stopsMap.append(wrap);
  }

  function renderMap({ fit = false, openStopId = null } = {}) {
    const count = state.stops.length;
    const activeRadius = getEffectiveRadius();
    if (dom.mapHint) {
      const stopWord = count === 1 ? 'stoppested' : 'stoppesteder';
      dom.mapHint.textContent = `Inden for ${activeRadius} m · ${count} ${stopWord}`;
    }

    if (state.activeTab !== 'map') return;
    if (!ensureMapInitialized()) {
      renderFallbackMap(openStopId);
      return;
    }

    const L = window.L;
    const map = mapState.instance;

    // Preserve any currently open stop popup across 10s countdown re-renders
    let preservedStopId = openStopId;
    if (!preservedStopId) {
      for (const [stopId, existingMarker] of mapState.stopMarkers.entries()) {
        if (existingMarker.isPopupOpen()) {
          preservedStopId = stopId;
          break;
        }
      }
    }

    mapState.overlayGroup.clearLayers();
    mapState.stopMarkers.clear();

    if (!state.coords) return;

    const { lat, lon, label } = state.coords;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const circleColor = isDark ? '#f5b700' : '#0b6bcb';

    // Radius circle
    const radiusCircle = L.circle([lat, lon], {
      radius: activeRadius,
      color: circleColor,
      weight: 2,
      dashArray: '6 6',
      fillColor: circleColor,
      fillOpacity: 0.1,
      interactive: false,
    }).addTo(mapState.overlayGroup);

    // Search/GPS position marker
    const userIcon = L.divIcon({
      className: '',
      html: '<div class="map-user-pin"></div>',
      iconSize: [18, 18],
      iconAnchor: [9, 9],
    });
    L.marker([lat, lon], { icon: userIcon, zIndexOffset: 500 })
      .bindTooltip(escapeHtml(label || 'Søgepunkt'), { direction: 'top', offset: [0, -10] })
      .addTo(mapState.overlayGroup);

    // Bus stop markers with live departure popups
    const filteredDeps = getFilteredSortedDepartures();
    for (const stop of state.stops) {
      if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
      const stopDeps = getDeparturesForStop(stop, filteredDeps);
      const pinText = stopDeps.length > 0 ? String(stopDeps.length) : '•';
      const pinCls = stopDeps.length > 0 ? 'map-stop-pin' : 'map-stop-pin has-no-deps';

      const stopIcon = L.divIcon({
        className: '',
        html: `<div class="${pinCls}">${escapeHtml(pinText)}</div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15],
        popupAnchor: [0, -16],
      });

      const marker = L.marker([stop.lat, stop.lon], { icon: stopIcon })
        .bindPopup(buildStopPopupHtml(stop, stopDeps), { maxWidth: 300 })
        .addTo(mapState.overlayGroup);

      mapState.stopMarkers.set(stop.id, marker);
    }

    const fitKey = `${lat.toFixed(5)},${lon.toFixed(5)},${activeRadius}`;
    if (fit || mapState.lastFitKey !== fitKey) {
      mapState.lastFitKey = fitKey;
      const bounds = radiusCircle.getBounds();
      for (const stop of state.stops) {
        if (Number.isFinite(stop.lat) && Number.isFinite(stop.lon)) {
          bounds.extend([stop.lat, stop.lon]);
        }
      }
      map.fitBounds(bounds, { padding: [36, 36], maxZoom: 18 });
    }

    if (preservedStopId && mapState.stopMarkers.has(preservedStopId)) {
      const targetMarker = mapState.stopMarkers.get(preservedStopId);
      if (openStopId) {
        map.panTo(targetMarker.getLatLng(), { animate: true });
      }
      targetMarker.openPopup();
    }
  }

  function switchTab(tabName, options = {}) {
    const nextTab = tabName === 'map' ? 'map' : 'departures';
    state.activeTab = nextTab;

    const isMap = nextTab === 'map';
    if (dom.tabDepartures) {
      dom.tabDepartures.classList.toggle('is-active', !isMap);
      dom.tabDepartures.setAttribute('aria-selected', String(!isMap));
    }
    if (dom.tabMap) {
      dom.tabMap.classList.toggle('is-active', isMap);
      dom.tabMap.setAttribute('aria-selected', String(isMap));
    }
    if (dom.panelDepartures) {
      dom.panelDepartures.hidden = isMap;
    }
    if (dom.panelMap) {
      dom.panelMap.hidden = !isMap;
    }

    if (isMap) {
      window.requestAnimationFrame(() => {
        if (ensureMapInitialized()) {
          mapState.instance.invalidateSize();
        }
        renderMap({ fit: true, openStopId: options.openStopId || null });
      });
    }
  }

  // =========================================================================
  // GPS Positioning (with High-Accuracy -> Standard fallback)
  // =========================================================================

  function updatePresetButtonsUI() {
    for (const btn of dom.presetButtons) {
      const isActive = btn.dataset.presetId === state.activePresetId;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    }
  }

  function setPosition({ lat, lon, accuracy = null, label = null, isGps = false, presetId = null }) {
    state.activePresetId = presetId;
    state.coords = { lat, lon, accuracy, label, isGps };
    dom.locationName.textContent = label || (isGps ? 'Din GPS-position' : 'Manuel GPS-position');
    dom.coordsDisplay.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    dom.gpsAccuracy.textContent = accuracy != null
      ? `±${Math.round(accuracy)} m præcision`
      : presetId
        ? 'Forudvalgt område'
        : 'Manuel position';
    dom.inputLat.value = lat.toFixed(5);
    dom.inputLon.value = lon.toFixed(5);
    updatePresetButtonsUI();
    updateConstraintsUI();
    refreshDepartures();
  }

  function requestPositionOnce(options) {
    return new Promise((resolve, reject) => {
      try {
        navigator.geolocation.getCurrentPosition(resolve, reject, options);
      } catch (err) {
        reject(err);
      }
    });
  }

  async function locateWithGPS(isInitialLoad = false) {
    if (!window.isSecureContext) {
      showNotice(
        'Browseren kræver HTTPS (eller localhost) for at aflæse GPS. Indtast koordinater manuelt under Indstillinger.',
        'warning'
      );
      if (!state.coords) {
        dom.locationName.textContent = 'GPS kræver HTTPS';
        renderBoard();
        renderStops();
      }
      return;
    }

    if (!('geolocation' in navigator)) {
      showNotice('Din browser understøtter ikke GPS-lokation. Indtast koordinater manuelt under Indstillinger.', 'warning');
      if (!state.coords) {
        dom.locationName.textContent = 'Ingen GPS-understøttelse';
        renderBoard();
        renderStops();
      }
      return;
    }

    dom.locationName.textContent = 'Finder din GPS-position…';
    setLocateButtonState(true);

    try {
      let pos;
      try {
        // First attempt: high-accuracy GPS (best for 50 m radius on mobile)
        pos = await requestPositionOnce({
          enableHighAccuracy: true,
          timeout: 7000,
          maximumAge: 15_000,
        });
      } catch (firstErr) {
        // If timeout or position unavailable (common indoors / on desktop), retry with standard accuracy
        if (firstErr && (firstErr.code === 2 || firstErr.code === 3)) {
          pos = await requestPositionOnce({
            enableHighAccuracy: false,
            timeout: 8000,
            maximumAge: 60_000,
          });
        } else {
          throw firstErr;
        }
      }

      setLocateButtonState(false);
      setPosition({
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        label: 'Din GPS-position',
        isGps: true,
      });
    } catch (err) {
      setLocateButtonState(false);
      const msg = String(err && err.message ? err.message : '');
      const isPermissionsPolicy = /permissions policy|disabled in this document/i.test(msg);

      if (isPermissionsPolicy) {
        showNotice(
          'GPS er blokeret af indlejret forhåndsvisning (iframe-sikkerhed). Åbn siden direkte i browseren, eller indtast koordinater manuelt.',
          'warning'
        );
      } else if (err && err.code === 1) {
        showNotice(
          'GPS-adgang blev afvist i browseren. Tillad lokalitet for siden, eller indtast koordinater manuelt under Indstillinger.',
          'warning'
        );
      } else if (err && err.code === 3) {
        showNotice('GPS-forespørgsel fik timeout. Prøv igen, eller indtast koordinater manuelt.', 'warning');
      } else {
        showNotice('Kunne ikke aflæse GPS-position. Prøv igen eller indtast koordinater manuelt.', 'warning');
      }

      if (!state.coords) {
        dom.locationName.textContent = 'GPS ikke tilgængelig';
        renderBoard();
        renderStops();
        if (!isInitialLoad) {
          toggleSettings(true);
        }
      }
    }
  }

  // =========================================================================
  // Server Capability Check & Bootstrapping
  // =========================================================================

  async function detectServerProxy() {
    if (window.location.protocol === 'file:' || window.location.hostname.endsWith('.github.io')) {
      state.hasServerProxy = false;
      return;
    }
    try {
      const res = await fetch('/api/config', { cache: 'no-store' });
      if (!res.ok) return;
      const cfg = await res.json();
      state.hasServerProxy = Boolean(cfg.proxyAvailable);
      state.hasServerKey = Boolean(cfg.hasServerKey);
    } catch {
      state.hasServerProxy = false;
    }
  }

  function bindEvents() {
    dom.btnThemeToggle.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'dark' ? 'light' : 'dark');
      if (state.activeTab === 'map') {
        renderMap({ fit: false });
      }
    });

    if (dom.tabDepartures) {
      dom.tabDepartures.addEventListener('click', () => switchTab('departures'));
    }
    if (dom.tabMap) {
      dom.tabMap.addEventListener('click', () => switchTab('map'));
    }
    if (dom.btnMapRecenter) {
      dom.btnMapRecenter.addEventListener('click', () => renderMap({ fit: true }));
    }

    dom.btnSettingsToggle.addEventListener('click', () => toggleSettings());
    dom.btnSettingsClose.addEventListener('click', () => toggleSettings(false));
    dom.btnModeIndicator.addEventListener('click', () => toggleSettings(true));
    dom.btnOpenPresets.addEventListener('click', () => toggleSettings(true));

    dom.btnLocate.addEventListener('click', () => locateWithGPS(false));
    dom.btnRefresh.addEventListener('click', () => {
      state.demoAnchorMs = Date.now();
      refreshDepartures();
    });

    dom.selectRadius.addEventListener('change', () => {
      const nextRadius = Number(dom.selectRadius.value);
      if (!ALLOWED_RADII.includes(nextRadius)) return;
      state.radius = nextRadius;
      localStorage.setItem(STORAGE_KEYS.radius, String(nextRadius));
      if (state.activePresetId) {
        state.activePresetId = null;
        updatePresetButtonsUI();
      }
      updateConstraintsUI();
      if (state.coords) {
        refreshDepartures();
      } else {
        renderBoard();
        renderStops();
      }
    });

    dom.selectDuration.addEventListener('change', () => {
      const nextDuration = Number(dom.selectDuration.value);
      if (!ALLOWED_DURATIONS.includes(nextDuration)) return;
      state.duration = nextDuration;
      localStorage.setItem(STORAGE_KEYS.duration, String(nextDuration));
      updateConstraintsUI();
      if (state.coords) {
        refreshDepartures();
      } else {
        renderBoard();
      }
    });

    dom.selectSort.addEventListener('change', () => {
      state.sort = dom.selectSort.value === 'platform' ? 'platform' : 'time';
      localStorage.setItem(STORAGE_KEYS.sort, state.sort);
      updateConstraintsUI();
      renderBoard();
    });

    for (const btn of dom.presetButtons) {
      btn.addEventListener('click', () => {
        const preset = PRESET_AREAS[btn.dataset.presetId];
        if (!preset) return;
        state.demoAnchorMs = Date.now();
        setPosition({
          lat: preset.lat,
          lon: preset.lon,
          label: preset.label,
          isGps: false,
          presetId: preset.id,
        });
      });
    }

    const handleSourceChange = (sourceValue) => {
      state.source = sourceValue;
      localStorage.setItem(STORAGE_KEYS.source, sourceValue);
      updateModeUI();
      refreshDepartures();
    };

    dom.sourceDemo.addEventListener('change', () => {
      if (dom.sourceDemo.checked) handleSourceChange('demo');
    });

    dom.sourceLive.addEventListener('change', () => {
      if (dom.sourceLive.checked) handleSourceChange('live');
    });

    dom.sourceApi2.addEventListener('change', () => {
      if (dom.sourceApi2.checked) handleSourceChange('api2');
    });

    dom.btnSaveKey.addEventListener('click', () => {
      state.apiKey = dom.inputApiKey.value.trim();
      localStorage.setItem(STORAGE_KEYS.apiKey, state.apiKey);
      if (state.apiKey) {
        state.source = 'api2';
        localStorage.setItem(STORAGE_KEYS.source, 'api2');
      } else if (state.source === 'api2' && !state.hasServerKey) {
        state.source = 'live';
        localStorage.setItem(STORAGE_KEYS.source, 'live');
      }
      updateModeUI();
      refreshDepartures();
    });

    dom.manualCoordsForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const lat = Number(dom.inputLat.value);
      const lon = Number(dom.inputLon.value);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      state.demoAnchorMs = Date.now();
      setPosition({ lat, lon, label: 'Manuel GPS-position', isGps: false });
      toggleSettings(false);
    });
  }

  function startTimers() {
    const updateClock = () => {
      dom.headerClock.textContent = formatClock(new Date());
    };
    updateClock();
    setInterval(updateClock, 1000);

    setInterval(() => {
      if (state.departures.length > 0) {
        renderBoard();
      }
    }, TICK_INTERVAL_MS);

    setInterval(() => {
      if (!document.hidden && state.coords && !state.isLoading) {
        refreshDepartures();
      }
    }, AUTO_REFRESH_MS);
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || window.location.protocol === 'file:') {
      return;
    }
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((err) => {
        console.warn('Service worker registrering sprang over:', err);
      });
    });
  }

  async function init() {
    initTheme();
    updateConstraintsUI();
    bindEvents();
    startTimers();
    registerServiceWorker();
    await detectServerProxy();
    updateModeUI();

    const presetParam = new URLSearchParams(window.location.search).get('preset');
    if (presetParam && PRESET_AREAS[presetParam]) {
      const preset = PRESET_AREAS[presetParam];
      setPosition({
        lat: preset.lat,
        lon: preset.lon,
        label: preset.label,
        isGps: false,
        presetId: preset.id,
      });
      return;
    }

    locateWithGPS(true);
  }

  init();
})();
