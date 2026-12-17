/* Optional zero-cost client-side Gemini AI Advisor for wk-console.
 * Talks directly to generativelanguage.googleapis.com via x-goog-api-key (CORS verified).
 * Never sends WaniKani tokens, usernames, or full subject lists. */
(function (root) {
  "use strict";

  const GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-4-hydrogen"];
  const AI_CACHE_KEY = "wk_ai_cache_v1";
  const AI_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

  function clamp(x, lo, hi) {
    const n = Number(x);
    if (!Number.isFinite(n)) return 0;
    return n < lo ? lo : n > hi ? hi : n;
  }

  function cleanStr(s, maxLen) {
    if (s == null) return "";
    return String(s).replace(/\s+/g, " ").trim().slice(0, maxLen);
  }

  function fnv1aHex(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  function buildPromptPayload(analysis, settings, userContext, inputMeta) {
    const p = analysis.profile || {};
    const sweepCompact = {};
    for (const k of Object.keys(analysis.sweep || {})) {
      const s = analysis.sweep[k];
      sweepCompact[k] = {
        targetP10: s.targetDates[0],
        targetP50: s.targetDates[1],
        targetP90: s.targetDates[2],
        cleanP50: s.cleanDates[1],
        effLpd: Math.round(s.effLpd * 100) / 100,
        mornP50: Math.round(s.mornLoadP50),
        mornP90: Math.round(s.mornLoadP90),
        pileup20Pct: Math.round(s.pileup20Pct * 10) / 10,
        dailyMinP50: Math.round(s.dailyMinP50 * 10) / 10,
      };
    }

    const next7 = (analysis.forecast14 || []).slice(0, 7).map((r) => ({
      d: r.label,
      m: r.mornOpen,
      tot: r.totalDay,
      l: r.lessons,
      note: r.note || undefined,
    }));

    return {
      todayIso: p.todayLocal,
      level: inputMeta.level,
      targetLevel: analysis.targetLevel,
      srsCounts: p.srsCounts,
      dueNow: p.dueNow,
      apprentice: p.apprentice,
      availableLessons: p.availableLessons,
      rustyActive: p.rustyActive,
      recentItemPassPct: p.recentItemPassPct,
      histRevsPerActiveDay: p.histRevsPerActiveDay,
      secPerRevMean: p.secPerRevMean,
      attendance: p.attendance,
      sessionHoursLocal: [p.mornHour, p.midHour, p.eveHour],
      prefs: inputMeta.prefs,
      materials: inputMeta.matSummary,
      monthlyPace: p.monthlyPace,
      accByLevel: p.accByLevel,
      topLeeches: p.topLeeches,
      mathMagicN: analysis.magicN,
      mathSweep: sweepCompact,
      next7Forecast: next7,
      settings: {
        selectedN: settings.selectedN,
        mode: settings.mode,
        respectBudget: settings.respectBudget,
        radBurstOnLevelUp: settings.radBurstOnLevelUp,
        mornMaxMin: settings.mornMaxMin,
        midMaxMin: settings.midMaxMin,
        eveMaxMin: settings.eveMaxMin,
      },
      userContext: cleanStr(userContext || "", 500),
    };
  }

  function computeFingerprint(payload) {
    return fnv1aHex(JSON.stringify(payload));
  }

  function getCached(fingerprint) {
    try {
      const raw = localStorage.getItem(AI_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.fingerprint !== fingerprint) return null;
      if (Date.now() - parsed.ts > AI_CACHE_TTL_MS) return null;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function saveCached(entry) {
    try {
      localStorage.setItem(AI_CACHE_KEY, JSON.stringify(entry));
    } catch (_) {}
  }

  function clearCached() {
    try {
      localStorage.removeItem(AI_CACHE_KEY);
    } catch (_) {}
  }

  function clampAndValidate(rawJson, mathMagicN) {
    const fallbackN = Math.round(clamp(mathMagicN || 6, 3, 10));
    const recN = rawJson && rawJson.recommended_n != null
      ? Math.round(clamp(rawJson.recommended_n, 3, 10))
      : fallbackN;
    const runUp = rawJson && rawJson.runner_up_n != null
      ? Math.round(clamp(rawJson.runner_up_n, 3, 10))
      : Math.max(3, recN - 1);

    const adjRaw = (rawJson && rawJson.adjustments) || {};
    const adjustments = {
      attendance_delta: Math.round(clamp(adjRaw.attendance_delta || 0, -0.15, 0.05) * 1000) / 1000,
      accuracy_delta: Math.round(clamp(adjRaw.accuracy_delta || 0, -0.04, 0.04) * 1000) / 1000,
      extra_break_days: Math.round(clamp(adjRaw.extra_break_days || 0, 0, 60)),
      reason: cleanStr(adjRaw.reason || "No adjustment needed beyond mathematical baseline.", 240),
    };

    const confRaw = String((rawJson && rawJson.confidence) || "medium").toLowerCase();
    const confidence = confRaw === "high" || confRaw === "low" ? confRaw : "medium";

    const insights = Array.isArray(rawJson && rawJson.insights)
      ? rawJson.insights.map((x) => cleanStr(x, 200)).filter(Boolean).slice(0, 4)
      : [];
    const watchouts = Array.isArray(rawJson && rawJson.watchouts)
      ? rawJson.watchouts.map((x) => cleanStr(x, 200)).filter(Boolean).slice(0, 3)
      : [];

    const nudge = rawJson && rawJson.setting_nudge ? cleanStr(rawJson.setting_nudge, 200) : null;

    return {
      recommended_n: recN,
      runner_up_n: runUp,
      headline: cleanStr((rawJson && rawJson.headline) || `Steady ${recN}/day fits your schedule cleanly.`, 200),
      confidence,
      adjustments,
      insights,
      watchouts,
      setting_nudge: nudge || null,
    };
  }

  function parseModelJson(text) {
    let s = String(text || "").trim();
    if (s.startsWith("```")) {
      s = s.replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
    }
    return JSON.parse(s);
  }

  function buildPromptText(payload) {
    return [
      "You are a concise, data-driven WaniKani pace advisor. A calibrated Monte Carlo SRS simulator already computed exact dates and workloads.",
      "Do NOT invent or overwrite calendar dates; instead interpret the user's behavioral patterns (burnout spikes, reading vs meaning gap, synonyms/notes, session order, hiatuses, and optional userContext) and suggest small, realistic parameter adjustments if warranted.",
      "Return ONLY valid JSON matching this exact schema:",
      "{",
      '  "recommended_n": integer (3..10),',
      '  "runner_up_n": integer (3..10),',
      '  "headline": string (<= 160 chars, actionable verdict),',
      '  "confidence": "high" | "medium" | "low",',
      '  "adjustments": {',
      '    "attendance_delta": number (-0.15 to +0.05, e.g. -0.03 if user context mentions busy period),',
      '    "accuracy_delta": number (-0.04 to +0.04, e.g. -0.02 if rusty/low notes, +0.01 if sharp),',
      '    "extra_break_days": integer (0 to 60, only >0 if userContext mentions travel/break or severe burnout history),',
      '    "reason": string (<= 200 chars)',
      "  },",
      '  "insights": [string, ...] (2 to 4 crisp data-backed observations <= 160 chars each),',
      '  "watchouts": [string, ...] (1 to 3 near-term risks/bumps <= 160 chars each),',
      '  "setting_nudge": string or null (<= 160 chars, e.g. review order or synonym habit if relevant)',
      "}",
      "",
      "USER_DATA_JSON:",
      JSON.stringify(payload),
    ].join("\n");
  }

  async function askAdvisor({ apiKey, analysis, settings, userContext, inputMeta, force }) {
    const key = String(apiKey || "").trim();
    if (!key) throw new Error("Paste a Google Gemini API key first.");

    const payload = buildPromptPayload(analysis, settings, userContext, inputMeta);
    const fingerprint = computeFingerprint(payload);
    if (!force) {
      const cached = getCached(fingerprint);
      if (cached) {
        return { data: cached.data, model: cached.model, ts: cached.ts, cached: true, fingerprint };
      }
    }

    const prompt = buildPromptText(payload);
    let lastErr = null;

    for (const model of GEMINI_MODELS) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 35000);
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": key,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: "application/json",
            },
          }),
          signal: ctrl.signal,
        });
        clearTimeout(timer);

        if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
          throw new Error("Invalid Gemini API key — check your key in Google AI Studio.");
        }
        if (resp.status === 429 || resp.status === 503) {
          lastErr = new Error("Gemini rate limit or temporary outage (429/503) — try again in a minute; pure math predictions remain active.");
          continue;
        }
        if (!resp.ok) {
          const txt = await resp.text().catch(() => "");
          throw new Error(`Gemini ${model} error (HTTP ${resp.status}): ${txt.slice(0, 140)}`);
        }

        const body = await resp.json();
        const text = body && body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts && body.candidates[0].content.parts[0] && body.candidates[0].content.parts[0].text;
        if (!text) throw new Error("Gemini returned an empty response.");
        const parsed = parseModelJson(text);
        const clean = clampAndValidate(parsed, analysis.magicN);
        const entry = { ts: Date.now(), model, fingerprint, data: clean };
        saveCached(entry);
        return { data: clean, model, ts: entry.ts, cached: false, fingerprint };
      } catch (err) {
        clearTimeout(timer);
        if (err && err.name === "AbortError") {
          lastErr = new Error(`Gemini ${model} timed out.`);
          continue;
        }
        if (err && /Invalid Gemini API key/.test(err.message)) throw err;
        lastErr = err;
        if (err && /429|503/.test(err.message)) continue;
        throw err;
      }
    }
    throw lastErr || new Error("Gemini advisor failed.");
  }

  const AICoach = {
    GEMINI_MODELS,
    buildPromptPayload,
    computeFingerprint,
    getCached,
    clearCached,
    clampAndValidate,
    askAdvisor,
  };

  root.AICoach = AICoach;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = AICoach;
  }
})(typeof self !== "undefined" ? self : globalThis);
