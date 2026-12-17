/* Calibrated, validated WaniKani SRS Pace Engine (pure JS, Web Worker & browser compatible). */
(function (root) {
  "use strict";

  const DEFAULT_SRS = {
    1: { 1: 4, 2: 8, 3: 23, 4: 47, 5: 167, 6: 335, 7: 719, 8: 2879 },
    2: { 1: 2, 2: 4, 3: 8, 4: 23, 5: 167, 6: 335, 7: 719, 8: 2879 },
  };

  const TYPE_ORDER = { radical: 0, kanji: 1, vocabulary: 2, kana_vocabulary: 2 };
  const LESSON_SEC = { radical: 30, kanji: 60, vocabulary: 45, kana_vocabulary: 45 };
  const HAS_READING = { kanji: true, vocabulary: true };

  function toSec(v) {
    if (v == null || v === "") return null;
    if (typeof v === "number") return Number.isFinite(v) ? Math.floor(v) : null;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp(x, lo, hi) {
    return x < lo ? lo : x > hi ? hi : x;
  }

  function percentile(sorted, p) {
    if (!sorted || !sorted.length) return null;
    const k = (sorted.length - 1) * p;
    const f = Math.floor(k);
    const c = Math.ceil(k);
    if (f === c) return sorted[f];
    return sorted[f] * (c - k) + sorted[c] * (k - f);
  }

  function median(arr) {
    if (!arr || !arr.length) return null;
    const s = arr.slice().sort((a, b) => a - b);
    return percentile(s, 0.5);
  }

  function localDayKey(sec, tzOffsetMin) {
    // JS getTimezoneOffset() is minutes behind UTC (e.g. BRT UTC-3 => +180).
    const localMs = (sec - tzOffsetMin * 60) * 1000;
    const d = new Date(localMs);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function localHour(sec, tzOffsetMin) {
    const localMs = (sec - tzOffsetMin * 60) * 1000;
    return new Date(localMs).getUTCHours();
  }

  function addDaysToIsoDate(baseIso, days) {
    const [y, m, d] = baseIso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + Math.round(days)));
    return dt.toISOString().slice(0, 10);
  }

  function buildEngineInput(raw) {
    const nowMs = raw.nowMs || Date.now();
    const tzOffsetMin = raw.tzOffsetMin != null ? raw.tzOffsetMin : new Date(nowMs).getTimezoneOffset();

    // 1. SRS systems
    const srsIntervals = {
      1: { ...DEFAULT_SRS[1] },
      2: { ...DEFAULT_SRS[2] },
    };
    if (Array.isArray(raw.srs)) {
      for (const item of raw.srs) {
        if (!item) continue;
        const id = item.id != null ? item.id : item[0];
        const d = item.data;
        const stgs = {};
        if (d && Array.isArray(d.stages)) {
          for (const st of d.stages) {
            if (st.interval != null && st.position >= 1 && st.position <= 8) {
              stgs[st.position] = Math.round(st.interval / 3600);
            }
          }
        } else if (Array.isArray(item[1])) {
          item[1].forEach((h, idx) => {
            if (h != null) stgs[idx + 1] = h;
          });
        }
        if (Object.keys(stgs).length >= 8) srsIntervals[id] = stgs;
      }
    }

    // 2. Non-hidden subjects
    const subjects = [];
    const subjById = Object.create(null);
    for (const s of raw.subs || []) {
      const d = s.data || s;
      if (d.hidden_at) continue;
      const typ = s.object || s.type || "vocabulary";
      const obj = {
        id: s.id,
        level: d.level,
        type: typ,
        pos: d.lesson_position != null ? d.lesson_position : (s.pos || 0),
        srsId: d.spaced_repetition_system_id || s.srsId || 1,
        comps: typ === "kana_vocabulary" ? [] : (d.component_subject_ids || s.comps || []).slice(),
      };
      subjects.push(obj);
      subjById[obj.id] = obj;
    }
    // Filter out hidden/missing component references
    for (const s of subjects) {
      if (s.comps.length) s.comps = s.comps.filter((cid) => !!subjById[cid]);
    }

    // 3. Assignments (non-hidden)
    const assignments = [];
    for (const a of raw.asg || []) {
      const d = a.data || a;
      if (d.hidden) continue;
      assignments.push({
        id: d.subject_id,
        stage: d.srs_stage,
        startedTs: toSec(d.started_at != null ? d.started_at : d.startedTs),
        unlockedTs: toSec(d.unlocked_at != null ? d.unlocked_at : d.unlockedTs),
        availTs: toSec(d.available_at != null ? d.available_at : d.availTs),
        passedTs: toSec(d.passed_at != null ? d.passed_at : d.passedTs),
        burnedTs: toSec(d.burned_at != null ? d.burned_at : d.burnedTs),
        updatedTs: toSec(a.data_updated_at != null ? a.data_updated_at : d.updatedTs),
      });
    }

    // 4. Review statistics
    const rstats = [];
    for (const r of raw.rstats || []) {
      const d = r.data || r;
      if (d.hidden) continue;
      rstats.push({
        id: d.subject_id,
        mc: d.meaning_correct || 0,
        mi: d.meaning_incorrect || 0,
        ms: d.meaning_current_streak || 0,
        rc: d.reading_correct || 0,
        ri: d.reading_incorrect || 0,
        rs: d.reading_current_streak || 0,
        pct: d.percentage_correct != null ? d.percentage_correct : null,
        updatedTs: toSec(r.data_updated_at != null ? r.data_updated_at : d.updatedTs),
      });
    }

    // 5. Study material counts
    let matSummary = raw.matSummary || null;
    if (!matSummary) {
      let synonymCount = 0;
      let readingNoteCount = 0;
      let meaningNoteCount = 0;
      for (const m of raw.materials || []) {
        const d = m.data || m;
        if (d.meaning_synonyms && d.meaning_synonyms.length) synonymCount += d.meaning_synonyms.length;
        if (d.reading_note) readingNoteCount++;
        if (d.meaning_note) meaningNoteCount++;
      }
      matSummary = { synonymCount, readingNoteCount, meaningNoteCount };
    }

    const u = raw.user || {};
    const prefs = u.preferences || {};
    return {
      nowMs,
      tzOffsetMin,
      user: {
        level: u.level || 1,
        startedTs: toSec(u.started_at || u.startedTs),
        onVacation: !!u.current_vacation_started_at,
        prefs: {
          reviewOrder: prefs.reviews_presentation_order || "shuffled",
          lessonOrder: prefs.lessons_presentation_order || "ascending_level_then_subject",
          lessonBatch: prefs.lessons_batch_size || 5,
        },
      },
      srsIntervals,
      subjects,
      rstats,
      assignments,
      summary: raw.summary || null,
      matSummary,
    };
  }

  function detectBulkTimestamps(assignments) {
    const counts = Object.create(null);
    for (const a of assignments) {
      if (a.updatedTs == null) continue;
      counts[a.updatedTs] = (counts[a.updatedTs] || 0) + 1;
    }
    const bulkSet = new Set();
    let latestBulk = null;
    for (const k of Object.keys(counts)) {
      if (counts[k] >= 40) {
        const ts = Number(k);
        bulkSet.add(ts);
        if (latestBulk == null || ts > latestBulk) latestBulk = ts;
      }
    }
    return { bulkSet, latestBulk };
  }

  function inferUserProfile(input, bulkInfo, nowMs) {
    const nowSec = Math.floor(nowMs / 1000);
    const tz = input.tzOffsetMin;
    const bulkSet = bulkInfo.bulkSet;
    const subjById = Object.create(null);
    for (const s of input.subjects) subjById[s.id] = s;

    // 1. Review speed from clean inter-item gaps in non-bulk rstats
    const cleanTs = [];
    for (const r of input.rstats) {
      if (r.updatedTs != null && !bulkSet.has(r.updatedTs)) cleanTs.push(r.updatedTs);
    }
    cleanTs.sort((a, b) => a - b);
    const recentCutoff = nowSec - 90 * 86400;
    const pickGaps = (arr) => {
      const g = [];
      for (let i = 1; i < arr.length; i++) {
        const dt = arr[i] - arr[i - 1];
        if (dt >= 2 && dt <= 60) g.push(dt);
      }
      return g;
    };
    let gaps = pickGaps(cleanTs.filter((t) => t >= recentCutoff));
    if (gaps.length < 15) gaps = pickGaps(cleanTs);

    let secMin = 11;
    let secMax = 16;
    let secMean = 13.5;
    let secMed = 13.0;
    if (gaps.length >= 15) {
      const sg = gaps.slice().sort((a, b) => a - b);
      const p25 = percentile(sg, 0.25);
      const p75 = percentile(sg, 0.75);
      secMin = clamp(Math.round(p25 * 10) / 10, 6, 18);
      secMax = clamp(Math.round(p75 * 10) / 10, Math.max(secMin + 2, 12), 28);
      secMed = Math.round(percentile(sg, 0.5) * 10) / 10;
      secMean = Math.round((gaps.reduce((a, b) => a + b, 0) / gaps.length) * 10) / 10;
    }

    // 2. Activity days & historical attendance (last 6 active months before any >14d gap)
    const eventDays = new Set();
    const monthStarts = Object.create(null);
    const monthPasses = Object.create(null);
    const monthBurns = Object.create(null);
    const monthLessonDays = Object.create(null);

    for (const a of input.assignments) {
      for (const ts of [a.startedTs, a.passedTs, a.burnedTs]) {
        if (ts != null) eventDays.add(localDayKey(ts, tz));
      }
      if (a.startedTs != null) {
        const d = localDayKey(a.startedTs, tz);
        const m = d.slice(0, 7);
        monthStarts[m] = (monthStarts[m] || 0) + 1;
        if (!monthLessonDays[m]) monthLessonDays[m] = new Set();
        monthLessonDays[m].add(d);
      }
      if (a.passedTs != null) {
        const m = localDayKey(a.passedTs, tz).slice(0, 7);
        monthPasses[m] = (monthPasses[m] || 0) + 1;
      }
      if (a.burnedTs != null) {
        const m = localDayKey(a.burnedTs, tz).slice(0, 7);
        monthBurns[m] = (monthBurns[m] || 0) + 1;
      }
    }

    const sortedDays = Array.from(eventDays).sort();
    // Split into contiguous segments separated by >14-day gaps; pick the longest recent active stretch
    let attendance = 0.95;
    if (sortedDays.length >= 20) {
      const dayNums = sortedDays.map((d) => Math.floor(Date.parse(d + "T00:00:00Z") / 86400000));
      let segEnd = dayNums.length - 1;
      // Ignore current tiny post-return snippet if <= 10 days long after a >14d gap
      for (let i = dayNums.length - 1; i > 0; i--) {
        if (dayNums[i] - dayNums[i - 1] > 14) {
          if (dayNums.length - i <= 10) {
            segEnd = i - 1;
          }
          break;
        }
      }
      let segStart = 0;
      for (let i = segEnd; i > 0; i--) {
        if (dayNums[i] - dayNums[i - 1] > 14) {
          segStart = i;
          break;
        }
      }
      const winEnd = dayNums[segEnd];
      const winStart = Math.max(dayNums[segStart], winEnd - 180);
      let activeInWin = 0;
      for (let i = segStart; i <= segEnd; i++) {
        if (dayNums[i] >= winStart) activeInWin++;
      }
      const spanDays = Math.max(1, winEnd - winStart + 1);
      if (spanDays >= 21) {
        attendance = clamp(Math.round((activeInWin / spanDays) * 100) / 100, 0.75, 0.99);
      }
    }

    // Total historical reviews & reviews per active day
    let totalMeaningCorrect = 0;
    for (const r of input.rstats) totalMeaningCorrect += r.mc;
    const activeDayCount = Math.max(1, sortedDays.length);
    const histRevsPerActiveDay = Math.round((totalMeaningCorrect / activeDayCount) * 10) / 10;

    // 3. Natural local session hours
    const hourHist = new Array(24).fill(0);
    for (const a of input.assignments) {
      if (a.passedTs != null) hourHist[localHour(a.passedTs, tz)]++;
    }
    for (const ts of cleanTs) hourHist[localHour(ts, tz)]++;

    const pickPeakHour = (lo, hi, fallback) => {
      let bestH = fallback;
      let bestV = -1;
      for (let h = lo; h <= hi; h++) {
        if (hourHist[h] > bestV) {
          bestV = hourHist[h];
          bestH = h;
        }
      }
      return bestV > 0 ? bestH : fallback;
    };
    const mornHour = pickPeakHour(5, 11, 7);
    const midHour = pickPeakHour(12, 16, 13);
    const eveHour = pickPeakHour(17, 23, 20);

    // 4. SRS counts, dueNow, rusty stats, recent accuracy, leeches, level breakdown
    const srsCounts = new Array(10).fill(0);
    let dueNow = 0;
    let availableLessons = 0;
    let rustyActive = 0;
    let activeTotal = 0;
    let recentTouched = 0;
    let recentPassed = 0;
    const asgById = Object.create(null);
    const statsById = Object.create(null);
    for (const r of input.rstats) statsById[r.id] = r;

    const todayLocal = localDayKey(nowSec, tz);
    const rawNext14 = Object.create(null);

    for (const a of input.assignments) {
      asgById[a.id] = a;
      if (a.stage >= 0 && a.stage <= 9) srsCounts[a.stage]++;
      if (a.stage === 0 && a.unlockedTs != null && a.startedTs == null) availableLessons++;
      if (a.stage >= 1 && a.stage <= 8) {
        activeTotal++;
        if (a.availTs != null && a.availTs <= nowSec) dueNow++;
        if (bulkSet.has(a.updatedTs)) rustyActive++;
        if (a.availTs != null) {
          const dk = localDayKey(Math.max(a.availTs, nowSec), tz);
          rawNext14[dk] = (rawNext14[dk] || 0) + 1;
        }
      }
      if (bulkInfo.latestBulk != null && a.updatedTs != null && a.updatedTs > bulkInfo.latestBulk && !bulkSet.has(a.updatedTs) && a.stage >= 1) {
        recentTouched++;
        const rs = statsById[a.id];
        const sub = subjById[a.id];
        if (rs && sub) {
          const hasR = !!HAS_READING[sub.type] && (rs.rc + rs.ri > 0);
          const minStreak = hasR ? Math.min(rs.ms, rs.rs) : rs.ms;
          if (minStreak > 1) recentPassed++;
        }
      }
    }

    const apprentice = srsCounts[1] + srsCounts[2] + srsCounts[3] + srsCounts[4];
    const recentItemPassPct = recentTouched >= 10 ? Math.round((recentPassed / recentTouched) * 1000) / 10 : null;

    // Accuracy by level (1..user.level) & top 5 active leeches
    const accByLevel = [];
    const leeches = [];
    for (let lv = 1; lv <= input.user.level; lv++) {
      let mc = 0, mi = 0, rc = 0, ri = 0, umc = 0, umi = 0, urc = 0, uri = 0, n = 0;
      for (const s of input.subjects) {
        if (s.level !== lv) continue;
        const rs = statsById[s.id];
        if (!rs) continue;
        n++;
        mc += rs.mc; mi += rs.mi; rc += rs.rc; ri += rs.ri;
        const a = asgById[s.id];
        if (a && bulkSet.has(a.updatedTs)) {
          umc += rs.mc; umi += rs.mi; urc += rs.rc; uri += rs.ri;
        }
        if (a && a.stage >= 1 && a.stage <= 8 && (rs.mi + rs.ri) >= 5 && rs.pct != null && rs.pct < 80) {
          leeches.push({
            level: lv,
            type: s.type,
            stage: a.stage,
            pct: rs.pct,
            mi: rs.mi,
            ri: rs.ri,
          });
        }
      }
      if (n > 0) {
        accByLevel.push({
          level: lv,
          studied: n,
          meaningAcc: mc + mi ? Math.round((mc / (mc + mi)) * 1000) / 10 : null,
          readingAcc: rc + ri ? Math.round((rc / (rc + ri)) * 1000) / 10 : null,
          preBreakReadingAcc: urc + uri ? Math.round((urc / (urc + uri)) * 1000) / 10 : null,
        });
      }
    }
    leeches.sort((a, b) => a.pct - b.pct || (b.mi + b.ri) - (a.mi + a.ri));

    // Monthly pace (last 12 active months)
    const months = Array.from(new Set([...Object.keys(monthStarts), ...Object.keys(monthPasses), ...Object.keys(monthBurns)])).sort().slice(-12);
    const monthlyPace = months.map((m) => ({
      month: m,
      started: monthStarts[m] || 0,
      passed: monthPasses[m] || 0,
      burned: monthBurns[m] || 0,
      lessonDays: monthLessonDays[m] ? monthLessonDays[m].size : 0,
    }));

    // V4 summary check
    let summaryNow = null;
    let summary24h = null;
    let assign24h = null;
    if (input.summary && Array.isArray(input.summary.reviews) && input.summary.reviews.length) {
      const revs = input.summary.reviews;
      summaryNow = Array.isArray(revs[0]) ? revs[0][1] : (revs[0].subject_ids ? revs[0].subject_ids.length : 0);
      summary24h = 0;
      for (const b of revs) summary24h += Array.isArray(b) ? b[1] : (b.subject_ids ? b.subject_ids.length : 0);
      const lastIso = Array.isArray(revs[revs.length - 1]) ? revs[revs.length - 1][0] : revs[revs.length - 1].available_at;
      const endSec = toSec(lastIso);
      if (endSec != null) {
        assign24h = 0;
        for (const a of input.assignments) {
          if (a.stage >= 1 && a.stage <= 8 && a.availTs != null && a.availTs <= endSec) assign24h++;
        }
      }
    }

    return {
      todayLocal,
      secPerRevMin: secMin,
      secPerRevMax: secMax,
      secPerRevMean: secMean,
      secPerRevMed: secMed,
      attendance,
      activeDayCount,
      histRevsPerActiveDay,
      totalReviewsAllTime: totalMeaningCorrect,
      mornHour,
      midHour,
      eveHour,
      srsCounts,
      apprentice,
      activeTotal,
      dueNow,
      availableLessons,
      rustyActive,
      recentTouched,
      recentItemPassPct,
      hasBulkBreak: bulkSet.size > 0,
      monthlyPace,
      accByLevel,
      topLeeches: leeches.slice(0, 5),
      rawNext14,
      v4: { summaryNow, summary24h, assignNow: dueNow, assign24h },
    };
  }

  function buildAccuracyModel(input, bulkSet, userLevel) {
    const subjById = Object.create(null);
    for (const s of input.subjects) subjById[s.id] = s;
    const statsById = Object.create(null);
    for (const r of input.rstats) statsById[r.id] = r;

    // Prefer untouched (pre-break) stats when a bulk break exists; otherwise use all rstats
    let useSids = [];
    if (bulkSet.size > 0) {
      for (const a of input.assignments) {
        if (bulkSet.has(a.updatedTs) && statsById[a.id]) useSids.push(a.id);
      }
    }
    if (useSids.length < 30) {
      useSids = input.rstats.map((r) => r.id);
    }

    const aggTL = Object.create(null);
    const aggT = Object.create(null);
    let totMc = 0;
    let totW = 0;

    for (const sid of useSids) {
      const s = subjById[sid];
      const st = statsById[sid];
      if (!s || !st) continue;
      const k = `${s.type}:${s.level}`;
      if (!aggTL[k]) aggTL[k] = [0, 0, 0, 0];
      if (!aggT[s.type]) aggT[s.type] = [0, 0, 0, 0];
      for (const t of [aggTL[k], aggT[s.type]]) {
        t[0] += st.mc;
        t[1] += st.mi;
        t[2] += st.rc;
        t[3] += st.ri;
      }
      totMc += st.mc;
      totW += st.mi + st.ri;
    }

    const ratio = (c, i, def) => (c + i > 0 ? c / (c + i) : def);
    const overallTypeP = {};
    for (const typ of ["radical", "kanji", "vocabulary", "kana_vocabulary"]) {
      const t = aggT[typ] || [0, 0, 0, 0];
      overallTypeP[typ] = [
        ratio(t[0], t[1], 0.93),
        HAS_READING[typ] ? ratio(t[2], t[3], 0.85) : 1.0,
      ];
    }

    const prebreakWprOverall = totMc > 0 ? totW / totMc : 0.19;

    // Pooled last 4 levels (e.g. L6-L9 for L9 user) for future levels to reduce survivorship bias
    const poolStart = Math.max(1, userLevel - 3);
    const accTable = Object.create(null);
    const futureBase = {};
    for (const typ of ["radical", "kanji", "vocabulary", "kana_vocabulary"]) {
      let pmc = 0, pmi = 0, prc = 0, pri = 0;
      for (let lv = 1; lv <= userLevel; lv++) {
        const t = aggTL[`${typ}:${lv}`];
        if (t && t[0] + t[1] >= 5) {
          accTable[`${typ}:${lv}`] = [
            ratio(t[0], t[1], overallTypeP[typ][0]),
            HAS_READING[typ] ? ratio(t[2], t[3], overallTypeP[typ][1]) : 1.0,
          ];
        } else {
          accTable[`${typ}:${lv}`] = overallTypeP[typ];
        }
        if (lv >= poolStart && t) {
          pmc += t[0]; pmi += t[1]; prc += t[2]; pri += t[3];
        }
      }
      const pmHi = pmc + pmi >= 10 ? ratio(pmc, pmi, overallTypeP[typ][0]) : overallTypeP[typ][0];
      const prHi = HAS_READING[typ]
        ? (prc + pri >= 10 ? ratio(prc, pri, overallTypeP[typ][1]) : overallTypeP[typ][1])
        : 1.0;
      futureBase[typ] = [pmHi, prHi];
      for (let lv = userLevel + 1; lv <= 60; lv++) {
        accTable[`${typ}:${lv}`] = [pmHi, prHi];
      }
    }

    // Derive clean-burn targets from mature items (passed >= 185 days before latest event)
    let latestSec = 0;
    for (const a of input.assignments) {
      if (a.passedTs && a.passedTs > latestSec) latestSec = a.passedTs;
      if (a.burnedTs && a.burnedTs > latestSec) latestSec = a.burnedTs;
    }
    const matureCutoff = latestSec - 185 * 86400;
    const burnCounts = { radical: [0, 0], kanji: [0, 0], vocab: [0, 0] };
    for (const a of input.assignments) {
      const s = subjById[a.id];
      if (!s || !a.passedTs || a.passedTs >= matureCutoff) continue;
      const tk = (s.type === "vocabulary" || s.type === "kana_vocabulary") ? "vocab" : s.type;
      burnCounts[tk][1]++;
      if (a.burnedTs && (a.burnedTs - a.passedTs) <= 185 * 86400) burnCounts[tk][0]++;
    }
    const s58Targets = {
      radical: burnCounts.radical[1] >= 20 ? clamp(Math.pow(burnCounts.radical[0] / burnCounts.radical[1], 0.25) * 100, 82, 97) : 91.0,
      kanji: burnCounts.kanji[1] >= 20 ? clamp(Math.pow(burnCounts.kanji[0] / burnCounts.kanji[1], 0.25) * 100, 72, 94) : 83.0,
      vocab: burnCounts.vocab[1] >= 20 ? clamp(Math.pow(burnCounts.vocab[0] / burnCounts.vocab[1], 0.25) * 100, 72, 94) : 80.0,
    };

    return { accTable, futureBase, prebreakWprOverall, s58Targets };
  }

  function compileSimContext(input, accModel, bulkSet) {
    const subjById = Object.create(null);
    const dependents = Object.create(null);
    const kanjiPerLevel = new Array(61).fill(0);

    for (const s of input.subjects) {
      subjById[s.id] = s;
      if (s.type === "kanji") kanjiPerLevel[s.level]++;
      for (const cid of s.comps) {
        if (!dependents[cid]) dependents[cid] = [];
        dependents[cid].push(s.id);
      }
    }
    const levelUpReq = kanjiPerLevel.map((cnt) => (cnt > 0 ? Math.ceil(0.9 * cnt) : 0));

    const epochUtcMs = Math.floor(input.nowMs / 3600000) * 3600000;
    const epochSec = Math.floor(epochUtcMs / 1000);
    const tz = input.tzOffsetMin;

    // Local midnight of today in UTC seconds
    const nowLocalDate = localDayKey(Math.floor(input.nowMs / 1000), tz);
    const [y, m, d] = nowLocalDate.split("-").map(Number);
    const localMidnightUtcSec = Math.floor(Date.UTC(y, m - 1, d, 0, 0, 0) / 1000) + tz * 60;
    const day0HourBase = Math.round((localMidnightUtcSec - epochSec) / 3600);
    const currentLocalHour = localHour(Math.floor(input.nowMs / 1000), tz);

    const asgById = Object.create(null);
    for (const a of input.assignments) asgById[a.id] = a;

    const initialActive = [];
    const initialPassed = [];
    const initialStarted = [];

    for (const s of input.subjects) {
      const a = asgById[s.id];
      if (!a) continue;
      if (a.passedTs != null || a.stage >= 5) initialPassed.push(s.id);
      if (a.stage >= 1) initialStarted.push(s.id);
      if (a.stage >= 1 && a.stage <= 8) {
        const availH = a.availTs != null ? Math.floor((a.availTs - epochSec) / 3600) : 0;
        const rusty = bulkSet.has(a.updatedTs);
        initialActive.push([s.id, a.stage, availH, rusty]);
      }
    }

    return {
      userLevel: input.user.level,
      subjects: input.subjects,
      subjById,
      dependents,
      levelUpReq,
      srsIntervals: input.srsIntervals,
      accTable: accModel.accTable,
      initialActive,
      initialPassed,
      initialStarted,
      nowLocalDate,
      day0HourBase,
      currentLocalHour,
    };
  }

  function simulateRun(compiled, opts, seed) {
    const rng = mulberry32(seed);
    const {
      userLevel: startLevel,
      subjects,
      subjById,
      dependents,
      levelUpReq,
      srsIntervals,
      accTable,
      initialActive,
      initialPassed,
      initialStarted,
      day0HourBase,
      currentLocalHour,
    } = compiled;

    const N = opts.N;
    const targetLevel = Math.min(60, Math.max(startLevel + 1, opts.targetLevel || 20));
    const pShift = (opts.pShift || 0) + (opts.accuracyDelta || 0);
    const qRetry = opts.qRetry != null ? opts.qRetry : 0.15;
    const rustyProb = opts.rustyProb != null ? opts.rustyProb : 0.19;
    const attendance = clamp((opts.attendance != null ? opts.attendance : 0.95) + (opts.attendanceDelta || 0), 0.5, 1.0);
    const extraBreakDays = opts.extraBreakDays || 0;
    const singleSweep = opts.mode === "single";
    const respectBudget = opts.respectBudget !== false;
    const radBurst = !!opts.radBurstOnLevelUp;
    const secMin = opts.secPerRevMin || 11;
    const secMax = opts.secPerRevMax || 16;
    const mornH = opts.mornHour != null ? opts.mornHour : 7;
    const midH = opts.midHour != null ? opts.midHour : 13;
    const eveH = opts.eveHour != null ? opts.eveHour : 20;
    const mornBudgetMin = opts.mornMaxMin || 15;
    const midBudgetMin = opts.midMaxMin || 7;
    const eveBudgetMin = opts.eveMaxMin || 7;
    const maxDays = opts.maxDays || (targetLevel - startLevel > 25 ? 1800 : 1000);
    const collectDailyDays = opts.collectDailyDays || 0;
    const collectVal = !!opts.collectValidation;

    // Effective per-(type,level) accuracy
    const effAcc = Object.create(null);
    for (const k of Object.keys(accTable)) {
      const typ = k.split(":")[0];
      const [pm, pr] = accTable[k];
      effAcc[k] = [
        clamp(pm + pShift, 0.05, 0.995),
        HAS_READING[typ] ? clamp(pr + pShift, 0.05, 0.995) : 1.0,
      ];
    }

    const passed = new Set(initialPassed);
    const started = new Set(initialStarted);
    let curLevel = startLevel;

    const active = Object.create(null); // sid -> [stage, rusty, startedHour]
    const buckets = new Map();
    const duePool = [];

    for (const [sid, st, ah, rusty] of initialActive) {
      active[sid] = [st, rusty, null];
      if (ah <= 0) duePool.push(sid);
      else {
        let arr = buckets.get(ah);
        if (!arr) { arr = []; buckets.set(ah, arr); }
        arr.push(sid);
      }
    }

    const unlockedSet = new Set();
    const lessonQueue = [];
    let lqDirty = true;

    function tryUnlock(sid) {
      if (started.has(sid) || unlockedSet.has(sid)) return;
      const s = subjById[sid];
      if (!s || s.level > curLevel) return;
      for (const cid of s.comps) {
        if (!passed.has(cid)) return;
      }
      unlockedSet.add(sid);
      lessonQueue.push(sid);
      lqDirty = true;
    }

    for (const s of subjects) tryUnlock(s.id);

    const passedKanjiByLvl = new Array(61).fill(0);
    for (const sid of passed) {
      const s = subjById[sid];
      if (s && s.type === "kanji" && s.level >= startLevel) passedKanjiByLvl[s.level]++;
    }

    let unstartedLE_Tm2 = 0;
    let unstartedLE_Tm1 = 0;
    for (const s of subjects) {
      if (s.level <= targetLevel - 2 && !started.has(s.id)) unstartedLE_Tm2++;
      if (s.level <= targetLevel - 1 && !started.has(s.id)) unstartedLE_Tm1++;
    }

    const pendingRadLevels = new Set(radBurst ? [startLevel] : []);

    // Cleanup days needed before restarting lessons (0 if queue already empty & apprentice calm, 1 if due==0 today, 2 if backlog)
    const cleanupReq = opts.cleanupDays != null ? opts.cleanupDays : (duePool.length === 0 ? 1 : 2);
    let consecClear = 0;
    let cleanupDone = cleanupReq === 0;
    let startOfLessonsDay = null;

    const breakStart = extraBreakDays > 0 ? Math.floor(30 + rng() * 120) : -999;

    const milestones = {};
    let targetDay = null;
    let cleanTargetDay = null;
    let unstartedTm1AtTarget = 0;
    let unstartedTm2AtTarget = 0;
    let lessonsDoneTotal = 0;
    let lessonsDoneAtTarget = 0;

    const mornLoads = [];
    const mornRevMins = [];
    const dailyMins = [];
    const eodBacklogs = [];
    let activeDaysCount = 0;
    let leftoverActiveDays = 0;
    let totalRevs = 0;
    let currentDay = 0;

    // Daily trace (for 14-day honest morning forecast)
    const dailyTrace = collectDailyDays > 0 ? [] : null;

    // Validation accumulators
    const valGuruHours = collectVal ? [] : null;
    const valS58Pass = { radical: 0, kanji: 0, vocab: 0 };
    const valS58Tot = { radical: 0, kanji: 0, vocab: 0 };
    let valNrW = 0;
    let valNrRev = 0;
    let valRustyPass = 0;
    let valRustyTot = 0;

    function pullDue(upToH) {
      if (!buckets.size) return;
      for (const [k, arr] of buckets.entries()) {
        if (k <= upToH) {
          for (let i = 0; i < arr.length; i++) duePool.push(arr[i]);
          buckets.delete(k);
        }
      }
    }

    function reviewItem(sid, curH) {
      const item = active[sid];
      const st = item[0];
      let rusty = item[1];
      const stH = item[2];
      const s = subjById[sid];
      const typ = s.type;
      const [epm, epr] = effAcc[`${typ}:${s.level}`];

      let W = 0;
      if (rng() >= epm) {
        W++;
        while (rng() < qRetry) W++;
      }
      if (HAS_READING[typ] && rng() >= epr) {
        W++;
        while (rng() < qRetry) W++;
      }

      const wasRusty = rusty;
      if (rusty) {
        if (rng() < rustyProb) W++;
        rusty = false;
      }

      if (collectVal) {
        if (wasRusty) {
          valRustyTot++;
          if (W === 0) valRustyPass++;
        } else {
          valNrRev++;
          valNrW += W;
          if (st >= 5) {
            const tk = (typ === "vocabulary" || typ === "kana_vocabulary") ? "vocab" : typ;
            valS58Tot[tk]++;
            if (W === 0) valS58Pass[tk]++;
          }
        }
      }

      let newSt;
      if (W === 0) {
        newSt = st + 1;
      } else {
        const penalty = st < 5 ? 1 : 2;
        newSt = Math.max(1, st - Math.ceil(W / 2) * penalty);
      }

      if (newSt >= 5 && !passed.has(sid)) {
        passed.add(sid);
        if (collectVal && s.level >= startLevel && stH != null) {
          valGuruHours.push(curH - stH);
        }
        const deps = dependents[sid];
        if (deps) {
          for (let i = 0; i < deps.length; i++) tryUnlock(deps[i]);
        }
        if (typ === "kanji" && s.level >= startLevel) {
          passedKanjiByLvl[s.level]++;
          while (curLevel < 60 && passedKanjiByLvl[curLevel] >= levelUpReq[curLevel]) {
            curLevel++;
            if (radBurst && curLevel < targetLevel) pendingRadLevels.add(curLevel);
            if (!milestones[curLevel]) milestones[curLevel] = currentDay;
            for (const xs of subjects) {
              if (xs.level === curLevel) tryUnlock(xs.id);
            }
          }
        }
      }

      if (newSt >= 9) {
        delete active[sid];
      } else {
        active[sid] = [newSt, rusty, stH];
        const nextH = curH + srsIntervals[s.srsId][newSt];
        let arr = buckets.get(nextH);
        if (!arr) { arr = []; buckets.set(nextH, arr); }
        arr.push(sid);
      }
      return W;
    }

    function runSession(curH, budgetSec, allowLessons) {
      pullDue(curH);
      const qBefore = duePool.length;
      // Fisher-Yates shuffle
      for (let i = duePool.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = duePool[i]; duePool[i] = duePool[j]; duePool[j] = tmp;
      }
      const spr = secMin + rng() * (secMax - secMin);
      let revElapsed = 0;
      let revsDone = 0;
      while (duePool.length && (!respectBudget || revElapsed < budgetSec)) {
        const sid = duePool.pop();
        const W = reviewItem(sid, curH);
        revElapsed += spr + 8.0 * W;
        revsDone++;
      }

      let lessonElapsed = 0;
      let lessonsCount = 0;
      if (allowLessons && duePool.length === 0 && lessonQueue.length > 0) {
        let chosen = [];
        if (radBurst && pendingRadLevels.size > 0) {
          const rads = lessonQueue.filter((id) => subjById[id].type === "radical" && pendingRadLevels.has(subjById[id].level));
          if (rads.length) {
            rads.sort((a, b) => subjById[a].level - subjById[b].level || subjById[a].pos - subjById[b].pos);
            chosen = rads;
            const cset = new Set(chosen);
            let w = 0;
            for (let i = 0; i < lessonQueue.length; i++) {
              if (!cset.has(lessonQueue[i])) lessonQueue[w++] = lessonQueue[i];
            }
            lessonQueue.length = w;
            for (const id of chosen) pendingRadLevels.delete(subjById[id].level);
          }
        }
        if (!chosen.length) {
          if (lqDirty) {
            lessonQueue.sort((a, b) => {
              const sa = subjById[a], sb = subjById[b];
              return sa.level - sb.level || TYPE_ORDER[sa.type] - TYPE_ORDER[sb.type] || sa.pos - sb.pos;
            });
            lqDirty = false;
          }
          const take = Math.min(N, lessonQueue.length);
          chosen = lessonQueue.splice(0, take);
        }
        lessonsCount = chosen.length;
        lessonsDoneTotal += lessonsCount;
        if (lessonsCount > 0 && startOfLessonsDay == null) startOfLessonsDay = currentDay;
        for (const sid of chosen) {
          unlockedSet.delete(sid);
          started.add(sid);
          const s = subjById[sid];
          if (s.level <= targetLevel - 2) unstartedLE_Tm2--;
          if (s.level <= targetLevel - 1) unstartedLE_Tm1--;
          lessonElapsed += LESSON_SEC[s.type] || 45;
          active[sid] = [1, false, curH];
          const nh = curH + srsIntervals[s.srsId][1];
          let arr = buckets.get(nh);
          if (!arr) { arr = []; buckets.set(nh, arr); }
          arr.push(sid);
        }
      }

      return {
        qBefore,
        revsDone,
        revMin: revElapsed / 60,
        totMin: (revElapsed + lessonElapsed) / 60,
        lessonsCount,
      };
    }

    // Build session list for day 0 (remaining sessions today)
    const day0Sessions = [];
    if (!singleSweep) {
      if (currentLocalHour < mornH) day0Sessions.push(["morn", day0HourBase + mornH, [mornBudgetMin * 0.8, mornBudgetMin * 1.2]]);
      if (currentLocalHour < midH) day0Sessions.push(["mid", day0HourBase + midH, [midBudgetMin * 0.7, midBudgetMin * 1.3]]);
      if (currentLocalHour < eveH + 2) day0Sessions.push(["eve", day0HourBase + Math.max(eveH, currentLocalHour), [eveBudgetMin * 0.7, eveBudgetMin * 1.3]]);
    } else if (currentLocalHour < eveH + 2) {
      day0Sessions.push(["eve", day0HourBase + Math.max(eveH, currentLocalHour), [eveBudgetMin * 0.7, eveBudgetMin * 1.3]]);
    }

    // Day 0
    currentDay = 0;
    let d0Morn = 0, d0Mid = 0, d0Eve = 0, d0Tot = 0, d0Min = 0, d0Less = 0;
    let d0LessonDone = false;
    for (const [tag, sh, br] of day0Sessions) {
      const bsec = (br[0] + rng() * (br[1] - br[0])) * 60;
      const res = runSession(sh, bsec, cleanupDone && !d0LessonDone);
      if (tag === "morn") d0Morn = res.qBefore;
      else if (tag === "mid") d0Mid = res.qBefore;
      else d0Eve = res.qBefore;
      d0Tot += res.revsDone;
      d0Min += res.totMin;
      d0Less += res.lessonsCount;
      if (res.lessonsCount > 0) d0LessonDone = true;
    }
    if (day0Sessions.length) {
      activeDaysCount++;
      totalRevs += d0Tot;
      const lastH = day0Sessions[day0Sessions.length - 1][1];
      pullDue(lastH);
      const b0 = duePool.length;
      eodBacklogs.push(b0);
      if (b0 > 0) leftoverActiveDays++;
      if (b0 === 0) {
        consecClear++;
        if (consecClear >= cleanupReq) cleanupDone = true;
      } else {
        consecClear = 0;
      }
      if (dailyTrace && collectDailyDays > 0) {
        dailyTrace.push({
          day: 0,
          mornOpen: d0Morn || d0Eve,
          midOpen: d0Mid,
          eveOpen: d0Eve,
          totalRevs: d0Tot,
          totalMin: d0Min,
          lessons: d0Less,
          eodLeft: b0,
        });
      }
    }

    let stalled = false;
    let daysRun = 0;
    for (let day = 1; day <= maxDays; day++) {
      currentDay = day;
      daysRun = day;
      const inBreak = extraBreakDays > 0 && day >= breakStart && day < breakStart + extraBreakDays;
      const isActive = !inBreak && rng() < attendance;

      let mOpen = 0, mdOpen = 0, evOpen = 0, dayTot = 0, dayMin = 0, dayLess = 0, bEod = 0;

      if (isActive) {
        activeDaysCount++;
        let didLessonToday = false;
        const hM = day0HourBase + day * 24 + mornH;
        const hD = day0HourBase + day * 24 + midH;
        const hE = day0HourBase + day * 24 + eveH;

        const rM = runSession(hM, (mornBudgetMin * (0.8 + rng() * 0.4)) * 60, cleanupDone);
        mOpen = rM.qBefore;
        mornLoads.push(rM.qBefore);
        mornRevMins.push(rM.revMin);
        dayTot += rM.revsDone;
        dayMin += rM.totMin;
        dayLess += rM.lessonsCount;
        if (rM.lessonsCount > 0) didLessonToday = true;

        let lastH = hM;
        if (!singleSweep) {
          if (!respectBudget || rng() >= 0.10) {
            const rD = runSession(hD, (midBudgetMin * (0.7 + rng() * 0.6)) * 60, cleanupDone && !didLessonToday);
            mdOpen = rD.qBefore;
            dayTot += rD.revsDone;
            dayMin += rD.totMin;
            dayLess += rD.lessonsCount;
            if (rD.lessonsCount > 0) didLessonToday = true;
            lastH = hD;
          }
          if (!respectBudget || rng() >= 0.10) {
            const rE = runSession(hE, (eveBudgetMin * (0.7 + rng() * 0.6)) * 60, cleanupDone && !didLessonToday);
            evOpen = rE.qBefore;
            dayTot += rE.revsDone;
            dayMin += rE.totMin;
            dayLess += rE.lessonsCount;
            if (rE.lessonsCount > 0) didLessonToday = true;
            lastH = hE;
          }
        }

        dailyMins.push(dayMin);
        totalRevs += dayTot;
        pullDue(singleSweep ? hM : hE);
        bEod = duePool.length;
        eodBacklogs.push(bEod);
        if (bEod > 0) leftoverActiveDays++;
        if (bEod === 0) {
          consecClear++;
          if (consecClear >= cleanupReq) cleanupDone = true;
        } else {
          consecClear = 0;
        }
      } else {
        consecClear = 0;
      }

      if (dailyTrace && day < collectDailyDays) {
        dailyTrace.push({
          day,
          mornOpen: mOpen,
          midOpen: mdOpen,
          eveOpen: evOpen,
          totalRevs: dayTot,
          totalMin: dayMin,
          lessons: dayLess,
          eodLeft: bEod,
        });
      }

      if (targetDay == null && curLevel >= targetLevel) {
        targetDay = day;
        unstartedTm1AtTarget = unstartedLE_Tm1;
        unstartedTm2AtTarget = unstartedLE_Tm2;
        lessonsDoneAtTarget = lessonsDoneTotal;
      }

      if (targetDay != null && cleanTargetDay == null) {
        const checkH = singleSweep ? (day0HourBase + day * 24 + mornH) : (day0HourBase + day * 24 + eveH);
        pullDue(checkH);
        if (unstartedLE_Tm2 === 0 && duePool.length === 0) {
          cleanTargetDay = day;
          if (!dailyTrace || day >= collectDailyDays - 1) break;
        }
      }
    }

    if (targetDay == null) stalled = true;

    return {
      stalled,
      startOfLessonsDay,
      milestones,
      targetDay,
      cleanTargetDay,
      unstartedTm1AtTarget,
      unstartedTm2AtTarget,
      effLpd: targetDay ? lessonsDoneAtTarget / targetDay : lessonsDoneTotal / Math.max(1, daysRun),
      mornLoads,
      mornRevMins,
      dailyMins,
      eodBacklogs,
      leftoverRate: leftoverActiveDays / Math.max(1, activeDaysCount),
      avgRevsPerDay: totalRevs / Math.max(1, daysRun),
      dailyTrace,
      valGuruHours,
      valS58Pass,
      valS58Tot,
      valNrW,
      valNrRev,
      valRustyPass,
      valRustyTot,
    };
  }

  function summarizeBatch(outs, baseIso, targetLevel, startLevel) {
    const n = outs.length;
    const stalls = outs.filter((o) => o.stalled).length;
    const stallPct = (stalls / n) * 100;

    const p10_50_90 = (arr) => {
      const vals = arr.filter((x) => x != null).sort((a, b) => a - b);
      if (!vals.length) return [null, null, null];
      return [percentile(vals, 0.1), percentile(vals, 0.5), percentile(vals, 0.9)];
    };

    const allML = [], allMRM = [], allDM = [], allB = [];
    let leftSum = 0, revSum = 0, lpdSum = 0;
    for (const o of outs) {
      for (const x of o.mornLoads) allML.push(x);
      for (const x of o.mornRevMins) allMRM.push(x);
      for (const x of o.dailyMins) allDM.push(x);
      for (const x of o.eodBacklogs) allB.push(x);
      leftSum += o.leftoverRate;
      revSum += o.avgRevsPerDay;
      lpdSum += o.effLpd;
    }
    allML.sort((a, b) => a - b);
    allMRM.sort((a, b) => a - b);
    allDM.sort((a, b) => a - b);
    allB.sort((a, b) => a - b);

    const bTotal = Math.max(1, allB.length);
    const pileup20Pct = (allB.filter((x) => x > 20).length / bTotal) * 100;
    const pileup40Pct = (allB.filter((x) => x > 40).length / bTotal) * 100;

    // Pick standard milestone checkpoints between startLevel and targetLevel
    const mLevels = [];
    for (const lv of [10, 12, 15, 18, 20, 25, 30, 40, 50, 60]) {
      if (lv > startLevel && lv < targetLevel) mLevels.push(lv);
    }
    const milestoneDates = {};
    for (const lv of mLevels) {
      const ds = p10_50_90(outs.map((o) => o.milestones[lv]));
      milestoneDates[lv] = ds.map((d) => (d != null ? addDaysToIsoDate(baseIso, d) : null));
    }

    const tDays = p10_50_90(outs.map((o) => o.targetDay));
    const cDays = p10_50_90(outs.map((o) => o.cleanTargetDay));
    const sDays = p10_50_90(outs.map((o) => o.startOfLessonsDay));

    return {
      runs: n,
      stalls,
      stallPct,
      startOfLessonsDays: sDays,
      startOfLessonsDates: sDays.map((d) => (d != null ? addDaysToIsoDate(baseIso, d) : null)),
      targetDays: tDays,
      targetDates: tDays.map((d) => (d != null ? addDaysToIsoDate(baseIso, d) : null)),
      cleanDays: cDays,
      cleanDates: cDays.map((d) => (d != null ? addDaysToIsoDate(baseIso, d) : null)),
      milestoneDates,
      unstartedTm1AtTarget: p10_50_90(outs.map((o) => o.unstartedTm1AtTarget)),
      unstartedTm2AtTarget: p10_50_90(outs.map((o) => o.unstartedTm2AtTarget)),
      effLpd: lpdSum / n,
      mornLoadP50: percentile(allML, 0.5) || 0,
      mornLoadP90: percentile(allML, 0.9) || 0,
      mornRevMinP50: percentile(allMRM, 0.5) || 0,
      mornRevMinP90: percentile(allMRM, 0.9) || 0,
      dailyMinP50: percentile(allDM, 0.5) || 0,
      dailyMinP90: percentile(allDM, 0.9) || 0,
      eodBP50: percentile(allB, 0.5) || 0,
      eodBP90: percentile(allB, 0.9) || 0,
      pileup20Pct,
      pileup40Pct,
      leftoverPct: (leftSum / n) * 100,
      avgRevsPerDay: revSum / n,
    };
  }

  function evaluateValidation(outs, accModel, profile) {
    const guruHs = [];
    const s58P = { radical: 0, kanji: 0, vocab: 0 };
    const s58T = { radical: 0, kanji: 0, vocab: 0 };
    let nrW = 0, nrR = 0, rp = 0, rt = 0;

    for (const o of outs) {
      if (o.valGuruHours) for (const h of o.valGuruHours) guruHs.push(h);
      for (const k of ["radical", "kanji", "vocab"]) {
        s58P[k] += o.valS58Pass[k] || 0;
        s58T[k] += o.valS58Tot[k] || 0;
      }
      nrW += o.valNrW;
      nrR += o.valNrRev;
      rp += o.valRustyPass;
      rt += o.valRustyTot;
    }

    const medGuruDays = guruHs.length ? median(guruHs) / 24 : 4.5;
    const s58Rates = {
      radical: s58T.radical ? (s58P.radical / s58T.radical) * 100 : accModel.s58Targets.radical,
      kanji: s58T.kanji ? (s58P.kanji / s58T.kanji) * 100 : accModel.s58Targets.kanji,
      vocab: s58T.vocab ? (s58P.vocab / s58T.vocab) * 100 : accModel.s58Targets.vocab,
    };
    const wpr = nrR ? nrW / nrR : accModel.prebreakWprOverall;
    const targetWpr = accModel.prebreakWprOverall;
    const rustyPassPct = rt ? (rp / rt) * 100 : null;

    const v1Ok = medGuruDays >= 3.4 && medGuruDays <= 5.3;
    const t = accModel.s58Targets;
    const v2Ok =
      Math.abs(s58Rates.radical - t.radical) <= 5.0 &&
      Math.abs(s58Rates.kanji - t.kanji) <= 5.0 &&
      Math.abs(s58Rates.vocab - t.vocab) <= 5.0;
    const v3Ok = targetWpr > 0 ? Math.abs(wpr - targetWpr) / targetWpr <= 0.10 : true;
    const v4Ok =
      profile.v4.summary24h == null ||
      profile.v4.assign24h == null ||
      Math.abs(profile.v4.summary24h - profile.v4.assign24h) <= 5;

    const score =
      Math.max(0, 3.4 - medGuruDays, medGuruDays - 5.3) * 10 +
      Math.max(0, Math.abs(s58Rates.radical - t.radical) - 5) +
      Math.max(0, Math.abs(s58Rates.kanji - t.kanji) - 5) +
      Math.max(0, Math.abs(s58Rates.vocab - t.vocab) - 5) +
      (targetWpr > 0 ? Math.max(0, Math.abs(wpr - targetWpr) / targetWpr - 0.10) * 50 : 0) +
      (Math.abs(s58Rates.radical - t.radical) + Math.abs(s58Rates.kanji - t.kanji) + Math.abs(s58Rates.vocab - t.vocab)) * 0.01 +
      (targetWpr > 0 ? Math.abs(wpr - targetWpr) / targetWpr : 0);

    return {
      medGuruDays,
      s58Rates,
      s58Targets: t,
      wpr,
      targetWpr,
      rustyPassPct,
      v1Ok,
      v2Ok,
      v3Ok,
      v4Ok,
      score,
    };
  }

  function calibrateModel(compiled, accModel, profile, baseOpts) {
    let pShift = 0.0;
    let qRetry = 0.25;
    let rustyProb = profile.rustyActive > 0 ? 0.15 : 0.0;
    const calTargetLevel = Math.min(60, compiled.userLevel + Math.min(6, Math.max(2, (baseOpts.targetLevel || 20) - compiled.userLevel)));
    let best = null;

    for (let it = 0; it < 4; it++) {
      const outs = [];
      for (let r = 0; r < 40; r++) {
        outs.push(
          simulateRun(
            compiled,
            {
              ...baseOpts,
              N: 7,
              targetLevel: calTargetLevel,
              pShift,
              qRetry,
              rustyProb,
              collectValidation: true,
            },
            10000 + it * 1000 + r
          )
        );
      }
      const vr = evaluateValidation(outs, accModel, profile);
      if (!best || vr.score < best.vr.score) {
        best = { pShift, qRetry, rustyProb, vr };
      }
      if (vr.v1Ok && vr.v2Ok && vr.v3Ok) break;
      if (it === 3) break;

      if (vr.wpr > vr.targetWpr * 1.05) qRetry = Math.max(0.15, Math.round((qRetry - 0.05) * 100) / 100);
      else if (vr.wpr < vr.targetWpr * 0.95) qRetry = Math.min(0.40, Math.round((qRetry + 0.05) * 100) / 100);

      const kanErr = vr.s58Rates.kanji - vr.s58Targets.kanji;
      const vocErr = vr.s58Rates.vocab - vr.s58Targets.vocab;
      const midErr = 0.5 * (kanErr + vocErr);
      if (!vr.v2Ok || !vr.v3Ok) {
        let step = -midErr / 220;
        if (vr.wpr > vr.targetWpr * 1.08) step = Math.max(step, 0.006);
        else if (vr.wpr < vr.targetWpr * 0.92) step = Math.min(step, -0.006);
        pShift = Math.round(clamp(pShift + step, -0.03, 0.03) * 1000) / 1000;
      }
      if (vr.rustyPassPct != null) {
        if (vr.rustyPassPct > 71) rustyProb = Math.round(clamp(rustyProb + 0.04, 0.0, 0.30) * 100) / 100;
        else if (vr.rustyPassPct < 65) rustyProb = Math.round(clamp(rustyProb - 0.04, 0.0, 0.30) * 100) / 100;
      }
    }
    return best;
  }

  function build14DayForecast(compiled, opts, profile) {
    const runs = 150;
    const daysCount = 14;
    const outs = [];
    for (let r = 0; r < runs; r++) {
      outs.push(
        simulateRun(
          compiled,
          {
            ...opts,
            attendance: 1.0, // forecast assumes you show up on days you look at the table
            extraBreakDays: 0,
            collectDailyDays: daysCount,
            maxDays: daysCount + 1,
          },
          40000 + r
        )
      );
    }

    const baseIso = compiled.nowLocalDate;
    const rows = [];
    const weekdayFmt = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

    // Raw scheduled counts by day for bump detection
    const rawCounts = [];
    for (let d = 0; d < daysCount; d++) {
      const iso = addDaysToIsoDate(baseIso, d);
      rawCounts.push(profile.rawNext14[iso] || 0);
    }
    const laterRaw = rawCounts.slice(3).sort((a, b) => a - b);
    const medRaw = laterRaw.length ? laterRaw[Math.floor(laterRaw.length / 2)] : 20;

    for (let d = 0; d < daysCount; d++) {
      let mSum = 0, mdSum = 0, eSum = 0, tSum = 0, minSum = 0, lSum = 0, bSum = 0, cnt = 0;
      for (const o of outs) {
        const tr = o.dailyTrace && o.dailyTrace[d];
        if (!tr) continue;
        cnt++;
        mSum += tr.mornOpen;
        mdSum += tr.midOpen;
        eSum += tr.eveOpen;
        tSum += tr.totalRevs;
        minSum += tr.totalMin;
        lSum += tr.lessons;
        bSum += tr.eodLeft;
      }
      if (!cnt) continue;
      const iso = addDaysToIsoDate(baseIso, d);
      const [y, m, dd] = iso.split("-").map(Number);
      const wk = weekdayFmt[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()];
      const lessons = Math.round((lSum / cnt) * 10) / 10;

      let note = "";
      if (rawCounts[d] >= Math.max(25, medRaw * 1.5) && d >= 3) note = "Guru/Master bump";
      else if (d >= 1 && lessons >= (opts.N || 6) + 2 && opts.radBurstOnLevelUp) note = "Radical burst";
      else if (d >= 1 && lessons === 0 && (tSum / cnt) > 10) note = "Cleanup hold";

      rows.push({
        dayOffset: d,
        dateIso: iso,
        label: `${wk} ${iso.slice(5)}`,
        mornOpen: Math.round(mSum / cnt),
        midOpen: Math.round(mdSum / cnt),
        eveOpen: Math.round(eSum / cnt),
        totalDay: Math.round(tSum / cnt),
        totalMin: Math.round(minSum / cnt),
        lessons,
        eodLeft: Math.round(bSum / cnt),
        note,
      });
    }
    return rows;
  }

  function computeGreenLight(profile, magicN, selectedN, forecast14, input) {
    if (input.user.onVacation) {
      return {
        status: "vacation",
        headline: "Vacation mode is active on WaniKani",
        subline: "Disable vacation mode when ready to resume your schedule.",
        dueNow: profile.dueNow,
        estMinNow: 0,
        recommendedLessonsToday: 0,
      };
    }
    const estMin = Math.max(1, Math.round((profile.dueNow * profile.secPerRevMean) / 60));
    if (profile.dueNow > 0) {
      return {
        status: "reviews_due",
        headline: `${profile.dueNow} due now (~${estMin} min) — reviews first`,
        subline: `Finish due reviews before starting new lessons. Apprentice: ${profile.apprentice} · Hist. avg: ${profile.histRevsPerActiveDay}/active day`,
        dueNow: profile.dueNow,
        estMinNow: estMin,
        recommendedLessonsToday: 0,
      };
    }
    // Queue is 0! Check if in post-break cleanup hold
    const d1 = forecast14[1] || forecast14[0];
    const cleanupHold =
      (profile.hasBulkBreak && profile.rustyActive > 150 && profile.apprentice > 65) ||
      (d1 && d1.lessons === 0 && d1.dayOffset === 1 && profile.apprentice > 70);
    if (cleanupHold) {
      return {
        status: "cleanup_hold",
        headline: "Reviews clear — hold new lessons today (cleanup wave)",
        subline: `Apprentice is ${profile.apprentice} with ${profile.rustyActive} rusty items still waking up. Clear the next day or two before resuming ${selectedN}/day.`,
        dueNow: 0,
        estMinNow: 0,
        recommendedLessonsToday: 0,
      };
    }
    const availRad = input.subjects.filter((s) => {
      if (s.level !== input.user.level || s.type !== "radical") return false;
      const a = input.assignments.find((x) => x.id === s.id);
      return a && a.stage === 0 && a.unlockedTs != null && a.startedTs == null;
    }).length;

    if (availRad > 0 && profile.availableLessons >= availRad && availRad > selectedN) {
      return {
        status: "ready_radicals",
        headline: `All clear — ${availRad} Level ${input.user.level} radicals ready (or ${selectedN} regular)`,
        subline: `0 due now · Apprentice ${profile.apprentice} · Doing all radicals on level-up saves ~2 weeks to Level 20.`,
        dueNow: 0,
        estMinNow: 0,
        recommendedLessonsToday: selectedN,
      };
    }
    const nToday = Math.min(selectedN, profile.availableLessons);
    if (profile.availableLessons === 0) {
      return {
        status: "ready_lessons",
        headline: "All clear — 0 reviews and 0 lessons queued",
        subline: `Apprentice ${profile.apprentice} · Next items unlock automatically as kanji reach Guru.`,
        dueNow: 0,
        estMinNow: 0,
        recommendedLessonsToday: 0,
      };
    }
    return {
      status: "ready_lessons",
      headline: `All clear — do ${nToday} lesson${nToday === 1 ? "" : "s"} today`,
      subline: `0 due now · ${profile.availableLessons} lessons unlocked · Apprentice ${profile.apprentice} · Magic pace: ${magicN}/day`,
      dueNow: 0,
      estMinNow: 0,
      recommendedLessonsToday: nToday,
    };
  }

  function runSingleN(input, settings, aiAdjustments, N) {
    const bulkInfo = detectBulkTimestamps(input.assignments);
    const profile = inferUserProfile(input, bulkInfo, input.nowMs);
    const accModel = buildAccuracyModel(input, bulkInfo.bulkSet, input.user.level);
    const compiled = compileSimContext(input, accModel, bulkInfo.bulkSet);

    const targetLevel = Math.min(60, Math.max(input.user.level + 1, settings.targetLevel || 20));
    const baseOpts = {
      targetLevel,
      mode: settings.mode || "multi",
      respectBudget: settings.respectBudget !== false,
      radBurstOnLevelUp: !!settings.radBurstOnLevelUp,
      attendance: profile.attendance,
      secPerRevMin: profile.secPerRevMin,
      secPerRevMax: profile.secPerRevMax,
      mornHour: settings.mornHour != null ? settings.mornHour : profile.mornHour,
      midHour: profile.midHour,
      eveHour: profile.eveHour,
      mornMaxMin: settings.mornMaxMin || 15,
      midMaxMin: settings.midMaxMin || 7,
      eveMaxMin: settings.eveMaxMin || 7,
    };
    const cal = calibrateModel(compiled, accModel, profile, baseOpts);
    const runs = targetLevel - input.user.level > 20 ? 80 : 140;

    const runN = (adj) => {
      const outs = [];
      for (let r = 0; r < runs; r++) {
        outs.push(
          simulateRun(
            compiled,
            {
              ...baseOpts,
              N,
              pShift: cal.pShift,
              qRetry: cal.qRetry,
              rustyProb: cal.rustyProb,
              attendanceDelta: adj ? adj.attendance_delta : 0,
              accuracyDelta: adj ? adj.accuracy_delta : 0,
              extraBreakDays: adj ? adj.extra_break_days : 0,
            },
            70000 + N * 1000 + r
          )
        );
      }
      return summarizeBatch(outs, compiled.nowLocalDate, targetLevel, input.user.level);
    };

    return {
      N,
      pure: runN(null),
      aiAdjusted: aiAdjustments ? runN(aiAdjustments) : null,
    };
  }

  function runFullAnalysis(input, settings, aiAdjustments, onProgress) {
    const report = (pct, label) => {
      if (typeof onProgress === "function") onProgress(pct, label);
    };

    report(8, "Analyzing history & speed…");
    const bulkInfo = detectBulkTimestamps(input.assignments);
    const profile = inferUserProfile(input, bulkInfo, input.nowMs);
    const accModel = buildAccuracyModel(input, bulkInfo.bulkSet, input.user.level);
    const compiled = compileSimContext(input, accModel, bulkInfo.bulkSet);

    if (input.user.level >= 60) {
      return {
        already60: true,
        profile,
        greenLight: {
          status: profile.dueNow > 0 ? "reviews_due" : "ready_lessons",
          headline: profile.dueNow > 0 ? `${profile.dueNow} due now — Level 60!` : "All clear — Level 60 reached!",
          subline: `Apprentice ${profile.apprentice} · ${profile.srsCounts[9]} burned items.`,
          dueNow: profile.dueNow,
        },
      };
    }

    const targetLevel = Math.min(60, Math.max(input.user.level + 1, settings.targetLevel || 20));
    const selectedN = clamp(Math.round(settings.selectedN || 6), 1, 25);

    const baseOpts = {
      targetLevel,
      mode: settings.mode || "multi",
      respectBudget: settings.respectBudget !== false,
      radBurstOnLevelUp: !!settings.radBurstOnLevelUp,
      attendance: profile.attendance,
      secPerRevMin: profile.secPerRevMin,
      secPerRevMax: profile.secPerRevMax,
      mornHour: settings.mornHour != null ? settings.mornHour : profile.mornHour,
      midHour: profile.midHour,
      eveHour: profile.eveHour,
      mornMaxMin: settings.mornMaxMin || 15,
      midMaxMin: settings.midMaxMin || 7,
      eveMaxMin: settings.eveMaxMin || 7,
    };

    report(22, "Calibrating SRS accuracy model…");
    const cal = calibrateModel(compiled, accModel, profile, baseOpts);

    const simOpts = {
      ...baseOpts,
      pShift: cal.pShift,
      qRetry: cal.qRetry,
      rustyProb: cal.rustyProb,
    };

    report(42, "Simulating 14-day morning queue…");
    const forecast14 = build14DayForecast(compiled, { ...simOpts, N: selectedN }, profile);

    const sweepRuns = targetLevel - input.user.level > 20 ? 80 : 140;
    const sweep = {};
    for (let N = 3; N <= 10; N++) {
      report(45 + (N - 3) * 6, `Simulating ${N} lessons/day…`);
      const outs = [];
      for (let r = 0; r < sweepRuns; r++) {
        outs.push(simulateRun(compiled, { ...simOpts, N }, 20000 + N * 1000 + r));
      }
      sweep[N] = summarizeBatch(outs, compiled.nowLocalDate, targetLevel, input.user.level);
    }

    // Also run selectedN if outside 3..10
    let selectedSummary = sweep[selectedN] || null;
    if (!selectedSummary) {
      const outs = [];
      for (let r = 0; r < sweepRuns; r++) {
        outs.push(simulateRun(compiled, { ...simOpts, N: selectedN }, 30000 + selectedN * 1000 + r));
      }
      selectedSummary = summarizeBatch(outs, compiled.nowLocalDate, targetLevel, input.user.level);
    }

    // Magic number rule
    const mornItemCap = Math.round(((settings.mornMaxMin || 15) * 60) / profile.secPerRevMean);
    const feasible = [];
    for (let N = 3; N <= 10; N++) {
      const s = sweep[N];
      if (s.pileup20Pct <= 5.0 && s.mornLoadP90 <= mornItemCap && s.stallPct < 2.0) {
        feasible.push(N);
      }
    }
    let magicN = null;
    let fallbackUsed = false;
    if (feasible.length) {
      magicN = feasible[feasible.length - 1];
    } else {
      fallbackUsed = true;
      for (let N = 10; N >= 3; N--) {
        if (sweep[N].pileup20Pct <= 10.0 && sweep[N].stallPct < 2.0) {
          magicN = N;
          break;
        }
      }
      if (magicN == null) magicN = 3;
    }
    const runnerUpN = magicN > 3 ? magicN - 1 : null;

    // Optional AI-adjusted re-simulation (closed-loop hybrid)
    let aiForecast14 = null;
    let aiSelectedSummary = null;
    let aiMagicSummary = null;
    if (aiAdjustments) {
      report(93, "Running AI-adjusted forecast…");
      const adjOpts = {
        ...simOpts,
        attendanceDelta: aiAdjustments.attendance_delta || 0,
        accuracyDelta: aiAdjustments.accuracy_delta || 0,
        extraBreakDays: aiAdjustments.extra_break_days || 0,
      };
      aiForecast14 = build14DayForecast(compiled, { ...adjOpts, N: selectedN }, profile);

      const outsSel = [];
      for (let r = 0; r < sweepRuns; r++) {
        outsSel.push(simulateRun(compiled, { ...adjOpts, N: selectedN }, 50000 + selectedN * 1000 + r));
      }
      aiSelectedSummary = summarizeBatch(outsSel, compiled.nowLocalDate, targetLevel, input.user.level);

      if (magicN === selectedN) {
        aiMagicSummary = aiSelectedSummary;
      } else {
        const outsMag = [];
        for (let r = 0; r < sweepRuns; r++) {
          outsMag.push(simulateRun(compiled, { ...adjOpts, N: magicN }, 55000 + magicN * 1000 + r));
        }
        aiMagicSummary = summarizeBatch(outsMag, compiled.nowLocalDate, targetLevel, input.user.level);
      }
    }

    const greenLight = computeGreenLight(profile, magicN, selectedN, forecast14, input);
    report(100, "Done");

    return {
      already60: false,
      targetLevel,
      selectedN,
      magicN,
      runnerUpN,
      fallbackUsed,
      mornItemCap,
      profile,
      calibration: {
        pShift: cal.pShift,
        qRetry: cal.qRetry,
        rustyProb: cal.rustyProb,
        futureBase: accModel.futureBase,
        validation: cal.vr,
      },
      greenLight,
      forecast14,
      sweep,
      selectedSummary,
      aiAdjusted: aiAdjustments
        ? {
            adjustments: aiAdjustments,
            forecast14: aiForecast14,
            selectedSummary: aiSelectedSummary,
            magicSummary: aiMagicSummary,
          }
        : null,
    };
  }

  const PaceEngine = {
    buildEngineInput,
    detectBulkTimestamps,
    inferUserProfile,
    buildAccuracyModel,
    calibrateModel,
    simulateRun,
    runFullAnalysis,
    runSingleN,
  };

  root.PaceEngine = PaceEngine;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = PaceEngine;
  }
})(typeof self !== "undefined" ? self : globalThis);
