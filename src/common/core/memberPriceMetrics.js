// 会员价取价/价格核对专用埋点缓冲区（2026-12-15）
// 异步批量上报到后端 /svpi/offerMetric/add；任何失败都不影响报价/出票。
// 注意：不记录 session token、完整卡号/手机号；只由调用方传维度与数值。
import svApi from "@/api/sv-api";

const MAX_BATCH = 100;
const MAX_BUFFER = 500;
const FLUSH_DELAY_MS = 5000;

let _quotes = [];
let _priceVerifies = [];
let _timer = null;
let _flushing = false;

function canReport() {
  return typeof svApi?.addOfferMetrics === "function";
}

function pushBounded(list, event) {
  list.push(event);
  if (list.length > MAX_BUFFER) list.splice(0, list.length - MAX_BUFFER);
}

function scheduleFlush() {
  if (_timer) return;
  _timer = setTimeout(() => {
    _timer = null;
    flushMemberPriceMetrics();
  }, FLUSH_DELAY_MS);
  if (typeof _timer?.unref === "function") _timer.unref();
}

/**
 * 报价级埋点：由报价流程在拿到完整结果后调用；本模块不主动拼业务数据。
 */
export function enqueueMemberPriceQuoteMetric(event = {}) {
  if (!canReport()) return;
  pushBounded(_quotes, event);
  scheduleFlush();
}

/**
 * 价格核对事件：verify_type = shadow / ticket
 */
export function enqueueMemberPriceVerifyMetric(event = {}) {
  if (!canReport()) return;
  pushBounded(_priceVerifies, event);
  scheduleFlush();
}

/**
 * 立即上报一批；失败直接丢弃该批（埋点不能阻塞/影响业务）。
 */
export async function flushMemberPriceMetrics() {
  if (_flushing || !canReport()) return { flushed: false };
  if (!_quotes.length && !_priceVerifies.length) return { flushed: false };
  _flushing = true;
  const batch = {
    quotes: _quotes.splice(0, MAX_BATCH),
    priceVerifies: _priceVerifies.splice(0, MAX_BATCH)
  };
  try {
    await svApi.addOfferMetrics(batch);
    return {
      flushed: true,
      quotes: batch.quotes.length,
      priceVerifies: batch.priceVerifies.length
    };
  } catch (error) {
    // 失败丢弃，最多下批继续；不向调用方抛错
    return { flushed: false };
  } finally {
    _flushing = false;
    if (_quotes.length || _priceVerifies.length) scheduleFlush();
  }
}

export function resetMemberPriceMetricsForTest() {
  _quotes = [];
  _priceVerifies = [];
  if (_timer) {
    clearTimeout(_timer);
    _timer = null;
  }
  _flushing = false;
}

export function getPendingMemberPriceMetrics() {
  return {
    quotes: _quotes.length,
    priceVerifies: _priceVerifies.length
  };
}
