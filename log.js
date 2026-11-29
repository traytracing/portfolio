/* visitor log: reports each page load to the worker in logger/, which adds the IP, location and request headers.
   Skip this device: open the site once with ?nolog (and ?log to turn it back on). */
(() => {
  const ENDPOINT = "https://traytracing-log.yytraytracing.workers.dev";

  try {
    const q = new URLSearchParams(location.search);
    if (q.has("nolog")) localStorage.setItem("nolog", "1");
    if (q.has("log")) localStorage.removeItem("nolog");
    if (localStorage.getItem("nolog")) return;
  } catch {}
  if (!ENDPOINT || !/^https?:$/.test(location.protocol) || /^(localhost$|127\.|\[::1\]$)/.test(location.hostname)) return;

  const id = crypto.randomUUID();
  const send = (path, data) => {
    const payload = JSON.stringify({ id, ...data });
    /* a string body goes out as text/plain, so the cross-origin POST needs no preflight */
    if (!navigator.sendBeacon?.(ENDPOINT + path, payload)) fetch(ENDPOINT + path, { method: "POST", body: payload, mode: "no-cors", keepalive: true }).catch(() => {});
  };
  const media = (q) => matchMedia(q).matches;
  const attempt = (f) => { try { return f(); } catch { return undefined; } };

  const gpu = attempt(() => {
    const gl = document.createElement("canvas").getContext("webgl");
    if (!gl) return undefined;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const out = { vendor: gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR), renderer: gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) };
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return out;
  });

  const nav = navigator, con = nav.connection, uad = nav.userAgentData;
  const info = {
    url: location.href,
    referrer: document.referrer,
    title: document.title,
    navigation: performance.getEntriesByType("navigation")[0]?.type,
    history: history.length,
    language: nav.language,
    languages: nav.languages,
    timezone: attempt(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    utcOffset: -new Date().getTimezoneOffset(),
    localTime: new Date().toString(),
    screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight, colorDepth: screen.colorDepth, pixelRatio: devicePixelRatio, orientation: screen.orientation?.type },
    viewport: { width: innerWidth, height: innerHeight },
    platform: nav.platform,
    vendor: nav.vendor,
    cores: nav.hardwareConcurrency,
    memoryGB: nav.deviceMemory,
    touchPoints: nav.maxTouchPoints,
    pointer: media("(pointer: coarse)") ? "coarse" : media("(pointer: fine)") ? "fine" : "none",
    hover: media("(hover: hover)"),
    colorScheme: media("(prefers-color-scheme: dark)") ? "dark" : "light",
    reducedMotion: media("(prefers-reduced-motion: reduce)"),
    hdr: media("(dynamic-range: high)"),
    gamut: media("(color-gamut: rec2020)") ? "rec2020" : media("(color-gamut: p3)") ? "p3" : "srgb",
    cookies: nav.cookieEnabled,
    doNotTrack: nav.doNotTrack,
    globalPrivacyControl: nav.globalPrivacyControl,
    webdriver: nav.webdriver,
    pdfViewer: nav.pdfViewerEnabled,
    connection: con && { type: con.type, effectiveType: con.effectiveType, downlinkMbps: con.downlink, rttMs: con.rtt, saveData: con.saveData },
    gpu,
    webgpu: "gpu" in nav,
    uaData: uad && { brands: uad.brands, mobile: uad.mobile, platform: uad.platform },
  };

  /* Chromium only: OS version, CPU architecture and device model, which the user-agent string no longer carries */
  const detail = uad?.getHighEntropyValues?.(["architecture", "bitness", "model", "platformVersion", "fullVersionList"])
    .then(v => { info.uaData = { ...info.uaData, ...v }; }).catch(() => {});
  Promise.race([detail, new Promise(r => setTimeout(r, 400))]).then(() => send("/hit", info));

  /* time on page: only counts while the tab is visible */
  let seen = 0, since = document.visibilityState === "visible" ? performance.now() : null;
  const report = () => {
    if (since === null) return;
    seen += performance.now() - since; since = null;
    const load = performance.getEntriesByType("navigation")[0]?.loadEventEnd;
    send("/bye", { duration: Math.round(seen), load: load > 0 ? Math.round(load) : undefined });
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") report();
    else since = performance.now();
  });
  addEventListener("pagehide", report);
})();
