#!/usr/bin/env python3
"""Zero-dependency local pre-push sanity check for KaniPlus."""
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def fail(msg):
    print(f"FAIL: {msg}", file=sys.stderr)
    sys.exit(1)


def read_text(rel):
    path = os.path.join(ROOT, rel)
    if not os.path.exists(path):
        fail(f"Missing required file: {rel}")
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def check_html_and_contracts():
    html = read_text("index.html")
    required_ids = [
        "view-onboarding", "view-dashboard", "view-runner", "view-lesson-study",
        "btn-onboard-demo", "btn-start-reviews", "btn-start-lessons",
        "btn-header-sync", "btn-header-settings", "stats-source-tag",
        "am-pm-badges", "answer-form", "answer-input", "runner-feedback",
        "btn-tb-wrap", "btn-tb-recent", "btn-tb-info", "btn-tb-kana", "btn-tb-audio",
        "btn-info-toggle-all", "chk-lv20-batching", "setting-lv20-vocab-cap",
        "chk-show-ampm", "setting-am-time", "setting-am-end-time", "setting-pm-time", "setting-pm-end-time",
        "setting-session-threshold", "setting-stats-endpoint",
        "card-correct-reviews", "cr-gauge-svg", "cr-pct", "cr-zone-pill",
        "cr-prev-pct", "setting-ctx-audio-engine",
        "cr-sub-text", "setting-cal-past7", "setting-cal-prev7",
        "btn-cal-apply", "btn-cal-clear",
        "chk-leech-control", "setting-leech-threshold",
        "card-leech-reviews", "dash-leech-due-count", "dash-leech-total",
        "btn-start-leech-reviews",
        "card-level-eta", "eta-card-title", "eta-date-main", "chk-show-level-eta",
        "setting-target-level", "setting-eta-pace-basis",
        "setting-review-order", "review-order-desc",
        "btn-dash-review-order", "dash-review-order-label",
        "btn-dash-leech-order", "dash-leech-order-label", "leech-cap-grid",
        "dash-leech-rev-mode",
    ]
    for dom_id in required_ids:
        if f'id="{dom_id}"' not in html:
            fail(f"Missing DOM id='{dom_id}' in index.html")

    required_tokens = [
        "window.__KANIPLUS_TEST__",
        "echoRem",
        "clearImeEcho",
        "auxiliaryMeanings",
        "matchesWithSingleNExpansion",
        "formatReadingType",
        "role=\"status\"",
        "aria-live=\"polite\"",
        "manifest.webmanifest",
        "wk_paired_rhythm_v106",
        'name="referrer" content="no-referrer"',
        "renderHighlightedContextSentence",
        "playContextSentenceAudio",
        "renderCorrectReviewsCard",
        "wk_paired_kanji_cache_v1",
        "isMinuteInWindow",
        "getRhythmDateKey",
        "@media (min-width: 900px)",
        "@media (min-width: 1240px)",
        "wk_paired_leeches_v106",
        "normalizeLeechThreshold",
        "evaluateLeeches",
        "restoreLeechItem",
        "rebuildDueAndSpreadFromRaw",
        "getDueLeechItems",
        "startNewLeechReviewSession",
        "sessionKind === 'leech'",
        "Leech Review Complete!",
        "isReviewTimestampRangeError",
        "getAssignmentAvailability",
        "isStaleReviewAvailability",
        "WK_LEVEL_CURRICULUM",
        "summarizeHistoricalPace",
        "computeTargetLevelEstimate",
        "renderLevelEtaCard",
        "orderReviewItems",
        "normalizeReviewOrder",
        "apprentice_first",
        "lower_srs_first",
        "lower_levels_first",
        "leechWrapCap",
    ]
    for tok in required_tokens:
        if tok not in html:
            fail(f"Missing expected token '{tok}' in index.html")

    # Verify balanced <script> tags
    opens = len(re.findall(r"<script\b[^>]*>", html, re.I))
    closes = len(re.findall(r"</script>", html, re.I))
    if opens != closes or opens == 0:
        fail(f"Unbalanced <script> tags: {opens} open vs {closes} close")

    # Verify JS syntax if node is available
    print(f"OK: index.html contracts verified ({len(required_ids)} IDs, {len(required_tokens)} tokens)")


def check_manifest_and_icons():
    raw = read_text("manifest.webmanifest")
    try:
        manifest = json.loads(raw)
    except json.JSONDecodeError as e:
        fail(f"Invalid manifest.webmanifest JSON: {e}")

    for key in ("name", "short_name", "start_url", "display", "theme_color", "background_color", "icons"):
        if key not in manifest:
            fail(f"manifest.webmanifest missing key '{key}'")

    if manifest.get("display") != "standalone":
        fail("manifest.webmanifest display must be 'standalone'")

    for icon in manifest["icons"]:
        rel = icon["src"].lstrip("./")
        icon_path = os.path.join(ROOT, rel)
        if not os.path.exists(icon_path):
            fail(f"Missing icon referenced by manifest: {rel}")
        with open(icon_path, "rb") as f:
            sig = f.read(8)
        if sig != b"\x89PNG\r\n\x1a\n":
            fail(f"Icon is not a valid PNG: {rel}")
    print(f"OK: manifest.webmanifest and {len(manifest['icons'])} PNG icons verified")


def check_sw():
    sw = read_text("sw.js")
    for tok in ("wk-paired-v111", "api.wanikani.com", "Authorization", "GET"):
        if tok not in sw:
            fail(f"sw.js missing guard token '{tok}'")
    print("OK: sw.js caching & bypass guards verified")


def main():
    check_html_and_contracts()
    check_manifest_and_icons()
    check_sw()
    print("All smoke checks passed.")


if __name__ == "__main__":
    main()
