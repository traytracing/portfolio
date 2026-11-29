/* visitor log: tells the worker in logger/ what this browser exposes and what the visitor did on the page.
   The worker adds the IP, location and request headers.
   Skip this device: open the site once with ?nolog (and ?log to turn it back on). */
(async () => {
  /* used only while the site is not yet served through the worker (then the worker injects window.__visit and /_log is same-origin) */
  const FALLBACK = "https://traytracing-log.yytraytracing.workers.dev";

  try {
    const q = new URLSearchParams(location.search);
    if (q.has("nolog")) localStorage.setItem("nolog", "1");
    if (q.has("log")) localStorage.removeItem("nolog");
    if (localStorage.getItem("nolog")) return;
  } catch {}
  if (!/^https?:$/.test(location.protocol) || /^(localhost$|127\.|\[::1\]$)/.test(location.hostname)) return;

  const started = performance.now();
  const base = window.__visit ? "/_log" : FALLBACK, id = window.__visit || crypto.randomUUID();
  const send = (path, data) => {
    const payload = JSON.stringify({ id, ...data });
    /* a string body goes out as text/plain, so a cross-origin POST needs no preflight */
    if (!navigator.sendBeacon?.(base + path, payload)) fetch(base + path, { method: "POST", body: payload, mode: "no-cors", keepalive: true }).catch(() => {});
  };
  const attempt = (f) => { try { return f(); } catch { return undefined; } };
  const within = (f, ms = 1200) => Promise.race([Promise.resolve().then(f).catch(() => undefined), new Promise(r => setTimeout(r, ms))]);
  const media = (q) => attempt(() => matchMedia(q).matches);
  const first = (...pairs) => pairs.find(([q]) => media(q))?.[1];
  const sha = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))).slice(0, 16), b => b.toString(16).padStart(2, "0")).join("");
  const nav = navigator, con = nav.connection, uad = nav.userAgentData;

  /* ───── what the visitor does (collected from the first moment, sent when they leave) ───── */
  const act = { scrollMax: 0, sectionSeconds: {}, clicks: [], pointerMoves: 0, keys: 0, touches: 0, scrolls: 0, copies: 0, resizes: 0, tabSwitches: 0, firstInputMs: null };
  const input = () => { act.firstInputMs ??= Math.round(performance.now() - started); };
  const depth = () => { const max = document.documentElement.scrollHeight - innerHeight; act.scrollMax = Math.max(act.scrollMax, max > 0 ? Math.round(scrollY / max * 100) : 100); };
  addEventListener("scroll", () => { act.scrolls++; depth(); }, { passive: true });
  addEventListener("pointermove", () => { act.pointerMoves++; input(); }, { passive: true });
  addEventListener("touchstart", () => { act.touches++; input(); }, { passive: true });
  addEventListener("keydown", () => { act.keys++; input(); });   // a count only, never which keys
  addEventListener("copy", () => { act.copies++; });
  addEventListener("resize", () => { act.resizes++; });
  addEventListener("click", (e) => {
    input();
    if (act.clicks.length >= 60) return;
    const el = e.target.closest?.("a, button, [role=button]") || e.target;
    const what = el.href || el.getAttribute?.("aria-label") || el.querySelector?.("img")?.alt || el.textContent || "";
    act.clicks.push({ atSec: Math.round((performance.now() - started) / 1000), on: (el.tagName || "").toLowerCase(), what: String(what).trim().slice(0, 100), section: el.closest?.("section[id]")?.id });
  }, true);
  /* seconds spent with each section under the middle of the screen */
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    for (const s of document.querySelectorAll("section[id]")) {
      const r = s.getBoundingClientRect();
      if (r.top <= innerHeight / 2 && r.bottom >= innerHeight / 2) { act.sectionSeconds[s.id] = (act.sectionSeconds[s.id] || 0) + 1; break; }
    }
  }, 1000);

  /* the browser details go out once: when everything is gathered, or early with what there is if the visitor leaves first */
  let info = null, sent = false;
  const deliver = () => { if (sent || !info) return; sent = true; send("/hit", info); };

  /* time on page: only counts while the tab is visible */
  let seen = 0, since = document.visibilityState === "visible" ? performance.now() : null;
  const pause = () => { if (since !== null) { seen += performance.now() - since; since = null; } };
  const report = () => {
    deliver(); depth();
    const n = performance.getEntriesByType("navigation")[0], r = (v) => v > 0 ? Math.round(v) : undefined;
    const files = performance.getEntriesByType("resource");
    send("/bye", {
      duration: Math.round(seen + (since !== null ? performance.now() - since : 0)),
      load: r(n?.loadEventEnd),
      activity: { ...act, timing: n && {
        dnsMs: r(n.domainLookupEnd - n.domainLookupStart), connectMs: r(n.connectEnd - n.connectStart), firstByteMs: r(n.responseStart - n.requestStart),
        downloadMs: r(n.responseEnd - n.responseStart), interactiveMs: r(n.domInteractive), contentLoadedMs: r(n.domContentLoadedEventEnd), loadMs: r(n.loadEventEnd),
        firstPaintMs: r(performance.getEntriesByName("first-contentful-paint")[0]?.startTime),
        protocol: n.nextHopProtocol, pageBytes: n.transferSize, redirects: n.redirectCount, files: files.length, fileBytes: files.reduce((a, f) => a + (f.transferSize || 0), 0),
      } },
    });
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { pause(); act.tabSwitches++; report(); }
    else since = performance.now();
  });
  addEventListener("pagehide", () => { pause(); report(); });
  setInterval(() => { if (since !== null) report(); }, 30000);

  /* ───── who they are, as far as the browser says ───── */
  /* a random id kept in this browser, so a returning visitor is recognised even from a new IP */
  const visitor = attempt(() => {
    const now = Date.now(), v = JSON.parse(localStorage.getItem("visitor")) || { id: crypto.randomUUID(), first: now, visits: 0 };
    const out = { id: v.id, firstSeen: new Date(v.first).toISOString(), visitNumber: ++v.visits, previousVisit: v.last && new Date(v.last).toISOString() };
    v.last = now; localStorage.setItem("visitor", JSON.stringify(v));
    return out;
  });

  const gpu = attempt(() => {
    const c = document.createElement("canvas"), gl = c.getContext("webgl2") || c.getContext("webgl");
    if (!gl) return undefined;
    const p = (n) => { const v = gl.getParameter(n); return v && typeof v === "object" ? Array.from(v) : v; };
    const dbg = gl.getExtension("WEBGL_debug_renderer_info"), aniso = gl.getExtension("EXT_texture_filter_anisotropic");
    const out = {
      vendor: p(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR), renderer: p(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
      api: p(gl.VERSION), shadingLanguage: p(gl.SHADING_LANGUAGE_VERSION),
      maxTextureSize: p(gl.MAX_TEXTURE_SIZE), maxCubeMapSize: p(gl.MAX_CUBE_MAP_TEXTURE_SIZE), maxRenderbufferSize: p(gl.MAX_RENDERBUFFER_SIZE), maxViewport: p(gl.MAX_VIEWPORT_DIMS),
      maxVertexAttribs: p(gl.MAX_VERTEX_ATTRIBS), maxTextureUnits: p(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS), maxAnisotropy: aniso ? p(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : undefined,
      lineWidthRange: p(gl.ALIASED_LINE_WIDTH_RANGE), pointSizeRange: p(gl.ALIASED_POINT_SIZE_RANGE), antialias: gl.getContextAttributes()?.antialias,
      extensions: gl.getSupportedExtensions(),
    };
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return out;
  });

  /* fingerprint pieces: the same drawing, sound and font list come out slightly differently on different machines */
  const ink = attempt(() => {
    const c = document.createElement("canvas"); c.width = 240; c.height = 60;
    const g = c.getContext("2d");
    g.textBaseline = "top"; g.font = "16px Arial"; g.fillStyle = "#f60"; g.fillRect(100, 5, 80, 30);
    g.fillStyle = "#069"; g.fillText("traytracing ✦ 😀 0Oo1lI", 4, 8);
    g.font = "18px Times New Roman"; g.fillStyle = "rgba(102,204,0,.7)"; g.fillText("traytracing ✦ 😀", 8, 30);
    g.globalCompositeOperation = "multiply"; g.fillStyle = "#f0f"; g.beginPath(); g.arc(200, 30, 24, 0, Math.PI * 2); g.fill();
    return c.toDataURL();
  });
  const fonts = attempt(() => {
    const g = document.createElement("canvas").getContext("2d"), sample = "mmmmmmmmmlli10OQ@#", generic = ["monospace", "sans-serif", "serif"];
    const width = (f) => { g.font = "72px " + f; return g.measureText(sample).width; };
    const plain = generic.map(width);
    return ["Arial", "Helvetica", "Helvetica Neue", "Times New Roman", "Courier New", "Verdana", "Georgia", "Tahoma", "Trebuchet MS", "Impact", "Comic Sans MS",
      "Segoe UI", "Calibri", "Cambria", "Consolas", "Candara", "Aptos", "Lucida Console", "MS Gothic", "Microsoft YaHei", "Malgun Gothic", "Wingdings",
      "SF Pro Text", "Menlo", "Monaco", "Avenir", "Avenir Next", "Futura", "Gill Sans", "Optima", "Palatino", "Hiragino Sans", "PingFang SC", "Apple SD Gothic Neo",
      "Roboto", "Noto Sans", "Droid Sans", "Ubuntu", "Cantarell", "DejaVu Sans", "Liberation Sans",
      "Fira Code", "JetBrains Mono", "Source Code Pro", "Cascadia Code", "Inter", "Open Sans", "Lato", "Montserrat", "Myriad Pro", "Minion Pro", "Adobe Garamond Pro",
    ].filter(f => generic.some((b, i) => width(`"${f}", ${b}`) !== plain[i]));
  });
  const sound = async () => {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Ctx) return undefined;
    const ctx = new Ctx(1, 5000, 44100), osc = ctx.createOscillator(), comp = ctx.createDynamicsCompressor();
    osc.type = "triangle"; osc.frequency.value = 10000;
    comp.threshold.value = -50; comp.knee.value = 40; comp.ratio.value = 12; comp.attack.value = 0; comp.release.value = 0.25;
    osc.connect(comp); comp.connect(ctx.destination); osc.start(0);
    return (await ctx.startRendering()).getChannelData(0).slice(4500).reduce((a, v) => a + Math.abs(v), 0);
  };
  const adblock = () => new Promise(done => {
    const bait = document.createElement("div");
    bait.className = "adsbox ad-banner ad-placement pub_300x250"; bait.style.cssText = "position:absolute;left:-999px;top:0;width:10px;height:10px"; bait.innerHTML = "&nbsp;";
    document.body.appendChild(bait);
    setTimeout(() => { done(bait.offsetHeight === 0 || getComputedStyle(bait).display === "none"); bait.remove(); }, 150);
  });

  attempt(() => speechSynthesis.getVoices());   // the list loads in the background; asking now means it is there below
  const intl = attempt(() => Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions()) || {};
  info = {
    url: location.href,
    referrer: document.referrer,
    title: document.title,
    navigation: performance.getEntriesByType("navigation")[0]?.type,
    historyLength: history.length,
    openedByAnotherPage: !!window.opener,
    insideFrame: attempt(() => top !== self) ?? true,
    visitor,

    language: nav.language,
    languages: nav.languages,
    timezone: intl.timeZone,
    utcOffsetMinutes: -new Date().getTimezoneOffset(),
    localTime: new Date().toString(),
    locale: { locale: intl.locale, calendar: intl.calendar, numberingSystem: intl.numberingSystem, hourCycle: intl.hourCycle, sampleDate: attempt(() => new Date(2026, 0, 31, 15, 4).toLocaleString()) },

    screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight, colorDepth: screen.colorDepth, pixelRatio: devicePixelRatio, orientation: screen.orientation?.type, multipleMonitors: screen.isExtended },
    window: { innerWidth, innerHeight, outerWidth, outerHeight, x: screenX, y: screenY, zoom: window.visualViewport?.scale },
    display: {
      colorScheme: first(["(prefers-color-scheme: dark)", "dark"]) || "light",
      contrast: first(["(prefers-contrast: more)", "more"], ["(prefers-contrast: less)", "less"]) || "normal",
      reducedMotion: media("(prefers-reduced-motion: reduce)"), reducedTransparency: media("(prefers-reduced-transparency: reduce)"), reducedData: media("(prefers-reduced-data: reduce)"),
      forcedColors: media("(forced-colors: active)"), invertedColors: media("(inverted-colors: inverted)"), hdr: media("(dynamic-range: high)"),
      gamut: first(["(color-gamut: rec2020)", "rec2020"], ["(color-gamut: p3)", "p3"]) || "srgb",
      installedApp: media("(display-mode: standalone)"),
    },
    input: { pointer: first(["(pointer: coarse)", "coarse"], ["(pointer: fine)", "fine"]) || "none", hover: media("(hover: hover)"), touchPoints: nav.maxTouchPoints, touchEvents: "ontouchstart" in window, gamepads: attempt(() => nav.getGamepads().filter(Boolean).length) },

    platform: nav.platform,
    vendor: nav.vendor,
    oscpu: nav.oscpu,
    buildID: nav.buildID,
    productSub: nav.productSub,
    cores: nav.hardwareConcurrency,
    memoryGB: nav.deviceMemory,
    jsHeapLimitMB: performance.memory && Math.round(performance.memory.jsHeapSizeLimit / 2 ** 20),
    uaData: uad && { brands: uad.brands, mobile: uad.mobile, platform: uad.platform },
    gpu,
    plugins: attempt(() => Array.from(nav.plugins, p => p.name)),
    connection: con && { type: con.type, effectiveType: con.effectiveType, downlinkMbps: con.downlink, rttMs: con.rtt, saveData: con.saveData },
    online: nav.onLine,

    cookies: nav.cookieEnabled,
    doNotTrack: nav.doNotTrack,
    globalPrivacyControl: nav.globalPrivacyControl,
    brave: !!nav.brave,
    webdriver: nav.webdriver,
    pdfViewer: nav.pdfViewerEnabled,
    features: Object.fromEntries(["bluetooth", "usb", "serial", "hid", "xr", "share", "wakeLock", "serviceWorker", "credentials", "clipboard", "geolocation", "mediaSession"].map(k => [k, k in nav])),
    crossOriginIsolated: window.crossOriginIsolated,
  };

  /* everything that has to be asked for; none of it shows the visitor a permission prompt */
  const [webgpu, audio, blocksAds, battery, storage, devices, permissions, keyboard, uaDetail] = await Promise.all([
    within(async () => {
      if (!nav.gpu) return undefined;
      const a = await nav.gpu.requestAdapter();
      if (!a) return { adapter: null };
      const i = a.info || {};
      return { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description, features: [...a.features], maxTextureSize: a.limits.maxTextureDimension2D, maxBufferSize: a.limits.maxBufferSize };
    }),
    within(sound),
    within(adblock),
    within(async () => { const b = await nav.getBattery(); return { charging: b.charging, level: b.level, secondsToFull: b.chargingTime, secondsToEmpty: b.dischargingTime }; }),
    within(async () => { const e = await nav.storage.estimate(); return { quotaGB: +(e.quota / 2 ** 30).toFixed(1), usedMB: +(e.usage / 2 ** 20).toFixed(1), persistent: await nav.storage.persisted() }; }),
    within(async () => (await nav.mediaDevices.enumerateDevices()).reduce((o, d) => (o[d.kind] = (o[d.kind] || 0) + 1, o), {})),
    within(async () => Object.fromEntries((await Promise.all(["geolocation", "notifications", "camera", "microphone", "clipboard-read", "persistent-storage"]
      .map(name => nav.permissions.query({ name }).then(s => [name, s.state], () => null)))).filter(Boolean))),
    within(async () => { const m = await nav.keyboard.getLayoutMap(); return ["KeyQ", "KeyW", "KeyE", "KeyR", "KeyT", "KeyY"].map(k => m.get(k)).join(""); }),
    /* Chromium only: OS version, CPU architecture and device model, which the user-agent string no longer carries */
    within(() => uad.getHighEntropyValues(["architecture", "bitness", "model", "platformVersion", "fullVersionList", "wow64", "formFactors"])),
  ]);

  const voices = attempt(() => speechSynthesis.getVoices()) || [];
  const fingerprint = { canvas: ink && await within(() => sha(ink)), audio, fonts };
  fingerprint.hash = await within(() => sha(JSON.stringify([fingerprint.canvas, audio, fonts, gpu && [gpu.vendor, gpu.renderer, gpu.extensions],
    screen.width, screen.height, screen.colorDepth, devicePixelRatio, nav.hardwareConcurrency, nav.deviceMemory, nav.platform, nav.languages, intl.timeZone])));
  if (uaDetail) Object.assign(info.uaData, uaDetail);
  info.input.keyboardLayout = keyboard;
  Object.assign(info, {
    fingerprint, webgpu, battery, storage, mediaDevices: devices, permissions, blocksAds,
    voices: { count: voices.length, default: voices.find(v => v.default)?.name, languages: [...new Set(voices.map(v => v.lang))].slice(0, 40) },
  });
  deliver();
})();
