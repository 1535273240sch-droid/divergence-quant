/* ============================================================
   CHRONO QUANT · Obsidian & Ice-Clear Console Core
   60fps Pooled DOM · Lightweight Charts v5 · ARCH-SPEC-2026.2
   ============================================================ */
(function () {
  "use strict";

  var LWC = window.LightweightCharts;
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function el(id) { return document.getElementById(id); }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function fmt(v, dec) {
    if (v == null || !isFinite(Number(v))) return "—";
    dec = dec == null ? 2 : dec;
    return Number(v).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }
  function pct(v) { return (v >= 0 ? "+" : "") + Number(v).toFixed(2) + "%"; }
  function roundTo(v, dec) {
    var p = Math.pow(10, dec);
    return Math.round(v * p) / p;
  }
  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hashSeed(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  /* ---------------- time (lightweight UTC+8 formatting) ---------------- */
  function pad2(n) { return n < 10 ? "0" + n : String(n); }
  function pad3(n) { return n < 10 ? "00" + n : (n < 100 ? "0" + n : String(n)); }
  function toBjDate(date) {
    var d = date instanceof Date ? date : new Date(date);
    return new Date(d.getTime() + 8 * 3600000);
  }
  function bjTime(date) {
    var b = toBjDate(date || new Date());
    return pad2(b.getUTCHours()) + ":" + pad2(b.getUTCMinutes()) + ":" + pad2(b.getUTCSeconds()) + "." + pad3(b.getUTCMilliseconds());
  }
  function bjStamp(date) {
    var b = toBjDate(date || new Date());
    return (
      b.getUTCFullYear() + "-" + pad2(b.getUTCMonth() + 1) + "-" + pad2(b.getUTCDate()) + " " +
      pad2(b.getUTCHours()) + ":" + pad2(b.getUTCMinutes()) + ":" + pad2(b.getUTCSeconds())
    );
  }

  /* ---------------- theme palettes ---------------- */
  var CHART_THEMES = {
    obsidian: {
      text: "#cbd5e1",
      grid: "rgba(255,255,255,0.055)",
      crosshair: "rgba(255,255,255,0.28)",
      crosshairBg: "#12161c",
      up: "#00f5a0",
      down: "#ff4d5e",
      volUp: "rgba(0,245,160,0.24)",
      volDown: "rgba(255,77,94,0.22)",
      priceLine: "rgba(255,255,255,0.24)",
      ma7: "#00f5a0",
      ma25: "#38bdf8",
      ma99: "#ffb547",
      dif: "#00f5a0",
      dea: "#ffb547",
      macdUp: "rgba(0,245,160,0.68)",
      macdDown: "rgba(255,77,94,0.62)",
      sparkStroke: "#00f5a0",
      sparkFill: "#00f5a0",
      flashUp: "rgba(0,245,160,0.20)",
      flashDown: "rgba(255,77,94,0.20)",
      themeColor: "#000000"
    },
    ice: {
      text: "#46433a",
      grid: "rgba(66,62,52,0.18)",
      crosshair: "rgba(108,105,98,0.42)",
      crosshairBg: "#34322e",
      up: "#059669",
      down: "#e11d48",
      volUp: "rgba(16,185,129,0.25)",
      volDown: "rgba(244,63,94,0.22)",
      priceLine: "rgba(84,81,75,0.42)",
      ma7: "#0f766e",
      ma25: "#6d5c49",
      ma99: "#b45309",
      dif: "#0f766e",
      dea: "#b45309",
      macdUp: "rgba(16,185,129,0.62)",
      macdDown: "rgba(244,63,94,0.58)",
      sparkStroke: "#059669",
      sparkFill: "#10b981",
      flashUp: "rgba(16,185,129,0.18)",
      flashDown: "rgba(244,63,94,0.16)",
      themeColor: "#ece5d9"
    }
  };
  function currentTheme() {
    return document.documentElement.getAttribute("data-theme") === "ice" ? "ice" : "obsidian";
  }
  function palette() {
    return CHART_THEMES[currentTheme()];
  }

  /* ---------------- config ---------------- */
  var SYMBOLS = {
    BTC: { key: "BTC", pair: "BTC/USDT", base: 113264.3, dec: 2, tick: 0.1, vol: 0.0044, dayChg: 1.84, sizeDec: 3, sizeScale: 1, bullet: "B", vol24: "38.42B", funding: "+0.0100%" },
    ETH: { key: "ETH", pair: "ETH/USDT", base: 4186.55, dec: 2, tick: 0.01, vol: 0.0054, dayChg: 0.92, sizeDec: 2, sizeScale: 8, bullet: "E", vol24: "19.87B", funding: "-0.0032%" },
    SOL: { key: "SOL", pair: "SOL/USDT", base: 212.84, dec: 2, tick: 0.01, vol: 0.0078, dayChg: 3.2, sizeDec: 1, sizeScale: 45, bullet: "S", vol24: "6.31B", funding: "+0.0075%" }
  };
  var TIMEFRAMES = {
    "5m": { sec: 300, label: "5m" },
    "15m": { sec: 900, label: "15m" },
    "1H": { sec: 3600, label: "1H" },
    "4H": { sec: 14400, label: "4H" },
    "1D": { sec: 86400, label: "1D" }
  };
  var CNY = 7.13;

  var state = {
    symbol: "BTC",
    tf: "4H",
    prices: { BTC: 113264.3, ETH: 4186.55, SOL: 212.84 },
    changes: { BTC: 1.84, ETH: 0.92, SOL: 3.2 },
    market: null,
    mid: 113264.3,
    dayOpen: null,
    nav: 2847193.62,
    navSpark: [],
    tape: [],
    crosshairActive: false,
    showMA: true,
    showVol: true,
    showMACD: true,
    paletteItems: [],
    paletteIndex: 0,
    chart: null,
    candleSeries: null,
    volumeSeries: null,
    maSeries: {},
    macdSeries: null,
    difSeries: null,
    deaSeries: null,
    tradeMarkers: [],
    markersApi: null,
    priceLine: null,
    bookHeight: 240,
    tapeHeight: 220,
    lastMacd: null
  };

  var demoTimers = [];
  var demoTradeTimer = null;
  var demoRunning = false;

  /* ---------------- sparkline ---------------- */
  function smoothPath(points) {
    if (!points.length) return "";
    if (points.length === 1) return "M" + points[0][0] + "," + points[0][1];
    var d = "M" + points[0][0].toFixed(2) + "," + points[0][1].toFixed(2);
    for (var i = 0; i < points.length - 1; i++) {
      var p0 = points[i - 1] || points[i];
      var p1 = points[i];
      var p2 = points[i + 1];
      var p3 = points[i + 2] || p2;
      var c1x = p1[0] + (p2[0] - p0[0]) / 6;
      var c1y = p1[1] + (p2[1] - p0[1]) / 6;
      var c2x = p2[0] - (p3[0] - p1[0]) / 6;
      var c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += " C" + c1x.toFixed(2) + "," + c1y.toFixed(2) + " " + c2x.toFixed(2) + "," + c2y.toFixed(2) + " " + p2[0].toFixed(2) + "," + p2[1].toFixed(2);
    }
    return d;
  }
  function sparkPoints(values, w, h, pad) {
    var min = Infinity;
    var max = -Infinity;
    for (var i = 0; i < values.length; i++) {
      if (values[i] < min) min = values[i];
      if (values[i] > max) max = values[i];
    }
    var span = max - min || 1;
    var pts = [];
    for (var j = 0; j < values.length; j++) {
      var x = values.length === 1 ? w / 2 : (j / (values.length - 1)) * w;
      var y = pad + (1 - (values[j] - min) / span) * (h - pad * 2);
      pts.push([x, y]);
    }
    return pts;
  }
  function drawNavSpark() {
    var svg = el("navSpark");
    if (!svg || !state.navSpark.length) return;
    if (svg.dataset.cleared === "1") return;
    var pal = palette();
    var pts = sparkPoints(state.navSpark, 300, 54, 4);
    var line = smoothPath(pts);
    var area = line + " L300,54 L0,54 Z";
    var last = pts[pts.length - 1];
    svg.innerHTML =
      '<defs><linearGradient id="navFill" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="' + pal.sparkFill + '" stop-opacity=".22"/>' +
      '<stop offset="1" stop-color="' + pal.sparkFill + '" stop-opacity="0"/>' +
      "</linearGradient></defs>" +
      '<path d="' + area + '" fill="url(#navFill)"/>' +
      '<path d="' + line + '" fill="none" stroke="' + pal.sparkStroke + '" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="' + last[0].toFixed(2) + '" cy="' + last[1].toFixed(2) + '" r="2.4" fill="#fff" stroke="' + pal.sparkStroke + '" stroke-width="1.6"/>';
  }
  function seedNavSpark() {
    var rnd = mulberry32(77123);
    var v = 2812000;
    state.navSpark = [];
    for (var i = 0; i < 46; i++) {
      v += 900 + (rnd() - 0.44) * 4300;
      state.navSpark.push(v);
    }
    var factor = state.nav / state.navSpark[state.navSpark.length - 1];
    for (var j = 0; j < state.navSpark.length; j++) state.navSpark[j] *= factor;
  }

  /* ---------------- market data (offline demo generator) ---------------- */
  function buildMarkers(candles) {
    var pal = palette();
    var n = candles.length;
    var w = 3;
    var lows = [];
    var highs = [];
    var start = Math.max(w, n - 105);
    for (var i = start; i < n - w; i++) {
      var isLow = true;
      var isHigh = true;
      for (var j = i - w; j <= i + w; j++) {
        if (j === i) continue;
        if (candles[j].low < candles[i].low) isLow = false;
        if (candles[j].high > candles[i].high) isHigh = false;
      }
      if (isLow) lows.push(i);
      if (isHigh) highs.push(i);
    }
    function pick(arr, count) {
      var out = [];
      for (var k = arr.length - 1; k >= 0 && out.length < count; k--) {
        var idx = arr[k];
        var ok = true;
        for (var m = 0; m < out.length; m++) {
          if (Math.abs(out[m] - idx) < 8) { ok = false; break; }
        }
        if (ok) out.push(idx);
      }
      return out.sort(function (a, b) { return a - b; });
    }
    var buys = pick(lows, 2);
    var sells = pick(highs, 2);
    var events = [];
    buys.forEach(function (index) {
      events.push({ time: candles[index].time, position: "belowBar", color: pal.up, shape: "circle", text: "LONG", size: 1 });
    });
    sells.forEach(function (index, order) {
      events.push({ time: candles[index].time, position: "aboveBar", color: pal.down, shape: "circle", text: order === 0 ? "TP" : "SL", size: 1 });
    });
    events.sort(function (a, b) { return a.time - b.time; });
    return events;
  }

  function buildMarket(symbolKey, tfKey, anchor) {
    var s = SYMBOLS[symbolKey];
    var tf = TIMEFRAMES[tfKey];
    var pal = palette();
    var rnd = mulberry32(hashSeed(symbolKey + "|" + tfKey));
    var n = 280;
    var end = Math.floor(Date.now() / 1000 / tf.sec) * tf.sec;
    var anchorLog = Math.log(anchor);
    var volFactor = s.vol / 0.0044;
    var noise = 0;
    var logs = [];
    for (var i = 0; i < n; i++) {
      var progress = i / (n - 1);
      noise = noise * 0.92 + (rnd() - 0.5) * 0.0052 * volFactor;
      var trend = -0.048 * (1 - progress);
      var wave = 0.0175 * Math.sin(i / 24 + 0.5) + 0.0095 * Math.sin(i / 10.5 + 2.1) + 0.0042 * Math.sin(i / 4.3 + 0.9);
      var finalLeg = 0.011 * Math.max(0, (i - (n - 26)) / 25);
      logs.push(anchorLog + trend + wave + noise + finalLeg);
    }
    var shift = anchorLog - logs[n - 1];
    var candles = [];
    var volumes = [];
    var closes = [];
    for (var j = 0; j < n; j++) {
      var t = end - (n - 1 - j) * tf.sec;
      var close = Math.exp(logs[j] + shift);
      var open = j === 0 ? close * (1 + (rnd() - 0.5) * 0.004) : closes[j - 1];
      var hiRaw = Math.max(open, close) * (1 + rnd() * s.vol * 0.55);
      var loRaw = Math.min(open, close) * (1 - rnd() * s.vol * 0.55);
      var o = roundTo(open, s.dec);
      var cl = roundTo(close, s.dec);
      var hi = Math.max(roundTo(hiRaw, s.dec), o, cl);
      var lo = Math.min(roundTo(loRaw, s.dec), o, cl);
      var move = Math.abs(cl - o) / Math.max(o, 1e-9);
      candles.push({ time: t, open: o, high: hi, low: lo, close: cl });
      volumes.push({
        time: t,
        value: roundTo(620 * (0.35 + rnd() * 1.05) * (1 + move * 120), 2),
        color: cl >= o ? pal.volUp : pal.volDown
      });
      closes.push(cl);
    }
    var ma = { 7: [], 25: [], 99: [] };
    [7, 25, 99].forEach(function (period) {
      var rolling = 0;
      for (var i2 = 0; i2 < n; i2++) {
        rolling += closes[i2];
        if (i2 >= period) rolling -= closes[i2 - period];
        if (i2 >= period - 1) {
          ma[period].push({ time: candles[i2].time, value: rolling / period });
        }
      }
    });
    var win = candles.slice(-24);
    var high24 = -Infinity;
    var low24 = Infinity;
    for (var m = 0; m < win.length; m++) {
      if (win[m].high > high24) high24 = win[m].high;
      if (win[m].low < low24) low24 = win[m].low;
    }
    return {
      candles: candles,
      volumes: volumes,
      closes: closes,
      ma: ma,
      markers: buildMarkers(candles),
      stats: { high: high24, low: low24 },
      last: candles[candles.length - 1]
    };
  }

  /* ---------------- chart ---------------- */
  function initChart() {
    var container = el("chart");
    if (!container) return;
    if (!LWC) {
      container.innerHTML = '<div style="display:grid;place-items:center;height:100%;font-size:11px;color:var(--slate-400)">图表引擎未加载</div>';
      return;
    }
    var pal = palette();
    var chart = LWC.createChart(container, {
      autoSize: true,
      layout: {
        background: { type: (LWC.ColorType && LWC.ColorType.Solid) || "solid", color: "transparent" },
        textColor: pal.text,
        fontSize: 11,
        fontFamily: "'JetBrains Mono', monospace",
        attributionLogo: false
      },
      grid: {
        vertLines: { color: pal.grid, style: LWC.LineStyle.Dotted },
        horzLines: { color: pal.grid, style: LWC.LineStyle.Dotted }
      },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.1 }, entireTextOnly: true },
      leftPriceScale: { visible: false },
      timeScale: {
        borderVisible: false,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 4,
        barSpacing: 6.5,
        minBarSpacing: 2.4,
        ticksVisible: false
      },
      crosshair: {
        mode: LWC.CrosshairMode.Normal,
        vertLine: { color: pal.crosshair, width: 1, style: LWC.LineStyle.Dashed, labelBackgroundColor: pal.crosshairBg },
        horzLine: { color: pal.crosshair, width: 1, style: LWC.LineStyle.Dashed, labelBackgroundColor: pal.crosshairBg }
      },
      localization: {
        locale: "zh-CN",
        priceFormatter: function (p) { return fmt(p, (SYMBOLS[state.symbol] || { dec: 2 }).dec); }
      },
      handleScroll: { vertTouchDrag: false }
    });

    var candleSeries = chart.addSeries(LWC.CandlestickSeries, {
      upColor: pal.up,
      downColor: pal.down,
      borderUpColor: pal.up,
      borderDownColor: pal.down,
      wickUpColor: pal.up,
      wickDownColor: pal.down,
      priceLineColor: pal.priceLine,
      priceLineStyle: LWC.LineStyle.Dotted,
      priceLineWidth: 1,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 }
    });

    var volumeSeries = chart.addSeries(LWC.HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "",
      lastValueVisible: false,
      priceLineVisible: false,
      base: 0
    });
    volumeSeries.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    var maConf = [
      [7, pal.ma7, 1.3],
      [25, pal.ma25, 1.2],
      [99, pal.ma99, 1.2]
    ];
    maConf.forEach(function (conf) {
      state.maSeries[conf[0]] = chart.addSeries(LWC.LineSeries, {
        color: conf[1],
        lineWidth: conf[2],
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        priceFormat: { type: "price", precision: 2, minMove: 0.01 }
      });
    });

    if (chart.addPane && (!chart.panes || chart.panes().length < 2)) {
      chart.addPane();
    }
    state.macdSeries = chart.addSeries(LWC.HistogramSeries, {
      priceFormat: { type: "price", precision: 4, minMove: 0.0001 },
      priceLineVisible: false,
      lastValueVisible: false,
      base: 0
    }, 1);
    state.difSeries = chart.addSeries(LWC.LineSeries, {
      color: pal.dif,
      lineWidth: 1.2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      priceFormat: { type: "price", precision: 4, minMove: 0.0001 }
    }, 1);
    state.deaSeries = chart.addSeries(LWC.LineSeries, {
      color: pal.dea,
      lineWidth: 1.2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      priceFormat: { type: "price", precision: 4, minMove: 0.0001 }
    }, 1);
    if (chart.panes && chart.panes().length > 1 && chart.panes()[1].setHeight) {
      chart.panes()[1].setHeight(108);
    }

    state.chart = chart;
    state.candleSeries = candleSeries;
    state.volumeSeries = volumeSeries;
    if (LWC.createSeriesMarkers) {
      state.markersApi = LWC.createSeriesMarkers(candleSeries, []);
    }
    chart.subscribeCrosshairMove(onCrosshairMove);
  }

  function computeMacd(candles) {
    var pal = palette();
    var closes = candles.map(function (c) { return c.close; });
    function ema(values, period) {
      var k = 2 / (period + 1);
      var out = new Array(values.length);
      var prev = values[0] || 0;
      for (var i = 0; i < values.length; i++) {
        prev = i === 0 ? values[i] : prev + (values[i] - prev) * k;
        out[i] = prev;
      }
      return out;
    }
    var fast = ema(closes, 12);
    var slow = ema(closes, 26);
    var dif = new Array(closes.length);
    for (var j = 0; j < closes.length; j++) dif[j] = fast[j] - slow[j];
    var dea = ema(dif, 9);
    var hist = new Array(candles.length);
    var difPts = new Array(candles.length);
    var deaPts = new Array(candles.length);
    for (var i = 0; i < candles.length; i++) {
      var h = dif[i] - dea[i];
      hist[i] = {
        time: candles[i].time,
        value: h,
        color: h >= 0 ? pal.macdUp : pal.macdDown
      };
      difPts[i] = { time: candles[i].time, value: dif[i] };
      deaPts[i] = { time: candles[i].time, value: dea[i] };
    }
    return { hist: hist, dif: difPts, dea: deaPts };
  }

  function recolorSeriesForTheme() {
    var pal = palette();
    if (!state.chart) return;
    state.chart.applyOptions({
      layout: { textColor: pal.text },
      grid: {
        vertLines: { color: pal.grid },
        horzLines: { color: pal.grid }
      },
      crosshair: {
        vertLine: { color: pal.crosshair, labelBackgroundColor: pal.crosshairBg },
        horzLine: { color: pal.crosshair, labelBackgroundColor: pal.crosshairBg }
      }
    });
    if (state.candleSeries) {
      state.candleSeries.applyOptions({
        upColor: pal.up,
        downColor: pal.down,
        borderUpColor: pal.up,
        borderDownColor: pal.down,
        wickUpColor: pal.up,
        wickDownColor: pal.down,
        priceLineColor: pal.priceLine
      });
    }
    if (state.maSeries[7]) state.maSeries[7].applyOptions({ color: pal.ma7 });
    if (state.maSeries[25]) state.maSeries[25].applyOptions({ color: pal.ma25 });
    if (state.maSeries[99]) state.maSeries[99].applyOptions({ color: pal.ma99 });
    if (state.difSeries) state.difSeries.applyOptions({ color: pal.dif });
    if (state.deaSeries) state.deaSeries.applyOptions({ color: pal.dea });

    if (state.market && state.market.candles && state.volumeSeries) {
      var candles = state.market.candles;
      var vols = state.market.volumes;
      for (var i = 0; i < vols.length; i++) {
        vols[i].color = candles[i].close >= candles[i].open ? pal.volUp : pal.volDown;
      }
      state.volumeSeries.setData(vols);
    }
    if (state.lastMacd && state.macdSeries) {
      var hist = state.lastMacd.hist;
      for (var k = 0; k < hist.length; k++) {
        hist[k].color = hist[k].value >= 0 ? pal.macdUp : pal.macdDown;
      }
      state.macdSeries.setData(hist);
    }
  }

  function syncPriceFormat(dec) {
    var precision = clamp(Number(dec) || 2, 0, 8);
    var minMove = Number((1 / Math.pow(10, precision)).toFixed(precision));
    var pf = { type: "price", precision: precision, minMove: minMove };
    if (state.candleSeries) state.candleSeries.applyOptions({ priceFormat: pf });
    [7, 25, 99].forEach(function (p) {
      if (state.maSeries[p]) state.maSeries[p].applyOptions({ priceFormat: pf });
    });
  }

  function applyTradeMarkers() {
    if (!state.markersApi) return;
    var base = state.market && state.market.markers ? state.market.markers : [];
    state.markersApi.setMarkers(base.concat(state.tradeMarkers || []));
  }
  function setTradeMarkers(markers) {
    state.tradeMarkers = markers || [];
    applyTradeMarkers();
  }
  function clearTradeMarkers() {
    state.tradeMarkers = [];
    applyTradeMarkers();
  }

  function applyMarket(market) {
    if (!state.chart || !state.candleSeries || !market || !market.candles.length) return;
    var pal = palette();
    var s = SYMBOLS[state.symbol] || { dec: 2 };
    var candleDec = s.dec;
    if (market.last && isFinite(market.last.close)) {
      var p = market.last.close;
      candleDec = p >= 1000 ? 2 : (p >= 100 ? 3 : (p >= 1 ? 4 : (p >= 0.01 ? 5 : 7)));
    }
    state.candleDec = candleDec;
    syncPriceFormat(candleDec);
    if (state.chart) {
      state.chart.applyOptions({
        localization: {
          locale: "zh-CN",
          priceFormatter: function (v) { return fmt(v, candleDec); }
        }
      });
    }
    state.market = market;
    state.mid = market.last.close;
    for (var i = 0; i < market.volumes.length; i++) {
      market.volumes[i].color = market.candles[i].close >= market.candles[i].open ? pal.volUp : pal.volDown;
    }
    state.candleSeries.setData(market.candles);
    state.volumeSeries.setData(market.volumes);
    [7, 25, 99].forEach(function (p) {
      if (state.maSeries[p]) state.maSeries[p].setData(market.ma[p]);
    });
    var macd = computeMacd(market.candles);
    state.lastMacd = macd;
    if (state.macdSeries) state.macdSeries.setData(macd.hist);
    if (state.difSeries) state.difSeries.setData(macd.dif);
    if (state.deaSeries) state.deaSeries.setData(macd.dea);
    if (state.macdSeries) state.macdSeries.applyOptions({ visible: state.showMACD });
    if (state.difSeries) state.difSeries.applyOptions({ visible: state.showMACD });
    if (state.deaSeries) state.deaSeries.applyOptions({ visible: state.showMACD });
    applyTradeMarkers();
    if (state.priceLine) {
      state.candleSeries.removePriceLine(state.priceLine);
      state.priceLine = null;
    }
    if (!isLiveMode()) {
      var avg = market.candles[Math.max(0, market.candles.length - 26)].close;
      state.priceLine = state.candleSeries.createPriceLine({
        price: roundTo(avg, s.dec),
        color: pal.priceLine,
        lineWidth: 1,
        lineStyle: LWC.LineStyle.Dashed,
        axisLabelVisible: true,
        title: "POS AVG"
      });
    }
    state.chart.timeScale().applyOptions({ barSpacing: state.tf === "1D" ? 7.0 : 6.5, rightOffset: 4 });
    requestAnimationFrame(function () {
      if (state.chart) state.chart.timeScale().scrollToRealTime();
    });
    resetLegend();
  }

  /* ---------------- crosshair (rAF-throttled) ---------------- */
  var pendingCrosshair = null;
  var crosshairRaf = 0;
  function onCrosshairMove(param) {
    pendingCrosshair = param;
    if (crosshairRaf) return;
    crosshairRaf = requestAnimationFrame(function () {
      crosshairRaf = 0;
      var p = pendingCrosshair;
      if (!p || !p.time || !p.point || !state.candleSeries) {
        state.crosshairActive = false;
        resetLegend();
        return;
      }
      var candle = p.seriesData ? p.seriesData.get(state.candleSeries) : null;
      if (!candle) {
        state.crosshairActive = false;
        resetLegend();
        return;
      }
      state.crosshairActive = true;
      var dec = (SYMBOLS[state.symbol] || { dec: 2 }).dec;
      setOHLC(candle);
      [7, 25, 99].forEach(function (per) {
        var d = p.seriesData.get(state.maSeries[per]);
        if (d && typeof d.value === "number") el("ma" + per + "v").textContent = fmt(d.value, dec);
      });
    });
  }

  var ohlcNodes = null;
  function setOHLC(c) {
    if (!c) return;
    var dec = (SYMBOLS[state.symbol] || { dec: 2 }).dec;
    var host = el("ohlcReadout");
    if (!host) return;
    if (!ohlcNodes) {
      ohlcNodes = $$("b", host);
    }
    if (ohlcNodes.length === 4) {
      ohlcNodes[0].textContent = fmt(c.open, dec);
      ohlcNodes[1].textContent = fmt(c.high, dec);
      ohlcNodes[2].textContent = fmt(c.low, dec);
      ohlcNodes[3].textContent = fmt(c.close, dec);
    }
  }
  function resetLegend() {
    state.crosshairActive = false;
    if (!state.market || !state.market.candles.length) return;
    var dec = (SYMBOLS[state.symbol] || { dec: 2 }).dec;
    var last = state.market.candles[state.market.candles.length - 1];
    setOHLC(last);
    [7, 25, 99].forEach(function (p) {
      var arr = state.market.ma[p];
      if (arr && arr.length) el("ma" + p + "v").textContent = fmt(arr[arr.length - 1].value, dec);
    });
  }

  /* ---------------- quotes / stats ---------------- */
  function updateTickerDom(key) {
    var priceEl = $('[data-tick-price="' + key + '"]');
    var chgEl = $('[data-tick-chg="' + key + '"]');
    var menuEl = $('[data-menu-price="' + key + '"]');
    var s = SYMBOLS[key] || { dec: 2 };
    var price = state.prices[key];
    var change = state.changes[key];
    if (priceEl) priceEl.textContent = price == null ? "—" : fmt(price, s.dec);
    if (chgEl) {
      if (change == null) {
        chgEl.textContent = "—";
        chgEl.className = "tick-chg num";
      } else {
        chgEl.textContent = pct(change);
        chgEl.className = "tick-chg num " + (change >= 0 ? "up" : "down");
      }
    }
    if (menuEl) menuEl.textContent = price == null ? "—" : fmt(price, s.dec);
  }
  function updateQuote(price, dir) {
    var s = SYMBOLS[state.symbol];
    if (!s) return;
    var prev = state.prices[state.symbol];
    var effectiveDir = dir;
    if (!effectiveDir && prev != null && price != null && price !== prev) {
      effectiveDir = price > prev ? 1 : -1;
    }
    state.prices[state.symbol] = price;
    state.mid = price;
    var chg = state.dayOpen ? (price / state.dayOpen - 1) * 100 : s.dayChg;
    state.changes[state.symbol] = chg;

    var chartPriceEl = el("chartPrice");
    if (chartPriceEl) chartPriceEl.textContent = fmt(price, s.dec);
    var changeEl = el("chartChange");
    if (changeEl) {
      changeEl.textContent = pct(chg);
      changeEl.className = "chip num " + (chg >= 0 ? "chip-up" : "chip-down");
    }
    var cnyEl = el("priceCny");
    if (cnyEl) cnyEl.textContent = "≈ ¥" + fmt(price * CNY, 2);
    var statusMidEl = el("statusMid");
    if (statusMidEl) statusMidEl.textContent = fmt(price, s.dec);
    updateTickerDom(state.symbol);
    if (effectiveDir) {
      flash(chartPriceEl, effectiveDir);
      flash($('[data-tick-price="' + state.symbol + '"]'), effectiveDir);
    }
  }
  function updateStats(market) {
    var s = SYMBOLS[state.symbol];
    if (!s || !market || !market.stats) return;
    el("statHigh").textContent = fmt(market.stats.high, s.dec);
    el("statLow").textContent = fmt(market.stats.low, s.dec);
    el("statVol").textContent = s.vol24;
    el("statFunding").textContent = s.funding;
    el("statFunding").className = "num " + (String(s.funding).charAt(0) === "-" ? "down" : "up");
  }
  function updateSymbolUI() {
    var s = SYMBOLS[state.symbol];
    if (!s) return;
    el("symLabel").textContent = s.pair;
    el("symBullet").textContent = s.bullet;
    el("obSym").textContent = s.pair;
    el("wmSymbol").textContent = s.key;
    var wmSub = $(".chart-watermark em");
    if (wmSub) wmSub.textContent = "PERP · " + state.tf;
    $$("#symMenu .sym-option").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-symbol") === state.symbol);
    });
    $$("#topTickers .tick").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-symbol") === state.symbol);
    });
    Object.keys(SYMBOLS).forEach(updateTickerDom);
    if (state.chart) {
      var chartDec = state.candleDec != null ? state.candleDec : s.dec;
      state.chart.applyOptions({
        localization: {
          locale: "zh-CN",
          priceFormatter: function (p) { return fmt(p, chartDec); }
        }
      });
    }
    var pText = state.prices[state.symbol] != null ? fmt(state.prices[state.symbol], s.dec) + " " : "";
    document.title = s.pair + " " + pText + "· CHRONO QUANT";
  }
  function updateTfUI() {
    $$("#tfSeg button").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-tf") === state.tf);
    });
    var wmSub = $(".chart-watermark em");
    if (wmSub) wmSub.textContent = "PERP · " + state.tf;
    if (state.chart) {
      state.chart.timeScale().applyOptions({ timeVisible: state.tf !== "1D" });
    }
  }

  /* ---------------- rebuild / navigation ---------------- */
  function rebuild(symbolKey, tfKey) {
    var s = SYMBOLS[symbolKey];
    if (!s) return;
    var anchor = state.prices[symbolKey] || s.base;
    state.symbol = symbolKey;
    state.tf = tfKey;
    state.dayOpen = anchor / (1 + s.dayChg / 100);
    var market = buildMarket(symbolKey, tfKey, anchor);
    state.prices[symbolKey] = market.last.close;
    state.mid = market.last.close;
    applyMarket(market);
    updateStats(market);
    updateSymbolUI();
    updateTfUI();
    updateQuote(market.last.close, 0);
    renderDemoBook();
    seedTape();
    resetLegend();
  }
  function setSymbol(key) {
    closeSymMenu();
    if (!SYMBOLS[key] || key === state.symbol) return;
    if (isLiveMode()) {
      state.symbol = key;
      updateSymbolUI();
      document.dispatchEvent(new CustomEvent("cq:symbolchange", { detail: { symbol: key } }));
      toast("已切换 " + SYMBOLS[key].pair + " · 实时行情同步中");
      return;
    }
    rebuild(key, state.tf);
    document.dispatchEvent(new CustomEvent("cq:symbolchange", { detail: { symbol: key } }));
    toast("已切换 " + SYMBOLS[key].pair + " · 图表 / 订单簿 / 流水已联动");
  }
  function setTf(tf) {
    if (!TIMEFRAMES[tf] || tf === state.tf) return;
    if (isLiveMode()) {
      state.tf = tf;
      updateTfUI();
      document.dispatchEvent(new CustomEvent("cq:tfchange", { detail: { tf: tf } }));
      toast("K 线周期切换为 " + tf);
      return;
    }
    rebuild(state.symbol, tf);
    document.dispatchEvent(new CustomEvent("cq:tfchange", { detail: { tf: tf } }));
    toast("K 线周期切换为 " + tf + " · 指标已重算");
  }

  /* ---------------- pooled order book renderer (zero reflow, GPU scaleX) ---------------- */
  var bookPools = { asks: [], bids: [] };
  function ensureBookPool(container, pool, count) {
    if (!container) return;
    while (pool.length < count) {
      var row = document.createElement("div");
      row.className = "ob-row";
      var depth = document.createElement("span");
      depth.className = "ob-depth";
      var price = document.createElement("span");
      price.className = "ob-price";
      var size = document.createElement("span");
      size.className = "ob-size";
      var cum = document.createElement("span");
      cum.className = "ob-cum";
      row.appendChild(depth);
      row.appendChild(price);
      row.appendChild(size);
      row.appendChild(cum);
      container.appendChild(row);
      pool.push({ el: row, depth: depth, price: price, size: size, cum: cum });
    }
    while (pool.length > count) {
      var removed = pool.pop();
      if (removed && removed.el.parentNode) removed.el.parentNode.removeChild(removed.el);
    }
  }
  function bookLayoutCount() {
    var box = el("obBook");
    var h = state.bookHeight || 240;
    var midH = 37;
    var count = clamp(Math.round((h - midH) / 2 / 21), 4, 14);
    var rowH = clamp(Math.floor((h - midH - 2) / (2 * count)), 17, 29);
    if (box) box.style.setProperty("--row-h", rowH + "px");
    return count;
  }
  function renderBookData(asksInput, bidsInput, opts) {
    var asksBox = el("obAsks");
    var bidsBox = el("obBids");
    if (!asksBox || !bidsBox || !asksInput || !asksInput.length || !bidsInput || !bidsInput.length) return;
    var s = (opts && opts.symbol) || SYMBOLS[state.symbol] || { dec: 2, sizeDec: 3, key: state.symbol };
    var count = Math.min(bookLayoutCount(), asksInput.length, bidsInput.length);
    if (count < 1) return;

    var ca = 0;
    var cb = 0;
    var askRows = new Array(count);
    var bidRows = new Array(count);
    for (var i = 0; i < count; i++) {
      var al = asksInput[i];
      var bl = bidsInput[i];
      ca += al.size;
      cb += bl.size;
      askRows[i] = { price: al.price, size: al.size, cum: ca };
      bidRows[i] = { price: bl.price, size: bl.size, cum: cb };
    }
    var total = ca + cb || 1;
    ensureBookPool(asksBox, bookPools.asks, count);
    ensureBookPool(bidsBox, bookPools.bids, count);

    for (var a = 0; a < count; a++) {
      var askLvl = askRows[count - 1 - a];
      var aNode = bookPools.asks[a];
      aNode.depth.style.setProperty("--depth-scale", (askLvl.cum / total).toFixed(4));
      aNode.price.textContent = fmt(askLvl.price, s.dec);
      aNode.size.textContent = fmt(askLvl.size, s.sizeDec);
      aNode.cum.textContent = fmt(askLvl.cum, s.sizeDec);
    }
    for (var b = 0; b < count; b++) {
      var bidLvl = bidRows[b];
      var bNode = bookPools.bids[b];
      bNode.depth.style.setProperty("--depth-scale", (bidLvl.cum / total).toFixed(4));
      bNode.price.textContent = fmt(bidLvl.price, s.dec);
      bNode.size.textContent = fmt(bidLvl.size, s.sizeDec);
      bNode.cum.textContent = fmt(bidLvl.cum, s.sizeDec);
    }

    var mid = (askRows[0].price + bidRows[0].price) / 2;
    var obMidEl = el("obMid");
    var prevMid = obMidEl ? parseFloat(String(obMidEl.textContent || "").replace(/,/g, "")) : NaN;
    if (obMidEl) {
      obMidEl.textContent = fmt(mid, s.dec);
      if (isFinite(prevMid) && mid !== prevMid) flash(obMidEl, mid > prevMid ? 1 : -1);
    }
    var spread = Math.max(0, askRows[0].price - bidRows[0].price);
    var spreadEl = el("obSpread");
    if (spreadEl) spreadEl.textContent = fmt(spread, s.dec) + " · " + ((spread / (mid || 1)) * 100).toFixed(4) + "%";
    var ratioEl = el("obRatio");
    if (ratioEl) ratioEl.textContent = ca > 0 ? (cb / ca).toFixed(2) : "—";
    var depthEl = el("obDepth");
    if (depthEl) depthEl.textContent = fmt(total, 1) + " " + (s.key || "");
  }

  var bookRand = mulberry32(9001);
  function renderDemoBook() {
    if (isLiveMode()) return;
    var s = SYMBOLS[state.symbol];
    if (!s) return;
    var count = bookLayoutCount();
    var asks = [];
    var bids = [];
    var ap = state.mid;
    var bp = state.mid;
    for (var i = 0; i < count; i++) {
      ap += s.tick * (1 + Math.floor(bookRand() * 3));
      bp -= s.tick * (1 + Math.floor(bookRand() * 3));
      asks.push({ price: ap, size: (0.08 + bookRand() * 2.6) * s.sizeScale });
      bids.push({ price: bp, size: (0.08 + bookRand() * 2.6) * s.sizeScale });
    }
    renderBookData(asks, bids, { symbol: s });
  }

  /* ---------------- pooled tape renderer ---------------- */
  var tapePool = [];
  function tapeRowCount() {
    var list = el("tapeList");
    var h = state.tapeHeight || 220;
    var count = clamp(Math.round(h / 25), 6, 22);
    var rowH = clamp(Math.floor(h / count), 20, 32);
    if (list) list.style.setProperty("--tape-row", rowH + "px");
    return count;
  }
  function ensureTapePool(list, count) {
    while (tapePool.length < count) {
      var row = document.createElement("div");
      row.className = "tape-row";
      var t = document.createElement("span");
      t.className = "tape-time";
      var p = document.createElement("span");
      p.className = "tape-price";
      var sz = document.createElement("span");
      sz.className = "tape-size";
      var sd = document.createElement("span");
      sd.className = "tape-side";
      row.appendChild(t);
      row.appendChild(p);
      row.appendChild(sz);
      row.appendChild(sd);
      list.appendChild(row);
      tapePool.push({ el: row, time: t, price: p, size: sz, side: sd });
    }
    while (tapePool.length > count) {
      var removed = tapePool.pop();
      if (removed && removed.el.parentNode) removed.el.parentNode.removeChild(removed.el);
    }
  }
  function renderTapeData(trades, opts) {
    var list = el("tapeList");
    if (!list) return;
    var s = (opts && opts.symbol) || SYMBOLS[state.symbol] || { dec: 2, sizeDec: 3 };
    var fresh = Boolean(opts && opts.fresh);
    var count = Math.min(tapeRowCount(), trades.length);
    ensureTapePool(list, count);
    for (var i = 0; i < count; i++) {
      var tr = trades[i];
      var node = tapePool[i];
      var side = tr.side === "sell" ? "sell" : "buy";
      node.el.className = "tape-row " + side;
      node.time.textContent = tr.time || bjTime(new Date(tr.ts_ms));
      node.price.textContent = fmt(tr.price, s.dec);
      node.size.textContent = fmt(tr.size, s.sizeDec);
      node.side.textContent = side === "buy" ? "BUY" : "SELL";
      if (i === 0 && fresh) flash(node.el, side === "buy" ? 1 : -1);
    }
  }
  function makeTrade(date, sideOverride) {
    var s = SYMBOLS[state.symbol];
    var side = sideOverride || (Math.random() < 0.52 ? "buy" : "sell");
    var offset = s.tick * (1 + Math.floor(Math.random() * 2));
    var price = roundTo(state.mid + (side === "buy" ? offset : -offset), s.dec);
    var size = (0.02 + Math.random() * 1.55) * s.sizeScale;
    return { side: side, price: price, size: size, time: bjTime(date || new Date()) };
  }
  function seedTape() {
    state.tape = [];
    var now = Date.now();
    for (var i = 0; i < 24; i++) {
      state.tape.push(makeTrade(new Date(now - i * (120 + Math.random() * 260))));
    }
    renderTapeData(state.tape, { fresh: false });
  }
  function renderTape(fresh) {
    if (isLiveMode()) return;
    renderTapeData(state.tape, { fresh: fresh });
  }

  /* ---------------- demo simulation loop (only active when offline/demo) ---------------- */
  function updateLastMAs() {
    if (!state.market) return;
    var m = state.market;
    var closes = m.closes;
    var dec = (SYMBOLS[state.symbol] || { dec: 2 }).dec;
    [7, 25, 99].forEach(function (p) {
      if (closes.length < p) return;
      var sum = 0;
      for (var i = closes.length - p; i < closes.length; i++) sum += closes[i];
      var value = sum / p;
      var arr = m.ma[p];
      var last = arr[arr.length - 1];
      var lastTime = m.candles[m.candles.length - 1].time;
      if (last && last.time === lastTime) {
        last.value = value;
        if (state.maSeries[p]) state.maSeries[p].update(last);
      }
      if (!state.crosshairActive) el("ma" + p + "v").textContent = fmt(value, dec);
    });
  }
  function liveTick() {
    if (isLiveMode() || document.hidden || !state.market || !state.chart) return;
    var s = SYMBOLS[state.symbol];
    var m = state.market;
    var last = m.candles[m.candles.length - 1];
    var prev = last.close;
    var delta = (Math.random() - 0.5) * state.mid * 0.00045 + (Math.random() - 0.5) * s.tick;
    var close = roundTo(Math.max(s.tick, prev + delta), s.dec);
    if (close === prev) close = roundTo(prev + (Math.random() < 0.5 ? -1 : 1) * s.tick, s.dec);
    last.close = close;
    last.high = Math.max(last.high, close);
    last.low = Math.min(last.low, close);
    m.closes[m.closes.length - 1] = close;
    state.mid = close;
    state.candleSeries.update(last);
    var vol = m.volumes[m.volumes.length - 1];
    vol.value = roundTo(vol.value + Math.random() * 260, 2);
    state.volumeSeries.update(vol);
    updateLastMAs();
    updateQuote(close, close >= prev ? 1 : -1);
    renderDemoBook();
    if (!state.crosshairActive) setOHLC(last);
  }
  function scheduleNextTrade() {
    clearTimeout(demoTradeTimer);
    demoTradeTimer = setTimeout(function () {
      if (isLiveMode() || !demoRunning) return;
      if (!document.hidden) {
        state.tape.unshift(makeTrade(new Date()));
        if (state.tape.length > 36) state.tape.length = 36;
        renderTapeData(state.tape, { fresh: true });
        if (Math.random() < 0.3) renderDemoBook();
      }
      scheduleNextTrade();
    }, 650 + Math.random() * 850);
  }

  var NAV_BASE = 2847193.62 / 1.0124;
  function updateDemoNav() {
    if (isLiveMode() || document.hidden) return;
    state.nav += (Math.random() - 0.42) * 460;
    state.navSpark.push(state.nav);
    state.navSpark.shift();
    el("navValue").textContent = fmt(state.nav, 2);
    var change = (state.nav / NAV_BASE - 1) * 100;
    var chip = el("navChange");
    chip.textContent = pct(change);
    chip.className = "chip num " + (change >= 0 ? "chip-up" : "chip-down");
    drawNavSpark();
    flash(el("navValue"), change >= 0 ? 1 : -1);
  }

  function stopDemoLoop() {
    demoRunning = false;
    demoTimers.forEach(clearInterval);
    demoTimers = [];
    clearTimeout(demoTradeTimer);
  }
  function startDemoLoop() {
    if (demoRunning) return;
    demoRunning = true;
    CQ.isLive = false;
    window.CQ_LIVE = 0;
    var spark = el("navSpark");
    if (spark) delete spark.dataset.cleared;
    seedNavSpark();
    drawNavSpark();
    rebuild(state.symbol, state.tf);
    el("navValue").textContent = fmt(state.nav, 2);
    var navChg = el("navChange");
    if (navChg) { navChg.textContent = "+1.24%"; navChg.className = "chip chip-up num"; }
    var sub = $(".nav-panel .nav-sub");
    if (sub) {
      sub.innerHTML = '<span>今日盈亏</span><b class="num up">+34,672.18</b><span class="dot-sep"></span><span>可用</span><b class="num">1,842,090.40</b>';
    }
    var foot = $(".nav-panel .nav-foot");
    if (foot) {
      foot.innerHTML = '<div><span class="micro">日内回撤</span><b class="num down">-0.82% / -3%</b></div><div><span class="micro">逐仓槽位</span><b class="num">2 / 3</b></div><div><span class="micro">单笔上限</span><b class="num">3.0% R</b></div>';
    }
    var listEl = el("agentList");
    if (listEl) {
      listEl.innerHTML =
        '<article class="agent is-selected"><div class="agent-top"><i class="breath-dot"></i><span class="agent-name">MHD 摆动点 MACD 柱背离</span><span class="agent-state">RUNNING</span></div>' +
        '<div class="agent-mid"><span class="agent-pair">mhd_divergence</span><span class="dir dir-long">1H · 3x</span></div>' +
        '<div class="agent-metrics"><span><em>ATR</em><b class="num">2.5×14</b></span><span><em>RISK CAP</em><b class="num up">3.0%</b></span><span><em>SLOTS</em><b class="num">3</b></span></div></article>' +
        '<article class="agent"><div class="agent-top"><i class="breath-dot is-idle"></i><span class="agent-name">S1 顺势回调背离</span><span class="agent-state">STANDBY</span></div>' +
        '<div class="agent-mid"><span class="agent-pair">s1_trend_pullback</span><span class="dir dir-flat">4H · MA200</span></div>' +
        '<div class="agent-metrics"><span><em>RISK</em><b class="num">1.5% R</b></span><span><em>TP</em><b class="num">1.5R / 2R</b></span></div></article>';
    }
    var sigTitle = $(".signal-title");
    if (sigTitle) sigTitle.innerHTML = '<span class="signal-time num">12:00</span><span>MHD · BTC/USDT · 1H</span><span class="dir dir-long">LONG 3x</span>';
    var sigSub = $(".signal-sub");
    if (sigSub) sigSub.textContent = "离线交互预览 · 摆动底背离确认 D=1.64 · 因果 ATR 移动止损已就绪";
    var sigMet = $(".signal-metrics");
    if (sigMet) sigMet.innerHTML = '<span><em>ENTRY</em><b class="num">112,867.87</b></span><span><em>SL</em><b class="num down">111,282.17</b></span><span><em>RISK CAP</em><b class="num up">≤ 3.0%</b></span><span><em>MODE</em><b class="num">PREVIEW</b></span>';
    var pending = el("pendingCount");
    if (pending) { pending.textContent = "1 预览信号"; pending.className = "chip chip-warn num"; }
    var cnt = el("activeAgentCount");
    if (cnt) cnt.textContent = "1";
    var run = el("runAgents");
    if (run) run.textContent = "1";

    demoTimers.push(setInterval(liveTick, 1500));
    demoTimers.push(setInterval(renderDemoBook, 1200));
    demoTimers.push(setInterval(function () {
      if (isLiveMode() || document.hidden) return;
      Object.keys(SYMBOLS).forEach(function (key) {
        if (key === state.symbol) return;
        state.prices[key] = roundTo((state.prices[key] || SYMBOLS[key].base) * (1 + (Math.random() - 0.5) * 0.0005), SYMBOLS[key].dec);
        state.changes[key] = clamp((state.changes[key] || 0) + (Math.random() - 0.5) * 0.03, -9, 9);
        updateTickerDom(key);
      });
    }, 2000));
    demoTimers.push(setInterval(updateDemoNav, 3500));
    scheduleNextTrade();
  }

  /* ---------------- palette ---------------- */
  var COMMANDS = [
    { group: "标的", icon: "B", label: "BTC / USDT", desc: "切换行情、订单簿、流水到 BTC 永续", run: function () { setSymbol("BTC"); } },
    { group: "标的", icon: "E", label: "ETH / USDT", desc: "切换行情、订单簿、流水到 ETH 永续", run: function () { setSymbol("ETH"); } },
    { group: "标的", icon: "S", label: "SOL / USDT", desc: "切换行情、订单簿、流水到 SOL 永续", run: function () { setSymbol("SOL"); } },
    { group: "周期", icon: "5m", label: "5 分钟", desc: "K 线周期切换为 5m", run: function () { setTf("5m"); } },
    { group: "周期", icon: "15", label: "15 分钟", desc: "K 线周期切换为 15m", run: function () { setTf("15m"); } },
    { group: "周期", icon: "1H", label: "1 小时", desc: "K 线周期切换为 1H", run: function () { setTf("1H"); } },
    { group: "周期", icon: "4H", label: "4 小时", desc: "K 线周期切换为 4H", run: function () { setTf("4H"); } },
    { group: "周期", icon: "1D", label: "1 日", desc: "K 线周期切换为 1D", run: function () { setTf("1D"); } },
    { group: "视图", icon: "T", label: "切换 纯黑战情 / 冰透银白 主题", desc: "快捷键 T · 瞬时切换双模液态玻璃视觉", run: toggleTheme },
    { group: "视图", icon: "⛶", label: "全屏行情图表", desc: "进入无干扰的纯黑全屏图表模式", run: toggleFullscreen },
    { group: "视图", icon: "▦", label: "自定义主页面组件", desc: "打开组件抽屉，收纳或恢复面板", run: openWidgets },
    { group: "策略", icon: "M", label: "MHD 策略与回测", desc: "配置周期、仓位、ATR 移动止损与绩效回测", run: function () { if (window.CQ && CQ.strategy && CQ.strategy.open) CQ.strategy.open(); } },
    { group: "策略", icon: "ƒ", label: "因子管理实验室", desc: "注册、预览与启停自定义量化因子", run: function () { if (window.CQ && CQ.openFactors) CQ.openFactors(); } },
    { group: "账户", icon: "◎", label: "登录 / 注册", desc: "打开账户认证弹窗", run: function () { if (window.CQ && CQ.openAuth) CQ.openAuth(); } },
    { group: "账户", icon: "◫", label: "账户与 OKX 模拟盘", desc: "绑定或断开自己的 OKX 模拟盘密钥", run: function () { if (window.CQ && CQ.openAccount) CQ.openAccount(); } }
  ];
  function renderPalette(filter) {
    var q = (filter || "").trim().toLowerCase();
    var items = COMMANDS.filter(function (cmd) {
      if (!q) return true;
      return (cmd.label + " " + cmd.desc + " " + cmd.group).toLowerCase().indexOf(q) !== -1;
    });
    state.paletteItems = items;
    state.paletteIndex = 0;
    if (!items.length) {
      el("paletteList").innerHTML = '<div class="palette-empty">没有匹配的命令</div>';
      return;
    }
    var html = "";
    var group = "";
    items.forEach(function (cmd, index) {
      if (cmd.group !== group) {
        group = cmd.group;
        html += '<div class="palette-group">' + group + "</div>";
      }
      html += '<button type="button" class="palette-item' + (index === 0 ? " is-selected" : "") + '" data-index="' + index + '">' +
        '<span class="pal-icon">' + cmd.icon + "</span>" +
        '<span class="pal-copy"><strong>' + cmd.label + "</strong><small>" + cmd.desc + "</small></span>" +
        '<span class="pal-key">↵</span></button>';
    });
    el("paletteList").innerHTML = html;
  }
  function selectPalette(index) {
    var items = $$("#paletteList .palette-item");
    if (!items.length) return;
    state.paletteIndex = (index + items.length) % items.length;
    items.forEach(function (item, i) {
      item.classList.toggle("is-selected", i === state.paletteIndex);
      if (i === state.paletteIndex) item.scrollIntoView({ block: "nearest" });
    });
  }
  function runPaletteItem(index) {
    var cmd = state.paletteItems[index];
    if (!cmd) return;
    closeOverlays();
    cmd.run();
  }

  /* ---------------- overlays ---------------- */
  function openPalette() {
    closeOverlays();
    closeSymMenu();
    el("paletteInput").value = "";
    renderPalette("");
    el("palette").classList.add("is-open");
    el("scrim").classList.add("is-open");
    setTimeout(function () { el("paletteInput").focus(); }, 60);
  }
  function closeOverlays() {
    ["palette", "widgetDrawer", "factorDrawer", "strategyDrawer", "accountDrawer", "scrim"].forEach(function (id) {
      var node = el(id);
      if (node) node.classList.remove("is-open");
    });
  }

  /* ---------------- widget layout ---------------- */
  var WIDGETS = [
    { id: "nav", label: "账户净值", note: "引擎状态与账户概览", fixed: true, on: true },
    { id: "matrix", label: "因子矩阵", note: "因子组合与启用控制", on: true },
    { id: "chart", label: "K 线图表", note: "行情核心视图与 MACD 副图", fixed: true, on: true },
    { id: "signal", label: "信号验证", note: "待确认交易信号与风控摘要", on: true },
    { id: "exposure", label: "组合敞口", note: "多空占比与风险额度", on: true },
    { id: "book", label: "订单簿", note: "L2 深度盘口", on: true },
    { id: "tape", label: "成交流水", note: "逐笔成交明细", on: true }
  ];
  var WIDGET_KEY = "cq.widgets.v2";

  function widgetDefaults() {
    var out = {};
    WIDGETS.forEach(function (w) { out[w.id] = w.fixed ? true : w.on !== false; });
    return out;
  }
  function widgetState() {
    var map = widgetDefaults();
    try {
      var raw = localStorage.getItem(WIDGET_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        WIDGETS.forEach(function (w) {
          if (!w.fixed && saved && typeof saved[w.id] === "boolean") map[w.id] = saved[w.id];
        });
      }
    } catch (e) {}
    return map;
  }
  function saveWidgets(map) {
    try { localStorage.setItem(WIDGET_KEY, JSON.stringify(map)); } catch (e) {}
  }
  function renderWidgetList(map) {
    var list = el("widgetList");
    if (!list) return;
    var html = "";
    WIDGETS.forEach(function (w) {
      var on = !!map[w.id];
      html += '<button type="button" class="widget-row' + (on ? " is-on" : "") + '" data-widget-id="' + w.id + '"' +
        (w.fixed ? " disabled" : "") + ' aria-pressed="' + on + '">' +
        '<span class="widget-copy"><b>' + w.label + "</b><small>" + w.note + "</small></span>" +
        '<span class="widget-switch" aria-hidden="true"></span></button>';
    });
    list.innerHTML = html;
  }
  function applyWidgets(map) {
    var current = map || widgetState();
    WIDGETS.forEach(function (w) {
      var node = document.querySelector('[data-widget="' + w.id + '"]');
      if (node) node.classList.toggle("is-widget-off", !current[w.id]);
    });
    var grid = document.querySelector(".console-grid");
    var colRight = document.querySelector(".col-right");
    var rightOn = !!(colRight && colRight.querySelector(".panel:not(.is-widget-off)"));
    if (grid) grid.classList.toggle("no-right", !rightOn);
    renderWidgetList(current);
    requestAnimationFrame(function () {
      window.dispatchEvent(new Event("resize"));
    });
  }
  function toggleWidget(id) {
    var target = null;
    WIDGETS.forEach(function (w) { if (w.id === id) target = w; });
    if (!target || target.fixed) return;
    var map = widgetState();
    map[id] = !map[id];
    saveWidgets(map);
    applyWidgets(map);
  }
  function openWidgets() {
    closeOverlays();
    closeSymMenu();
    applyWidgets(widgetState());
    el("widgetDrawer").classList.add("is-open");
    el("scrim").classList.add("is-open");
  }
  function closeSymMenu() {
    el("symMenu").classList.remove("is-open");
    el("symBtn").setAttribute("aria-expanded", "false");
  }
  function toggleSymMenu() {
    var next = !el("symMenu").classList.contains("is-open");
    closeSymMenu();
    if (next) {
      el("symMenu").classList.add("is-open");
      el("symBtn").setAttribute("aria-expanded", "true");
    }
  }
  function toggleFullscreen() {
    var panel = el("chartPanel");
    if (document.fullscreenElement) {
      document.exitFullscreen();
      return;
    }
    if (panel && panel.requestFullscreen) {
      panel.requestFullscreen().catch(function () {
        toast("当前浏览器不支持全屏", true);
      });
    } else {
      toast("当前浏览器不支持全屏", true);
    }
  }

  /* ---------------- toasts (XSS-safe textContent) ---------------- */
  function toast(message, warn) {
    var stack = el("toastStack");
    if (!stack) return;
    var node = document.createElement("div");
    node.className = "toast" + (warn ? " is-warn" : "");
    var icon = document.createElement("i");
    icon.textContent = warn ? "!" : "✓";
    var span = document.createElement("span");
    span.textContent = String(message == null ? "" : message);
    node.appendChild(icon);
    node.appendChild(span);
    stack.appendChild(node);
    while (stack.children.length > 3) stack.removeChild(stack.firstChild);
    setTimeout(function () {
      node.classList.add("is-leaving");
      setTimeout(function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }, 240);
    }, 2800);
  }

  /* ---------------- zero-reflow WAAPI flash ---------------- */
  var flashAnims = new WeakMap();
  function flash(node, dir) {
    if (!node || prefersReducedMotion() || typeof node.animate !== "function") return;
    var prev = flashAnims.get(node);
    if (prev) prev.cancel();
    var pal = palette();
    var tint = dir >= 0 ? pal.flashUp : pal.flashDown;
    var anim = node.animate(
      [
        { backgroundColor: tint },
        { backgroundColor: "transparent" }
      ],
      { duration: 360, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    );
    flashAnims.set(node, anim);
  }

  /* ---------------- clock (1Hz, visibility-aware) ---------------- */
  function tickClock() {
    if (document.hidden) return;
    var target = el("clock");
    if (target) target.textContent = bjStamp(new Date());
  }

  /* ---------------- bindings ---------------- */
  function bindUI() {
    $$("#tfSeg button").forEach(function (btn) {
      btn.addEventListener("click", function () { setTf(btn.getAttribute("data-tf")); });
    });

    $$("#topTickers .tick").forEach(function (btn) {
      btn.addEventListener("click", function () { setSymbol(btn.getAttribute("data-symbol")); });
    });

    // 使用事件委托，支持 live.js 动态重建币种列表且永不重复触发
    el("symMenu").addEventListener("click", function (event) {
      var opt = event.target.closest && event.target.closest(".sym-option");
      if (!opt) return;
      setSymbol(opt.getAttribute("data-symbol"));
    });

    el("symBtn").addEventListener("click", function (event) {
      event.stopPropagation();
      toggleSymMenu();
    });

    el("maToggle").addEventListener("click", function () {
      state.showMA = !state.showMA;
      el("maToggle").classList.toggle("is-on", state.showMA);
      el("maToggle").setAttribute("aria-pressed", String(state.showMA));
      [7, 25, 99].forEach(function (p) {
        if (state.maSeries[p]) state.maSeries[p].applyOptions({ visible: state.showMA });
      });
    });

    el("volToggle").addEventListener("click", function () {
      state.showVol = !state.showVol;
      el("volToggle").classList.toggle("is-on", state.showVol);
      el("volToggle").setAttribute("aria-pressed", String(state.showVol));
      if (state.volumeSeries) state.volumeSeries.applyOptions({ visible: state.showVol });
    });

    if (el("macdToggle")) {
      el("macdToggle").addEventListener("click", function () {
        state.showMACD = !state.showMACD;
        el("macdToggle").classList.toggle("is-on", state.showMACD);
        el("macdToggle").setAttribute("aria-pressed", String(state.showMACD));
        [state.macdSeries, state.difSeries, state.deaSeries].forEach(function (series) {
          if (series) series.applyOptions({ visible: state.showMACD });
        });
      });
    }

    el("fsBtn").addEventListener("click", toggleFullscreen);
    el("confirmBtn").addEventListener("click", function () { resolveSignal("confirm"); });
    el("rejectBtn").addEventListener("click", function () { resolveSignal("reject"); });

    el("paletteOpen").addEventListener("click", openPalette);
    el("scrim").addEventListener("click", closeOverlays);

    el("widgetOpen").addEventListener("click", openWidgets);
    el("widgetClose").addEventListener("click", closeOverlays);
    el("widgetReset").addEventListener("click", function () {
      try { localStorage.removeItem(WIDGET_KEY); } catch (e) {}
      applyWidgets(widgetDefaults());
      toast("已恢复主页面默认组件");
    });
    el("widgetList").addEventListener("click", function (event) {
      var row = event.target.closest(".widget-row");
      if (!row || row.disabled) return;
      toggleWidget(row.getAttribute("data-widget-id"));
    });

    var themeBtn = el("themeToggle");
    if (themeBtn) themeBtn.addEventListener("click", toggleTheme);

    el("paletteInput").addEventListener("input", function (event) {
      renderPalette(event.target.value);
    });
    el("paletteInput").addEventListener("keydown", function (event) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        selectPalette(state.paletteIndex + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        selectPalette(state.paletteIndex - 1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        runPaletteItem(state.paletteIndex);
      }
    });
    el("paletteList").addEventListener("click", function (event) {
      var item = event.target.closest(".palette-item");
      if (!item) return;
      runPaletteItem(Number(item.getAttribute("data-index")));
    });

    document.addEventListener("click", function (event) {
      if (!event.target.closest(".sym-select-wrap")) closeSymMenu();
    });
    document.addEventListener("keydown", function (event) {
      var key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === "k") {
        event.preventDefault();
        if (el("palette").classList.contains("is-open")) closeOverlays();
        else openPalette();
        return;
      }
      var tag = (event.target.tagName || "").toLowerCase();
      if (key === "t" && tag !== "input" && tag !== "textarea" && tag !== "select" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        toggleTheme();
        return;
      }
      if (event.key === "Escape") {
        closeOverlays();
        closeSymMenu();
      }
    });

    if (typeof ResizeObserver !== "undefined") {
      var obBox = el("obBook");
      var tapeBox = el("tapeList");
      var ro = new ResizeObserver(function (entries) {
        var bookChanged = false;
        var tapeChanged = false;
        entries.forEach(function (entry) {
          var h = Math.round(entry.contentRect.height);
          if (entry.target === obBox && h > 0 && h !== state.bookHeight) {
            state.bookHeight = h;
            bookChanged = true;
          } else if (entry.target === tapeBox && h > 0 && h !== state.tapeHeight) {
            state.tapeHeight = h;
            tapeChanged = true;
          }
        });
        if (bookChanged && !isLiveMode()) renderDemoBook();
        if (tapeChanged && !isLiveMode()) renderTape(false);
      });
      if (obBox) ro.observe(obBox);
      if (tapeBox) ro.observe(tapeBox);
    }
  }

  var signalResolved = false;
  function resolveSignal(kind) {
    if (isLiveMode() || signalResolved) return;
    signalResolved = true;
    var pending = el("pendingCount");
    if (pending) pending.textContent = "已处理";
    var confirmBtn = el("confirmBtn");
    var rejectBtn = el("rejectBtn");
    if (kind === "confirm") {
      confirmBtn.disabled = true;
      confirmBtn.textContent = "已提交 · 预览确认";
      rejectBtn.disabled = true;
      toast("预览信号已确认 · 连接后端引擎即可驱动真实模拟盘");
    } else {
      rejectBtn.disabled = true;
      rejectBtn.textContent = "已拒绝";
      confirmBtn.disabled = true;
      toast("已拒绝该预览信号", true);
    }
  }

  /* ---------------- theme switching ---------------- */
  function applyTheme(theme) {
    var validTheme = theme === "ice" ? "ice" : "obsidian";
    document.documentElement.setAttribute("data-theme", validTheme);
    try { localStorage.setItem("cq.theme", validTheme); } catch (e) {}
    var label = el("themeLabel");
    if (label) label.textContent = validTheme === "obsidian" ? "纯黑战情" : "冰透银白";
    var meta = el("themeColorMeta");
    if (meta) meta.setAttribute("content", CHART_THEMES[validTheme].themeColor);
    recolorSeriesForTheme();
    drawNavSpark();
  }
  function toggleTheme() {
    var next = currentTheme() === "obsidian" ? "ice" : "obsidian";
    applyTheme(next);
    toast("已切换为：" + (next === "obsidian" ? "纯黑战情 (Pure Black & Liquid Glass)" : "冰透银白 (Ice Glass)"));
  }

  /* ---------------- boot ---------------- */
  function isLiveMode() {
    return Boolean(window.CQ_LIVE) || Boolean(window.CQ && window.CQ.isLive);
  }
  function blankDemo() {
    ["chartPrice", "statusMid", "obMid", "navValue"].forEach(function (id) {
      var n = el(id);
      if (n) n.textContent = "—";
    });
    var chg = el("chartChange");
    if (chg) { chg.textContent = "—"; chg.className = "chip num"; }
    var cny = el("priceCny");
    if (cny) cny.textContent = "≈ ¥—";
    var navChg = el("navChange");
    if (navChg) { navChg.textContent = "—"; navChg.className = "chip num"; }
    ["statHigh", "statLow", "statVol", "statFunding"].forEach(function (id) {
      var n = el(id);
      if (n) n.textContent = "—";
    });
    Object.keys(SYMBOLS).forEach(function (k) {
      var pe = $('[data-tick-price="' + k + '"]');
      if (pe) pe.textContent = "—";
      var ce = $('[data-tick-chg="' + k + '"]');
      if (ce) { ce.textContent = "—"; ce.className = "tick-chg num"; }
      var me = $('[data-menu-price="' + k + '"]');
      if (me) me.textContent = "—";
    });
  }

  function boot() {
    applyTheme(localStorage.getItem("cq.theme") || "obsidian");
    if (window.CQ_LIVE) {
      state.prices = { BTC: null, ETH: null, SOL: null };
      state.changes = {};
    }
    initChart();
    bindUI();
    applyWidgets(widgetState());
    tickClock();
    setInterval(tickClock, 1000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) tickClock();
    });

    if (window.CQ_LIVE) {
      blankDemo();
    } else {
      startDemoLoop();
    }

    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () {
        if (state.chart) {
          state.chart.applyOptions({
            layout: { fontFamily: "'JetBrains Mono', monospace", fontSize: 11 }
          });
        }
      });
    }
  }

  window.CQ = {
    isLive: false,
    state: state,
    SYMBOLS: SYMBOLS,
    TIMEFRAMES: TIMEFRAMES,
    el: el,
    $: $,
    fmt: fmt,
    pct: pct,
    roundTo: roundTo,
    bjTime: bjTime,
    toast: toast,
    flash: flash,
    applyTheme: applyTheme,
    toggleTheme: toggleTheme,
    applyMarket: applyMarket,
    setTradeMarkers: setTradeMarkers,
    clearTradeMarkers: clearTradeMarkers,
    renderBookData: renderBookData,
    renderTapeData: renderTapeData,
    startDemoLoop: startDemoLoop,
    stopDemoLoop: stopDemoLoop,
    updateStats: updateStats,
    updateQuote: updateQuote,
    updateSymbolUI: updateSymbolUI,
    updateTfUI: updateTfUI,
    updateTickerDom: updateTickerDom,
    renderTape: renderTape,
    setSymbol: setSymbol,
    setTf: setTf,
    rebuild: rebuild,
    closeOverlays: closeOverlays
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
