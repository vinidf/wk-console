/* Web Worker wrapper for PaceEngine so Monte Carlo simulations never block the UI. */
"use strict";
importScripts("./pace-engine.js");

self.onmessage = function (e) {
  const msg = e.data || {};
  const { cmd, reqId, input, settings, aiAdjustments, N } = msg;
  try {
    if (cmd === "analyze") {
      const data = self.PaceEngine.runFullAnalysis(
        input,
        settings,
        aiAdjustments || null,
        (pct, label) => self.postMessage({ type: "progress", reqId, pct, label })
      );
      self.postMessage({ type: "result", reqId, data });
    } else if (cmd === "simOne") {
      const data = self.PaceEngine.runSingleN(input, settings, aiAdjustments || null, N);
      self.postMessage({ type: "oneResult", reqId, N, data });
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      reqId,
      message: err && err.message ? err.message : String(err),
    });
  }
};
